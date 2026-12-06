import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	deriveSnapshotEncryptionKeys,
	EncryptedSnapshotObjectStore,
	encryptSnapshotPayload,
	keyedDataObjectKey,
} from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	type SnapshotGetOptions,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

/** One object in a store whose ETag is the MD5 of its bytes, as on S3 for single-part objects without SSE-KMS. */
interface Stored {
	readonly bytes: Uint8Array;
	readonly etag: string;
}

function md5Etag(bytes: Uint8Array): string {
	return `"${createHash("md5").update(bytes).digest("hex")}"`;
}

/**
 * The few calls the encryption wrapper makes on a content-addressed put. `beforeGet` runs inside each `get`, so a test
 * can let other writers change the object around the moment its bytes are read.
 */
function md5EtagStore(objects: Map<string, Stored>, beforeGet: (key: string, call: number) => void) {
	const url = "s3://fake-bucket/prefix";
	let gets = 0;
	const put = (key: string, bytes: Uint8Array) => {
		const etag = md5Etag(bytes);
		objects.set(key, { bytes, etag });
		return { created: true, bytes: bytes.byteLength, etag };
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
			gets += 1;
			beforeGet(key, gets);
			const object = objects.get(key);
			if (object === undefined) return undefined;
			const delivered = object;
			options?.onVersion?.({ etag: delivered.etag });
			return delivered.bytes;
		},
		async putIfAbsent(key: string, source: Uint8Array) {
			if (objects.has(key)) {
				throw new SnapshotStoreError({
					code: "precondition-failed",
					storageUrl: url,
					key,
					operation: "putIfAbsent",
					summary: "exists",
					hint: "",
					retryable: false,
				});
			}
			return put(key, source);
		},
		async putConditional(key: string, source: Uint8Array, options: { readonly ifMatchEtag?: string }) {
			if (objects.get(key)?.etag !== options.ifMatchEtag) {
				throw new SnapshotStoreError({
					code: "precondition-failed",
					storageUrl: url,
					key,
					operation: "putConditional",
					summary: "changed",
					hint: "",
					retryable: false,
				});
			}
			return put(key, source);
		},
		async close() {},
	} as unknown as SnapshotObjectStore;
	return { store, gets: () => gets };
}

describe("encrypted content-addressed puts and the verified-object memo", () => {
	let cacheDir: string;

	beforeEach(async () => {
		cacheDir = await mkdtemp(join(tmpdir(), "atomic-enc-memo-"));
	});

	afterEach(async () => {
		await rm(cacheDir, { recursive: true, force: true });
	});

	it("vouches only for the version whose bytes it checked, so damaged bytes written back are checked, and not overwritten when they name no key", async () => {
		const encryptionKey = randomBytes(32);
		const plaintext = new TextEncoder().encode("chunk bytes a save uploads again");
		const plaintextSha256 = sha256Bytes(plaintext);
		const key = dataObjectKey(plaintextSha256);
		const keys = deriveSnapshotEncryptionKeys(encryptionKey);
		// The wrapped store sees the object under its keyed name.
		const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
		const good = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
		const damaged = new Uint8Array(randomBytes(good.byteLength));
		const objects = new Map<string, Stored>([[stored, { bytes: damaged, etag: md5Etag(damaged) }]]);

		// 1. The put sees the damaged object; 2. another writer replaces it with good ciphertext, which the read checks;
		// 3. right after that read the damaged bytes are written back, with the ETag the put saw first.
		const inner = md5EtagStore(objects, (_key, call) => {
			if (call !== 1) return;
			objects.set(stored, { bytes: good, etag: md5Etag(good) });
			queueMicrotask(() => objects.set(stored, { bytes: damaged, etag: md5Etag(damaged) }));
		});
		const store = new EncryptedSnapshotObjectStore(inner.store, encryptionKey, cacheDir);

		const first = await store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength });
		assert.equal(first.created, false, "the read found the object holding these bytes");
		assert.equal(objects.get(stored)?.etag, md5Etag(damaged));

		const readsBefore = inner.gets();
		// Random bytes name no key: whose they are can't be told, so they are refused and left as they are.
		await assert.rejects(
			() => store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength }),
			/doesn't overwrite it/u,
		);
		assert.ok(inner.gets() > readsBefore, "the damaged object is read again, not trusted from the memo");
		assert.deepEqual(objects.get(stored)?.bytes, damaged);
		await store.close();
	});

	it("repairs a data object damaged under its own key through a store whose conditional write names the version it read", async () => {
		const encryptionKey = randomBytes(32);
		const plaintext = new TextEncoder().encode("chunk bytes damaged under their own key in cloud storage");
		const plaintextSha256 = sha256Bytes(plaintext);
		const key = dataObjectKey(plaintextSha256);
		const keys = deriveSnapshotEncryptionKeys(encryptionKey);
		const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
		const damaged = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
		damaged[damaged.byteLength - 1] ^= 0xff;
		const objects = new Map<string, Stored>([[stored, { bytes: damaged, etag: md5Etag(damaged) }]]);
		const store = new EncryptedSnapshotObjectStore(md5EtagStore(objects, () => {}).store, encryptionKey, cacheDir);
		const repaired = await store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength });
		assert.equal(repaired.created, true);
		assert.notDeepEqual(objects.get(stored)?.bytes, damaged);
		assert.deepEqual(await store.get(key), plaintext);
		await store.close();
	});

	it("repairs only the version whose bytes it found damaged, never an earlier one that became current again", async () => {
		const encryptionKey = randomBytes(32);
		const plaintext = new TextEncoder().encode("chunk bytes damaged for a moment under their own key");
		const plaintextSha256 = sha256Bytes(plaintext);
		const key = dataObjectKey(plaintextSha256);
		const keys = deriveSnapshotEncryptionKeys(encryptionKey);
		const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
		const good = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
		// Damaged under this key: its header names this key, and its last byte fails authentication.
		const damaged = new Uint8Array(good);
		damaged[damaged.byteLength - 1] ^= 0xff;
		const objects = new Map<string, Stored>([[stored, { bytes: good, etag: md5Etag(good) }]]);
		// The put's HEAD sees the good version; another writer puts the damaged bytes, which the read gets; right
		// after that read the good bytes come back, with the ETag the HEAD saw.
		const inner = md5EtagStore(objects, (_key, call) => {
			if (call !== 1) return;
			objects.set(stored, { bytes: damaged, etag: md5Etag(damaged) });
			queueMicrotask(() => objects.set(stored, { bytes: good, etag: md5Etag(good) }));
		});
		const store = new EncryptedSnapshotObjectStore(inner.store, encryptionKey, cacheDir);
		const result = await store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength });
		assert.equal(result.created, false, "the good object that came back is kept, not repaired over");
		assert.deepEqual(objects.get(stored)?.bytes, good);
		await store.close();
	});

	it("doesn't repair damage under its key through a store that can't say which version it read", async () => {
		const encryptionKey = randomBytes(32);
		const plaintext = new TextEncoder().encode("chunk bytes damaged where no version is announced");
		const plaintextSha256 = sha256Bytes(plaintext);
		const key = dataObjectKey(plaintextSha256);
		const keys = deriveSnapshotEncryptionKeys(encryptionKey);
		const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
		const damaged = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
		damaged[damaged.byteLength - 1] ^= 0xff;
		const objects = new Map<string, Stored>([[stored, { bytes: damaged, etag: md5Etag(damaged) }]]);
		const inner = md5EtagStore(objects, () => {});
		const silent = Object.assign(Object.create(Object.getPrototypeOf(inner.store)), inner.store, {
			get: (name: string, options?: SnapshotGetOptions) =>
				inner.store.get(name, { ...options, onVersion: undefined }),
		}) as SnapshotObjectStore;
		const store = new EncryptedSnapshotObjectStore(silent, encryptionKey, cacheDir);
		await assert.rejects(
			() => store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength }),
			/didn't say which version/u,
		);
		assert.deepEqual(objects.get(stored)?.bytes, damaged);
		await store.close();
	});

	it("announces the delivered version only for a whole plaintext that decrypted and checked", async () => {
		const encryptionKey = randomBytes(32);
		const plaintext = new TextEncoder().encode("bytes a restore reads back");
		const plaintextSha256 = sha256Bytes(plaintext);
		const key = dataObjectKey(plaintextSha256);
		const keys = deriveSnapshotEncryptionKeys(encryptionKey);
		const stored = keyedDataObjectKey(keys.nameKey, plaintextSha256);
		const good = encryptSnapshotPayload(key, plaintext, plaintextSha256, keys);
		const objects = new Map<string, Stored>([[stored, { bytes: good, etag: md5Etag(good) }]]);
		const store = new EncryptedSnapshotObjectStore(md5EtagStore(objects, () => {}).store, encryptionKey, cacheDir);
		const announced: (string | undefined)[] = [];
		const onVersion = (version: { readonly etag?: string }) => announced.push(version.etag);

		assert.deepEqual(await store.get(key, { onVersion }), plaintext);
		assert.deepEqual(announced, [md5Etag(good)]);

		await store.get(key, { onVersion, range: { start: 0, endInclusive: 4 } });
		assert.deepEqual(announced, [md5Etag(good)], "a range read announced a version");

		await store.get(key, { onVersion, expectedSha256: null });
		assert.deepEqual(announced, [md5Etag(good)], "a read not checked against its SHA-256 announced a version");

		const damaged = new Uint8Array(randomBytes(good.byteLength));
		objects.set(stored, { bytes: damaged, etag: md5Etag(damaged) });
		await assert.rejects(store.get(key, { onVersion }));
		assert.deepEqual(announced, [md5Etag(good)], "a read that failed to decrypt announced a version");
		await store.close();
	});

	it("checks a local object's bytes on every save, since a rewrite of the same size can keep its file, size and time", async () => {
		const storeDir = await mkdtemp(join(tmpdir(), "atomic-enc-local-"));
		try {
			const store = new EncryptedSnapshotObjectStore(
				new LocalSnapshotObjectStore(join(storeDir, "store")),
				randomBytes(32),
				cacheDir,
			);
			const plaintext = new TextEncoder().encode("a chunk rewritten within one tick of the file system's clock");
			const plaintextSha256 = sha256Bytes(plaintext);
			const key = dataObjectKey(plaintextSha256);
			const put = () => store.putIfAbsent(key, plaintext, { sha256: plaintextSha256, size: plaintext.byteLength });
			await put();
			const path = join(storeDir, "store", ...store.storedObjectKey(key).split("/"));
			// Windows stamps a write with a clock that can stay on one value for a while, so a rewrite right after a save
			// keeps the file's time. A whole second stands in for that time here on every platform.
			const time = new Date(1_700_000_000_000);
			await utimes(path, time, time);
			assert.equal((await put()).created, false, "the stored object is checked and kept");
			const damaged = await readFile(path);
			damaged[damaged.byteLength - 1] ^= 0xff;
			await writeFile(path, damaged);
			await utimes(path, time, time);
			await assert.rejects(
				put,
				(error: unknown) =>
					error instanceof SnapshotStoreError &&
					error.code === "corrupt" &&
					/Local snapshot storage doesn't repair stored objects/u.test(error.message),
			);
			assert.deepEqual(await readFile(path), damaged);
			await store.close();
		} finally {
			await rm(storeDir, { recursive: true, force: true });
		}
	});
});
