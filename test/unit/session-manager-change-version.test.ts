/**
 * A session manager counts the changes to its tree under an internal symbol, so a built-in reader that keeps something
 * it read from the session can tell whether the tree changed since: the count grows with every change in memory, saved
 * or not, and never goes back.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";

const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");
const changeVersion = (manager: SessionManager) =>
	((manager as unknown as Record<symbol, () => number>)[sessionChangeVersion] as () => number).call(manager);

const COMPACTION_DETAILS = {
	strategy: "verbatim-lines",
	promptVersion: 7,
	parameters: { query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	form: "compacted",
} as const;

test("the change count grows with every change to the tree and never goes back", async () => {
	const directory = await mkdtemp(join(tmpdir(), "change-version-"));
	try {
		const manager = SessionManager.inMemory(directory);
		let last = changeVersion(manager);
		const grew = (change: string) => {
			const version = changeVersion(manager);
			assert.ok(version > last, `${change} grows the change count: ${last} → ${version}`);
			last = version;
		};
		const first = await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
		grew("an append");
		await manager.appendMessage({ role: "user", content: "second", timestamp: 2 });
		grew("another append");
		await manager.branch(first);
		grew("a move to an earlier entry");
		await manager.resetLeaf();
		grew("a reset");
		await manager.recordBranch(first);
		grew("a recorded move");
		await manager.appendCompaction("summary", null, 100, COMPACTION_DETAILS);
		grew("a compaction");
		const path = join(directory, "other.jsonl");
		const header = { type: "session", version: 4, id: "other", createdAt: "2026-12-06T00:00:00Z", cwd: directory };
		await writeFile(path, `${JSON.stringify(header)}\n`);
		await manager.setSessionFile(path);
		grew("opening another history");
		await manager.appendMessage({ role: "user", content: "after", timestamp: 3 });
		grew("an append to it");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a session deleted from its store still grows the change count with what it keeps in memory", async () => {
	const manager = SessionManager.inMemory("/project");
	const first = await manager.appendMessage({ role: "user", content: "first", timestamp: 1 });
	await manager.getSessionStore().delete(manager.getSessionId());
	await assert.rejects(manager.appendMessage({ role: "user", content: "refused", timestamp: 2 }));
	const lastSeq = manager.getLastSeq();
	const before = changeVersion(manager);
	await manager.appendMessage({ role: "user", content: "in memory", timestamp: 3 });
	assert.equal(manager.getLastSeq(), lastSeq, "nothing more is saved");
	assert.ok(changeVersion(manager) > before, "an entry kept only in memory grows it");
	const appended = changeVersion(manager);
	await manager.branch(first);
	assert.ok(changeVersion(manager) > appended, "so does moving back to an earlier leaf");
});
