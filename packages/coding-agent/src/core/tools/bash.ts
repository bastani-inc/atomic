import { constants } from "node:fs";
import { access as fsAccess, stat as fsStat } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { resolve as resolvePath } from "node:path";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { type Static, Type } from "@bastani/atomic-ai/utils/typebox/index";
import { Container, Text } from "@bastani/atomic-tui";
import { APP_NAME, getEnvValue } from "../../config.js";
import { slashCommandHint } from "../../modes/interactive/components/nav-keys.ts";
import { TASK_MARKS } from "../../modes/interactive/components/task-marks.ts";
import { theme } from "../../modes/interactive/theme/theme.js";
import {
	createChildProcessEnvironment,
	isChildProcessExitStatusUnknownError,
	waitForChildProcess,
} from "../../utils/child-process.ts";
import { getShellConfigAsync, getShellEnvAsync, spawnShellProcess } from "../../utils/shell.ts";
import type { ExtensionContext, ToolDefinition, ToolRenderResultOptions } from "../extensions/types.ts";
import {
	applyShellEnvironmentPolicy,
	type ShellEnvironmentPolicy,
	withoutAtomicCredentials,
} from "../shell-environment-policy.ts";
import type { CommandShellSetup } from "../shell-startup/shell-startup-files.ts";

import { formatTimeoutSeconds } from "../tasks/cancel-reason.js";
import type { WaitPolicy } from "../tasks/contracts.js";
import { validateTaskHeartbeatMs } from "../tasks/heartbeat-notice.js";
import { runFromStartingFolder, stripLeadingCdCommandAsync } from "./bash-leading-cd.ts";
import {
	executeNativePty,
	executeSupervisedCommand,
	type SupervisedCommandOwner,
	type SupervisedCommandResult,
	validateBashWait,
	waitForSupervisedCommand,
} from "./bash-pty-native.js";
import { applyBashSessionEnvironment, snapshotBashSessionEnvironment } from "./bash-session-environment.ts";
import { withBuiltinToolBlockRenderers } from "./builtin-renderers.js";
import { withEndedProcessesNote } from "./ended-processes-note.ts";
import { OutputAccumulator } from "./output-accumulator.ts";
import {
	getTextOutput,
	invalidArgText,
	linkPath,
	startToolTimer,
	str,
	type ToolTimerState,
	toolTimerText,
} from "./render-utils.ts";
import { expandShellInternalUrls, type InternalResourceContext } from "./resource-selectors.ts";
import { invalidateNativeSearchCache } from "./search-native.ts";
import { startShellDeadline } from "./shell-deadline.ts";
import { ShellTimeoutError } from "./shell-errors.ts";
import { addShellOutputPreview, formatTruncationNotice, rebuildShellWaitResult } from "./shell-task-render.ts";
import { type CommandQueuedPlace, queuedReason } from "./shell-task-status.ts";
import { wrapToolDefinition } from "./tool-definition-wrapper.ts";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult } from "./truncate.ts";
import {
	isPlainObject,
	observationWaitSchema,
	prepareWaitableToolInput,
	showsAsWait,
	TASK_ID_PLACEHOLDER,
	waitBudgetSchema,
} from "./wait-args.js";

const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;
const bashOutputSchema = Type.Object({
	output: Type.String({
		description: "Combined stdout and stderr, up to 1 MiB, keeping the first and last 512 KiB when longer.",
	}),
	truncated: Type.Boolean(),
	full_output_path: Type.Optional(Type.String()),
	exit_code: Type.Number(),
	wall_time_seconds: Type.Number(),
});

const envSchema = Type.Unsafe<Record<string, string>>({
	type: "object",
	description: "Environment variables to add or override.",
	additionalProperties: { type: "string" },
	propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
});
const bashBaseSchema = Type.Object(
	{
		command: Type.String({
			description:
				'Shell command to execute; required to run one. Leave it out only to wait for a command that continued in the background (action "wait").',
		}),
		env: Type.Optional(envSchema),
		timeout: Type.Optional(
			Type.Number({
				description:
					"Optional deadline in seconds, greater than 0. Omit it for no time limit: the command runs until it finishes or is stopped.",
			}),
		),
		wait: Type.Optional(observationWaitSchema),
		cwd: Type.Optional(Type.String({ description: "Working directory for the command." })),
		pty: Type.Optional(Type.Boolean({ description: "Run with PTY handling." })),
		heartbeatMs: Type.Optional(
			Type.Number({
				minimum: 0,
				description: "Heartbeat cadence in ms while this runs as a task (default 15 min; 0 disables; min 60000).",
			}),
		),
	},
	{ additionalProperties: false },
);
type ShellCommandInput = Static<typeof bashBaseSchema> & { action?: never; id?: never; budgetMs?: never };
type ShellWaitInput = { action: "wait"; id: string; budgetMs?: number } & Partial<
	Record<keyof Static<typeof bashBaseSchema>, never>
>;
const bashSchema = Type.Unsafe<ShellCommandInput | ShellWaitInput>({
	...bashBaseSchema,
	properties: {
		...bashBaseSchema.properties,
		action: {
			type: "string",
			enum: ["wait"],
			description:
				'Leave out (or null) to run a command. Set to "wait" only to observe a command that continued in the background and returned a task ID; a wait reads only id and budgetMs.',
		},
		id: {
			type: "string",
			description:
				'Only with action "wait": the task ID a background command returned (it starts with task-). Leave out (or null) otherwise.',
		},
		budgetMs: {
			...waitBudgetSchema,
			description: `Only with action "wait", in place of wait and timeout; leave out (or null) otherwise. ${waitBudgetSchema.description}`,
		},
	},
	required: [],
});
const shellOptionalCallKeys = Object.keys(bashBaseSchema.properties).filter((key) => key !== "command");

export type ShellToolName = "bash" | "powershell";

export function createShellInputPreparer(toolName: ShellToolName): (args: unknown) => BashToolInput {
	const spec = {
		toolName,
		requiredKey: "command",
		optionalCallKeys: shellOptionalCallKeys,
		waitLabel: "shell wait",
		callLabel: "shell command",
		waitPolicyLabel: `${toolName} wait`,
		exampleTaskId: TASK_ID_PLACEHOLDER,
		waitTarget: "a command that continued in the background",
		otherWaits: "Wait for a subagent with subagent, and for a background history:// read or search with that tool.",
	};
	return (args) => prepareWaitableToolInput<BashToolInput>(args, spec);
}

export const prepareShellInput = createShellInputPreparer("bash");
export const bashToolSystemPromptContribution = Object.freeze({
	snippet: "Execute a shell command.",
	guidelines: Object.freeze([
		"You can inspect ATOMIC_* or PI_* environment variables for current model and session details.",
		'Use { action: "wait", id: taskId } to observe an existing shell task with the owner policy. Avoid repeated short polls; await completion notifications when no dependent work is blocked. Never relaunch a yielded command. Waiting never stops a command or changes when it stops.',
		"For ordinary commands, omit wait to use the owner's observation policy (normally 10s). Do not routinely request one-second waits: premature yields add tool calls without making the command faster. Use a short budget only for a concrete responsiveness need, or explicit background observation when you have independent work to do. Explicit budgets, including zero for polling, remain available.",
		"Choose foreground or background shell observation as needed without asking the user each time. Background yields after admission; foreground waits for its optional budget then the same command continues in background. Omitted wait uses owner-configured automatic background yield (default 10s). Observation never stops the command. Background requires a supported task owner; unbound foreground waits until completion regardless of budget.",
		"A command has no time limit: it runs until it exits, kill({ id: taskId }) stops it, or this session ends. Set timeout (in seconds) only when it must stop by a deadline; timeout: 600 stops it after 10 minutes. A command launched while Atomic already runs as many as it allows waits in a queue and starts by itself when one ends: it has its task ID at once, wait and kill work on it as on any task, and its timeout counts from its start.",
	] as const),
} as const);
export type BashToolInput = Static<typeof bashSchema>;
export interface BashToolDetails {
	truncation?: TruncationResult;
	fullOutputPath?: string;
	exitCode?: number | null;
	observation?: import("../tasks/contracts.js").WaitOutcome;
	/** The command yielded while it still waits for a free shell-command slot. */
	queued?: CommandQueuedPlace;
	timeoutSeconds?: number;
	requestedTimeoutSeconds?: number;
	wallTimeMs?: number;
}
/**
 * Leaving `timeout` out is what runs a command with no time limit. `0` and negative values are refused: a deadline that
 * has already passed is never useful, and a model that writes `0` usually means "no limit".
 */
export function validateExplicitTimeoutSeconds(timeout: number): void {
	if (!Number.isFinite(timeout) || timeout <= 0 || !Number.isFinite(timeout * 1000))
		throw new Error(
			`Invalid timeout ${String(timeout)}: timeout must be a positive number of seconds. Leave timeout out for no time limit.`,
		);
}
const STILL_RUNNING = (taskId: string) => `Command is still running (task ${taskId}).`;
const QUEUED = (taskId: string) => `Command is queued (task ${taskId}):`;

/**
 * The text a launch that continues in the background ends with: its task, and what stops it. A command has no time
 * limit unless its launch set a timeout, which then stops it whether or not anyone waits on it (#4639).
 */
export function stillRunningReceipt(taskId: string, timeoutSeconds: number | undefined): string {
	return timeoutSeconds === undefined
		? `${STILL_RUNNING(taskId)} It has no time limit: it runs until it exits, kill stops it, or this session ends.`
		: `${STILL_RUNNING(taskId)} Its timeout stops it after ${formatTimeoutSeconds(timeoutSeconds * 1000)}.`;
}

/** The text a launch still waiting for a free shell-command slot ends with: why it has not started, and what starts it. */
export function queuedReceipt(taskId: string, place: CommandQueuedPlace, timeoutSeconds: number | undefined): string {
	return `${QUEUED(taskId)} ${queuedReason(place)}${timeoutSeconds === undefined ? "" : " Its timeout counts from its start."}`;
}

function normalizeTimeoutSeconds(timeout: number | undefined): number | undefined {
	if (timeout === undefined) return undefined;
	validateExplicitTimeoutSeconds(timeout);
	// The nearest whole millisecond, and at least one: fractional seconds are honoured, not floored.
	return Math.max(1, Math.round(timeout * 1000)) / 1000;
}
export type BashOutputChannel = "stdout" | "stderr";
export interface BashOperations {
	exec: (
		command: string,
		cwd: string,
		options: {
			onData: (data: Buffer, channel?: BashOutputChannel) => void;
			signal?: AbortSignal;
			timeout?: number;
			wait?: WaitPolicy;
			env?: NodeJS.ProcessEnv;
			pty?: boolean;
			/** Task heartbeat cadence for a supervised command; `0` disables. Omitted uses the owner default. */
			heartbeatMs?: number;
			/** How a task shows the command when `command` carries lines Atomic added before it. */
			description?: string;
			/** Where the command's own text starts in `command`, after the lines Atomic added before it. */
			commandStart?: number;
		},
	) => Promise<SupervisedCommandResult>;
}
/** Marks operations that run commands on this machine, where the tool can check a leading `cd`'s folder. */
const RUNS_COMMANDS_HERE = Symbol("atomic.runsCommandsHere");

/** `operations`, marked as running commands on this machine. Wrapping local operations keeps them local only through this. */
export function runningCommandsHere<T extends object>(operations: T): T {
	return Object.assign(operations, { [RUNS_COMMANDS_HERE]: true });
}

/** Whether a command runs on this machine: no operations, or ones marked by {@link runningCommandsHere}. */
function runsCommandsHere(operations: object | undefined): boolean {
	return operations === undefined || RUNS_COMMANDS_HERE in operations;
}

export function createLocalBashOperations(options?: {
	shellPath?: string;
	taskOwner?: SupervisedCommandOwner;
}): BashOperations {
	return runningCommandsHere({
		exec: async (command, cwd, { onData, signal, timeout, wait: rawWait, env, pty, heartbeatMs, description }) => {
			const wait = validateBashWait(rawWait, !!options?.taskOwner);
			if (timeout !== undefined) validateExplicitTimeoutSeconds(timeout);
			if (pty && getEnvValue(`${APP_NAME.toUpperCase()}_NO_PTY`) !== "1") {
				try {
					return await executeNativePty(command, cwd, {
						onData: (data) => onData(data, "stdout"),
						signal,
						timeout,
						wait,
						env,
						heartbeatMs,
						commandDescription: description,
						shellPath: options?.shellPath,
						taskOwner: options?.taskOwner,
					});
				} catch (error) {
					if (options?.taskOwner) throw error;
					const message = String(error instanceof Error ? error.message : error);
					if (!message.includes("Native PTY") && !message.includes("PtySession")) throw error;
				}
			}
			const shellConfig = await getShellConfigAsync(options?.shellPath);
			try {
				const cwdStat = await fsStat(cwd);
				if (!cwdStat.isDirectory()) throw new Error(`Working directory is not a directory: ${cwd}`);
				await fsAccess(cwd, constants.F_OK);
			} catch (error) {
				if (error instanceof Error && error.message.startsWith("Working directory is not a directory")) throw error;
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			}
			if (signal?.aborted) throw new Error("aborted");
			if (options?.taskOwner)
				return executeSupervisedCommand(
					command,
					cwd,
					{
						onData,
						signal,
						timeout,
						wait,
						env,
						heartbeatMs,
						commandDescription: description,
						shellPath: options.shellPath,
						taskOwner: options.taskOwner,
					},
					false,
				);
			const shellEnv = env ?? (await getShellEnvAsync());
			if (signal?.aborted) throw new Error("aborted");
			const commandFromStdin = shellConfig.commandTransport === "stdin";
			const shellProcess = await spawnShellProcess(
				shellConfig.shell,
				commandFromStdin ? shellConfig.args : [...shellConfig.args, command],
				{
					cwd,
					env: withoutAtomicCredentials(createChildProcessEnvironment(undefined, shellEnv)),
					stdin: commandFromStdin ? "pipe" : "ignore",
				},
			);
			const { child } = shellProcess;
			if (commandFromStdin) {
				child.stdin?.on("error", () => {});
				child.stdin?.end(command);
			}
			const startedAt = performance.now();
			let shellExitedAfterMs: number | undefined;
			child.once("exit", () => {
				shellExitedAfterMs = performance.now() - startedAt;
			});
			// Set when the deadline fires, with the shell's exit time if it had already exited.
			let deadline: { timeoutSeconds: number; elapsedMs: number; shellExitedAfterMs?: number } | undefined;
			let stopDeadline: (() => void) | undefined;
			const waitAbort = new AbortController();
			const onAbort = () => {
				waitAbort.abort();
				shellProcess.stop();
			};
			try {
				if (timeout !== undefined) {
					stopDeadline = startShellDeadline(timeout * 1000, () => {
						deadline = {
							timeoutSeconds: timeout,
							elapsedMs: Math.round(performance.now() - startedAt),
							shellExitedAfterMs,
						};
						waitAbort.abort();
						// Also when the shell already exited: on Unix the group kill still reaches background
						// processes holding the pipes, and on Windows the shell's job does. Without the job, Windows
						// cannot find them once the shell pid is gone.
						shellProcess.stop();
					});
				}
				child.stdout?.on("data", (data: Buffer) => onData(data, "stdout"));
				child.stderr?.on("data", (data: Buffer) => onData(data, "stderr"));
				if (signal) {
					if (signal.aborted) onAbort();
					else signal.addEventListener("abort", onAbort, { once: true });
				}
				let exitCode: number | null;
				try {
					exitCode = await waitForChildProcess(child, { signal: waitAbort.signal });
				} catch (error) {
					if (signal?.aborted) throw new Error("aborted");
					if (deadline) {
						throw new ShellTimeoutError({
							timeoutSeconds: deadline.timeoutSeconds,
							elapsedMs: deadline.elapsedMs,
						});
					}
					throw error;
				}
				if (signal?.aborted) throw new Error("aborted");
				// A signal-killed shell has no exit code. Use the standard shell convention so
				// callers do not mistake the termination for a successful command.
				const signalCode = child.signalCode;
				const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
				if (deadline) {
					const { timeoutSeconds, elapsedMs, shellExitedAfterMs: exitedAfterMs } = deadline;
					throw new ShellTimeoutError({
						timeoutSeconds,
						elapsedMs,
						...(exitedAfterMs === undefined
							? {}
							: {
									shellExit: {
										exitCode: resolvedExitCode,
										afterSeconds: Math.round(exitedAfterMs / 100) / 10,
									},
								}),
					});
				}
				return { exitCode: resolvedExitCode };
			} finally {
				shellProcess.finish();
				stopDeadline?.();
				if (signal) signal.removeEventListener("abort", onAbort);
			}
		},
	});
}
async function isEnterableDirectory(path: string): Promise<boolean> {
	try {
		if (!(await fsStat(path)).isDirectory()) return false;
		await fsAccess(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}
export interface BashSpawnContext {
	command: string;
	cwd: string;
	env: NodeJS.ProcessEnv;
}
export type BashSpawnHook = (context: BashSpawnContext) => BashSpawnContext;
async function resolveSpawnContext(
	command: string,
	cwd: string,
	sessionEnvironment: NodeJS.ProcessEnv,
	spawnHook?: BashSpawnHook,
): Promise<BashSpawnContext> {
	const baseContext: BashSpawnContext = { command, cwd, env: { ...(await getShellEnvAsync()) } };
	applyBashSessionEnvironment(baseContext.env, sessionEnvironment);
	return spawnHook ? spawnHook(baseContext) : baseContext;
}
export interface BashToolOptions {
	operations?: BashOperations;
	/** Trusted host ownership; never supplied by model arguments. */
	taskOwner?: SupervisedCommandOwner;
	/** Expose the execution-time Atomic session snapshot and PI compatibility aliases. Default: true. */
	exposeSessionEnvironment?: boolean;
	readonly commandPrefix?: string | Promise<string | undefined>;
	/**
	 * What the user's interactive shell defines (aliases, functions, PATH), loaded once per session and applied to each
	 * local command; undefined runs commands without it. Never set for commands that run somewhere else.
	 */
	shellStartup?: (signal?: AbortSignal) => Promise<CommandShellSetup | undefined>;
	/** The `shellEnvironmentPolicy` setting, read for each command; undefined keeps every variable. */
	environmentPolicy?: () => ShellEnvironmentPolicy | undefined;
	/** Override shell executable resolution for local bash operations. */
	shellPath?: string;
	/** Dialect for generated internal-URL path literals. Defaults to POSIX; does not select the executable. */
	shellDialect?: "posix" | "powershell";
	/** Last-mile hook for rewriting the command/cwd/env spawn context. */
	spawnHook?: BashSpawnHook;
	/**
	 * Session-scoped directory for overflow logs, resolved per execution so a
	 * session switch (fork, branch, resume) follows the live transcript session.
	 */
	sessionTempDir?: string | (() => string | undefined);
}
export interface ShellToolPresentation {
	prompt: string;
	toolName?: ShellToolName;
	/** Prefix for the temp file that holds truncated output. */
	tempFilePrefix: string;
}
export const BASH_SHELL_PRESENTATION: ShellToolPresentation = {
	prompt: "$",
	tempFilePrefix: `${APP_NAME}-bash`,
};
const BASH_UPDATE_THROTTLE_MS = 100;
/** Told to the model when its commands get what the user's shell startup files define. */
const BASH_SHELL_STARTUP_DESCRIPTION =
	" Commands get the aliases, functions and PATH from the user's shell startup files (unless the user turned that off), as in the user's own terminal; run `command NAME` to skip an alias or function. Aliases that would prompt, such as rm='rm -i', are not loaded.";
function formatBashCall(
	args: { command?: string; timeout?: number | null; action?: string | null; id?: string | null } | undefined,
	prompt: string,
): string {
	if (showsAsWait(args, "command"))
		return theme.fg("toolTitle", theme.bold(`${prompt} wait ${str(args?.id) || "..."}`));
	const command = str(args?.command);
	const timeout = typeof args?.timeout === "number" ? args.timeout : undefined;
	const timeoutSuffix = timeout !== undefined ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	const commandDisplay = command === null ? invalidArgText(theme) : command ? command : theme.fg("toolOutput", "...");
	return theme.fg("toolTitle", theme.bold(`${prompt} ${commandDisplay}`)) + timeoutSuffix;
}
function rebuildBashResultRenderComponent(
	component: Container,
	result: {
		content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
		details?: BashToolDetails;
	},
	options: ToolRenderResultOptions,
	showImages: boolean,
	timerText: string | undefined,
	cwd: string,
): void {
	component.clear();
	let output = getTextOutput(result, showImages).trim();
	const observation = result.details?.observation;
	if (observation?.kind === "yielded") {
		const queued = result.details?.queued;
		const receiptAt = output.lastIndexOf((queued ? QUEUED : STILL_RUNNING)(observation.taskId));
		if (receiptAt >= 0) output = output.slice(0, receiptAt).trimEnd();
		component.addChild(
			new Text(
				`${theme.fg(TASK_MARKS.shell.color, TASK_MARKS.shell.glyph)} ${theme.fg("accent", queued ? "Queued for a command slot" : "Continued in background")}`,
				0,
				0,
			),
		);
		component.addChild(
			new Text(
				theme.fg(
					"dim",
					`${slashCommandHint("/tasks to inspect output or stop")}${options.expanded ? ` · ${observation.taskId}` : ""}`,
				),
				0,
				0,
			),
		);
	}
	const truncation = result.details?.truncation;
	const fullOutputPath = result.details?.fullOutputPath;
	if (!options.isPartial && truncation?.truncated && fullOutputPath && output.endsWith("]")) {
		const footerStart = output.lastIndexOf("\n\n[");
		if (footerStart !== -1 && output.slice(footerStart).includes(fullOutputPath)) {
			output = output.slice(0, footerStart).trimEnd();
		}
	}
	if (output) addShellOutputPreview(component, output, options.expanded);
	if (truncation?.truncated || fullOutputPath) {
		const warnings: string[] = [];
		if (truncation?.truncated) warnings.push(formatTruncationNotice(truncation));
		if (fullOutputPath) warnings.push("Full output:");
		component.addChild(new Text(`\n${theme.fg("warning", `[${warnings.join(". ")}]`)}`, 0, 0));
		// The path gets a line of its own so word wrap never splits it at a space beside its label, and a link so a
		// path wider than the terminal still opens (and copies) whole.
		if (fullOutputPath) {
			component.addChild(new Text(theme.fg("warning", linkPath(fullOutputPath, fullOutputPath, cwd)), 0, 0));
		}
	}
	if (timerText) component.addChild(new Text(`\n${theme.fg("muted", timerText)}`, 0, 0));
}
export function createBashToolDefinition(
	cwd: string,
	options?: BashToolOptions,
	presentation: ShellToolPresentation = BASH_SHELL_PRESENTATION,
): ToolDefinition<typeof bashSchema, BashToolDetails | undefined, ToolTimerState> {
	const defaultOps =
		options?.operations ??
		createLocalBashOperations({ shellPath: options?.shellPath, taskOwner: options?.taskOwner });
	const exposeSessionEnvironment = options?.exposeSessionEnvironment ?? true;
	const spawnHook = options?.spawnHook;
	const sessionTempDirOption = options?.sessionTempDir;
	const resolveSessionTempDir = (): string | undefined =>
		typeof sessionTempDirOption === "function" ? sessionTempDirOption() : sessionTempDirOption;
	const toolName = presentation.toolName ?? "bash";
	const prepareInput = createShellInputPreparer(toolName);
	const definition: ToolDefinition<typeof bashSchema, BashToolDetails | undefined, ToolTimerState> = {
		name: "bash",
		concurrency: (args) => (args.pty === true ? "exclusive" : "shared"),
		detachable: (args) => args.action === "wait" && args.budgetMs == null,
		label: "bash",
		description:
			'Execute a shell command with optional PTY handling and foreground/background observation, or observe a command that continued in the background with only action: "wait", id, and optional budgetMs. Omitted command wait uses owner policy (default 10s). A command runs until it exits or is stopped unless timeout sets a deadline in seconds; observation never stops it. A background command can run indefinitely, such as a dev server; stop it with kill. Background and existing-task waits require a supported task owner; unbound foreground execution waits until completion.' +
			(options?.shellStartup ? BASH_SHELL_STARTUP_DESCRIPTION : ""),
		promptSnippet: bashToolSystemPromptContribution.snippet,
		constrainedSampling: { type: "json_schema", strict: "prefer" },
		promptGuidelines: exposeSessionEnvironment ? [...bashToolSystemPromptContribution.guidelines] : undefined,
		prepareArguments: prepareInput,
		parameters: bashSchema,
		outputSchema: bashOutputSchema,
		maxResultSizeChars: Infinity,
		async execute(_toolCallId, rawCommand: BashToolInput, signal?: AbortSignal, onUpdate?, ctx?: ExtensionContext) {
			const bashCommand = prepareInput(rawCommand);
			if (!isPlainObject(bashCommand))
				throw new Error("Invalid shell command: command is required; id and budgetMs require action wait");
			if (bashCommand.action !== undefined) {
				return waitForSupervisedCommand(
					options?.taskOwner,
					bashCommand.id,
					bashCommand.budgetMs,
					signal,
					{ tempFilePrefix: presentation.tempFilePrefix, tempDir: resolveSessionTempDir() },
					toolName,
				);
			}
			if (
				bashCommand.id !== undefined ||
				bashCommand.budgetMs !== undefined ||
				typeof bashCommand.command !== "string"
			)
				throw new Error("Invalid shell command: command is required; id and budgetMs require action wait");
			const { command } = bashCommand;
			const timeout = normalizeTimeoutSeconds(bashCommand.timeout);
			const wait = validateBashWait(bashCommand.wait, !!options?.operations || !!options?.taskOwner, toolName);
			if (bashCommand.heartbeatMs !== undefined) validateTaskHeartbeatMs(bashCommand.heartbeatMs);
			const sessionEnvironment = snapshotBashSessionEnvironment(ctx, exposeSessionEnvironment);
			const resourceCtx = ctx as InternalResourceContext | undefined;
			const executionCwd = ctx?.cwd || cwd;
			const hasExplicitCwd = typeof bashCommand.cwd === "string";
			const cwdInput = hasExplicitCwd
					? await expandShellInternalUrls(bashCommand.cwd!, executionCwd, resourceCtx)
					: executionCwd,
				requestedCwd = resolvePath(executionCwd, cwdInput);
			const expandedCommand = await expandShellInternalUrls(
				command,
				executionCwd,
				resourceCtx,
				true,
				options?.shellDialect,
			);
			let strippedExpandedContext = hasExplicitCwd
				? undefined
				: await stripLeadingCdCommandAsync(expandedCommand, requestedCwd);
			// Locally, a `cd` that bash would refuse runs as written so the command fails, or continues, as bash decides.
			if (
				strippedExpandedContext &&
				runsCommandsHere(options?.operations) &&
				!(await isEnterableDirectory(strippedExpandedContext.cwd))
			)
				strippedExpandedContext = undefined;
			// Loaded on the first command, then reused: the user's aliases, functions and PATH come first, so the
			// configured prefix can still change them.
			const shellStartup = await options?.shellStartup?.(signal);
			if (signal?.aborted)
				throw new Error(shellStartup?.notice ? `Command aborted\n\n${shellStartup.notice}` : "Command aborted");
			// The command starts in the folder every reader of its cwd sees, then goes back and runs as written, so the
			// user's own `cd` gets its argument from the folder it would in a terminal.
			if (strippedExpandedContext && shellStartup?.definesCd)
				strippedExpandedContext = {
					...strippedExpandedContext,
					command: runFromStartingFolder(requestedCwd, expandedCommand, options?.shellDialect),
				};
			// Read per command: a blueprint build that ran behind the first turn writes its `$ENVRC` after the tool exists.
			const commandPrefix = [shellStartup?.prefix, await options?.commandPrefix]
				.filter((part): part is string => part !== undefined && part !== "")
				.join("\n");
			const resolvedCommand = commandPrefix ? `${commandPrefix}\n${expandedCommand}` : expandedCommand;
			const spawnContext = await resolveSpawnContext(resolvedCommand, requestedCwd, sessionEnvironment, spawnHook);
			const strippedCdContext = strippedExpandedContext
				? await resolveSpawnContext(
						commandPrefix
							? `${commandPrefix}\n${strippedExpandedContext.command}`
							: strippedExpandedContext.command,
						strippedExpandedContext.cwd,
						sessionEnvironment,
						spawnHook,
					)
				: undefined;
			shellStartup?.applyEnvironment(spawnContext.env);
			if (strippedCdContext) shellStartup?.applyEnvironment(strippedCdContext.env);
			const shellNotice = shellStartup?.notice;
			/** The notice, after everything else the result says. */
			const withShellNotice = (text: string) => (shellNotice === undefined ? text : appendStatus(text, shellNotice));
			let expandedEnv: NodeJS.ProcessEnv | undefined;
			if (bashCommand.env) {
				expandedEnv = {};
				for (const [key, value] of Object.entries(bashCommand.env)) {
					if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`Invalid bash env name: ${key}`);
					expandedEnv[key] = await expandShellInternalUrls(value, executionCwd, resourceCtx);
				}
				spawnContext.env = { ...spawnContext.env, ...expandedEnv };
			}
			if (strippedCdContext && expandedEnv) strippedCdContext.env = { ...strippedCdContext.env, ...expandedEnv };
			// The configured policy sees everything the command would get, the model's `env` included; Atomic's session
			// variables come after it, as Codex adds its thread id after its policy.
			const environmentPolicy = options?.environmentPolicy?.();
			spawnContext.env = applyShellEnvironmentPolicy(spawnContext.env, environmentPolicy);
			if (strippedCdContext)
				strippedCdContext.env = applyShellEnvironmentPolicy(strippedCdContext.env, environmentPolicy);
			applyBashSessionEnvironment(spawnContext.env, sessionEnvironment);
			if (strippedCdContext) applyBashSessionEnvironment(strippedCdContext.env, sessionEnvironment);
			const executionContext = strippedCdContext ?? spawnContext;
			const output = new OutputAccumulator({
				tempFilePrefix: presentation.tempFilePrefix,
				tempDir: resolveSessionTempDir(),
				sanitizeTerminalOutput: bashCommand.pty === true,
				normalizeCr: bashCommand.pty === true,
			});
			let acceptingOutput = true;
			let updateTimer: NodeJS.Timeout | undefined;
			let updateDirty = false;
			let lastUpdateAt = 0;
			const emitOutputUpdate = () => {
				if (!onUpdate || !updateDirty) return;
				updateDirty = false;
				lastUpdateAt = performance.now();
				const snapshot = output.snapshot({ persistIfTruncated: true });
				onUpdate({
					content: [{ type: "text", text: snapshot.content || "" }],
					details: {
						truncation: snapshot.truncation.truncated ? snapshot.truncation : undefined,
						fullOutputPath: snapshot.truncation.truncated ? snapshot.fullOutputPath : undefined,
					},
				});
			};
			const clearUpdateTimer = () => {
				if (updateTimer) {
					clearTimeout(updateTimer);
					updateTimer = undefined;
				}
			};
			const scheduleOutputUpdate = () => {
				if (!onUpdate) return;
				updateDirty = true;
				const delay = BASH_UPDATE_THROTTLE_MS - (performance.now() - lastUpdateAt);
				if (delay <= 0) {
					clearUpdateTimer();
					emitOutputUpdate();
					return;
				}
				updateTimer ??= setTimeout(() => {
					updateTimer = undefined;
					emitOutputUpdate();
				}, delay);
			};
			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
			}
			const handleData = (data: Buffer) => {
				if (!acceptingOutput) return;
				output.append(data);
				scheduleOutputUpdate();
			};
			const finishOutput = async () => {
				acceptingOutput = false;
				output.finish();
				clearUpdateTimer();
				emitOutputUpdate();
				output.snapshot({ persistIfTruncated: true });
				try {
					await output.closeTempFile();
				} catch {
					// The spill file could not be flushed. Keep the truncated result; the
					// snapshot below no longer advertises the cleared path.
				}
				return output.snapshot();
			};
			const formatOutput = (
				snapshot: Awaited<ReturnType<typeof finishOutput>>,
				emptyText = "(no output)",
				endedProcesses?: SupervisedCommandResult["endedProcesses"],
			) => {
				const truncation = snapshot.truncation;
				let text = withEndedProcessesNote(snapshot.content || emptyText, endedProcesses, toolName, "this call");
				let details: BashToolDetails | undefined;
				if (truncation.truncated) {
					details = { truncation, fullOutputPath: snapshot.fullOutputPath };
					const startLine = truncation.totalLines - truncation.outputLines + 1;
					const endLine = truncation.totalLines;
					// Persistence can be refused (a temp directory we will not write
					// through, a full or read-only disk), and then there is no path to
					// name. Every other renderer already omits the clause; this one must
					// too, rather than handing the model the string "undefined".
					const fullOutputNote = snapshot.fullOutputPath ? ` Full output: ${snapshot.fullOutputPath}` : "";
					if (truncation.lastLinePartial) {
						const lastLineSize = formatSize(output.getLastLineBytes());
						text += `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}).${fullOutputNote}]`;
					} else if (truncation.truncatedBy === "lines") {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}.${fullOutputNote}]`;
					} else {
						text += `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit).${fullOutputNote}]`;
					}
				}
				return { text, details };
			};
			const startedAt = Date.now();
			const withTiming = (details: BashToolDetails | undefined): BashToolDetails => ({
				...details,
				...(timeout === undefined ? {} : { timeoutSeconds: timeout }),
				...(bashCommand.timeout !== undefined && bashCommand.timeout !== timeout
					? { requestedTimeoutSeconds: bashCommand.timeout }
					: {}),
				wallTimeMs: Date.now() - startedAt,
			});
			const appendStatus = (text: string, status: string) => `${text ? `${text}\n\n` : ""}${status}`;
			try {
				let exitCode: number | null;
				let observation: SupervisedCommandResult["observation"];
				let queued: SupervisedCommandResult["queued"];
				let endedProcesses: SupervisedCommandResult["endedProcesses"];
				try {
					const result = await defaultOps.exec(executionContext.command, executionContext.cwd, {
						onData: handleData,
						signal,
						timeout,
						wait,
						env: executionContext.env,
						pty: bashCommand.pty,
						...(bashCommand.heartbeatMs === undefined ? {} : { heartbeatMs: bashCommand.heartbeatMs }),
						...(commandPrefix ? { description: command } : {}),
						...(commandPrefix && executionContext.command.startsWith(`${commandPrefix}\n`)
							? { commandStart: commandPrefix.length + 1 }
							: {}),
					});
					exitCode = result.exitCode;
					observation = result.observation;
					queued = result.queued;
					endedProcesses = result.endedProcesses;
				} catch (err) {
					const snapshot = await finishOutput();
					const { text } = formatOutput(snapshot, "");
					if (err instanceof Error && err.message === "aborted") {
						throw new Error(withShellNotice(appendStatus(text, "Command aborted")));
					}
					if (err instanceof ShellTimeoutError) {
						throw new Error(withShellNotice(appendStatus(text, err.describe())), { cause: err });
					}
					// Custom BashOperations, the PTY and the PowerShell backends report a timeout as `timeout:<seconds>`.
					if (err instanceof Error && err.message.startsWith("timeout:")) {
						const timeoutSecs = err.message.split(":")[1];
						throw new Error(
							withShellNotice(appendStatus(text, `Command timed out after ${timeoutSecs} seconds`)),
							{ cause: err },
						);
					}
					if (isChildProcessExitStatusUnknownError(err)) {
						throw new Error(withShellNotice(appendStatus(text, err.message)), { cause: err });
					}
					throw err;
				}
				const snapshot = await finishOutput();
				const { text: outputText, details } = formatOutput(snapshot, undefined, endedProcesses);
				if (observation?.kind === "yielded")
					return {
						content: [
							{
								type: "text",
								text: withShellNotice(
									appendStatus(
										outputText,
										queued
											? queuedReceipt(observation.taskId, queued, timeout)
											: stillRunningReceipt(observation.taskId, timeout),
									),
								),
							},
						],
						details: { ...withTiming(details), observation, ...(queued ? { queued } : {}) },
					};
				if (exitCode === null) {
					throw new Error(withShellNotice(appendStatus(outputText, "Command terminated without an exit code")));
				}
				const fullOutput = await output.readFullOutput(STRUCTURED_OUTPUT_MAX_BYTES);
				const structuredContent = {
					output: fullOutput.content,
					truncated: fullOutput.truncated,
					...(fullOutput.truncated && snapshot.fullOutputPath
						? { full_output_path: snapshot.fullOutputPath }
						: {}),
					exit_code: exitCode,
					wall_time_seconds: Math.round((Date.now() - startedAt) / 100) / 10,
				};
				if (exitCode !== 0) {
					// A name the user's interactive shell defines but this command could not run gets one line each.
					const missing = (await shellStartup?.explain(command, snapshot.content, exitCode)) ?? [];
					const status = [`Command exited with code ${exitCode}`, ...missing].join("\n");
					return {
						content: [{ type: "text", text: withShellNotice(appendStatus(outputText, status)) }],
						details: { ...withTiming(details), exitCode },
						isError: true,
						structuredContent,
					};
				}
				return {
					content: [{ type: "text", text: withShellNotice(outputText) }],
					details: withTiming(details),
					structuredContent,
				};
			} finally {
				invalidateNativeSearchCache();
				clearUpdateTimer();
			}
		},
		renderCall(args, _theme, context) {
			startToolTimer(context);
			const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
			text.setText(formatBashCall(args, presentation.prompt));
			return text;
		},
		renderResult(result, options, _theme, context) {
			// A command yielded to the background is still running, so its row reports how long it was observed.
			const finalLabel = result.details?.observation?.kind === "yielded" ? "Observed for" : "Took";
			const timerText = toolTimerText(context, options.isPartial, finalLabel);
			const component = (context.lastComponent as Container | undefined) ?? new Container();
			const waited =
				showsAsWait(context.args, "command") &&
				rebuildShellWaitResult(component, result, options, {
					showImages: context.showImages,
					isError: context.isError,
					taskId: context.args.id,
					timerText,
					cwd: context.cwd,
				});
			if (!waited) {
				rebuildBashResultRenderComponent(component, result, options, context.showImages, timerText, context.cwd);
			}
			component.invalidate();
			return component;
		},
	};
	return withBuiltinToolBlockRenderers(definition, presentation.toolName ?? "bash");
}
export function createBashTool(cwd: string, options?: BashToolOptions): AgentTool<typeof bashSchema> {
	return wrapToolDefinition(createBashToolDefinition(cwd, options));
}
