import { AsyncLocalStorage } from "node:async_hooks";
import { getShellEnvAsync } from "../utils/shell.ts";
import type { AgentSessionInternalSurface as AgentSession } from "./agent-session-methods.ts";
import { type CommandShellSetup, ShellStartupFiles } from "./shell-startup/shell-startup-files.ts";
import { applyBashSessionEnvironment, snapshotBashSessionEnvironment } from "./tools/bash-session-environment.ts";
import { resolveSessionTempDirPath } from "./tools/session-temp-dir.ts";

const sessionStartupFiles = new WeakMap<AgentSession, ShellStartupFiles>();

function startupFilesOf(session: AgentSession): ShellStartupFiles {
	let files = sessionStartupFiles.get(session);
	if (files === undefined) {
		files = new ShellStartupFiles({
			enabled: () => session.settingsManager.getLoadShellStartupFiles(),
			tempDir: () => resolveSessionTempDirPath(session.sessionManager.getSessionId()),
			cwd: () => session.sessionManager.getCwd(),
			closed: () => session._disposed,
			// The variables a command gets, ATOMIC_SESSION_ID included, so a startup file can tell it runs for Atomic.
			env: async () => {
				const env = { ...(await getShellEnvAsync()) };
				applyBashSessionEnvironment(env, snapshotBashSessionEnvironment(session, true));
				return env;
			},
		});
		sessionStartupFiles.set(session, files);
	}
	return files;
}

/** What a command the session runs locally gets from the user's startup files; see {@link ShellStartupFiles}. */
export function shellStartupFor(
	session: AgentSession,
	tool: "bash" | "powershell",
	signal?: AbortSignal,
): Promise<CommandShellSetup | undefined> {
	return startupFilesOf(session).prepare(tool, session.settingsManager.getShellPath(), signal);
}

/**
 * How long a model turn runs before the session starts loading the startup files. A model that answers within it
 * (a cached reply, a test's fake model) starts no shell; one that takes longer, as real models do, has the load
 * running while it answers.
 */
export const SHELL_STARTUP_PRELOAD_DELAY_MS = 250;

/** A session's pending early load, until it starts, its turn ends or the session closes. */
const preloadTimers = new WeakMap<AgentSession, ReturnType<typeof setTimeout>>();

/** Runs a callback in the async context of this module's load: a timer armed in a turn's context would keep it alive. */
const outsideAnySession = AsyncLocalStorage.snapshot();

/**
 * As a model turn starts: once it has run for {@link SHELL_STARTUP_PRELOAD_DELAY_MS}, start loading the startup files
 * for the session's bash tool in the background, so its first command waits only for what is left. The turn's end
 * and the session's close cancel it ({@link cancelShellStartupPreload}); a later turn tries again. The timer holds the
 * session weakly and never keeps the process alive. Never throws.
 *
 * PowerShell's profiles load with the session's first PowerShell command instead, the `powershell` tool's or a `!`
 * command's on native Windows: on Windows, starting PowerShell can hold the thread that starts it for a second when an
 * antivirus checks the new process, which would stop the answer that long.
 */
export function preloadShellStartupFiles(session: AgentSession): void {
	if (preloadTimers.has(session)) return;
	const held = new WeakRef(session);
	const timer = outsideAnySession(() =>
		setTimeout(() => {
			const live = held.deref();
			if (live === undefined) return;
			preloadTimers.delete(live);
			try {
				if (live._disposed || !live.isStreaming) return;
				if (live.agent.state.tools.some((tool) => tool.name === "bash"))
					startupFilesOf(live).preload("bash", live.settingsManager.getShellPath());
			} catch {
				// Loading early only saves time; the first command loads the files as it always could.
			}
		}, SHELL_STARTUP_PRELOAD_DELAY_MS),
	);
	timer.unref?.();
	preloadTimers.set(session, timer);
}

/** Drop the session's pending early load, if its timer hasn't fired: its turn ended, or it is closing. */
export function cancelShellStartupPreload(session: AgentSession): void {
	const timer = preloadTimers.get(session);
	if (timer === undefined) return;
	clearTimeout(timer);
	preloadTimers.delete(session);
}

/** Stop a load still running and delete the session's copies. Later commands get one note saying so. */
export async function disposeShellStartupFiles(session: AgentSession): Promise<void> {
	cancelShellStartupPreload(session);
	await sessionStartupFiles.get(session)?.dispose();
}
