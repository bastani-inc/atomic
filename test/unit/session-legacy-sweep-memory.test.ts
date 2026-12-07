import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** A 0.10.31 session file: a header, a user message, a worktree snapshot, a reply, and a second snapshot. */
function legacySessionFile(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-legacy-sweep-memory-"));
	tempDirs.push(dir);
	const file = join(dir, "session.jsonl");
	const records = [
		{ type: "session", version: 4, id: "legacy-memory", createdAt: "2026-11-01T00:00:00Z", cwd: dir },
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-11-01T00:00:01Z",
			message: { role: "user", content: "hi", timestamp: 1 },
		},
		{
			type: "worktree_snapshot",
			id: "w1",
			parentId: "m1",
			timestamp: "2026-11-01T00:00:02Z",
			root: dir,
			snapshotId: "s-1",
		},
		{
			type: "message",
			id: "m2",
			parentId: "w1",
			timestamp: "2026-11-01T00:00:03Z",
			message: { role: "assistant", content: [], timestamp: 2 },
		},
		{
			type: "worktree_snapshot",
			id: "w2",
			parentId: "m2",
			timestamp: "2026-11-01T00:00:04Z",
			root: dir,
			snapshotId: "s-2",
		},
	];
	writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	return file;
}

describe("sweeping a session's 0.10 snapshot entries", () => {
	test("replaces each one in the open session with a tombstone at the same place, and keeps everything else", async () => {
		const file = legacySessionFile();
		const session = await SessionManager.open(file);
		const result = await session.sweepLegacySnapshots();
		assert.equal(result?.tombstonedEntries, 2);

		const entries = session.getEntries();
		assert.deepEqual(
			entries.map((entry) => [entry.id, entry.type, (entry as { customType?: string }).customType]),
			[
				["m1", "message", undefined],
				["w1", "custom", LEGACY_SNAPSHOT_TOMBSTONE_TYPE],
				["m2", "message", undefined],
				["w2", "custom", LEGACY_SNAPSHOT_TOMBSTONE_TYPE],
			],
		);
		assert.equal(
			(session.getEntry("w1") as { customType?: string } | undefined)?.customType,
			LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
		);
		assert.equal(
			(session.getEntry("w2") as { customType?: string } | undefined)?.customType,
			LEGACY_SNAPSHOT_TOMBSTONE_TYPE,
		);
		assert.equal(session.getEntry("m2")?.parentId, "w1", "the reply still hangs off the same place");
		assert.deepEqual(
			session.getBranch().map((entry) => entry.id),
			["m1", "w1", "m2", "w2"],
			"the branch walks through the tombstones",
		);
		assert.equal(session.getHeader()?.id, "legacy-memory");

		const onDisk = readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; customType?: string });
		assert.deepEqual(
			onDisk.map((record) => record.customType ?? record.type),
			["session", "message", LEGACY_SNAPSHOT_TOMBSTONE_TYPE, "message", LEGACY_SNAPSHOT_TOMBSTONE_TYPE],
		);

		const again = await session.sweepLegacySnapshots();
		assert.equal(again?.tombstonedEntries, 0, "a second sweep finds nothing left");
		assert.deepEqual(
			session.getEntries().map((entry) => entry.id),
			["m1", "w1", "m2", "w2"],
		);
	});

	test("does nothing for a session kept only in memory", async () => {
		const session = SessionManager.inMemory();
		assert.equal(await session.sweepLegacySnapshots(), undefined);
	});
});
