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
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";

/**
 * The collector can only know which data objects a chain still needs by reading every manifest a live
 * head names. When one of those manifests is missing, it cannot tell live objects from garbage, so it
 * must delete nothing rather than guess.
 */

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function storeWithOneObject(): Promise<{ readonly store: LocalSnapshotObjectStore; readonly key: string }> {
	const dir = mkdtempSync(join(tmpdir(), "snap-gc-marks-"));
	tempDirs.push(dir);
	const store = new LocalSnapshotObjectStore(join(dir, "store"));
	const data = new TextEncoder().encode("an object only the missing manifest names");
	const key = dataObjectKey(sha256Bytes(data));
	await store.putIfAbsent(key, data, { sha256: sha256Bytes(data), size: data.byteLength });
	return { store, key };
}

async function putJson(store: LocalSnapshotObjectStore, key: string, value: unknown): Promise<string> {
	const bytes = new TextEncoder().encode(JSON.stringify(value));
	await store.putIfAbsent(key, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
	return sha256Bytes(bytes);
}

function chainHead(snapshotId: string, manifestSha256: string, generation: number) {
	return {
		version: 1,
		generation,
		writerId: "host-1",
		snapshotId,
		manifestKey: manifestObjectKey(snapshotId),
		manifestSha256,
		baseFingerprint: "b".repeat(64),
		updatedAt: "2026-12-05T12:00:00.000Z",
	};
}

describe("collecting a store whose live chain is missing a manifest", () => {
	test("a head whose own manifest is missing makes the collector delete nothing", async () => {
		const { store, key } = await storeWithOneObject();
		await putJson(store, "heads/c1.json", chainHead("snap-missing", "a".repeat(64), 2));
		const outcome = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }).then(
			(result) => result.deleted,
			() => [] as readonly string[],
		);
		assert.deepEqual(outcome, []);
		assert.ok(await store.head(key), "the collector deleted an object the missing manifest may name");
	});

	test("a history record whose manifest is missing makes the collector delete nothing", async () => {
		const { store, key } = await storeWithOneObject();
		const manifestSha256 = await putJson(store, manifestObjectKey("snap-2"), {
			version: 3,
			chain: "c1",
			snapshotId: "snap-2",
			generation: 2,
			blobs: [],
			history: [
				{
					generation: 1,
					snapshotId: "snap-1",
					manifestKey: manifestObjectKey("snap-1"),
					manifestSha256: "c".repeat(64),
				},
			],
		});
		await putJson(store, "heads/c1.json", chainHead("snap-2", manifestSha256, 2));
		const outcome = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }).then(
			(result) => result.deleted,
			() => [] as readonly string[],
		);
		assert.deepEqual(outcome, []);
		assert.ok(await store.head(key), "the collector deleted an object an older generation may name");
	});
});
