import assert from "node:assert/strict";
import { readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_SNAPSHOT_TOMBSTONE_TYPE } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import { isLegacySnapshotEntry } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { sweepLegacySessionInJsonl } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup-jsonl.js";
import {
	fileExistsSync,
	makeTempDirectory,
	readTextSync,
	removeTempDirectory,
	writeTextSync,
} from "../helpers/runtime.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const T = "2026-11-01T00:00:00.000Z";
const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

function sessionFile(lines: readonly string[], ending = "\n"): string {
	const directory = makeTempDirectory("atomic-legacy-jsonl-");
	directories.push(directory);
	const path = join(directory, "session.jsonl");
	writeTextSync(path, lines.join("\n") + ending);
	return path;
}

const held = {
	withExclusiveAdvisoryLock: async <V>(fn: () => Promise<V>) => ({ acquired: true, value: await fn() }),
};

const header = JSON.stringify({ type: "session", version: 4, id: "s1", createdAt: T, cwd: "/repo" });
const firstMessage = JSON.stringify({
	type: "message",
	id: "m1",
	parentId: null,
	timestamp: T,
	message: { role: "user", content: "hi", timestamp: 1 },
});
const legacyRoot = JSON.stringify({ type: "worktree_snapshot", id: "w0", parentId: null, timestamp: T, root: "/repo" });
const legacyChild = JSON.stringify({
	type: "worktree_snapshot",
	id: "w1",
	parentId: "m1",
	timestamp: T,
	snapshotId: "s",
});

function tombstoneLine(id: string, parentId: string | null): string {
	return JSON.stringify({ type: "custom", id, parentId, timestamp: T, customType: LEGACY_SNAPSHOT_TOMBSTONE_TYPE });
}

describe("rewriting a JSONL session's pre-0.11 snapshot lines", () => {
	test("recognises only objects whose type is the old snapshot type", () => {
		for (const value of [
			undefined,
			null,
			5,
			"worktree_snapshot",
			["worktree_snapshot"],
			{ kind: "worktree_snapshot" },
		]) {
			assert.equal(isLegacySnapshotEntry(value), false, JSON.stringify(value));
		}
		assert.equal(isLegacySnapshotEntry({ type: "worktree_snapshot" }), true);
	});

	test("keeps lines that hold a JSON value other than an object as they were", async () => {
		const path = sessionFile([header, "null", "5", '"worktree_snapshot"', legacyChild]);

		const result = await sweepLegacySessionInJsonl(path, held);

		assert.deepEqual(result, { rewritten: true, tombstonedEntries: 1 });
		assert.equal(
			readTextSync(path, "utf8"),
			`${[header, "null", "5", '"worktree_snapshot"', tombstoneLine("w1", "m1")].join("\n")}\n`,
		);
	});

	test("replaces only well-formed old snapshot lines and keeps every other line, blank or torn, as it was", async () => {
		const malformed = [
			JSON.stringify({ type: "worktree_snapshot", parentId: "m1", timestamp: T }),
			JSON.stringify({ type: "worktree_snapshot", id: 7, parentId: "m1", timestamp: T }),
			JSON.stringify({ type: "worktree_snapshot", id: "w3", timestamp: T }),
			JSON.stringify({ type: "worktree_snapshot", id: "w4", parentId: 3, timestamp: T }),
			JSON.stringify({ type: "worktree_snapshot", id: "w5", parentId: "m1" }),
			JSON.stringify({ type: "worktree_snapshot", id: "w6", parentId: "m1", timestamp: 6 }),
		];
		const pointer = JSON.stringify({
			type: "custom",
			id: "p1",
			parentId: "w1",
			timestamp: T,
			customType: "atomic.snapshot",
		});
		const lines = [header, legacyRoot, firstMessage, "", legacyChild, "   ", ...malformed, pointer];
		const path = sessionFile(lines);

		const result = await sweepLegacySessionInJsonl(path, held);

		assert.deepEqual(result, { rewritten: true, tombstonedEntries: 2 });
		assert.equal(
			readTextSync(path, "utf8"),
			`${[header, tombstoneLine("w0", null), firstMessage, "", tombstoneLine("w1", "m1"), "   ", ...malformed, pointer].join("\n")}\n`,
		);
	});

	test("keeps a torn last line and the missing final newline exactly as they were", async () => {
		const torn = '{"type":"message","id":"m9","parentId":"w1","times';
		const path = sessionFile([header, legacyChild, torn], "");

		await sweepLegacySessionInJsonl(path, held);

		assert.equal(readTextSync(path, "utf8"), [header, tombstoneLine("w1", "m1"), torn].join("\n"));
	});

	test("leaves a file without old snapshot lines and its index untouched", async () => {
		const path = sessionFile([header, firstMessage, tombstoneLine("w1", "m1")]);
		const index = `${path}.idx`;
		writeTextSync(index, "index");
		const before = readTextSync(path, "utf8");
		const modified = statSync(path).mtimeMs;

		const result = await sweepLegacySessionInJsonl(path, held);

		assert.deepEqual(result, { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" });
		assert.equal(readTextSync(path, "utf8"), before);
		assert.equal(statSync(path).mtimeMs, modified);
		assert.equal(fileExistsSync(index), true);
		assert.deepEqual(readdirSync(join(path, "..")).sort(), ["session.jsonl", "session.jsonl.idx"]);
	});

	test("leaves a file that only mentions the old snapshot type, or holds a malformed old line, untouched", async () => {
		const mention = JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: T,
			message: { role: "user", content: "what was a worktree_snapshot entry?", timestamp: 2 },
		});
		const malformed = JSON.stringify({ type: "worktree_snapshot", id: "w9", parentId: "m2" });
		const path = sessionFile([header, firstMessage, mention, malformed]);
		const index = `${path}.idx`;
		writeTextSync(index, "index");
		const before = readTextSync(path, "utf8");

		const result = await sweepLegacySessionInJsonl(path, held);

		assert.deepEqual(result, { rewritten: false, tombstonedEntries: 0, skippedReason: "no-legacy-entries" });
		assert.equal(readTextSync(path, "utf8"), before);
		assert.equal(fileExistsSync(index), true);
		assert.deepEqual(readdirSync(join(path, "..")).sort(), ["session.jsonl", "session.jsonl.idx"]);
	});

	test("skips a file written within the quiet window and rewrites it from the moment the window has passed", async () => {
		const path = sessionFile([header, legacyChild]);
		const writtenAt = Math.floor((Date.now() - 60 * 60 * 1000) / 1000);
		utimesSync(path, writtenAt, writtenAt);
		const mtimeMs = statSync(path).mtimeMs;
		const before = readTextSync(path, "utf8");

		const early = await sweepLegacySessionInJsonl(path, {
			...held,
			quietWindowMs: DAY_MS,
			nowMs: mtimeMs + DAY_MS - 1,
		});
		assert.deepEqual(early, { rewritten: false, tombstonedEntries: 0, skippedReason: "within-quiet-window" });
		assert.equal(readTextSync(path, "utf8"), before);

		const fresh = await sweepLegacySessionInJsonl(path, { ...held, quietWindowMs: DAY_MS });
		assert.equal(fresh.skippedReason, "within-quiet-window");

		const onTime = await sweepLegacySessionInJsonl(path, { ...held, quietWindowMs: DAY_MS, nowMs: mtimeMs + DAY_MS });
		assert.deepEqual(onTime, { rewritten: true, tombstonedEntries: 1 });
	});

	test("a quiet window of zero rewrites a file that was just written", async () => {
		const path = sessionFile([header, legacyChild]);

		const result = await sweepLegacySessionInJsonl(path, { ...held, quietWindowMs: 0 });

		assert.deepEqual(result, { rewritten: true, tombstonedEntries: 1 });
	});

	test("removes the index it is given, or else the session file's own .idx", async () => {
		const withCustom = sessionFile([header, legacyChild]);
		const custom = join(withCustom, "..", "custom.idx");
		writeTextSync(custom, "index");
		writeTextSync(`${withCustom}.idx`, "index");

		await sweepLegacySessionInJsonl(withCustom, { ...held, indexFilePath: custom });

		assert.equal(fileExistsSync(custom), false);
		assert.equal(fileExistsSync(`${withCustom}.idx`), true);

		const withDefault = sessionFile([header, legacyChild]);
		writeTextSync(`${withDefault}.idx`, "index");

		await sweepLegacySessionInJsonl(withDefault, held);

		assert.equal(fileExistsSync(`${withDefault}.idx`), false);
	});
});
