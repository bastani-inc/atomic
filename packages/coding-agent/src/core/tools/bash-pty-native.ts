import { setTimeout as poll } from "node:timers/promises";
import { createChildProcessEnvironment } from "../../utils/child-process.ts";
import { createModuleRequire } from "../../utils/module-require.js";
import { getShellConfigAsync, getShellEnvAsync, type ShellConfig } from "../../utils/shell.ts";
import { withoutAtomicCredentials } from "../shell-environment-policy.ts";
import type { EndedProcesses, OperationId, TaskId, WaitOutcome, WaitPolicy } from "../tasks/contracts.js";
import type { CommandLaunchOrigin, OwnerLease, TaskLease, TaskSupervisor, WaitLease } from "../tasks/supervisor.js";
import { withEndedProcessesNote } from "./ended-processes-note.ts";
import { OutputAccumulator, type OutputAccumulatorOptions } from "./output-accumulator.ts";
import { completeUtf8PrefixLength } from "./persisted-output-file.ts";
import { createPowerShellClixmlDecoder } from "./powershell-clixml.ts";
import { startShellDeadline } from "./shell-deadline.ts";
import { type CommandQueuedPlace, EMPTY_OUTPUT_TEXT, TaskToolError, waitResultTail } from "./shell-task-status.ts";
import { normalizeWaitPolicy } from "./wait-args.js";

const NATIVE_PACKAGE = "@bastani/atomic-natives";
/** The longest timeout the native PTY takes, in milliseconds (a `u32`); a longer one is kept here instead. */
const MAX_NATIVE_PTY_TIMEOUT_MS = 0xffff_ffff;

interface NativePtyRunResult {
	exitCode?: number;
	exit_code?: number;
	cancelled?: boolean;
	timedOut?: boolean;
	timed_out?: boolean;
}

interface NativePtySession {
	start(
		options: {
			command: string;
			cwd?: string;
			env?: Record<string, string>;
			timeoutMs?: number;
			cols?: number;
			rows?: number;
			shell?: string;
			shellArgs?: string[];
			commandTransport?: "argv" | "stdin";
			closeStdinAfterCommand?: boolean;
			/** False starts the shell with `env` alone, nothing inherited from Atomic beside it. */
			inheritEnv?: boolean;
		},
		onChunk?: (error: Error | null, chunk: string) => void,
	): Promise<NativePtyRunResult>;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
}

interface NativePtyBinding {
	PtySession: new () => NativePtySession;
}

type NativeLoadResult = { ok: true; binding: NativePtyBinding } | { ok: false; error: Error };

let cachedLoadResult: NativeLoadResult | undefined;

export function resetNativePtyBindingCache(): void {
	cachedLoadResult = undefined;
}

function loadNativePtyBinding(): NativeLoadResult {
	if (cachedLoadResult) return cachedLoadResult;
	try {
		const loaded = createModuleRequire(import.meta.url)(NATIVE_PACKAGE) as Partial<NativePtyBinding>;
		if (typeof loaded.PtySession !== "function") {
			cachedLoadResult = { ok: false, error: new Error(`Native package ${NATIVE_PACKAGE} is missing PtySession.`) };
			return cachedLoadResult;
		}
		cachedLoadResult = { ok: true, binding: loaded as NativePtyBinding };
		return cachedLoadResult;
	} catch (error) {
		cachedLoadResult = {
			ok: false,
			error: new Error(
				`Native PTY package ${NATIVE_PACKAGE} is unavailable for ${process.platform}-${process.arch}: ${error instanceof Error ? error.message : String(error)}`,
			),
		};
		return cachedLoadResult;
	}
}

export interface SupervisedCommandOwner {
	supervisor: TaskSupervisor;
	owner: OwnerLease;
	waitForTask?: (
		taskId: TaskId,
		budgetMs?: number,
		onRegistered?: (wait: WaitLease) => void,
	) => ReturnType<TaskSupervisor["waitForTaskId"]>;
	/**
	 * A new command's foreground observation, registered: a message for the session moves it to the background, as it
	 * does a `waitForTask` wait.
	 */
	observesForeground?: (wait: WaitLease) => void;
	/** Narrow a shared owner to the tasks this binding launched. */
	ownsTask?: (taskId: TaskId) => boolean;
	onCommandStarted?: (taskId: TaskId) => void;
	/**
	 * The command goes on in the background, its task id about to reach the model: resolves once the owner saved the
	 * notice it gets should Atomic end before it settles (#7111).
	 */
	onCommandBackground?: (taskId: TaskId) => Promise<void>;
	/** The task that launches these commands in the owner: a subagent running shells in its parent's owner. */
	parentTaskId?: TaskId;
	/** Who launches through this binding; omitted, the owner's own session. */
	launchOrigin?: CommandLaunchOrigin;
	/**
	 * The session launching through this binding into an owner it shares: an in-process subagent's session id. Its
	 * commands' notices go to that session only, and only that session lists them. Omitted, the owner's own session.
	 */
	launchedBy?: string;
}

export function lookupOwnedTask(context: SupervisedCommandOwner, id: string): TaskLease {
	const taskId = id as TaskId;
	const task = context.supervisor.lookupTask(context.owner, taskId);
	if (!task.ok) throw new TaskToolError(task.error, id);
	if (context.ownsTask && !context.ownsTask(taskId))
		throw new TaskToolError({ code: "UnknownTask", message: "task was not launched here" }, id);
	return task.value;
}
export interface SupervisedCommandResult {
	exitCode: number | null;
	observation?: WaitOutcome;
	endedProcesses?: EndedProcesses;
	/** The command yielded while it still waits for a free shell-command slot. */
	queued?: CommandQueuedPlace;
}

// Bind progress to the task capability, not a tool instance or replaceable session binding.
const yieldedOutputOffsets = new WeakMap<TaskLease, string>();

export async function waitForSupervisedCommand(
	context: SupervisedCommandOwner | undefined,
	id: string,
	budgetMs?: number,
	signal?: AbortSignal,
	outputOptions?: OutputAccumulatorOptions,
	shell: "bash" | "powershell" = "bash",
) {
	if (!context) throw new Error("Shell task wait requires a supported task owner");
	if (signal?.aborted) throw new Error("aborted");
	const task = lookupOwnedTask(context, id);
	let lease: WaitLease | undefined;
	const abort = () => {
		if (lease) context.supervisor.disposeTaskWait(lease);
	};
	signal?.addEventListener("abort", abort, { once: true });
	const output = new OutputAccumulator(outputOptions);
	const decoder = shell === "powershell" ? createPowerShellClixmlDecoder() : undefined;
	try {
		const registered = (wait: WaitLease) => {
			lease = wait;
			if (signal?.aborted) abort();
		};
		const observed = await (context.waitForTask
			? context.waitForTask(id as TaskId, budgetMs, registered)
			: context.supervisor.waitForTaskId(context.owner, id as TaskId, budgetMs, registered));
		if (signal?.aborted) throw new Error("aborted");
		if (!observed.ok) throw new TaskToolError(observed.error, id);
		let offset: string | undefined =
			observed.value.kind === "yielded" ? (yieldedOutputOffsets.get(task) ?? "0") : "0";
		let nextOffset: string;
		do {
			const page = await context.supervisor.readTaskOutput(task, { start: offset, maximumBytes: 8192 });
			if (!page.ok) throw new TaskToolError(page.error, id);
			const segments = [
				...page.value.chunks.map((chunk) => ({ offsets: chunk.offsets, bytes: Buffer.from(chunk.bytes) })),
				...page.value.omittedRanges.map((offsets) => ({
					offsets,
					bytes: Buffer.from(`\n[Output omitted: bytes ${offsets.start}-${offsets.end}]\n`),
				})),
			].sort((a, b) => (BigInt(a.offsets.start) < BigInt(b.offsets.start) ? -1 : 1));
			const bytes = Buffer.concat(segments.map((segment) => segment.bytes));
			const completeBytes = observed.value.kind === "yielded" ? completeUtf8PrefixLength(bytes) : bytes.length;
			const complete = bytes.subarray(0, completeBytes);
			output.append(decoder ? decoder.push(complete) : complete);
			// Re-read an incomplete UTF-8 suffix next time, including at the current live tail.
			nextOffset = page.value.nextOffset ?? segments.at(-1)?.offsets.end ?? offset;
			nextOffset = (BigInt(nextOffset) - BigInt(bytes.length - completeBytes)).toString();
			if (page.value.nextOffset !== undefined && observed.value.kind === "yielded") {
				if (decoder) output.append(decoder.flush());
				output.append(Buffer.from("\n[Additional output not shown; wait again to retrieve retained output.]\n"));
			}
			offset = observed.value.kind === "yielded" ? undefined : page.value.nextOffset;
		} while (offset !== undefined);
		if (decoder) output.append(decoder.flush());
		output.finish();
		output.snapshot({ persistIfTruncated: true });
		await output.closeTempFile();
		const snapshot = output.snapshot();
		if (observed.value.kind === "yielded" && BigInt(nextOffset) > BigInt(yieldedOutputOffsets.get(task) ?? "0"))
			yieldedOutputOffsets.set(task, nextOffset);
		const terminal = observed.value.kind === "settled" ? observed.value.result : undefined;
		const queued = observed.value.kind === "yielded" ? context.supervisor.commandSlotPlace(task) : undefined;
		// A command its timeout stopped did not finish: the wait that sees it reports an error (#4639).
		const timedOut = terminal?.kind === "cancelled" && terminal.cause === "execution-timeout";
		const toolResult = {
			...(timedOut ? { isError: true } : {}),
			content: [
				{
					type: "text" as const,
					text: `${withEndedProcessesNote(
						snapshot.content || EMPTY_OUTPUT_TEXT,
						terminal?.kind === "completed" ? terminal.endedProcesses : undefined,
						shell,
						"this command",
					)}${waitResultTail({
						observation: observed.value,
						truncated: snapshot.truncation.truncated,
						fullOutputPath: snapshot.truncation.truncated ? snapshot.fullOutputPath : undefined,
						...(queued ? { queued } : {}),
					})}`,
				},
			],
			details: {
				observation: observed.value,
				...(queued ? { queued } : {}),
				...(terminal && "exitCode" in terminal ? { exitCode: terminal.exitCode } : {}),
				...(snapshot.truncation.truncated
					? { truncation: snapshot.truncation, fullOutputPath: snapshot.fullOutputPath }
					: {}),
			},
		};
		if (observed.value.kind === "settled") {
			Object.assign(toolResult, { [Symbol.for("atomic.tool-result.returned-settlements.v1")]: [id] });
		}
		return toolResult;
	} finally {
		signal?.removeEventListener("abort", abort);
		await output.closeTempFile();
	}
}

export function validateBashWait(
	wait: WaitPolicy | null | undefined,
	ownerSupported = true,
	toolName: "bash" | "powershell" = "bash",
): WaitPolicy | undefined {
	const normalized = normalizeWaitPolicy(wait, `${toolName} wait`);
	if (normalized?.kind === "background" && !ownerSupported)
		throw new Error(`Background ${toolName} observation requires a supported task owner`);
	return normalized;
}

export async function executeSupervisedCommand(
	command: string,
	cwd: string,
	options: NativePtyExecOptions,
	pty: boolean,
): Promise<SupervisedCommandResult> {
	const wait = validateBashWait(options.wait, !!options.taskOwner);
	if (options.signal?.aborted) throw new Error("aborted");
	const context = options.taskOwner;
	if (!context) throw new Error("Supervised command requires its task owner");
	const shell = options.shellConfig ?? (await getShellConfigAsync(options.shellPath));
	if (process.platform === "win32" && shell.commandTransport === "stdin")
		throw new Error("ContainmentUnavailable: run Atomic inside WSL to supervise Linux guest commands");
	const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
	const invocation = [shell.shell, ...shell.args].map(quote).join(" ");
	// Atomic's own credentials stay out.
	const environment = withoutAtomicCredentials(
		createChildProcessEnvironment(
			pty ? { TERM: "xterm-256color" } : undefined,
			options.env ?? (await getShellEnvAsync()),
		),
	);
	// Windows names are case-insensitive. Resolve ordered JS overrides before
	// crossing into the unordered native map, including explicit removals.
	const launchEnvironment = new Map<string, [string, string | undefined]>();
	for (const [key, value] of Object.entries(environment))
		launchEnvironment.set(process.platform === "win32" ? key.toUpperCase() : key, [key, value]);
	const launch =
		shell.commandTransport === "stdin"
			? `printf %s ${quote(command)} | ${invocation}`
			: `exec ${invocation} ${quote(command)}`;
	const started = await context.supervisor.startCommandTask(
		context.owner,
		{
			kind: "command",
			command: process.platform === "win32" ? command : launch,
			description: options.commandDescription ?? command,
			cwd,
			env: Object.fromEntries(
				[...launchEnvironment.values()].filter((entry): entry is [string, string] => entry[1] !== undefined),
			),
			// The whole environment, with nothing inherited beside it: a variable left out stays out of every process,
			// the POSIX launch shell included, so even one that acts before a shell runs (`LD_PRELOAD`) can't come back.
			inheritEnv: false,
			...(process.platform === "win32" ? { shell: { program: shell.shell, args: shell.args } } : {}),
			terminal: pty ? { kind: "pty", columns: options.cols ?? 120, rows: options.rows ?? 40 } : { kind: "pipe" },
			...(options.timeout === undefined ? {} : { executionTimeoutMs: options.timeout * 1000 }),
			...(options.heartbeatMs === undefined ? {} : { heartbeatMs: options.heartbeatMs }),
			...(context.parentTaskId === undefined ? {} : { parentTaskId: context.parentTaskId }),
			...(context.launchedBy === undefined ? {} : { launchedBy: context.launchedBy }),
		},
		crypto.randomUUID() as OperationId,
		options.signal,
		context.launchOrigin,
	);
	if (!started.ok)
		throw new Error(
			// The refusal of a session's full command queue is written for the reader as it is.
			started.error.code === "CapacityExhausted"
				? started.error.message
				: `${started.error.code}: ${started.error.message}`,
		);
	const task = started.value;
	context.onCommandStarted?.(context.supervisor.taskReference(task).taskId);
	const abort = () => {
		void context.supervisor.cancelTask(task, "user");
	};
	options.signal?.addEventListener("abort", abort, { once: true });
	if (options.signal?.aborted) abort();
	let done = false;
	let offset = "0";
	const observation = context.supervisor.initialObservation(task, wait, context.observesForeground).finally(() => {
		done = true;
	});
	const drain = async () => {
		const page = await context.supervisor.readTaskOutput(task, { start: offset, maximumBytes: 8192 });
		if (!page.ok) throw new Error(page.error.message);
		const segments = [
			...page.value.chunks.map((chunk) => ({ offsets: chunk.offsets, bytes: Buffer.from(chunk.bytes) })),
			...page.value.omittedRanges.map((offsets) => ({
				offsets,
				bytes: Buffer.from(`\n[Output omitted: bytes ${offsets.start}-${offsets.end}]\n`),
			})),
		].sort((a, b) => (BigInt(a.offsets.start) < BigInt(b.offsets.start) ? -1 : 1));
		for (const segment of segments) {
			options.onData(segment.bytes);
			offset = segment.offsets.end;
		}
		if (page.value.nextOffset !== undefined) offset = page.value.nextOffset;
		return page.value.nextOffset !== undefined;
	};
	try {
		while (!done) {
			if (!(await drain())) await poll(10);
		}
		const result = await observation;
		if (!result.ok) throw new Error(result.error.message);
		if (result.value.kind === "yielded") {
			await drain();
			// A notice for a restart that could not be saved never keeps the task id from the model: the command goes on.
			await context.onCommandBackground?.(context.supervisor.taskReference(task).taskId).catch(() => {});
			const queued = context.supervisor.commandSlotPlace(task);
			return { exitCode: null, observation: result.value, ...(queued ? { queued } : {}) };
		}
		while (await drain()) {
			/* Terminal output is finite; no live producer extends this drain. */
		}
		const terminal = result.value.result;
		if (terminal.kind === "cancelled")
			throw new Error(terminal.cause === "execution-timeout" ? `timeout:${options.timeout}` : "aborted");
		if (terminal.kind === "failed") throw new Error(`${terminal.code}: ${terminal.message}`);
		return {
			exitCode: terminal.exitCode ?? null,
			...(terminal.endedProcesses === undefined ? {} : { endedProcesses: terminal.endedProcesses }),
		};
	} finally {
		options.signal?.removeEventListener("abort", abort);
	}
}

export interface NativePtyExecOptions {
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	wait?: WaitPolicy;
	env?: NodeJS.ProcessEnv;
	shellPath?: string;
	shellConfig?: ShellConfig;
	commandDescription?: string;
	cols?: number;
	rows?: number;
	taskOwner?: SupervisedCommandOwner;
	/** Task heartbeat cadence; `0` disables. Omitted uses the owner default. */
	heartbeatMs?: number;
}

export async function executeNativePty(
	command: string,
	cwd: string,
	options: NativePtyExecOptions,
): Promise<SupervisedCommandResult> {
	const wait = validateBashWait(options.wait, !!options.taskOwner);
	if (options.taskOwner) return executeSupervisedCommand(command, cwd, { ...options, wait }, true);
	const loaded = loadNativePtyBinding();
	if (!loaded.ok) throw loaded.error;
	const shellConfig = options.shellConfig ?? (await getShellConfigAsync(options.shellPath));
	const shellEnv = await getShellEnvAsync();
	if (options.signal?.aborted) throw new Error("aborted");
	const session = new loaded.binding.PtySession();
	const onAbort = () => {
		try {
			session.kill();
		} catch {}
	};
	if (options.signal) options.signal.addEventListener("abort", onAbort, { once: true });
	const timeoutMs = options.timeout === undefined ? undefined : Math.max(1, Math.floor(options.timeout * 1000));
	const nativeTimeoutMs = timeoutMs !== undefined && timeoutMs <= MAX_NATIVE_PTY_TIMEOUT_MS ? timeoutMs : undefined;
	let timedOutHere = false;
	const stopDeadline =
		timeoutMs !== undefined && nativeTimeoutMs === undefined
			? startShellDeadline(timeoutMs, () => {
					timedOutHere = true;
					onAbort();
				})
			: undefined;
	try {
		const result = await session.start(
			{
				command,
				cwd,
				// The whole environment, with nothing inherited beside it: a variable left out stays out.
				env: Object.fromEntries(
					Object.entries(
						withoutAtomicCredentials(
							createChildProcessEnvironment({ TERM: "xterm-256color" }, options.env ?? shellEnv),
						),
					).filter((entry): entry is [string, string] => entry[1] !== undefined),
				),
				inheritEnv: false,
				timeoutMs: nativeTimeoutMs,
				cols: options.cols ?? 120,
				rows: options.rows ?? 40,
				shell: shellConfig.shell,
				shellArgs: shellConfig.args,
				commandTransport: shellConfig.commandTransport,
				closeStdinAfterCommand: shellConfig.commandTransport === "stdin",
			},
			(_error, chunk) => {
				if (chunk) options.onData(Buffer.from(chunk));
			},
		);
		if (options.signal?.aborted) throw new Error("aborted");
		if (timedOutHere || (result.timedOut ?? result.timed_out)) throw new Error(`timeout:${options.timeout}`);
		if (result.cancelled) throw new Error("aborted");
		return { exitCode: result.exitCode ?? result.exit_code ?? null };
	} finally {
		stopDeadline?.();
		if (options.signal) options.signal.removeEventListener("abort", onAbort);
	}
}
