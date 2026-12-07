import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { open, realpath } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import process from "node:process";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import crossSpawn from "cross-spawn";
import { removeAtomicCredentials } from "../../../../core/atomic-credential-variables.ts";
import * as processTreeContainment from "../../../../core/process-tree-containment.ts";
import {
	findHelperExecutableAsync,
	type HelperExecutableOptions,
	type HelperLaunch,
	helperLaunchAsync,
	missingHelperOptions,
} from "../../../../utils/helper-command.ts";
import { isSafeExternalProcessGroupId, signalProcessGroup } from "../../../../utils/process-group-signal.js";
import {
	DEFAULT_WINDOWS_CWD_TIMEOUT_MS,
	resolveSafeWindowsKillCwdLexical,
	resolveSafeWindowsWorkingDirectoryAsync,
} from "../../../../utils/windows-cwd.js";
import { collectSecretsForMasking, redactOAuthErrorText, scrubUnknownErrorData } from "../oauth/redact.js";
import { isJsonRpcResponse, type JsonRpcMessage, McpConnectionClosedError } from "../protocol/jsonrpc.js";
import { JsonRpcLineReader } from "./lines.js";
import { type McpTransport, TransportEvents } from "./transport.js";

const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
/** How long a server gets to exit on its own after stdin closes, before it is sent SIGTERM. */
const STDIN_CLOSE_GRACE_MS = 500;
/** After SIGKILL, how long the pipes may stay open, held by a process outside the group, before they are destroyed. */
const PIPE_RELEASE_AFTER_KILL_MS = 1_000;
const USE_PROCESS_GROUPS = process.platform !== "win32";

/** Process groups of running servers, killed if the host exits without closing them. */
const liveProcessGroups = new Set<number>();
let exitHookInstalled = false;

interface PendingWindowsKillCwd {
	readonly done: boolean;
	readonly value: string | undefined;
	readonly pending: Promise<string | undefined> | undefined;
}

function spawnWindowsTaskkill(
	child: ChildProcess,
	pid: number,
	signal: NodeJS.Signals,
	cwd: string | undefined,
	onSettled?: () => void,
): Promise<void> | undefined {
	if (child.exitCode !== null || child.signalCode !== null) {
		onSettled?.();
		return undefined;
	}
	// Windows has no graceful signals, and cross-spawn runs `.cmd` shims through cmd.exe; killing only
	// that would leave the server running. The kill command runs in a verified safe directory outside
	// Atomic's working directory and the project folder, so it never keeps them in use.
	const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
	try {
		const kill = spawn(join(systemRoot, "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
			...(cwd === undefined ? {} : { cwd }),
			env: removeAtomicCredentials(process.env),
			stdio: "ignore",
			windowsHide: true,
		});
		return new Promise((resolve) => {
			let settled = false;
			const finish = (fallback: boolean) => {
				if (settled) return;
				settled = true;
				onSettled?.();
				if (fallback && child.exitCode === null && child.signalCode === null) {
					try {
						child.kill(signal);
					} catch {}
				}
				resolve();
			};
			kill.once("error", () => finish(true));
			kill.once("exit", (code) => finish(code !== 0));
		});
	} catch {
		// Starting taskkill failed synchronously; fall through to killing the direct child handle.
	}
	onSettled?.();
	try {
		child.kill(signal);
	} catch {}
	return undefined;
}

interface WindowsTreeStopState {
	readonly tree: processTreeContainment.ProcessTreeContainment | undefined;
	treeTerminated: boolean;
}

function holdDescendantsStatus(pid: number): processTreeContainment.ProcessDescendantsHold {
	if (processTreeContainment.holdProcessDescendantsResult !== undefined) {
		return processTreeContainment.holdProcessDescendantsResult(pid);
	}
	const held = processTreeContainment.holdProcessDescendants?.(pid);
	return held === undefined ? { kind: "unavailable" } : { kind: "held", held };
}

function hasNativeProcessHold(): boolean {
	return processTreeContainment.hasNativeProcessHold?.() ?? false;
}

function treeRunning(tree: processTreeContainment.ProcessTreeContainment | undefined): boolean {
	try {
		return tree !== undefined && tree.activeProcesses() > 0;
	} catch {
		return false;
	}
}

/**
 * Ends `child` and the processes it started. On Windows with the native module, uses handle-verified
 * `holdProcessDescendantsResult` + the breakaway-allowing Job object (never spawning bare-PID `taskkill`).
 * Only when the native module is unavailable and the child handle is still live does it fall back to
 * `spawnWindowsTaskkill` in a verified safe working directory.
 */
function killProcessTree(
	child: ChildProcess,
	signal: NodeJS.Signals,
	onSettled?: () => void,
	windowsKillCwd?: PendingWindowsKillCwd,
	windowsTree?: WindowsTreeStopState,
): Promise<void> | undefined {
	const pid = child.pid;
	if (pid !== undefined && !isSafeExternalProcessGroupId(pid)) {
		if (process.platform === "win32") onSettled?.();
		return undefined;
	}
	if (process.platform === "win32" && pid !== undefined) {
		const live = child.exitCode === null && child.signalCode === null;
		let hold: processTreeContainment.ProcessDescendantsHold = { kind: "unavailable" };
		let holdEnded = false;
		if (live) {
			hold = holdDescendantsStatus(pid);
			holdEnded = hold.kind === "held" && hold.held.endAll();
		}
		if (windowsTree !== undefined && !windowsTree.treeTerminated && windowsTree.tree !== undefined) {
			windowsTree.treeTerminated = windowsTree.tree.terminate() === true;
		}
		if (windowsTree?.treeTerminated || holdEnded) {
			onSettled?.();
			return undefined;
		}
		if (!live) {
			onSettled?.();
			return undefined;
		}
		if (hold.kind !== "unavailable") {
			// Native module is loaded and reported the root already exited or unopenable: never spawn taskkill.
			onSettled?.();
			if (child.exitCode === null && child.signalCode === null) {
				try {
					child.kill(signal);
				} catch {}
			}
			return undefined;
		}
		if (windowsKillCwd !== undefined && !windowsKillCwd.done && windowsKillCwd.pending !== undefined) {
			return windowsKillCwd.pending.then((safeCwd) => spawnWindowsTaskkill(child, pid, signal, safeCwd, onSettled));
		}
		return spawnWindowsTaskkill(child, pid, signal, windowsKillCwd?.value, onSettled);
	}
	if (USE_PROCESS_GROUPS && pid !== undefined) {
		if (!isSafeExternalProcessGroupId(pid)) return undefined;
		try {
			// Negative pid: the whole group, so wrappers like `npx` or `uvx` do not leave the server behind.
			if (signalProcessGroup(pid, signal) === "signalled") return undefined;
		} catch {
			// The group is gone or was never created; fall back to the direct child.
		}
	}
	try {
		child.kill(signal);
	} catch {}
	return undefined;
}

function installExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	process.once("exit", () => {
		for (const pid of liveProcessGroups) {
			try {
				signalProcessGroup(pid, "SIGTERM");
			} catch {}
		}
	});
}

/**
 * The server's environment: `configured` over `inherited`. Windows reads a variable's name in any letter case, so there a
 * configured variable replaces the inherited one however either is spelled, for the program's lookup and the program.
 */
function serverEnvironment(inherited: NodeJS.ProcessEnv, configured: Record<string, string> = {}): NodeJS.ProcessEnv {
	if (process.platform !== "win32") return { ...inherited, ...configured };
	const replaced = new Set(Object.keys(configured).map((name) => name.toUpperCase()));
	const kept = Object.entries(inherited).filter(([name]) => !replaced.has(name.toUpperCase()));
	return { ...Object.fromEntries(kept), ...configured };
}

/** How much of a script's start its interpreter line may take, as cross-spawn reads it. */
const SHEBANG_BYTES = 150;

/** What Windows starts itself, whose first bytes are no interpreter line. */
const DIRECT_EXTENSIONS = new Set([".com", ".exe"]);

/**
 * Windows: how `command` starts when its program is a script whose first line names an interpreter (`#!/usr/bin/env
 * node`), which cross-spawn starts by that interpreter, but with the interpreter looked up as the program is, never in
 * the project folder, and in a working directory configured outside it first, as for a program given by name. The
 * script is the program `launch` found or names, or, when nothing was found under a name
 * without an extension, a file of that very name in PATH's absolute directories, as cross-spawn also tries. Undefined
 * for a program that is no such script; a missing interpreter fails as a missing program does.
 */
async function interpretedLaunch(
	command: string,
	launch: HelperLaunch,
	cwd: string,
	search: HelperExecutableOptions,
	interpreterSearch: () => Promise<HelperExecutableOptions>,
): Promise<{ readonly launch: HelperLaunch; readonly args: readonly string[] } | undefined> {
	const script =
		launch.missing === undefined
			? resolve(cwd, launch.file)
			: extname(command) === ""
				? await findHelperExecutableAsync(command, { ...search, asIs: true })
				: undefined;
	if (script === undefined || DIRECT_EXTENSIONS.has(extname(script).toLowerCase())) return undefined;
	const interpreter = await readInterpreter(script);
	if (interpreter === undefined) return undefined;
	const [program, ...interpreterArgs] = interpreter;
	return {
		launch: await helperLaunchAsync(program, { ...(await interpreterSearch()), shellScripts: true }),
		args: [...interpreterArgs, script],
	};
}

/**
 * The interpreter and its argument a script's first line names, read as cross-spawn reads it: `#!/usr/bin/env node`
 * names `node`, `#!/bin/sh -e` names `sh` with `-e`. Undefined for a file without one, or one that cannot be read.
 */
async function readInterpreter(script: string): Promise<readonly [string, ...string[]] | undefined> {
	let start: string;
	try {
		const file = await open(script, "r");
		try {
			const buffer = Buffer.alloc(SHEBANG_BYTES);
			const { bytesRead } = await file.read(buffer, 0, SHEBANG_BYTES, 0);
			start = buffer.toString("utf8", 0, bytesRead);
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
	}
	const line = /^#!(.*)/u.exec(start)?.[1];
	if (line === undefined) return undefined;
	const [path = "", argument] = line.replace(/^ /u, "").split(" ");
	const binary = path.split("/").pop() ?? "";
	if (binary === "env") return argument ? [argument] : undefined;
	if (binary === "") return undefined;
	return argument ? [binary, argument] : [binary];
}

/** `work`'s result, or `signal`'s reason as soon as it aborts, whatever `work` still waits for. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise((resolve, reject) => {
		const onAbort = () => reject(signal.reason);
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}

/**
 * Whether `directory` is certainly outside the project folder, with links and other spellings of either resolved: only
 * there may a program be looked up by name. Not when either cannot be read.
 */
async function outsideProject(directory: string, projectCwd: string): Promise<boolean> {
	try {
		const [real, project] = await Promise.all([realpath(directory), realpath(projectCwd)]);
		const fromProject = relative(project, real);
		return fromProject === ".." || fromProject.startsWith(`..${sep}`) || isAbsolute(fromProject);
	} catch {
		return false;
	}
}

export interface StdioTransportOptions {
	/**
	 * The server's program: a path is started as it is; a name only from PATH's absolute directories, never through an
	 * implicit search of the project folder (`projectCwd`) or Atomic's working directory. On Windows a name is also
	 * looked up in a `cwd` outside the project folder, as Windows looks in a program's working directory first, and may
	 * name a script without an extension, started by the interpreter its first line names.
	 */
	command: string;
	args?: readonly string[];
	cwd?: string;
	/** The folder of the session the server serves; default `cwd`. */
	projectCwd?: string;
	env?: Record<string, string>;
	/** What the server inherits, before its own `env`. Default: Atomic's environment without Atomic's credentials. */
	inheritedEnv?: NodeJS.ProcessEnv;
	inheritEnv?: boolean;
	stderr?: "pipe" | "inherit";
	onStderr?: (chunk: string) => void;
	maxMessageBytes?: number;
	maxStderrBytes?: number;
	/** Time to wait for the server to exit after SIGTERM before sending SIGKILL. Default: 2000. */
	closeTimeoutMs?: number;
}

/** Standard non-secret runtime env vars; all other configured `env` entries are scrubbed from stderr and logs. */
const NON_SECRET_STDIO_ENV_VARS = new Set([
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TMPDIR",
	"TEMP",
	"TMP",
	"NODE_ENV",
	"NODE_OPTIONS",
	"DEBUG",
	"LOG_LEVEL",
	"HOST",
	"HOSTNAME",
	"PORT",
	"WORKSPACE",
	"ENV",
	"ENVIRONMENT",
	"STAGE",
	"REGION",
	"MODE",
	"FORMAT",
	"VERBOSE",
	"QUIET",
	"NO_COLOR",
	"FORCE_COLOR",
	"CI",
	"PWD",
	"OLDPWD",
	"EDITOR",
	"VISUAL",
	"PAGER",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"APPDATA",
	"LOCALAPPDATA",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"PROGRAMFILES",
]);

export class StdioTransport extends TransportEvents implements McpTransport {
	readonly options: Readonly<StdioTransportOptions>;
	private child: ChildProcess | undefined;
	private processTree: processTreeContainment.ProcessTreeContainment | undefined;
	private readonly lines: JsonRpcLineReader;
	private started = false;
	private closed = false;
	/** Ends a lookup of the server's program that `close()` cuts short. */
	private readonly lookup = new AbortController();

	private killCwdOptions(): { readonly protectedDirs: readonly (string | undefined)[] } {
		return { protectedDirs: [this.options.projectCwd, this.options.cwd] };
	}

	constructor(options: StdioTransportOptions) {
		super();
		this.options = Object.freeze({ ...options, args: options.args ? [...options.args] : undefined });
		this.lines = new JsonRpcLineReader({
			maxMessageBytes: this.options.maxMessageBytes,
			maxStderrBytes: this.options.maxStderrBytes,
			onStderr: this.options.onStderr,
			onMessage: (message) => this.emitMessage(this.scrubIncomingMessage(message)),
			onError: (error) => {
				const message = redactOAuthErrorText(
					error instanceof Error ? error.message : String(error),
					this.activeSecrets(),
				);
				this.emitError(new Error(message));
			},
		});
	}

	/** Configured secret `env` values that must be scrubbed from stderr, errors, and logs. */
	activeSecrets(): string[] {
		return collectSecretsForMasking({
			env: this.options.env,
			nonSecretEnv: NON_SECRET_STDIO_ENV_VARS,
		});
	}

	private scrubIncomingMessage(message: JsonRpcMessage): JsonRpcMessage {
		if (!isJsonRpcResponse(message) || !("error" in message)) return message;
		const secrets = this.activeSecrets();
		return {
			...message,
			error: {
				...message.error,
				message: redactOAuthErrorText(message.error.message, secrets),
				...(message.error.data === undefined ? {} : { data: scrubUnknownErrorData(message.error.data, secrets) }),
			},
		};
	}

	get pid(): number | undefined {
		return this.child?.pid;
	}

	get stderr(): string {
		return this.lines.stderr;
	}

	async start(): Promise<void> {
		if (this.started) throw new Error("MCP stdio transport already started");
		if (this.closed) throw new McpConnectionClosedError();
		this.started = true;
		const env = serverEnvironment(
			this.options.inheritEnv === false ? {} : (this.options.inheritedEnv ?? removeAtomicCredentials(process.env)),
			this.options.env,
		);
		const projectCwd = this.options.projectCwd ?? this.options.cwd;
		const { cwd } = this.options;
		let launch: HelperLaunch;
		/** What the program's command line starts with before the server's arguments: a script's interpreter's. */
		let leading: readonly string[] = [];
		try {
			// Windows looks in a program's working directory first: one configured outside the project folder.
			const firstFolder = async (): Promise<string | undefined> =>
				process.platform === "win32" &&
				cwd !== undefined &&
				projectCwd !== undefined &&
				cwd !== projectCwd &&
				(await untilAborted(outsideProject(cwd, projectCwd), this.lookup.signal))
					? cwd
					: undefined;
			const searchFrom = (searchFirst: string | undefined): HelperExecutableOptions => ({
				env,
				...(projectCwd === undefined ? {} : { cwd: projectCwd }),
				...(searchFirst === undefined ? {} : { searchFirst }),
				signal: this.lookup.signal,
			});
			// A program given by its path needs no search, unless it is a script whose interpreter is looked up.
			const named = !/[\\/:]/.test(this.options.command);
			const search = searchFrom(named ? await firstFolder() : undefined);
			// cross-spawn runs `.cmd` and `.bat` shims through cmd.exe.
			launch = await helperLaunchAsync(this.options.command, { ...search, shellScripts: true });
			if (process.platform === "win32") {
				const interpreted = await untilAborted(
					interpretedLaunch(this.options.command, launch, cwd ?? process.cwd(), search, async () =>
						named ? search : searchFrom(await firstFolder()),
					),
					this.lookup.signal,
				);
				if (interpreted !== undefined) ({ launch, args: leading } = interpreted);
			}
		} catch (error) {
			if (this.closed) throw new McpConnectionClosedError();
			throw error;
		}
		// Closed while the program was looked up: nothing starts.
		if (this.closed) throw new McpConnectionClosedError();
		const options: SpawnOptions = {
			cwd: this.options.cwd,
			env,
			stdio: ["pipe", "pipe", this.options.stderr === "inherit" ? "inherit" : "pipe"],
			windowsHide: true,
			// Own process group, so closing the transport can terminate the server's children too.
			detached: USE_PROCESS_GROUPS,
		};
		// A program found nowhere fails as a missing one does; cross-spawn would look in the working directory.
		const child =
			launch.missing === undefined
				? crossSpawn(launch.file, [...leading, ...(this.options.args ?? [])], options)
				: spawn(launch.file, this.options.args ?? [], { ...options, ...missingHelperOptions(launch) });
		this.child = child;
		const pid = child.pid;
		if (process.platform === "win32" && pid !== undefined) {
			this.processTree = processTreeContainment.containProcessTreeAllowingBreakaway?.(pid);
		}
		if (USE_PROCESS_GROUPS && isSafeExternalProcessGroupId(pid)) {
			installExitHook();
			liveProcessGroups.add(pid);
			// Not on "exit": children of the server can outlive it while still holding its pipes.
			child.once("close", () => liveProcessGroups.delete(pid));
		}
		child.stdout?.on("data", (chunk: Buffer) => this.lines.readStdout(chunk));
		child.stdout?.on("error", (error) => this.emitError(error));
		child.stdin?.on("error", (error) => {
			if (!this.closed) this.emitError(error);
		});
		child.stderr?.on("data", (chunk: Buffer) => this.lines.readStderr(chunk));
		child.stderr?.on("error", (error) => this.emitError(error));
		child.on("close", () => {
			this.child = undefined;
			this.lines.end();
			this.emitClose();
		});

		await new Promise<void>((resolve, reject) => {
			const onSpawn = () => {
				child.off("error", onError);
				resolve();
			};
			const onError = (error: Error) => {
				child.off("spawn", onSpawn);
				this.processTree?.close();
				this.processTree = undefined;
				reject(error);
			};
			child.once("spawn", onSpawn);
			child.once("error", onError);
		});
		child.on("error", (error) => {
			if (!this.closed) this.emitError(error);
		});
	}

	async send(message: JsonRpcMessage): Promise<void> {
		const stdin = this.child?.stdin;
		if (!this.started || this.closed || !stdin?.writable) throw new McpConnectionClosedError();
		const payload = `${JSON.stringify(message)}\n`;
		await new Promise<void>((resolve, reject) => {
			stdin.write(payload, (error) => (error ? reject(error) : resolve()));
		});
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.lookup.abort();
		const child = this.child;
		const tree = this.processTree;
		this.processTree = undefined;
		const closeTimeoutMs = this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
		if (!child) {
			tree?.release();
			tree?.close();
			this.emitClose();
			return;
		}
		// With process groups, a server that already exited can leave children holding its pipes; the
		// group cleanup below still has to run for them. On Windows, a server that already exited before
		// close() keeps any detached helpers it left behind, so release the Job without terminating them.
		if (process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) {
			child.stdin?.end();
			tree?.release();
			tree?.close();
			return;
		}
		// Shutdown per the spec: close stdin and let the server exit, then SIGTERM, then SIGKILL.
		/** The kill commands this close started that are still running, waited for once the server has closed. */
		const kills = new Set<Promise<void>>();
		const closeAbort = new AbortController();
		const windowsTreeState: WindowsTreeStopState = { tree, treeTerminated: false };
		let forcedKill = false;
		let treeReleased = false;
		const releaseTree = () => {
			if (treeReleased || tree === undefined) return;
			treeReleased = true;
			tree.release();
		};
		const windowsKillCwd: {
			done: boolean;
			value: string | undefined;
			pending: Promise<string | undefined> | undefined;
		} = {
			done: true,
			value: undefined,
			pending: undefined,
		};
		const startWindowsKillCwd = () => {
			if (process.platform !== "win32") return;
			// When native containment or handle-held descendant termination is available, taskkill will never spawn.
			if (tree !== undefined || hasNativeProcessHold()) return;
			const systemRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
			const taskkillPath = join(systemRoot, "System32", "taskkill.exe");
			const budgetMs = Math.min(DEFAULT_WINDOWS_CWD_TIMEOUT_MS, Math.max(20, closeTimeoutMs));
			const options = { ...this.killCwdOptions(), commandPath: taskkillPath, preferCommandDir: true };
			// When no folder is confirmed within the budget (a slow share, a busy disk), the kill command runs in a local
			// folder chosen from the paths alone rather than in Atomic's own working folder. The paths alone cannot show a
			// junction, so that folder is only as safe as its path looks.
			const unconfirmed = () => resolveSafeWindowsKillCwdLexical(options);
			windowsKillCwd.done = false;
			windowsKillCwd.pending = resolveSafeWindowsWorkingDirectoryAsync({
				...options,
				timeoutMs: budgetMs,
				// The close waits for the kill only `closeTimeoutMs`.
				hardDeadline: true,
				signal: closeAbort.signal,
			})
				.then((confirmed) => confirmed ?? unconfirmed(), unconfirmed)
				.then((safeCwd) => {
					windowsKillCwd.done = true;
					windowsKillCwd.value = safeCwd;
					return safeCwd;
				});
		};
		const kill = (signal: NodeJS.Signals) => {
			let settled = false;
			let pending: Promise<void> | undefined;
			pending = killProcessTree(
				child,
				signal,
				() => {
					settled = true;
					if (pending !== undefined) kills.delete(pending);
				},
				windowsKillCwd,
				windowsTreeState,
			);
			if (pending !== undefined && !settled) kills.add(pending);
		};
		try {
			await new Promise<void>((resolve) => {
				const timers: LongTimeout[] = [];
				let childClosed = false;
				child.once("close", () => {
					childClosed = true;
					closeAbort.abort();
					for (const timer of timers) timer.clear();
					if (process.platform !== "win32") {
						// Children of the server in its process group that ignored stdin closing would otherwise outlive it;
						// detached daemons live in their own group and survive.
						kill("SIGTERM");
					} else if (forcedKill) {
						// Forced close: finish terminating any remaining Job members (including orphaned grandchildren).
						if (tree === undefined || treeRunning(tree)) kill("SIGTERM");
					} else {
						// Cooperative close on Windows: release the Job without terminating its members so detached
						// helpers deliberately left running by the server survive.
						releaseTree();
					}
					const needsTreeDrain = forcedKill && tree !== undefined && treeRunning(tree);
					if (kills.size === 0 && !needsTreeDrain) {
						resolve();
						return;
					}
					// Wait for any running fallback kill helpers and remaining Job members, bounded by closeTimeoutMs.
					const waits: Promise<void>[] = [...kills];
					if (needsTreeDrain) waits.push(processTreeContainment.processTreeEnded(tree, closeTimeoutMs));
					const bound = setLongTimeout(resolve, closeTimeoutMs);
					void Promise.all(waits).then(() => {
						bound.clear();
						resolve();
					});
				});
				const grace = Math.min(STDIN_CLOSE_GRACE_MS, closeTimeoutMs);
				timers.push(
					setLongTimeout(() => {
						forcedKill = true;
						kill("SIGTERM");
					}, grace),
				);
				timers.push(
					setLongTimeout(() => {
						forcedKill = true;
						kill("SIGKILL");
					}, grace + closeTimeoutMs),
				);
				// A process that left the server's group can keep the pipes open after the kill; stop waiting for it.
				timers.push(
					setLongTimeout(
						() => {
							child.stdin?.destroy();
							child.stdout?.destroy();
							child.stderr?.destroy();
						},
						grace + closeTimeoutMs + PIPE_RELEASE_AFTER_KILL_MS,
					),
				);
				child.stdin?.end();
				if (!childClosed) startWindowsKillCwd();
			});
		} finally {
			if (!forcedKill) releaseTree();
			tree?.close();
		}
	}
}
