/**
 * What garbage collection reads from the store: each manifest at most once a run, every read with the caller's signal,
 * and only chain heads and prepared base records that name what they must.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	dataObjectKey,
	LocalSnapshotObjectStore,
	manifestObjectKey,
	type SnapshotObjectStore,
	SnapshotStoreError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

const dirs: string[] = [];

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function newStore() {
	const dir = mkdtempSync(join(tmpdir(), "atomic-gc-reads-"));
	dirs.push(dir);
	const store = new LocalSnapshotObjectStore(join(dir, "store"));
	const put = async (key: string, value: unknown) => {
		const bytes = new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));
		const sha256 = sha256Bytes(bytes);
		await store.putIfAbsent(key, bytes, { sha256, size: bytes.byteLength });
		return { key, sha256 };
	};
	return { store, put };
}

function chainHead(snapshotId: unknown, manifestKey: string, manifestSha256: string, generation: number) {
	return {
		version: 1,
		generation,
		writerId: "host-1",
		snapshotId,
		manifestKey,
		manifestSha256,
		baseFingerprint: "b".repeat(64),
		updatedAt: "2026-12-06T12:00:00.000Z",
	};
}

/** Chain c1 at generation 2, whose head manifest's history names generation 1, and one prepared base. */
async function chainWithHistoryAndBase() {
	const s = newStore();
	const m1 = await s.put(manifestObjectKey("s1"), {
		version: 3,
		chain: "c1",
		snapshotId: "s1",
		generation: 1,
		blobs: [],
	});
	const m2 = await s.put(manifestObjectKey("s2"), {
		version: 3,
		chain: "c1",
		snapshotId: "s2",
		generation: 2,
		blobs: [],
		history: [{ generation: 1, snapshotId: "s1", manifestKey: m1.key, manifestSha256: m1.sha256 }],
	});
	await s.put("heads/c1.json", chainHead("s2", m2.key, m2.sha256, 2));
	const compact = new TextEncoder().encode("a prepared base's compact image");
	const compactSha256 = sha256Bytes(compact);
	await s.put(dataObjectKey(compactSha256), "a prepared base's compact image");
	await s.put("bases/b1.json", { compactKey: dataObjectKey(compactSha256), compactSha256 });
	return { ...s, m1, m2, compactSha256 };
}

/** `store`, recording the key and signal of every object it reads. */
function recordingReads(store: SnapshotObjectStore) {
	const reads: { readonly key: string; readonly signal?: AbortSignal }[] = [];
	const recorded = new Proxy(store, {
		get(target, property) {
			if (property === "get") {
				return (key: string, options?: { readonly signal?: AbortSignal }) => {
					reads.push({ key, ...(options?.signal !== undefined ? { signal: options.signal } : {}) });
					return target.get(key, options);
				};
			}
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	}) as SnapshotObjectStore;
	return { recorded, reads };
}

async function refusal(run: Promise<unknown>): Promise<SnapshotStoreError> {
	try {
		await run;
	} catch (error) {
		assert.ok(error instanceof SnapshotStoreError, String(error));
		return error;
	}
	assert.fail("expected garbage collection to refuse");
}

describe("what garbage collection reads", () => {
	test("reads each manifest once a run, in both mark passes, and every object with the caller's signal", async () => {
		const c = await chainWithHistoryAndBase();
		const { recorded, reads } = recordingReads(c.store);
		const signal = new AbortController().signal;
		await collectSnapshotStoreGarbage(recorded, { graceSeconds: 3600, dryRun: true, signal });
		const manifestReads = reads.filter((read) => read.key.startsWith("manifests/")).map((read) => read.key);
		assert.deepEqual(manifestReads.sort(), [c.m1.key, c.m2.key]);
		assert.ok(reads.some((read) => read.key === "bases/b1.json"));
		assert.deepEqual(
			reads.filter((read) => read.signal !== signal).map((read) => read.key),
			[],
		);
	});

	test("refuses a head whose snapshot ID isn't text", async () => {
		const s = newStore();
		await s.put("heads/c1.json", chainHead(123, "manifests/123.json", "a".repeat(64), 1));
		const error = await refusal(collectSnapshotStoreGarbage(s.store, { graceSeconds: 3600, dryRun: true }));
		assert.deepEqual(
			[error.code, error.summary],
			["corrupt", 'Chain head "heads/c1.json" does not name a valid snapshot manifest'],
		);
	});

	test("refuses a prepared base record whose compact SHA-256 isn't text", async () => {
		const c = await chainWithHistoryAndBase();
		await c.store.deleteMany(["bases/b1.json"]);
		await c.put("bases/b1.json", { compactKey: dataObjectKey(c.compactSha256), compactSha256: [c.compactSha256] });
		const error = await refusal(collectSnapshotStoreGarbage(c.store, { graceSeconds: 3600, dryRun: true }));
		assert.deepEqual(
			[error.code, error.operation, error.summary, error.hint],
			[
				"corrupt",
				"parseBaseRecord",
				'Prepared base record "bases/b1.json" does not name its compact object as data/sha256/<compactSha256>',
				"Aborted garbage collection so the objects a prepared base needs are never deleted.",
			],
		);
	});
});
