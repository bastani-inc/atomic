/**
 * Another Atomic process that runs one shell command, then ends (#7111). Usage:
 * `<node --import resolve-ts> another-atomic-command.ts <root>`. Like every Atomic process, when it starts its first
 * command it removes the output files that ended processes left in its temporary directory. It stays a second after the
 * command, so that removal, which runs in the background, has finished when it exits.
 */
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";

const [root] = process.argv.slice(2) as [string];
const { session } = await createAgentSession({
	cwd: root,
	agentDir: root,
	sessionManager: SessionManager.inMemory(root),
	settingsManager: SettingsManager.inMemory({ loadShellStartupFiles: false }),
	resourceLoader: createTestResourceLoader(),
	tools: ["bash"],
});
const bash = session.agent.state.tools.find((tool) => tool.name === "bash");
if (!bash) throw new Error("bash is not registered");
await bash.execute("other", { command: "true" });
await new Promise((resolve) => setTimeout(resolve, 1_000));
await session.closeSessionTasks();
session.dispose();
process.exit(0);
