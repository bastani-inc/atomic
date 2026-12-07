/**
 * A host that starts a background shell command in a saved session, then waits to be killed (#7111). Usage:
 * `<node --import resolve-ts> interrupted-command-host.ts <root> <sessionDir>`. Prints one JSON line
 * `{ file, taskId }` once the command runs in the background and Atomic has recorded its first lines, then stays alive
 * until killed.
 */
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import type { TaskId } from "../../src/core/tasks/contracts.ts";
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

// Atomic writes a background command's output to its output file in the same step that records it, so once its record
// holds the command's first lines, so does the file, unless writing it failed (the reopened session's notice then
// shows no output, which the test catches on Linux and macOS). The record is read rather than the temporary directory,
// which need not be where the file is: for a process running as SYSTEM, Windows keeps it in its own temporary
// directory, not in TEMP.
const host = session.getAgentTaskHost();
const task = host.resolveTask(taskId as TaskId);
if (!task.ok) throw new Error(`the command's task is not known: ${task.error.code}`);
// A shell can take seconds to start on a loaded machine; this bounds only how long a launch that never prints fails.
const deadline = Date.now() + 60_000;
for (;;) {
	const page = await host.ownerBinding.supervisor.readTaskOutput(task.value, { start: "0", maximumBytes: 4096 });
	const text = page.ok ? Buffer.concat(page.value.chunks.map((chunk) => Buffer.from(chunk.bytes))).toString() : "";
	if (text.includes("second line")) break;
	if (Date.now() > deadline) throw new Error(`the command never wrote its first lines: ${JSON.stringify(text)}`);
	await new Promise((resolve) => setTimeout(resolve, 25));
}
setInterval(() => {}, 60_000);
process.stdout.write(`${JSON.stringify({ file: manager.getSessionFile(), taskId })}\n`);
