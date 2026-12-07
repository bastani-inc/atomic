import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { gcLockObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function newStore(): { readonly root: string; readonly store: LocalSnapshotObjectStore } {
	const root = join(mkdtempSync(join(tmpdir(), "atomic-gc-locks-")), "store");
	tempDirs.push(join(root, ".."));
	return { root, store: new LocalSnapshotObjectStore(root) };
}

async function putObject(
	store: LocalSnapshotObjectStore,
	root: string,
	key: string,
	text: string,
	ageSeconds = 0,
): Promise<void> {
	const bytes = new TextEncoder().encode(text);
	await store.putIfAbsent(key, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
	if (ageSeconds > 0) {
		const past = new Date(Date.now() - ageSeconds * 1000);
		utimesSync(join(root, ...key.split("/")), past, past);
	}
}

/** A lock another collector wrote `ageSeconds` ago, saying it holds it for `holderTtlSeconds`. */
function lockOf(holderTtlSeconds: number): string {
	const createdAt = new Date(Date.now() - 3600_000);
	return JSON.stringify({
		version: 1,
		gcId: "other",
		createdAt: createdAt.toISOString(),
		expiresAt: new Date(createdAt.getTime() + holderTtlSeconds * 1000).toISOString(),
	});
}

function locksLeft(root: string): string[] {
	try {
		return readdirSync(join(root, "locks")).sort();
	} catch {
		return [];
	}
}

/** An id that sorts before any random UUID, so its lock is the earlier one. */
const EARLIER = "00000000-0000-0000-0000-000000000000";
/** An id that sorts after any random UUID. */
const LATER = "ffffffff-ffff-ffff-ffff-ffffffffffff";

describe("garbage collection and other collectors' locks", () => {
	test("yields to an earlier collector whose lock is within both its own time and this collector's", async () => {
		const { root, store } = newStore();
		await putObject(store, root, gcLockObjectKey(EARLIER), lockOf(3600), 60);
		const result = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.deepEqual([result.status, result.skipReason], ["skipped", "another-cleanup-running"]);
		assert.deepEqual(locksLeft(root), [`gc-${EARLIER}.json`], "the earlier lock is kept, and this one removed");
	});

	test("removes an earlier lock past the time its holder gave it, and collects", async () => {
		const { root, store } = newStore();
		await putObject(store, root, gcLockObjectKey(EARLIER), lockOf(30), 60);
		const result = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.deepEqual(locksLeft(root), []);
	});

	test("removes an earlier lock older than this collector's lock time, whatever time its holder gave it", async () => {
		const { root, store } = newStore();
		await putObject(store, root, gcLockObjectKey(EARLIER), lockOf(86_400), 60);
		const result = await collectSnapshotStoreGarbage(store, {
			graceSeconds: 0,
			noActiveWriters: true,
			lockTtlSeconds: 30,
		});
		assert.equal(result.status, "collected");
		assert.deepEqual(locksLeft(root), []);
	});

	test("respects an earlier lock it can't read the times of, until it is older than this collector's lock time", async () => {
		const { root, store } = newStore();
		for (const unreadable of ["{not json", JSON.stringify({ version: 1, gcId: "other" })]) {
			await putObject(store, root, gcLockObjectKey(EARLIER), unreadable, 60);
			const kept = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
			assert.equal(kept.status, "skipped", unreadable);
			const expired = await collectSnapshotStoreGarbage(store, {
				graceSeconds: 0,
				noActiveWriters: true,
				lockTtlSeconds: 30,
			});
			assert.equal(expired.status, "collected", unreadable);
			assert.deepEqual(locksLeft(root), []);
		}
	});

	test("collects beside a later collector's live lock, and leaves that lock in place", async () => {
		const { root, store } = newStore();
		await putObject(store, root, gcLockObjectKey(LATER), lockOf(3600), 60);
		const result = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.deepEqual(locksLeft(root), [`gc-${LATER}.json`]);
	});

	test("removes a check object left by a collector that holds no live lock once it is older than the lock time", async () => {
		const { root, store } = newStore();
		await putObject(store, root, gcLockObjectKey(LATER), lockOf(3600), 60);
		await putObject(store, root, `locks/probe-${LATER}-1.json`, "{}", 3600);
		await putObject(store, root, "locks/probe-gone-1.json", "{}", 3600);
		await putObject(store, root, "locks/probe-recent-2.json", "{}", 60);
		const result = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.equal(result.status, "collected");
		assert.deepEqual(locksLeft(root), [`gc-${LATER}.json`, `probe-${LATER}-1.json`, "probe-recent-2.json"]);
	});
});
