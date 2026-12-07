import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import {
	EncryptedSnapshotObjectStore,
	loadSnapshotEncryptionKey,
	SNAPSHOT_ENCRYPTION_KEY_ENV,
} from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import {
	SnapshotConfigError,
	SnapshotStoreError,
} from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type SnapshotObjectStore,
	snapshotCacheNamespace,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

describe("CachedSnapshotObjectStore and EncryptedSnapshotObjectStore", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-cache-enc-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("serves range reads strictly from verified read-through cache and self-heals corrupt cache files", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let originGetToFileCalls = 0;
		const counted: SnapshotObjectStore = {
			...raw,
			storageType: raw.storageType,
			url: raw.url,
			putIfAbsent: (k, s, o) => raw.putIfAbsent(k, s, o),
			head: (k, o) => raw.head(k, o),
			get: (k, o) => raw.get(k, o),
			getToFile: async (k, dest, o) => {
				originGetToFileCalls += 1;
				return raw.getToFile(k, dest, o);
			},
			listPage: (p, o) => raw.listPage(p, o),
			list: (p, o) => raw.list(p, o),
			deleteMany: (k, o) => raw.deleteMany(k, o),
			touch: (k, o) => raw.touch(k, o),
			getHead: (c, o) => raw.getHead(c, o),
			compareAndSwapHead: (c, n, o) => raw.compareAndSwapHead(c, n, o),
			close: () => raw.close(),
		};

		const payload = new TextEncoder().encode("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);
		await raw.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });

		const cacheDir = join(tempDir, "cache");
		const cached = new CachedSnapshotObjectStore(counted, { cacheDir, cacheMaxBytes: 1024 * 1024 });

		// First range read misses cache, downloads and verifies full object once, then returns slice.
		const slice1 = await cached.get(key, { range: { start: 10, endInclusive: 19 } });
		assert.equal(new TextDecoder().decode(slice1), "abcdefghij");
		assert.equal(originGetToFileCalls, 1);

		// Second range read hits local verified cache without calling origin!
		const slice2 = await cached.get(key, { range: { start: 36, endInclusive: 45 } });
		assert.equal(new TextDecoder().decode(slice2), "ABCDEFGHIJ");
		assert.equal(originGetToFileCalls, 1);

		const stats = await cached.cacheStats();
		assert.equal(stats.hits, 1);
		assert.equal(stats.misses, 1);
		assert.equal(stats.files, 1);

		// Corrupt cached file on disk -> cache self-heals by evicting & re-fetching from origin!
		const cachedFilePath = join(cacheDir, "stores", snapshotCacheNamespace(counted), hash.slice(0, 2), hash);
		await writeFile(cachedFilePath, "corrupted-bytes");
		const recovered = await cached.get(key, { range: { start: 0, endInclusive: 9 } });
		assert.equal(new TextDecoder().decode(recovered), "0123456789");
		assert.equal(originGetToFileCalls, 2);
	});

	it("evicts least-recently-used cache entries when exceeding cacheMaxBytes", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, {
			cacheDir: join(tempDir, "cache"),
			cacheMaxBytes: 250,
			writeThrough: true,
		});
		for (let i = 0; i < 4; i++) {
			const data = new Uint8Array(100).fill(i + 1);
			const hash = sha256Bytes(data);
			await cached.putIfAbsent(dataObjectKey(hash), data, { sha256: hash, size: data.byteLength });
		}
		const stats = await cached.cacheStats();
		assert.ok(stats.bytes <= 250, `expected cache bytes <= 250, got ${stats.bytes}`);
		assert.ok(stats.files <= 2);
	});

	it("encrypts data and manifests with AES-256-GCM, stays idempotent across random IVs, and detects key/tamper errors", async () => {
		const keyBytes = new Uint8Array(randomBytes(32));
		const keyB64 = Buffer.from(keyBytes).toString("base64");
		const keyFile = join(tempDir, "enc.key");
		await writeFile(keyFile, keyB64, { mode: 0o600 });

		assert.deepEqual(
			await loadSnapshotEncryptionKey({ mode: "aes-256-gcm" }, { [SNAPSHOT_ENCRYPTION_KEY_ENV]: keyB64 }),
			keyBytes,
		);
		assert.deepEqual(await loadSnapshotEncryptionKey({ mode: "aes-256-gcm", keyFile }, {}), keyBytes);
		await assert.rejects(
			() => loadSnapshotEncryptionKey({ mode: "aes-256-gcm" }, {}),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "invalid-setting",
		);

		const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const encrypted = new EncryptedSnapshotObjectStore(origin, keyBytes);
		const cached = new CachedSnapshotObjectStore(encrypted, { cacheDir: join(tempDir, "cache") });

		const plaintext = new TextEncoder().encode("super sensitive repository diff payload");
		const hash = sha256Bytes(plaintext);
		const key = dataObjectKey(hash);

		const first = await cached.putIfAbsent(key, plaintext, { sha256: hash, size: plaintext.byteLength });
		assert.equal(first.created, true);
		assert.equal(first.bytes, plaintext.byteLength);

		// Raw bytes stored in origin, under the object's keyed name, must NOT contain plaintext and must start with ATENC2\0\0
		assert.equal(await origin.head(key), undefined, "nothing is stored under the content address");
		const storedKey = encrypted.storedObjectKey(key);
		const rawOnDisk = await origin.get(storedKey, { expectedSha256: null });
		assert.ok(rawOnDisk);
		assert.equal(new TextDecoder().decode(rawOnDisk.subarray(0, 6)), "ATENC2");
		assert.equal(Buffer.from(rawOnDisk).includes(Buffer.from("super sensitive")), false);

		// Second putIfAbsent (different random IV!) verifies existing plaintext SHA-256 and returns created: false
		const second = await encrypted.putIfAbsent(key, plaintext, { sha256: hash, size: plaintext.byteLength });
		assert.equal(second.created, false);

		// Reading through encrypted + cached returns exact plaintext and range reads work!
		assert.deepEqual(await cached.get(key, { expectedSha256: hash }), plaintext);
		assert.equal(
			new TextDecoder().decode(await cached.get(key, { range: { start: 0, endInclusive: 14 } })),
			"super sensitive",
		);

		// Manifest encryption round-trip
		const mBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] }));
		const mHash = sha256Bytes(mBytes);
		const mKey = manifestObjectKey("snap-enc-1");
		await encrypted.putIfAbsent(mKey, mBytes, { sha256: mHash, size: mBytes.byteLength });
		assert.deepEqual(await encrypted.get(mKey, { expectedSha256: mHash }), mBytes);

		// A wrong key finds no data object (it names objects differently) and is refused as a setting on a manifest
		const wrongKey = new EncryptedSnapshotObjectStore(origin, new Uint8Array(randomBytes(32)));
		assert.equal(await wrongKey.get(key, { expectedSha256: hash }), undefined);
		await assert.rejects(
			() => wrongKey.get(mKey, { expectedSha256: mHash }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-setting",
		);

		// getToFile decrypts & verifies cleanly
		const outPath = join(tempDir, "out.bin");
		assert.equal(await encrypted.getToFile(key, outPath, { expectedSha256: hash }), true);
		assert.deepEqual(new Uint8Array(await readFile(outPath)), plaintext);

		// Bytes at a content-addressed key that name no key are never overwritten or deleted: whose they are can't be told.
		let deleteCalls = 0;
		const noDeleteOrigin: typeof origin = Object.assign(Object.create(Object.getPrototypeOf(origin)), origin, {
			deleteMany: () => {
				deleteCalls += 1;
				throw new Error("deleteMany MUST NOT be called for an object whose key can't be told");
			},
		});
		const encNoDelete = new EncryptedSnapshotObjectStore(noDeleteOrigin, keyBytes);
		const corruptBytes = new Uint8Array(64).fill(0x99);
		const corruptPath = join(tempDir, "origin", ...storedKey.split("/"));
		await writeFile(corruptPath, corruptBytes);

		await assert.rejects(
			() => encNoDelete.putIfAbsent(key, plaintext, { sha256: hash, size: plaintext.byteLength }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "corrupt" && /doesn't overwrite it/u.test(err.message),
		);
		assert.equal(deleteCalls, 0, "an object whose key can't be told is never deleted");
		assert.deepEqual(new Uint8Array(await readFile(corruptPath)), corruptBytes);

		// Conflicting manifest under encryption must STILL fail with corrupt without overwriting!
		const m2Bytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [] }));
		await assert.rejects(
			() => encNoDelete.putIfAbsent(mKey, m2Bytes, { sha256: sha256Bytes(m2Bytes), size: m2Bytes.byteLength }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.deepEqual(await encNoDelete.get(mKey, { expectedSha256: mHash }), mBytes);
	});

	it("CachedSnapshotObjectStore tracks bytes incrementally in O(1) per put without scanning the whole cache on every write", async () => {
		const origin = new LocalSnapshotObjectStore(join(tempDir, "incremental-cache-origin"));
		const cached = new CachedSnapshotObjectStore(origin, {
			cacheDir: join(tempDir, "incremental-cache-dir"),
			cacheMaxBytes: 512 * 1024 * 1024,
			writeThrough: true,
		});

		let evictCalls = 0;
		const origEvict = cached.evictIfNeeded.bind(cached);
		cached.evictIfNeeded = async () => {
			evictCalls += 1;
			return origEvict();
		};

		// 120 puts under a 512 MiB cap must trigger only 1 initial calibration scan (NOT 120 O(N²) scans!)
		for (let i = 0; i < 120; i++) {
			const data = new TextEncoder().encode(`incremental-cache-object-${i}-${"x".repeat(256)}`);
			const sha = sha256Bytes(data);
			const res = await cached.putIfAbsent(dataObjectKey(sha), data, { sha256: sha, size: data.byteLength });
			assert.equal(res.created, true);
		}
		assert.equal(evictCalls, 1, "expected only 1 initial calibration scan across 120 puts well under cacheMaxBytes");
		const stats = await cached.cacheStats();
		assert.equal(stats.files, 120);

		// Tight cap must STILL trigger eviction immediately when incremental estimatedBytes exceeds cacheMaxBytes!
		const tight = new CachedSnapshotObjectStore(origin, {
			cacheDir: join(tempDir, "incremental-cache-tight"),
			cacheMaxBytes: 1200,
			writeThrough: true,
		});
		for (let i = 0; i < 6; i++) {
			const data = new Uint8Array(500).fill(0x20 + i);
			const sha = sha256Bytes(data);
			await tight.putIfAbsent(dataObjectKey(sha), data, { sha256: sha, size: data.byteLength });
		}
		const tightStats = await tight.cacheStats();
		assert.ok(tightStats.bytes <= 1200, `expected tight cache <= 1200 bytes, got ${tightStats.bytes}`);
	});
	it("downloads an object larger than the cache can keep straight to its destination when the caller names its size", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const destinations: string[] = [];
		const counted: SnapshotObjectStore = Object.assign(Object.create(raw) as SnapshotObjectStore, {
			getToFile: (k: string, dest: string, o?: Parameters<SnapshotObjectStore["getToFile"]>[2]) => {
				destinations.push(dest);
				return raw.getToFile(k, dest, o);
			},
		});
		const payload = randomBytes(4096);
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);
		await raw.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		const cached = new CachedSnapshotObjectStore(counted, { cacheDir: join(tempDir, "cache"), cacheMaxBytes: 1024 });

		const big = join(tempDir, "out", "big.bin");
		assert.equal(await cached.getToFile(key, big, { expectedSha256: hash, sizeBytes: payload.byteLength }), true);
		assert.deepEqual(destinations, [big]);
		assert.deepEqual(await readFile(big), payload);

		const viaCache = join(tempDir, "out", "via-cache.bin");
		assert.equal(await cached.getToFile(key, viaCache, { expectedSha256: hash }), true);
		assert.equal(destinations.length, 2);
		assert.notEqual(destinations[1], viaCache, "without a size, the read goes through a staging file in the cache");
		assert.deepEqual(await readFile(viaCache), payload);
	});

	it("keeps an object exactly as large as the cache's limit in the cache, and reads one without any options", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const destinations: string[] = [];
		const counted: SnapshotObjectStore = Object.assign(Object.create(raw) as SnapshotObjectStore, {
			getToFile: (k: string, dest: string, o?: Parameters<SnapshotObjectStore["getToFile"]>[2]) => {
				destinations.push(dest);
				return raw.getToFile(k, dest, o);
			},
		});
		const payload = randomBytes(1024);
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);
		await raw.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
		const cached = new CachedSnapshotObjectStore(counted, { cacheDir: join(tempDir, "cache"), cacheMaxBytes: 1024 });

		const atLimit = join(tempDir, "out", "at-limit.bin");
		assert.equal(await cached.getToFile(key, atLimit, { expectedSha256: hash, sizeBytes: 1024 }), true);
		assert.equal(destinations.length, 1);
		assert.notEqual(destinations[0], atLimit, "an object the cache can keep goes through it");
		assert.deepEqual(await readFile(atLimit), payload);

		const noOptions = join(tempDir, "out", "no-options.bin");
		assert.equal(await cached.getToFile(key, noOptions), true);
		assert.deepEqual(await readFile(noOptions), payload);
	});
});
