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
 * Start loading the startup files for the session's shell tools in the background, as its model turn starts, so its
 * first command waits only for what is left of the load. Called on every turn; only the first one starts anything.
 */
export function preloadShellStartupFiles(session: AgentSession): void {
	const tools = new Set(session.agent.state.tools.map((tool) => tool.name));
	const shellPath = session.settingsManager.getShellPath();
	for (const tool of ["bash", "powershell"] as const)
		if (tools.has(tool)) startupFilesOf(session).preload(tool, shellPath);
}

/** Stop a load still running and delete the session's copies. Later commands get one note saying so. */
export async function disposeShellStartupFiles(session: AgentSession): Promise<void> {
	await sessionStartupFiles.get(session)?.dispose();
}
