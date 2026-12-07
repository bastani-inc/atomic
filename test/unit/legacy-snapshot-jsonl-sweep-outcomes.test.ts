/**
 * What clearing old snapshot entries from a JSONL store reports when it can't run or finds nothing to replace: without
 * the native session locks neither a session's clearing nor a background pass touches a file, and a pass whose only
 * file merely names the old entry type reports itself done once it has read it. A file it rewrites loses the index
 * kept beside it, and a background pass rewrites a file under that file's own lock, not the one creating a session
 * takes.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	loadNativeSessionLocks,
	setNativeSessionLocksForTesting,
} from "../../packages/coding-agent/src/core/storage/session/jsonl-session-lock.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const at = "2026-11-01T00:00:00.000Z";

const scratch: string[] = [];
const stores: JsonlSessionStore[] = [];

afterEach(async () => {
	setNativeSessionLocksForTesting(undefined);
	for (const store of stores.splice(0)) await store.close().catch(() => {});
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function openStore(): Promise<{ readonly directory: string; readonly store: JsonlSessionStore }> {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-outcomes-"));
	scratch.push(directory);
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	stores.push(store);
	return { directory, store };
}

/** A session written by 0.10.31: a message saying `text` and, with `withSnapshot`, an old worktree snapshot entry. */
function entries(withSnapshot: boolean, text: string): SessionEntry[] {
	return [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: text, timestamp: 1 },
		},
		...(withSnapshot
			? [{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" }]
			: []),
	] as unknown as SessionEntry[];
}

/** The bytes of every session file in `directory`, by name. */
function files(directory: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(directory)
			.filter((name) => name.endsWith(".jsonl"))
			.map((name) => [name, readFileSync(join(directory, name), "utf8")]),
	);
}

describe("clearing old snapshot entries in a JSONL store without the native session locks", () => {
	const unavailable = { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0, skippedReason: "lock-unavailable" };

	test("clears no session and says the lock is unavailable", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true, "hello"));
		const before = files(directory);
		setNativeSessionLocksForTesting(null);

		assert.deepEqual(await store.sweepLegacySession("s"), unavailable);
		assert.deepEqual(await store.sweepLegacyBackground({ lookIntervalMs: 0 }), unavailable);
		assert.deepEqual(files(directory), before);
	});
});

describe("a background pass over a JSONL store", () => {
	test("whose only file names the old entry type but holds none reports itself done once it has read the file", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "talk", version: 4, createdAt: at, cwd: "/repo" }, entries(false, "worktree_snapshot"));
		const before = files(directory);
		const t0 = Date.now();

		const first = await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.equal(first.done, false, "the file may hold an old entry until it is read whole");
		const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.deepEqual([later.tombstonedEntries, later.sessionsTouched, later.done], [0, 0, true]);
		assert.deepEqual(files(directory), before);
	});

	test("rewrites a quiet file under that file's lock, not the lock creating a session takes", async () => {
		const { store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true, "hello"));
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		const native = loadNativeSessionLocks();
		assert.ok(native, "the native session locks");
		const locked: string[] = [];
		setNativeSessionLocksForTesting({
			...native,
			tryAdvisoryLockAsync: (path, waitMs) => {
				locked.push(path);
				return native.tryAdvisoryLockAsync(path, waitMs);
			},
		});

		const pass = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(pass.tombstonedEntries, 1);
		assert.ok(
			locked.some((path) => /\.stripe\.\d+$/u.test(path)),
			`the file's own lock was taken: ${locked.join(", ")}`,
		);
		assert.deepEqual(
			locked.filter((path) => path.endsWith(".create")),
			[],
			"a session can be created while the pass rewrites a file",
		);
	});
});

describe("clearing a JSONL session's old snapshot entries", () => {
	/** The session file in `directory`, with an index beside it as the store keeps one for a large file. */
	function sessionFileWithIndex(directory: string): { readonly file: string; readonly index: string } {
		const [name] = readdirSync(directory).filter((entry) => entry.endsWith(".jsonl"));
		assert.ok(name, "the session file");
		const file = join(directory, name);
		const index = `${file}.idx`;
		if (!existsSync(index)) writeFileSync(index, "{}");
		return { file, index };
	}

	test("removes the index kept beside the file it rewrote", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true, "hello"));
		const { index } = sessionFileWithIndex(directory);

		assert.equal((await store.sweepLegacySession("s")).tombstonedEntries, 1);
		assert.equal(existsSync(index), false);
	});

	test("in a background pass, removes the index kept beside the file it rewrote", async () => {
		const { directory, store } = await openStore();
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true, "hello"));
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		const { index } = sessionFileWithIndex(directory);

		assert.equal((await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 })).tombstonedEntries, 1);
		assert.equal(existsSync(index), false);
	});
});
