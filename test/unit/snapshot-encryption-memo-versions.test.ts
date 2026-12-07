/**
 * The verified-object memo of an encrypting snapshot store records the version whose bytes a put just read and checked,
 * so the next put of the same content trusts that version without reading it again: both when the stored copy was good
 * and when the put repaired a copy damaged under its own key. A read reports a version to its caller only when the
 * store gave one.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
	deriveSnapshotEncryptionKeys,
	EncryptedSnapshotObjectStore,
	encryptSnapshotPayload,
	keyedDataObjectKey,
} from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	type SnapshotGetOptions,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

interface Stored {
	readonly bytes: Uint8Array;
	readonly etag: string;
}

const etagOf = (bytes: Uint8Array) => `"${createHash("md5").update(bytes).digest("hex")}"`;

/**
 * An object store whose ETag is the MD5 of an object's bytes, which counts its reads. With `versions: false` it
 * reports no version for what it delivers, as a store without ETags or generations would.
 */
function countingStore(objects: Map<string, Stored>, versions = true) {
	const url = "s3://memo-bucket/prefix";
	let reads = 0;
	const refused = (key: string, operation: string) =>
		new SnapshotStoreError({
			code: "precondition-failed",
			storageUrl: url,
			key,
			operation,
			summary: "the object changed",
			hint: "",
			retryable: false,
		});
	const put = (key: string, bytes: Uint8Array) => {
		objects.set(key, { bytes, etag: etagOf(bytes) });
		return { created: true, bytes: bytes.byteLength, etag: etagOf(bytes) };
	};
	const store = {
		storageType: "s3",
		url,
		async head(key: string): Promise<SnapshotObjectMeta | undefined> {
			const object = objects.get(key);
			return object === undefined
				? undefined
				: { key, size: object.bytes.byteLength, etag: object.etag, lastModified: new Date() };
		},
		async get(key: string, options?: SnapshotGetOptions): Promise<Uint8Array | undefined> {
			reads += 1;
			const object = objects.get(key);
			if (object === undefined) return undefined;
			if (versions) options?.onVersion?.({ etag: object.etag });
			return object.bytes;
		},
		async putIfAbsent(key: string, source: Uint8Array) {
			if (objects.has(key)) throw refused(key, "putIfAbsent");
			return put(key, source);
		},
		async putConditional(key: string, source: Uint8Array, options: { readonly ifMatchEtag?: string }) {
			if (objects.get(key)?.etag !== options.ifMatchEtag) throw refused(key, "putConditional");
			return put(key, source);
		},
		async close() {},
	} as unknown as SnapshotObjectStore;
	return { store, reads: () => reads };
}

describe("the verified-object memo of an encrypting snapshot store", () => {
	let cacheDir: string;
	const encryptionKey = randomBytes(32);
	const keys = deriveSnapshotEncryptionKeys(encryptionKey);
	const plaintext = new TextEncoder().encode("a chunk two saves upload");
	const plaintextSha256 = sha256Bytes(plaintext);
	const key = dataObjectKey(plaintextSha256);
	// The wrapped store holds the object under its keyed name.
	const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
	const good = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
	const putChunk = (store: EncryptedSnapshotObjectStore) =>
		store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength });

	beforeEach(async () => {
		cacheDir = await mkdtemp(join(tmpdir(), "atomic-enc-memo-versions-"));
	});

	afterEach(async () => {
		await rm(cacheDir, { recursive: true, force: true });
	});

	test("a put that finds the content already stored reads it once, and the next put trusts the version it checked", async () => {
		const inner = countingStore(new Map([[stored, { bytes: good, etag: etagOf(good) }]]));
		const store = new EncryptedSnapshotObjectStore(inner.store, encryptionKey, cacheDir);

		assert.equal((await putChunk(store)).created, false);
		assert.equal(inner.reads(), 1, "the first put checks the stored bytes");
		assert.equal((await putChunk(store)).created, false);
		assert.equal(inner.reads(), 1, "the second put reads the unchanged object again");
		await store.close();
	});

	test("a put that repairs a copy damaged under its own key records the repaired version, so the next put doesn't read it again", async () => {
		const damaged = new Uint8Array(good);
		damaged[damaged.byteLength - 1]! ^= 0xff;
		const objects = new Map([[stored, { bytes: damaged, etag: etagOf(damaged) }]]);
		const inner = countingStore(objects);
		const store = new EncryptedSnapshotObjectStore(inner.store, encryptionKey, cacheDir);

		assert.equal((await putChunk(store)).created, true, "the damaged copy is replaced");
		assert.notEqual(objects.get(stored)?.etag, etagOf(damaged));
		const readsAfterRepair = inner.reads();
		assert.equal((await putChunk(store)).created, false);
		assert.equal(inner.reads(), readsAfterRepair, "the put after the repair reads the repaired object again");
		await store.close();
	});

	test("a read tells its caller no version when the store gave none", async () => {
		const inner = countingStore(new Map([[stored, { bytes: good, etag: etagOf(good) }]]), false);
		const store = new EncryptedSnapshotObjectStore(inner.store, encryptionKey, cacheDir);
		const announced: unknown[] = [];

		assert.deepEqual(await store.get(key, { onVersion: (version) => announced.push(version) }), plaintext);
		assert.deepEqual(announced, []);
		await store.close();
	});
});
