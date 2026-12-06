/**
 * Another Atomic process that runs one shell command, then ends (#7111). Usage:
 * `<node --import resolve-ts> another-atomic-command.ts <root> <expiredOutputFile>`. Like every Atomic process, when it
 * starts its first command it removes, in the background, the output files that ended processes left in its temporary
 * directory long enough ago. It ends once that removal has taken `expiredOutputFile`, an old output file of a process
 * that no longer runs, and fails if that doesn't happen within 30 seconds.
 */
import { existsSync } from "node:fs";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";

const [root, expiredOutputFile] = process.argv.slice(2) as [string, string];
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
const deadline = Date.now() + 30_000;
while (existsSync(expiredOutputFile)) {
	if (Date.now() > deadline) throw new Error("the cleanup at the first command never removed the expired output file");
	await new Promise((resolve) => setTimeout(resolve, 25));
}
await session.closeSessionTasks();
await session.dispose();
process.exit(0);
