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
	if (session._disposed) return Promise.resolve(undefined);
	return startupFilesOf(session).prepare(tool, session.settingsManager.getShellPath(), signal);
}

/** Stop a load still running and delete the session's copies. Later commands get nothing. */
export async function disposeShellStartupFiles(session: AgentSession): Promise<void> {
	await sessionStartupFiles.get(session)?.dispose();
}
