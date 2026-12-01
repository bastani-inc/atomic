// Moves a session's history out of memory, which first looks up the boot time for the released-history directory.
// `release` waits for the move at the top level, as a script does; `close` closes the store while the move still waits
// for the lookup, then ends as a failed `atomic -p` run does: output, then exit code 1.
import { existsSync } from "node:fs";
import process from "node:process";

const [mode, agentDir, lookupStarted] = process.argv.slice(2);
if (!agentDir || !lookupStarted) throw new Error("usage: <release|close> <agent dir> <lookup marker>");
// The boot lookup on macOS starts `sysctl`, as Windows starts PowerShell: the test puts its own on PATH.
Object.defineProperty(process, "platform", { value: "darwin" });
const { releasedHistoryFiles } = await import(
	"../../packages/coding-agent/src/core/storage/session/released-history-files.js"
);
const { MemorySessionStore } = await import(
	"../../packages/coding-agent/src/core/storage/session/memory-session-store.js"
);
const store = new MemorySessionStore(undefined, releasedHistoryFiles(agentDir));
const header = { id: "child", version: 4 as const, createdAt: "2026-11-30T00:00:00.000Z", cwd: agentDir };
await store.create(header, []);
await store.append(
	"child",
	[
		{
			type: "custom",
			id: "e1",
			parentId: null,
			timestamp: "2026-11-30T00:00:00.000Z",
			customType: "note",
			data: { text: "finished" },
		},
	],
	{ expectSeq: 0 },
);
if (mode === "release") {
	await store.releaseSession("child");
	process.stdout.write(`released ${store.historyBytes().onDisk > 0 ? "to disk" : "in memory"}\n`);
	await store.close();
} else if (mode === "close") {
	void store.releaseSession("child");
	while (!existsSync(lookupStarted)) await new Promise((resolve) => setTimeout(resolve, 10));
	await store.close();
	process.stdout.write("closed\n");
	process.exitCode = 1;
} else {
	throw new Error(`unknown mode ${mode}`);
}
