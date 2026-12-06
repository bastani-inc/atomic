/**
 * A host that starts a background shell command in a saved session, then waits to be killed (#7111). Usage:
 * `<node --import resolve-ts> interrupted-command-host.ts <root> <sessionDir>`. Prints one JSON line
 * `{ file, taskId }` once the command runs in the background and its first lines are in its output file, then stays
 * alive until killed.
 */
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { BashToolDetails } from "../../src/core/tools/bash.ts";
import { createTestResourceLoader } from "../utilities.ts";

const [root, sessionDir] = process.argv.slice(2) as [string, string];
const manager = await SessionManager.create(root, sessionDir);
await manager.appendMessage({ role: "user", content: "start the dev server", timestamp: Date.now() });
const { session } = await createAgentSession({
	cwd: root,
	agentDir: root,
	sessionManager: manager,
	settingsManager: SettingsManager.inMemory(),
	resourceLoader: createTestResourceLoader(),
	tools: ["bash", "powershell"],
});
const shell = process.platform === "win32" ? "powershell" : "bash";
const command =
	shell === "powershell"
		? "Write-Output 'first line'; Write-Output 'second line'; Start-Sleep -Seconds 600"
		: "printf 'first line\\nsecond line\\n'; sleep 600";
const tool = session.agent.state.tools.find((item) => item.name === shell);
if (!tool) throw new Error(`${shell} is not registered`);
const result = await tool.execute("launch", { command, wait: { kind: "background" } });
const taskId = (result.details as BashToolDetails).observation?.taskId;
if (!taskId) throw new Error("the command did not go on in the background");

// The command's output file holds its first lines before the host says it is ready. A loaded runner can take seconds
// to start the shell, so the wait has a time budget well inside the test's own, not a short count of tries.
const prefix = `atomic-command-${process.pid}-${taskId}.`;
const readyBy = Date.now() + 60_000;
for (;;) {
	const names = (await readdir(tmpdir())).filter((name) => name.startsWith(prefix));
	const sizes = await Promise.all(names.map(async (name) => (await stat(join(tmpdir(), name))).size));
	if (sizes.some((size) => size >= "second line".length)) break;
	if (Date.now() > readyBy) throw new Error("the command's output file never held its first lines");
	await new Promise((resolve) => setTimeout(resolve, 25));
}
setInterval(() => {}, 60_000);
process.stdout.write(`${JSON.stringify({ file: manager.getSessionFile(), taskId })}\n`);
