/**
 * Gives shell commands what the user's interactive shell defines: aliases, functions, shell options and PATH.
 *
 * Atomic runs each command in a new non-interactive shell (`bash -c`, `powershell -NoProfile -Command`), which reads
 * none of the user's startup files. Once per session, on the first command, the user's own shell reads them
 * (`bash -i -l`, `zsh -i -l`, or PowerShell's profiles) and records what they define. Each later command reads a
 * replay of that record, which takes a few milliseconds, and gets the recorded PATH merged into its environment.
 *
 * Sessions in one process that start reading the same startup files together, such as the subagents a parent starts at
 * once, share one read: see {@link SHARED_CAPTURE_WINDOW_MS}. Each still writes, checks and deletes its own replay.
 *
 * A load that fails (a startup file that hangs past the time limit, exits, or defines something the command's shell
 * cannot read back) never fails a command: commands run as they would without it, and the first one after the failure
 * carries one notice. The record and its replay are owner-only files in the session's private temp directory, deleted
 * when the session closes; nothing a startup file prints or defines is logged or added to the session.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { type FileHandle, mkdir, open, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, win32 } from "node:path";
import { setImmediate } from "node:timers";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import { createChildProcessEnvironment, waitForChildProcess } from "../../utils/child-process.ts";
import {
	getPowerShellConfigAsync,
	getShellConfigAsync,
	type ShellProcess,
	spawnShellProcess,
} from "../../utils/shell.ts";
import { bashPath } from "../resume/blueprint/envrc.ts";
import { pathExists } from "../tools/path-utils.ts";
import {
	ensureSessionTempDirAsync,
	resolveSessionTempDirPath,
	SESSION_TEMP_DIR_MODE,
	SESSION_TEMP_FILE_MODE,
} from "../tools/session-temp-dir.ts";
import {
	bashCaptureScript,
	parsePosixCapture,
	parsePowerShellCapture,
	posixQuote,
	powerShellCaptureScript,
	powerShellQuote,
	type ShellAlias,
	type ShellDefinitions,
	type ShellFamily,
	zshCaptureScript,
} from "./definitions.ts";
import { aliasForDisplay, explainMissingCommands } from "./hint.ts";
import {
	bashReadFile,
	bashUntraced,
	deferredBashFunctions,
	isPromptingAlias,
	mergePathList,
	renderBashReplay,
	renderDeferredBashFunctions,
	renderPowerShellReplay,
	renderZshEnvironmentFile,
	renderZshReplay,
	replayDefinesCd,
} from "./replay.ts";

/** How long the user's shell gets to read its startup files, and a replay to be checked. */
export const SHELL_STARTUP_TIMEOUT_MS = 10_000;

/** The page that explains what is loaded and how to fix a startup file that fails. */
const TROUBLESHOOTING_URL = "https://docs.bastani.ai/shell-aliases#troubleshooting";

/** The shell that runs a command. */
export type CommandShell = "bash" | "zsh" | "powershell";

/** Which shell reads the startup files, and which runs the commands. */
export interface ShellStartupTarget {
	/** The shell whose startup files are read. */
	readonly family: ShellFamily;
	/** That shell's executable. */
	readonly source: string;
	/** The shell that runs commands. */
	readonly runner: CommandShell;
	/** Its executable. */
	readonly runnerPath: string;
}

/** What one command gets. */
export interface CommandShellSetup {
	/** Runs before the command, on a line of its own. */
	readonly prefix?: string;
	/** Merge the recorded search paths into the command's environment. */
	applyEnvironment(env: NodeJS.ProcessEnv): void;
	/** Shown once per session, with the first command after a failed load. */
	readonly notice?: string;
	/** Lines for a failed command's result about missing names the interactive shell defines. */
	explain(command: string, output: string, exitCode: number): Promise<string[]>;
	/** The startup files define `cd` as an alias or a function, so a command's leading `cd` runs as the user's. */
	readonly definesCd?: boolean;
}

/** Loaded replay files for one target. */
export interface LoadedShellStartup {
	readonly target: ShellStartupTarget;
	readonly definitions: ShellDefinitions;
	/** The file the command's shell reads: for zsh, the `.zshenv` in the directory `ZDOTDIR` names. */
	readonly replayFile: string;
	/** Every file written, for deletion. */
	readonly files: readonly string[];
	/** Aliases left out because they would make a command wait for an answer, such as `rm='rm -i'`. */
	readonly skippedAliases: readonly ShellAlias[];
}

/** Why a load failed, in words for the notice. Never carries anything a startup file printed. */
export class ShellStartupError extends Error {}

function executableName(path: string): string {
	return (process.platform === "win32" ? win32.basename(path) : basename(path)).toLowerCase().replace(/\.exe$/, "");
}

/**
 * The startup files that apply to commands the `bash` or `powershell` tool runs. bash commands read the startup files
 * of the user's login shell (`$SHELL`) when it is bash or zsh, and the running bash's own otherwise. A shell started
 * through the legacy WSL launcher, or one that is neither bash nor zsh, gets none: then the result says why.
 */
async function resolveShellStartupTarget(
	tool: "bash" | "powershell",
	shellPath?: string,
): Promise<ShellStartupTarget | { readonly skipped: string }> {
	if (tool === "powershell") {
		const { shell } = await getPowerShellConfigAsync();
		return { family: "powershell", source: shell, runner: "powershell", runnerPath: shell };
	}
	const config = await getShellConfigAsync(shellPath);
	if (config.commandTransport === "stdin")
		return { skipped: "they run through the legacy WSL launcher, whose shell Atomic can't load startup files for" };
	const runner = executableName(config.shell);
	if (runner !== "bash" && runner !== "zsh")
		return { skipped: `they run in ${runner}, and Atomic loads startup files only for bash and zsh` };
	const login = process.env.SHELL;
	if (process.platform !== "win32" && runner === "bash" && login !== undefined && isAbsolute(login)) {
		const loginName = executableName(login);
		if ((loginName === "zsh" || loginName === "bash") && (await pathExists(login)))
			return { family: loginName, source: login, runner, runnerPath: config.shell };
	}
	return { family: runner, source: config.shell, runner, runnerPath: config.shell };
}

interface RunResult {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
	/** Stopped at the load's deadline, or not started because it had passed. */
	readonly timedOut: boolean;
	/** Stopped, or not started, because the session closed. */
	readonly aborted: boolean;
}

/** Output kept from one run, per stream: enough for the markers a check prints, never what a startup file floods. */
const MAX_KEPT_OUTPUT_BYTES = 64 * 1024;

interface RunOptions {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	/** When the whole load must be done, as `Date.now()` time: every run of one load shares it. */
	readonly deadline: number;
	readonly signal?: AbortSignal;
}

/** Run a shell with its output collected in memory, stopping its whole tree at the deadline or on abort. */
async function runShell(shell: string, args: readonly string[], options: RunOptions): Promise<RunResult> {
	const notRun = { stdout: "", stderr: "", exitCode: null };
	if (options.signal?.aborted) return { ...notRun, timedOut: false, aborted: true };
	const remainingMs = options.deadline - Date.now();
	if (remainingMs <= 0) return { ...notRun, timedOut: true, aborted: false };
	const startAbort = new AbortController();
	const waitAbort = new AbortController();
	let timedOut = false;
	let process_: ShellProcess | undefined;
	const expire = () => {
		timedOut = true;
		startAbort.abort();
		waitAbort.abort();
		process_?.stop();
	};
	const onAbort = () => {
		startAbort.abort(options.signal?.reason);
		waitAbort.abort();
		process_?.stop();
	};
	// Armed before starting the shell so a queued native start cancels at the shared deadline rather than running late.
	const timer = setLongTimeout(expire, remainingMs).unref();
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		// The session may have closed before the listener existed: an abort before it never fires it.
		if (options.signal?.aborted) {
			onAbort();
			return { ...notRun, timedOut: false, aborted: true };
		}
		try {
			process_ = await spawnShellProcess(shell, args, {
				cwd: options.cwd,
				env: createChildProcessEnvironment(undefined, options.env),
				stdin: "ignore",
				signal: startAbort.signal,
			});
		} catch {
			// Cancelled while the shell started: distinguish closing the session from running out of startup time.
			if (options.signal?.aborted) return { ...notRun, timedOut: false, aborted: true };
			if (timedOut) return { ...notRun, timedOut: true, aborted: false };
			throw new ShellStartupError(`${executableName(shell)} couldn't be started`);
		}
		const { child } = process_;
		// A failed start reports its error asynchronously: keep it observed when returning before waiting on the child.
		if (options.signal?.aborted || timedOut) {
			child.on("error", () => {});
			return {
				...notRun,
				timedOut: !options.signal?.aborted && timedOut,
				aborted: options.signal?.aborted === true,
			};
		}
		const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
		const keptBytes = { stdout: 0, stderr: 0 };
		const keep = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
			const room = MAX_KEPT_OUTPUT_BYTES - keptBytes[stream];
			if (room <= 0) return;
			const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
			kept[stream].push(part);
			keptBytes[stream] += part.length;
		};
		child.stdout?.on("data", keep("stdout"));
		child.stderr?.on("data", keep("stderr"));
		let exitCode: number | null = null;
		try {
			exitCode = await waitForChildProcess(child, { signal: waitAbort.signal });
		} catch {
			// Stopped at the deadline or on abort: the result says which.
		}
		return {
			stdout: Buffer.concat(kept.stdout).toString("utf8"),
			stderr: Buffer.concat(kept.stderr).toString("utf8"),
			exitCode,
			timedOut,
			aborted: options.signal?.aborted === true,
		};
	} finally {
		timer.clear();
		options.signal?.removeEventListener("abort", onAbort);
		// What the startup files started for an interactive session is not needed once they have been read.
		process_?.stop();
		process_?.finish();
	}
}

/** A new owner-only file in `dir`, created empty so a shell's `>` keeps its mode. */
async function createPrivateFile(dir: string, name: string): Promise<string> {
	const path = join(dir, `${name}-${randomBytes(8).toString("hex")}`);
	const handle = await open(path, "wx", SESSION_TEMP_FILE_MODE);
	await handle.close();
	return path;
}

async function writePrivateFile(dir: string, name: string, content: string): Promise<string> {
	const path = join(dir, `${name}-${randomBytes(8).toString("hex")}`);
	const handle = await open(path, "wx", SESSION_TEMP_FILE_MODE);
	try {
		await handle.writeFile(content, "utf8");
	} finally {
		await handle.close();
	}
	return path;
}

/** The line a command runs first to load the replay at `file`. bash reads it untraced (see {@link bashUntraced}). */
export function replayPrefix(runner: CommandShell, file: string): string {
	if (runner === "powershell")
		return `try { . ([ScriptBlock]::Create([System.IO.File]::ReadAllText(${powerShellQuote(file)}))) } catch { }`;
	if (runner === "bash") return bashUntraced(`{ ${bashReadFile(bashPath(file))}; } 2>/dev/null`);
	return `. ${posixQuote(file)} 2>/dev/null`;
}

const BEGIN_MARK = "__atomic_replay_begin__";
const END_MARK = "__atomic_replay_end__";

type ReplayCheck = "clean" | "failed" | "timed-out" | "aborted";

/** Whether loading `file` as a command does, in the shell that will load it, prints nothing and leaves it running. */
async function replaysCleanly(
	runner: CommandShell,
	runnerPath: string,
	file: string,
	options: RunOptions & { noStartupFiles?: boolean },
): Promise<ReplayCheck> {
	let args: string[];
	if (runner === "powershell") {
		// Windows PowerShell writes the progress of loading a module ("Preparing modules for first use.") to stderr, as
		// CLIXML, when its output is redirected; commands turn progress off the same way.
		const script = `$ProgressPreference = 'SilentlyContinue'; Write-Output '${BEGIN_MARK}'; . { ${replayPrefix("powershell", file).replace(" catch { }", " catch { Write-Output $_ }")} } *>&1; Write-Output '${END_MARK}'`;
		args = [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		];
	} else {
		const load =
			runner === "bash" ? bashUntraced(`{ ${bashReadFile(bashPath(file))}; } 2>&1`) : `. ${posixQuote(file)} 2>&1`;
		const script = `\\builtin printf '%s\\n' ${BEGIN_MARK}\n${load}\n\\builtin printf '%s\\n' ${END_MARK}`;
		args = options.noStartupFiles ? ["-f", "-c", script] : ["-c", script];
	}
	const result = await runShell(runnerPath, args, options);
	if (result.aborted) return "aborted";
	if (result.timedOut) return "timed-out";
	const stdout = result.stdout.replaceAll("\r\n", "\n");
	const begin = stdout.indexOf(`${BEGIN_MARK}\n`);
	const end = stdout.indexOf(END_MARK, begin);
	if (begin < 0 || end < 0) return "failed";
	if (stdout.slice(begin + BEGIN_MARK.length + 1, end).trim() !== "") return "failed";
	return runner !== "powershell" || result.stderr.trim() === "" ? "clean" : "failed";
}

/**
 * Start the shell as the user's terminal does. zsh as a login shell reads every startup file. A Linux terminal starts
 * bash as an interactive non-login shell (`~/.bashrc`); macOS terminals and Git Bash start a login shell, whose files
 * usually read `~/.bashrc` in turn.
 */
function interactiveShellFlags(family: "bash" | "zsh"): string[] {
	return family === "bash" && process.platform !== "darwin" && process.platform !== "win32" ? ["-i"] : ["-i", "-l"];
}

/** The reason for a load that ran out of time: its one deadline covers the shell and every check. */
function timeoutError(target: ShellStartupTarget): ShellStartupError {
	return new ShellStartupError(
		`${executableName(target.source)} took longer than ${SHELL_STARTUP_TIMEOUT_MS / 1000} seconds to start`,
	);
}

async function captureDefinitions(
	target: ShellStartupTarget,
	dir: string,
	options: RunOptions,
	files: string[],
): Promise<ShellDefinitions> {
	const record = await createPrivateFile(dir, `shell-startup-${target.family}.record`);
	files.push(record);
	let args: string[];
	if (target.family === "powershell") {
		const script = powerShellCaptureScript(record);
		args = [
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		];
	} else {
		const script =
			target.family === "bash"
				? bashCaptureScript(bashPath(record), { windows: process.platform === "win32" })
				: zshCaptureScript(record);
		args = [...interactiveShellFlags(target.family), "-c", script];
	}
	const name = executableName(target.source);
	const result = await runShell(target.source, args, options);
	if (result.aborted) throw new ShellStartupError("the session closed");
	if (result.timedOut) throw timeoutError(target);
	let text: string;
	try {
		text = await readFile(record, "utf8");
	} finally {
		await rm(record, { force: true });
	}
	if (text === "") throw new ShellStartupError(`${name} exited while starting`);
	try {
		return target.family === "powershell"
			? parsePowerShellCapture(text)
			: // The shell started with what every child process gets (such as AI_AGENT), not only what the session passes.
				parsePosixCapture(target.family, text, createChildProcessEnvironment(undefined, options.env));
	} catch {
		throw new ShellStartupError(`Atomic couldn't read what ${name} recorded`);
	}
}

/** Runs a callback in the async context of this module's load, outside every session. */
const outsideAnySession = AsyncLocalStorage.snapshot();

/**
 * How long after one session starts reading the startup files another session may use what it records, instead of
 * starting the user's shell again. With a large setup (oh-my-bash, nvm and bash-completion), 200 subagents that each
 * read the files at once waited about 2 seconds each for their shells to share the CPU; sharing one read, all were
 * ready in about half a second. The window bounds how old a shared read can be: a change to a file the startup files
 * source reaches sessions that start after it, and a change to a startup file itself reaches the next session at once.
 */
export const SHARED_CAPTURE_WINDOW_MS = 30_000;

/** One session's read of the startup files, which other sessions may use. */
interface SharedCapture {
	readonly startedAt: number;
	readonly result: Promise<SharedCaptureResult>;
	/** Forgets the read once {@link SHARED_CAPTURE_WINDOW_MS} passes; cleared when the read is forgotten sooner. */
	window?: LongTimeout;
}

/** Forget `capture`, the read of `key`, and stop its window's timer: nothing of a forgotten read stays armed. */
function forgetCapture(key: string, capture: SharedCapture): void {
	capture.window?.clear();
	if (sharedCaptures.get(key) === capture) sharedCaptures.delete(key);
}

/**
 * What a read gives the sessions that wait on it: its definitions; word that the definitions depend on the session's
 * ID, so each session reads the files with its own; or that it failed or its session closed, so each reads them itself.
 */
type SharedCaptureResult =
	| { readonly kind: "shared"; readonly definitions: ShellDefinitions }
	| { readonly kind: "per-session" }
	| { readonly kind: "failed" };

/** The newest read of each kind, until its window passes. */
const sharedCaptures = new Map<string, SharedCapture>();

/** Variables that name one session: a read another session may use gets {@link SHARED_READ_SESSION_ID} in them. */
const SESSION_VARIABLES = new Set([
	"ATOMIC_SESSION_ID",
	"PI_SESSION_ID",
	"ATOMIC_SESSION_FILE",
	"PI_SESSION_FILE",
	"ATOMIC_INTERCOM_SESSION_ID",
]);

/**
 * What the session variables hold while the shell reads the startup files for sessions that may share the read: the
 * same for every session of this process, so the read depends on no session of its own.
 */
const SHARED_READ_SESSION_ID = randomUUID();

function withSharedSessionId(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const shared = { ...env };
	for (const name of Object.keys(shared))
		if (SESSION_VARIABLES.has(name.toUpperCase()) && shared[name] !== undefined)
			shared[name] = SHARED_READ_SESSION_ID;
	return shared;
}

/** The largest startup file the key reads; a session with a larger one reads the files itself. */
const MAX_KEYED_FILE_BYTES = 1024 * 1024;

/** Where the shell reads its system-wide startup files: `/etc`, or on Windows the `etc` of Git Bash's installation. */
function systemStartupDirs(source: string): string[] {
	if (process.platform !== "win32") return ["/etc"];
	const bin = win32.dirname(source);
	return [win32.join(win32.dirname(bin), "etc"), win32.join(win32.dirname(win32.dirname(bin)), "etc")];
}

/**
 * The startup files the key covers: those the shell reads itself, user and system-wide, whether or not it reads them
 * in this mode, so an edit to one always reaches the next session. A relative HOME or ZDOTDIR names a folder below the
 * directory the shell starts in, as the shell reads it.
 */
function keyedStartupFiles(family: "bash" | "zsh", source: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
	const home = resolvePath(cwd, env.HOME ?? homedir());
	const system = systemStartupDirs(source);
	if (family === "bash")
		return [
			...system.flatMap((dir) => ["profile", "bash.bashrc", "bashrc"].map((name) => join(dir, name))),
			...[".bash_profile", ".bash_login", ".profile", ".bashrc", ".bash_aliases"].map((name) => join(home, name)),
		];
	const zdotdir = env.ZDOTDIR ? resolvePath(cwd, env.ZDOTDIR) : home;
	return [
		...system.flatMap((dir) =>
			["zshenv", "zprofile", "zshrc", "zlogin"].flatMap((name) => [join(dir, name), join(dir, "zsh", name)]),
		),
		join(home, ".zshenv"),
		...[".zshenv", ".zprofile", ".zshrc", ".zlogin"].map((name) => join(zdotdir, name)),
	];
}

/**
 * A startup file as the key reads it: its contents, `missing` or `denied`, or undefined when it is not a regular file of
 * at most {@link MAX_KEYED_FILE_BYTES}. Opened without blocking, so a pipe in its place can't hold the load.
 */
async function keyedFileContents(file: string): Promise<Buffer | "missing" | "denied" | undefined> {
	let handle: FileHandle;
	try {
		handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return "missing";
		return code === "EACCES" || code === "EPERM" ? "denied" : undefined;
	}
	try {
		const stats = await handle.stat();
		if (!stats.isFile() || stats.size > MAX_KEYED_FILE_BYTES) return undefined;
		const contents = Buffer.alloc(stats.size);
		let length = 0;
		while (length < contents.length) {
			const { bytesRead } = await handle.read(contents, length, contents.length - length, length);
			if (bytesRead === 0) break;
			length += bytesRead;
		}
		return contents.subarray(0, length);
	} catch {
		return undefined;
	} finally {
		await handle.close();
	}
}

/**
 * What two reads must share for one to stand in for the other: the shells, the directory the shell starts in, the
 * environment the shared read runs with (the session variables set or unset, holding the shared ID when set), and the
 * contents of the startup files. Undefined when a startup file can't be read for the key: then the session reads the
 * files itself.
 */
async function captureKey(
	target: ShellStartupTarget,
	family: "bash" | "zsh",
	run: RunOptions,
): Promise<string | undefined> {
	const hash = createHash("sha256");
	const add = (value: string | Buffer) => hash.update(value).update("\0");
	for (const part of [target.family, target.source, target.runner, target.runnerPath, run.cwd]) add(part);
	const env = withSharedSessionId(run.env);
	const entries = Object.entries(env)
		.filter((entry): entry is [string, string] => entry[1] !== undefined)
		.map(([name, value]) => [process.platform === "win32" ? name.toUpperCase() : name, value] as const)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [name, value] of entries) {
		add(name);
		add(value);
	}
	for (const file of keyedStartupFiles(family, target.source, run.cwd, run.env)) {
		const contents = await keyedFileContents(file);
		if (contents === undefined) return undefined;
		add(file);
		add(typeof contents === "string" ? `\u0001${contents}` : contents);
	}
	return hash.digest("hex");
}

/** `work`'s result, unless the load's session closes or its deadline passes first. */
async function withinLoad<T>(work: Promise<T>, target: ShellStartupTarget, run: RunOptions): Promise<T> {
	if (run.signal?.aborted) throw new ShellStartupError("the session closed");
	const { promise: stopped, resolve: stop } = Promise.withResolvers<"closed" | "timeout">();
	const timer = setLongTimeout(() => stop("timeout"), run.deadline - Date.now()).unref();
	const onAbort = () => stop("closed");
	run.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const settled = await Promise.race([work.then((value) => ({ value })), stopped]);
		if (settled === "closed") throw new ShellStartupError("the session closed");
		if (settled === "timeout") throw timeoutError(target);
		return settled.value;
	} finally {
		timer.clear();
		run.signal?.removeEventListener("abort", onAbort);
	}
}

/** The same load with a full time limit from now, for a read of its own after it waited on another session's. */
function afresh(run: RunOptions): RunOptions {
	return { ...run, deadline: Date.now() + SHELL_STARTUP_TIMEOUT_MS };
}

/**
 * The definitions of `target`'s startup files: those another session read under the same key within
 * {@link SHARED_CAPTURE_WINDOW_MS}, or this session's own read, which it offers to the sessions that start after it.
 *
 * A read others may use runs with {@link SHARED_READ_SESSION_ID} in the session variables, and writes its record in
 * this process's own private folder rather than a session's. When what it records
 * contains that value, the definitions depend on the session's ID: this session and the ones after it read the files
 * with their own. A read that fails or stops because its session closed is never shared: a session waiting on it reads
 * the files itself. A session that reads them after waiting gets the full time limit of a load of its own, which the
 * rest of its load keeps. PowerShell profiles, and startup files the key can't read, are read by each session.
 */
async function sharedCapture(
	target: ShellStartupTarget,
	dir: string,
	run: RunOptions,
	files: string[],
): Promise<{ readonly definitions: ShellDefinitions; readonly run: RunOptions }> {
	const family = target.family;
	if (family === "powershell") return { definitions: await captureDefinitions(target, dir, run, files), run };
	const key = await withinLoad(captureKey(target, family, run), target, run);
	if (key === undefined) return { definitions: await captureDefinitions(target, dir, run, files), run };
	const shared = sharedCaptures.get(key);
	let ownRun = run;
	if (shared !== undefined && Date.now() - shared.startedAt < SHARED_CAPTURE_WINDOW_MS) {
		const result = await withinLoad(shared.result, target, run);
		if (result.kind === "shared") return { definitions: result.definitions, run };
		ownRun = afresh(run);
		if (result.kind === "per-session")
			return { definitions: await captureDefinitions(target, dir, ownRun, files), run: ownRun };
	}
	const { promise, resolve } = Promise.withResolvers<SharedCaptureResult>();
	const own: SharedCapture = { startedAt: Date.now(), result: promise };
	// The read this one replaces, if any (its window passed by the clock, or another session's started while this one
	// waited), is forgotten now rather than when its timer fires.
	const replaced = sharedCaptures.get(key);
	if (replaced !== undefined) forgetCapture(key, replaced);
	sharedCaptures.set(key, own);
	// Armed inside this session's async context, the timer would keep the session reachable for the whole window.
	own.window = outsideAnySession(() =>
		setLongTimeout(() => forgetCapture(key, own), SHARED_CAPTURE_WINDOW_MS).unref(),
	);
	let settled = false;
	try {
		const definitions = await captureDefinitions(
			target,
			await ensureSessionTempDirAsync(resolveSessionTempDirPath(`pid-${process.pid}`)),
			{ ...ownRun, env: withSharedSessionId(ownRun.env) },
			files,
		);
		if (!JSON.stringify(definitions).includes(SHARED_READ_SESSION_ID)) {
			settled = true;
			resolve({ kind: "shared", definitions });
			return { definitions, run: ownRun };
		}
		settled = true;
		resolve({ kind: "per-session" });
		const perSessionRun = afresh(ownRun);
		return { definitions: await captureDefinitions(target, dir, perSessionRun, files), run: perSessionRun };
	} finally {
		if (!settled) {
			resolve({ kind: "failed" });
			forgetCapture(key, own);
		}
	}
}

/** Sessions' replay work waiting for its turn. */
const replayWork: (() => void)[] = [];
let replayWorkScheduled = false;

function runReplayWork(): void {
	replayWork.shift()?.();
	if (replayWork.length > 0) setImmediate(runReplayWork);
	else replayWorkScheduled = false;
}

/**
 * `work`'s result, worked out in a turn of the event loop of its own, after every earlier session's. Many sessions that
 * start together finish reading their startup files together; working out every replay at once held the main thread
 * for over a second at 200 sessions, and now other work runs between them.
 */
function inOwnTurn<T>(work: () => T): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	replayWork.push(() => {
		try {
			resolve(work());
		} catch (error) {
			reject(error);
		}
	});
	if (!replayWorkScheduled) {
		replayWorkScheduled = true;
		// Armed inside a session's async context, the queue would keep that session reachable.
		outsideAnySession(() => setImmediate(runReplayWork));
	}
	return promise;
}

/**
 * Read the startup files of `target` once and write the replay a command reads. Throws {@link ShellStartupError}
 * when the shell does not finish in time, records nothing, or a replay does not load cleanly in the command's shell.
 */
export async function loadShellStartup(
	target: ShellStartupTarget,
	options: {
		dir: string;
		cwd: string;
		env: NodeJS.ProcessEnv;
		signal?: AbortSignal;
		/** Use, and offer, a read of the same startup files that another session started recently. */
		share?: boolean;
	},
): Promise<LoadedShellStartup> {
	const dir = await ensureSessionTempDirAsync(options.dir);
	const files: string[] = [];
	const load: RunOptions = {
		cwd: options.cwd,
		env: options.env,
		deadline: Date.now() + SHELL_STARTUP_TIMEOUT_MS,
		...(options.signal === undefined ? {} : { signal: options.signal }),
	};
	try {
		const { definitions, run } =
			options.share === true
				? await sharedCapture(target, dir, load, files)
				: { definitions: await captureDefinitions(target, dir, load, files), run: load };
		for (const isolate of [false, true]) {
			const written: string[] = [];
			let replayFile: string;
			let check: ReplayCheck;
			if (target.family === "powershell") {
				replayFile = await writePrivateFile(
					dir,
					"shell-startup.ps1",
					renderPowerShellReplay(definitions, { isolate }),
				);
				written.push(replayFile);
				check = await replaysCleanly("powershell", target.runnerPath, replayFile, run);
			} else if (target.family === "zsh") {
				const zshFile = await writePrivateFile(dir, "shell-startup.zsh", renderZshReplay(definitions, { isolate }));
				written.push(zshFile);
				check = await replaysCleanly("zsh", target.source, zshFile, { ...run, noStartupFiles: true });
				if (target.runner === "zsh") {
					const zdotdir = join(dir, `shell-startup-zdotdir-${randomBytes(8).toString("hex")}`);
					await mkdir(zdotdir, { mode: SESSION_TEMP_DIR_MODE });
					written.push(zdotdir);
					replayFile = join(zdotdir, ".zshenv");
					const handle = await open(replayFile, "wx", SESSION_TEMP_FILE_MODE);
					try {
						await handle.writeFile(renderZshEnvironmentFile(zshFile, options.env.ZDOTDIR), "utf8");
					} finally {
						await handle.close();
					}
				} else {
					replayFile = await writePrivateFile(
						dir,
						"shell-startup.sh",
						renderBashReplay(definitions, {
							isolate,
							zsh: { shell: target.source, replayFile: zshFile },
						}),
					);
					written.push(replayFile);
					if (check === "clean") check = await replaysCleanly("bash", target.runnerPath, replayFile, run);
				}
			} else {
				const deferredText = await inOwnTurn(() =>
					target.family === "bash" && deferredBashFunctions(definitions).length > 0
						? renderDeferredBashFunctions(definitions, { isolate })
						: undefined,
				);
				const deferred =
					deferredText === undefined
						? undefined
						: await writePrivateFile(dir, "shell-startup-functions.sh", deferredText);
				if (deferred !== undefined) written.push(deferred);
				replayFile = await writePrivateFile(
					dir,
					"shell-startup.sh",
					await inOwnTurn(() =>
						renderBashReplay(definitions, {
							isolate,
							...(deferred === undefined ? {} : { deferredFunctionsFile: deferred }),
						}),
					),
				);
				written.push(replayFile);
				check = await replaysCleanly(target.runner, target.runnerPath, replayFile, run);
				if (check === "clean" && deferred !== undefined)
					check = await replaysCleanly(target.runner, target.runnerPath, deferred, run);
			}
			files.push(...written);
			if (check === "clean")
				return {
					target,
					definitions,
					replayFile,
					files,
					skippedAliases: definitions.aliases.filter((alias) => isPromptingAlias(alias.value)),
				};
			await Promise.all(written.map((file) => rm(file, { force: true, recursive: true })));
			if (check === "aborted" || options.signal?.aborted) throw new ShellStartupError("the session closed");
			if (check === "timed-out" || Date.now() >= run.deadline) throw timeoutError(target);
		}
		throw new ShellStartupError(
			`${executableName(target.runnerPath)} couldn't load what ${executableName(target.source)} defines`,
		);
	} catch (error) {
		await Promise.all(files.map((file) => rm(file, { force: true, recursive: true })));
		if (error instanceof ShellStartupError) throw error;
		throw new ShellStartupError("Atomic couldn't save its private copy");
	}
}

/** The key `env` uses for `name`: Windows names ignore case. */
function environmentKey(env: NodeJS.ProcessEnv, name: string): string {
	if (process.platform !== "win32") return name;
	return Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase()) ?? name;
}

function setEnvironmentList(env: NodeJS.ProcessEnv, name: string, captured: string | undefined): void {
	if (captured === undefined) return;
	const windows = process.platform === "win32";
	const key = environmentKey(env, name);
	const merged = mergePathList(captured, env[key], windows ? ";" : ":", windows);
	if (merged !== undefined) env[key] = merged;
}

/**
 * Variables a command never takes from the startup files: Atomic's own, the search paths merged above, and those that
 * describe one interactive shell (its directory, nesting level, prompt, history, terminal size).
 */
const KEPT_VARIABLES = new Set(
	[
		"PATH",
		"PSModulePath",
		"PWD",
		"OLDPWD",
		"SHLVL",
		"_",
		"PS1",
		"PS2",
		"PS3",
		"PS4",
		"PROMPT",
		"RPROMPT",
		"PROMPT_COMMAND",
		"HISTFILE",
		"HISTSIZE",
		"HISTFILESIZE",
		"HISTCONTROL",
		"HISTIGNORE",
		"HISTTIMEFORMAT",
		"SAVEHIST",
		"COLUMNS",
		"LINES",
		"TERM",
		"ZDOTDIR",
		"BASH_ENV",
		"ENV",
		// bash takes its `set -o` and `shopt` state from these before the replay runs; the replay chooses options.
		"SHELLOPTS",
		"BASHOPTS",
		"BASH_XTRACEFD",
	].map((name) => name.toLowerCase()),
);

/**
 * Credential names that model providers' built-in lookup reads (`OPENAI_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `HF_TOKEN`,
 * AWS keys and identity token files), matched by name. A command never takes a variable with such a name from the
 * startup files. A custom provider that reads its key from another variable name is not recognized here.
 */
const PROVIDER_CREDENTIAL =
	/(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN|_IDENTITY_TOKEN_FILE|_AUTHORIZATION_TOKEN)$|^(?:HF_TOKEN|COPILOT_GITHUB_TOKEN|GOOGLE_APPLICATION_CREDENTIALS|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_BEARER_TOKEN_BEDROCK)$/i;

/** Whether a command takes `name` as the startup files left it. */
function takesStartupVariable(name: string): boolean {
	const lower = name.toLowerCase();
	return (
		!KEPT_VARIABLES.has(lower) &&
		!lower.startsWith("atomic_") &&
		!lower.startsWith("pi_") &&
		!PROVIDER_CREDENTIAL.test(name)
	);
}

function applyStartupVariables(env: NodeJS.ProcessEnv, definitions: ShellDefinitions): void {
	for (const variable of definitions.environment)
		if (takesStartupVariable(variable.name)) env[environmentKey(env, variable.name)] = variable.value;
	for (const name of definitions.removedEnvironment)
		if (takesStartupVariable(name)) delete env[environmentKey(env, name)];
}

/** How a note names what was read: "bash startup files", "zsh startup files" or "PowerShell profile". */
/** One load per pair of shells: the one whose startup files are read, and the one that runs commands. */
function targetKey(target: ShellStartupTarget): string {
	return [target.family, target.source, target.runner, target.runnerPath].join("\0");
}

function startupFilesLabel(target: ShellStartupTarget): string {
	return target.family === "powershell" ? "PowerShell profile" : `${target.family} startup files`;
}

/** What the first command after a load that worked says about it: skipped aliases, and profiles PowerShell refused. */
function loadNotes(loaded: LoadedShellStartup): string[] {
	const notes: string[] = [];
	if (loaded.skippedAliases.length > 0)
		notes.push(
			`Note: Atomic skipped these aliases from your ${startupFilesLabel(loaded.target)} because they would prompt and commands can't answer: ${loaded.skippedAliases.map(aliasForDisplay).join(", ")}.`,
		);
	if (loaded.definitions.blockedProfiles !== undefined)
		notes.push(
			`Note: PowerShell's execution policy refused to run your PowerShell profile, as it does in your terminal, so commands run without it. To allow your own scripts, run \`Set-ExecutionPolicy -Scope CurrentUser RemoteSigned\` in PowerShell, then start a new session. See ${TROUBLESHOOTING_URL}.`,
		);
	return notes;
}

type Entry =
	| { readonly state: "loading"; readonly done: Promise<void> }
	| { readonly state: "ready"; readonly loaded: LoadedShellStartup; noticePending: boolean }
	| { readonly state: "failed"; readonly reason: string; noticePending: boolean };

export interface ShellStartupFilesOptions {
	/** The `loadShellStartupFiles` setting, read when each command starts. */
	readonly enabled: () => boolean;
	/** The session's private temp directory. */
	readonly tempDir: () => string;
	/** The working directory the user's shell starts in. */
	readonly cwd: () => string;
	/** The environment a command would get, for the user's shell to start from. */
	readonly env: () => Promise<NodeJS.ProcessEnv>;
	/** Whether the session has closed, before its close reaches {@link ShellStartupFiles.dispose}. */
	readonly closed?: () => boolean;
}

/** One session's loads, one per shell, each started by the first command that needs it. */
export class ShellStartupFiles {
	private readonly entries = new Map<string, Entry>();
	private readonly loading = new Set<AbortController>();
	private disposed = false;
	/** The tools whose commands already said why they ran without the startup files though loading was on. */
	private readonly skipNoted = new Set<"bash" | "powershell">();
	private readonly options: ShellStartupFilesOptions;

	constructor(options: ShellStartupFilesOptions) {
		this.options = options;
	}

	/**
	 * What a command run by the `bash` or `powershell` tool (or `!` and `!!`) gets: undefined when the setting is off or
	 * `signal` aborts while the load runs. A command that runs without the startup files while loading is on gets a note
	 * saying why, once per session for each shell.
	 */
	async prepare(
		tool: "bash" | "powershell",
		shellPath: string | undefined,
		signal?: AbortSignal,
	): Promise<CommandShellSetup | undefined> {
		if (!this.options.enabled()) return undefined;
		if (this.isClosed()) return this.skipped(tool, "this session has closed");
		let found: Awaited<ReturnType<typeof resolveShellStartupTarget>>;
		try {
			found = await resolveShellStartupTarget(tool, shellPath);
		} catch {
			return this.skipped(tool, "Atomic couldn't find the shell that runs commands");
		}
		if ("skipped" in found) return this.skipped(tool, found.skipped);
		const target = found;
		// The session may have closed while the shell was looked up.
		if (this.isClosed()) return this.skipped(tool, "this session has closed");
		const key = targetKey(target);
		let entry: Entry | undefined = this.startLoad(key, target);
		if (entry.state === "loading") {
			const { done } = entry;
			if (signal !== undefined) {
				if (signal.aborted) return undefined;
				let onAbort: (() => void) | undefined;
				const aborted = new Promise<void>((resolve) => {
					onAbort = () => resolve();
					signal.addEventListener("abort", onAbort, { once: true });
				});
				await Promise.race([done, aborted]);
				if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
				if (signal.aborted) return undefined;
			} else await done;
			entry = this.entries.get(key);
		}
		if (this.isClosed()) return this.skipped(tool, "this session has closed");
		if (entry === undefined || entry.state === "loading") return this.skipped(tool, "the load didn't finish");
		if (entry.state === "failed") {
			if (!entry.noticePending) return undefined;
			entry.noticePending = false;
			const label = startupFilesLabel(target);
			return {
				notice: `Note: commands run without the aliases, functions and PATH from your ${label} because ${entry.reason}. To fix this, see ${TROUBLESHOOTING_URL}.`,
				applyEnvironment: () => {},
				explain: async () => [],
			};
		}
		const { loaded } = entry;
		let notice: string | undefined;
		if (entry.noticePending) {
			entry.noticePending = false;
			notice = loadNotes(loaded).join("\n");
		}
		return {
			...(notice === undefined ? {} : { notice }),
			...(loaded.target.runner === "zsh" ? {} : { prefix: replayPrefix(loaded.target.runner, loaded.replayFile) }),
			applyEnvironment: (env) => {
				applyStartupVariables(env, loaded.definitions);
				if (loaded.target.runner === "zsh") env.ZDOTDIR = dirname(loaded.replayFile);
				setEnvironmentList(env, "PATH", loaded.definitions.path);
				if (loaded.target.family === "powershell")
					setEnvironmentList(env, "PSModulePath", loaded.definitions.modulePath);
			},
			explain: (command, output, exitCode) =>
				explainMissingCommands(loaded.definitions, command, output, exitCode, loaded.target.runner),
			...(replayDefinesCd(loaded.definitions, loaded.target.runner) ? { definesCd: true } : {}),
		};
	}

	/**
	 * Start loading the startup files for `tool`'s shell in the background, as its first command would, without waiting
	 * and without using up a note: a session calls it as its model turn starts, so that command waits only for what is
	 * left. Nothing happens when the setting is off, the session has closed, or no shell is found; the command's own
	 * `prepare` then says why, as before.
	 */
	preload(tool: "bash" | "powershell", shellPath: string | undefined): void {
		if (!this.options.enabled() || this.isClosed()) return;
		void resolveShellStartupTarget(tool, shellPath).then(
			(found) => {
				if (!("skipped" in found) && this.options.enabled() && !this.isClosed())
					this.startLoad(targetKey(found), found);
			},
			() => {},
		);
	}

	/** The load of `target`'s startup files, started if none has been. */
	private startLoad(key: string, target: ShellStartupTarget): Entry {
		const existing = this.entries.get(key);
		if (existing !== undefined) return existing;
		const controller = new AbortController();
		this.loading.add(controller);
		const done = (async () => {
			try {
				const loaded = await loadShellStartup(target, {
					dir: this.options.tempDir(),
					cwd: this.options.cwd(),
					env: await this.options.env(),
					signal: controller.signal,
					share: true,
				});
				if (this.disposed)
					await Promise.all(loaded.files.map((file) => rm(file, { force: true, recursive: true })));
				else this.entries.set(key, { state: "ready", loaded, noticePending: loadNotes(loaded).length > 0 });
			} catch (error) {
				const reason = error instanceof ShellStartupError ? error.message : "the load failed";
				this.entries.set(key, { state: "failed", reason, noticePending: true });
			} finally {
				this.loading.delete(controller);
			}
		})();
		const entry: Entry = { state: "loading", done };
		this.entries.set(key, entry);
		return entry;
	}

	private isClosed(): boolean {
		return this.disposed || this.options.closed?.() === true;
	}

	/**
	 * The one note, per shell, for a command that runs without the startup files though loading is on; later ones get
	 * none.
	 */
	private skipped(tool: "bash" | "powershell", reason: string): CommandShellSetup | undefined {
		if (this.skipNoted.has(tool)) return undefined;
		this.skipNoted.add(tool);
		const label = tool === "powershell" ? "PowerShell profile" : "shell's startup files";
		return {
			notice: `Note: commands run without the aliases, functions and PATH from your ${label} because ${reason}. To fix this, see ${TROUBLESHOOTING_URL}.`,
			applyEnvironment: () => {},
			explain: async () => [],
		};
	}

	/** Stop a load still running and delete every file a load wrote. Later commands get one note saying so. */
	async dispose(): Promise<void> {
		this.disposed = true;
		for (const controller of this.loading) controller.abort();
		const pending: Promise<void>[] = [];
		for (const entry of this.entries.values()) {
			if (entry.state === "loading") pending.push(entry.done);
		}
		await Promise.all(pending);
		const files: string[] = [];
		for (const entry of this.entries.values()) if (entry.state === "ready") files.push(...entry.loaded.files);
		this.entries.clear();
		await Promise.all(files.map((file) => rm(file, { force: true, recursive: true })));
	}
}
