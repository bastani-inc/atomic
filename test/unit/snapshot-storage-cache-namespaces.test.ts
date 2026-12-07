import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { CachedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/cache.js";
import { EncryptedSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/encryption.js";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/registry.js";
import {
	sha256Bytes,
	verifyFileIntegrity,
	writeStreamToFileAtomic,
} from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	manifestObjectKey,
	type OpenSnapshotObjectStoreOptions,
	type SnapshotObjectStore,
	snapshotCacheNamespace,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { SnapshotVerifiedMemo } from "../../packages/coding-agent/src/core/snapshot-storage/verified-memo.js";
import { probeSnapshotStorage } from "../../packages/coding-agent/src/core/snapshot-storage/verify.js";

interface CallCounts {
	put: number;
	get: number;
	getToFile: number;
}

/** Forwards every required store method to `inner` and leaves out the optional `writeProbe` and `putConditional`. */
function forwardingStore(
	inner: SnapshotObjectStore,
	overrides: Partial<SnapshotObjectStore> = {},
	counts?: CallCounts,
): SnapshotObjectStore {
	return {
		storageType: inner.storageType,
		url: inner.url,
		putIfAbsent: (key, source, options) => {
			if (counts) counts.put += 1;
			return inner.putIfAbsent(key, source, options);
		},
		head: (key, options) => inner.head(key, options),
		get: (key, options) => {
			if (counts) counts.get += 1;
			return inner.get(key, options);
		},
		getToFile: (key, dest, options) => {
			if (counts) counts.getToFile += 1;
			return inner.getToFile(key, dest, options);
		},
		listPage: (prefix, options) => inner.listPage(prefix, options),
		list: (prefix, options) => inner.list(prefix, options),
		deleteMany: (keys, options) => inner.deleteMany(keys, options),
		touch: (key, options) => inner.touch(key, options),
		getHead: (chainId, options) => inner.getHead(chainId, options),
		compareAndSwapHead: (chainId, next, options) => inner.compareAndSwapHead(chainId, next, options),
		close: () => inner.close(),
		...overrides,
	};
}

function isStoreError(code: string): (error: unknown) => boolean {
	return (error: unknown) => error instanceof SnapshotStoreError && error.code === code;
}

function accessDenied(storageUrl: string): SnapshotStoreError {
	return new SnapshotStoreError({
		code: "access-denied",
		storageUrl,
		summary: "read denied",
		hint: "The credential cannot read this prefix.",
		retryable: false,
	});
}

async function listFilesRecursive(dir: string): Promise<string[]> {
	const out: string[] = [];
	let entries: import("node:fs").Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...(await listFilesRecursive(full)));
		else out.push(full);
	}
	return out;
}

describe("snapshot read-through cache keys and per-location namespaces", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-cache-ns-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("refuses an expectedSha256 that is not 64 lowercase hex before touching the cache or the store", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const counts: CallCounts = { put: 0, get: 0, getToFile: 0 };
		const cacheDir = join(tempDir, "a", "b", "cache");
		const cached = new CachedSnapshotObjectStore(forwardingStore(raw, {}, counts), { cacheDir });

		const payload = new TextEncoder().encode("payload for the escape test");
		const sha = sha256Bytes(payload);
		await raw.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });

		// A file outside the cache directory that a path built from "../../victim" can reach.
		const victim = join(tempDir, "a", "victim");
		await mkdir(dirname(victim), { recursive: true });
		await writeFile(victim, "keep me");

		for (const bad of ["../../victim", sha.toUpperCase(), `${sha}0`, ""]) {
			await assert.rejects(
				() => cached.get(dataObjectKey(sha), { expectedSha256: bad }),
				isStoreError("invalid-key"),
			);
			await assert.rejects(
				() => cached.getToFile(dataObjectKey(sha), join(tempDir, "out.bin"), { expectedSha256: bad }),
				isStoreError("invalid-key"),
			);
			await assert.rejects(
				() => cached.putIfAbsent("manifests/m.json", payload, { sha256: bad, size: payload.byteLength }),
				isStoreError("invalid-key"),
			);
		}

		assert.equal(await readFile(victim, "utf8"), "keep me");
		assert.deepEqual(counts, { put: 0, get: 0, getToFile: 0 });
		assert.equal(existsSync(join(tempDir, "out.bin")), false);
		assert.deepEqual(await listFilesRecursive(cacheDir), []);
	});

	it("refuses an invalid object key even when the cache already holds the requested digest", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const counts: CallCounts = { put: 0, get: 0, getToFile: 0 };
		const cached = new CachedSnapshotObjectStore(forwardingStore(raw, {}, counts), {
			cacheDir: join(tempDir, "cache"),
		});
		const payload = new TextEncoder().encode("cached bytes");
		const sha = sha256Bytes(payload);
		await cached.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		counts.put = 0;

		for (const badKey of ["../outside", "/abs/key", "a//b", "data/sha256/../x"]) {
			await assert.rejects(() => cached.get(badKey, { expectedSha256: sha }), isStoreError("invalid-key"));
			await assert.rejects(
				() => cached.getToFile(badKey, join(tempDir, "out.bin"), { expectedSha256: sha }),
				isStoreError("invalid-key"),
			);
		}
		assert.deepEqual(counts, { put: 0, get: 0, getToFile: 0 });
		assert.equal(existsSync(join(tempDir, "out.bin")), false);
	});

	it("never serves a data key from the cache when expectedSha256 names different content", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir: join(tempDir, "cache") });
		const p = new TextEncoder().encode("object P");
		const q = new TextEncoder().encode("object Q");
		const pSha = sha256Bytes(p);
		const qSha = sha256Bytes(q);
		await cached.putIfAbsent(dataObjectKey(pSha), p, { sha256: pSha, size: p.byteLength });
		await cached.putIfAbsent(dataObjectKey(qSha), q, { sha256: qSha, size: q.byteLength });

		await assert.rejects(() => cached.get(dataObjectKey(qSha), { expectedSha256: pSha }), isStoreError("corrupt"));
		await assert.rejects(
			() => cached.getToFile(dataObjectKey(qSha), join(tempDir, "out.bin"), { expectedSha256: pSha }),
			isStoreError("corrupt"),
		);
		assert.equal(existsSync(join(tempDir, "out.bin")), false);
	});

	it("keeps two storage locations that share one cache directory from reading each other's objects", async () => {
		const cacheDir = join(tempDir, "shared-cache");
		const rawA = new LocalSnapshotObjectStore(join(tempDir, "prefix-a"));
		const rawB = new LocalSnapshotObjectStore(join(tempDir, "prefix-b"));
		const countsB: CallCounts = { put: 0, get: 0, getToFile: 0 };
		const cachedA = new CachedSnapshotObjectStore(rawA, { cacheDir });
		const cachedB = new CachedSnapshotObjectStore(forwardingStore(rawB, {}, countsB), { cacheDir });

		const secret = new TextEncoder().encode("only prefix A holds this object");
		const sha = sha256Bytes(secret);
		await cachedA.putIfAbsent(dataObjectKey(sha), secret, { sha256: sha, size: secret.byteLength });
		assert.deepEqual(await cachedA.get(dataObjectKey(sha)), secret);

		assert.equal(await cachedB.get(dataObjectKey(sha)), undefined);
		assert.equal(await cachedB.get(dataObjectKey(sha), { range: { start: 0, endInclusive: 3 } }), undefined);
		assert.equal(await cachedB.getToFile(dataObjectKey(sha), join(tempDir, "b-out.bin")), false);
		assert.equal(existsSync(join(tempDir, "b-out.bin")), false);
		assert.ok(countsB.getToFile > 0, "prefix B must ask its own store, not answer from prefix A's cache");
	});

	it("separates locations that share a URL but use different service endpoints", async () => {
		const cacheDir = join(tempDir, "shared-cache");
		const rawA = new LocalSnapshotObjectStore(join(tempDir, "minio-a"));
		const rawB = new LocalSnapshotObjectStore(join(tempDir, "minio-b"));
		const url = "s3://snapshots/team";
		const storeA = forwardingStore(rawA, { url, cacheNamespace: "http://minio-a.internal:9000" });
		const storeB = forwardingStore(rawB, { url, cacheNamespace: "http://minio-b.internal:9000" });
		const cachedA = new CachedSnapshotObjectStore(storeA, { cacheDir });
		const cachedB = new CachedSnapshotObjectStore(storeB, { cacheDir });

		const bytes = new TextEncoder().encode("endpoint A only");
		const sha = sha256Bytes(bytes);
		await cachedA.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
		assert.deepEqual(await cachedA.get(dataObjectKey(sha)), bytes);
		assert.equal(await cachedB.get(dataObjectKey(sha)), undefined);
	});

	it("gives each service endpoint, region and encryption key its own cache space", async () => {
		const namespaceOf = async (options: Omit<OpenSnapshotObjectStoreOptions, "cacheDir">) => {
			const store = await openSnapshotObjectStore({ ...options, cacheDir: join(tempDir, "cache") });
			const namespace = snapshotCacheNamespace(store);
			await store.close();
			return namespace;
		};
		const s3 = "s3://snapshots/team";
		const names = [
			await namespaceOf({ url: s3, env: {} }),
			await namespaceOf({ url: s3, env: {}, s3: { region: "eu-west-1" } }),
			await namespaceOf({ url: s3, env: {}, s3: { endpoint: "http://minio-a.internal:9000" } }),
			await namespaceOf({ url: s3, env: {}, s3: { endpoint: "http://minio-b.internal:9000" } }),
			await namespaceOf({
				url: s3,
				env: {},
				s3: { endpoint: "http://minio-b.internal:9000", forcePathStyle: false },
			}),
			await namespaceOf({ url: "s3://snapshots/other", env: {} }),
			await namespaceOf({ url: "gs://snapshots/team", env: {} }),
			await namespaceOf({ url: "gs://snapshots/team", env: { STORAGE_EMULATOR_HOST: "http://127.0.0.1:4443" } }),
			await namespaceOf({ url: "az://account1/snapshots/team", env: {} }),
			await namespaceOf({
				url: "az://account1/snapshots/team",
				env: {},
				azure: { endpoint: "http://127.0.0.1:10000/account1" },
			}),
			await namespaceOf({
				url: s3,
				env: {},
				encryption: { mode: "aes-256-gcm", key: new Uint8Array(32).fill(1) },
			}),
			await namespaceOf({
				url: s3,
				env: {},
				encryption: { mode: "aes-256-gcm", key: new Uint8Array(32).fill(2) },
			}),
		];
		for (const name of names) assert.match(name, /^[0-9a-f]{64}$/u);
		assert.equal(new Set(names).size, names.length);
		assert.equal(
			await namespaceOf({ url: s3, env: { AWS_ENDPOINT_URL_S3: "http://minio-a.internal:9000" } }),
			names[2],
			"the endpoint from the environment and from settings name the same location",
		);
	});

	it("trims trailing slashes on Azure and GCS endpoints identically and in linear time", async () => {
		const plain = await openSnapshotObjectStore({
			url: "az://account1/snapshots/team",
			env: {},
			azure: { endpoint: "http://127.0.0.1:10000/account1" },
		});
		const trailing = await openSnapshotObjectStore({
			url: "az://account1/snapshots/team",
			env: {},
			azure: { endpoint: "http://127.0.0.1:10000/account1///" },
		});
		const fromConn = await openSnapshotObjectStore({
			url: "az://account1/snapshots/team",
			env: {
				AZURE_STORAGE_CONNECTION_STRING:
					"AccountName=account1;BlobEndpoint=http://127.0.0.1:10000/account1///;SharedAccessSignature=sv=2023-11-03",
			},
		});
		const gcsPlain = await openSnapshotObjectStore({
			url: "gs://snapshots/team",
			env: {},
			gcs: { endpoint: "http://127.0.0.1:4443" },
		});
		const gcsTrailing = await openSnapshotObjectStore({
			url: "gs://snapshots/team",
			env: { STORAGE_EMULATOR_HOST: "http://127.0.0.1:4443///" },
		});
		try {
			assert.equal(plain.cacheNamespace, "http://127.0.0.1:10000/account1");
			assert.equal(trailing.cacheNamespace, "http://127.0.0.1:10000/account1");
			assert.equal(fromConn.cacheNamespace, "http://127.0.0.1:10000/account1");
			assert.equal(gcsPlain.cacheNamespace, "http://127.0.0.1:4443");
			assert.equal(gcsTrailing.cacheNamespace, "http://127.0.0.1:4443");
		} finally {
			await plain.close();
			await trailing.close();
			await fromConn.close();
			await gcsPlain.close();
			await gcsTrailing.close();
		}

		const adversarial = `https://example.invalid/${"/".repeat(80_000)}x`;
		const LINEAR_ENDPOINT_CPU_BUDGET_US = 250_000;

		const azureCpuStart = process.cpuUsage();
		const azureStore = await openSnapshotObjectStore({
			url: "az://account1/snapshots/team",
			env: {},
			azure: { endpoint: adversarial },
		});
		const azureCpu = process.cpuUsage(azureCpuStart);
		const azureCpuUs = azureCpu.user + azureCpu.system;
		try {
			assert.equal(azureStore.cacheNamespace, adversarial);
		} finally {
			await azureStore.close();
		}
		assert.ok(
			azureCpuUs < LINEAR_ENDPOINT_CPU_BUDGET_US,
			`Expected linear-time Azure endpoint normalization (< ${LINEAR_ENDPOINT_CPU_BUDGET_US} us CPU), took ${azureCpuUs} us`,
		);

		const gcsCpuStart = process.cpuUsage();
		const gcsStore = await openSnapshotObjectStore({
			url: "gs://snapshots/team",
			env: {},
			gcs: { endpoint: adversarial },
		});
		const gcsCpu = process.cpuUsage(gcsCpuStart);
		const gcsCpuUs = gcsCpu.user + gcsCpu.system;
		try {
			assert.equal(gcsStore.cacheNamespace, adversarial);
		} finally {
			await gcsStore.close();
		}
		assert.ok(
			gcsCpuUs < LINEAR_ENDPOINT_CPU_BUDGET_US,
			`Expected linear-time GCS endpoint normalization (< ${LINEAR_ENDPOINT_CPU_BUDGET_US} us CPU), took ${gcsCpuUs} us`,
		);
	});

	it("does not serve cached plaintext to a configuration without the client-side encryption key", async () => {
		const cacheDir = join(tempDir, "shared-cache");
		const origin = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const keyed = new CachedSnapshotObjectStore(
			new EncryptedSnapshotObjectStore(origin, new Uint8Array(randomBytes(32))),
			{
				cacheDir,
			},
		);
		const otherKey = new CachedSnapshotObjectStore(
			new EncryptedSnapshotObjectStore(origin, new Uint8Array(randomBytes(32))),
			{ cacheDir },
		);
		const keyless = new CachedSnapshotObjectStore(origin, { cacheDir });

		const plaintext = new TextEncoder().encode("plaintext only the key holder may read");
		const sha = sha256Bytes(plaintext);
		await keyed.putIfAbsent(dataObjectKey(sha), plaintext, { sha256: sha, size: plaintext.byteLength });
		assert.deepEqual(await keyed.get(dataObjectKey(sha)), plaintext);

		// Neither finds the object, whose stored name only the key holder can compute, and the shared cache answers
		// neither with the plaintext it holds for the key holder.
		assert.equal(await keyless.get(dataObjectKey(sha)), undefined);
		assert.equal(await otherKey.get(dataObjectKey(sha)), undefined);
	});

	it("reads an object larger than cacheMaxBytes from the store after the cache evicts it", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir: join(tempDir, "cache"), cacheMaxBytes: 100 });
		const big = new Uint8Array(400).fill(0x61);
		const sha = sha256Bytes(big);
		await raw.putIfAbsent(dataObjectKey(sha), big, { sha256: sha, size: big.byteLength });

		assert.deepEqual(await cached.get(dataObjectKey(sha)), big);
		assert.deepEqual(
			await cached.get(dataObjectKey(sha), { range: { start: 10, endInclusive: 12 } }),
			new Uint8Array([0x61, 0x61, 0x61]),
		);
		const out = join(tempDir, "big.bin");
		assert.equal(await cached.getToFile(dataObjectKey(sha), out), true);
		assert.deepEqual(new Uint8Array(await readFile(out)), big);
	});

	it("serves an object just over cacheMaxBytes once without keeping it or evicting other entries", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const counts: CallCounts = { put: 0, get: 0, getToFile: 0 };
		const cacheDir = join(tempDir, "cache");
		const cached = new CachedSnapshotObjectStore(forwardingStore(raw, {}, counts), { cacheDir, cacheMaxBytes: 1000 });
		const small = new Uint8Array(300).fill(0x01);
		const smallSha = sha256Bytes(small);
		await cached.putIfAbsent(dataObjectKey(smallSha), small, { sha256: smallSha, size: small.byteLength });
		const big = new Uint8Array(1001).fill(0x02);
		const bigSha = sha256Bytes(big);
		await raw.putIfAbsent(dataObjectKey(bigSha), big, { sha256: bigSha, size: big.byteLength });

		const out = join(tempDir, "big.bin");
		assert.equal(await cached.getToFile(dataObjectKey(bigSha), out, { expectedSha256: bigSha }), true);
		assert.deepEqual(new Uint8Array(await readFile(out)), big);
		assert.equal(counts.getToFile, 1, "the object over the cap is downloaded once");

		const files = await listFilesRecursive(cacheDir);
		assert.deepEqual(
			files.map((file) => file.slice(-64)),
			[smallSha],
			"the small entry stays cached and the object over the cap is not kept",
		);
	});

	it("does not evict an entry another read is still copying when concurrent reads exceed the cap", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir: join(tempDir, "cache"), cacheMaxBytes: 1000 });
		const objects = [new Uint8Array(600).fill(0x0a), new Uint8Array(600).fill(0x0b), new Uint8Array(600).fill(0x0c)];
		for (const bytes of objects) {
			const sha = sha256Bytes(bytes);
			await raw.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
		}
		const results = await Promise.all(
			objects.map((bytes, i) => cached.getToFile(dataObjectKey(sha256Bytes(bytes)), join(tempDir, `out-${i}.bin`))),
		);
		assert.deepEqual(results, [true, true, true]);
		for (const [i, bytes] of objects.entries()) {
			assert.deepEqual(new Uint8Array(await readFile(join(tempDir, `out-${i}.bin`))), bytes);
		}
		const stats = await cached.cacheStats();
		assert.ok(stats.bytes <= 1000, `kept ${stats.bytes} bytes after the reads finished; the cap is 1000`);
	});

	it("refuses an invalid key on writes before calling the store", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const counts: CallCounts = { put: 0, get: 0, getToFile: 0 };
		const lenient = forwardingStore(raw, { putIfAbsent: async () => ({ created: true, bytes: 1 }) }, counts);
		const cached = new CachedSnapshotObjectStore(lenient, { cacheDir: join(tempDir, "cache") });
		const payload = new TextEncoder().encode("x");
		const sha = sha256Bytes(payload);
		for (const badKey of ["../outside", "/abs/key", "a//b", "data/sha256/../x", ""]) {
			await assert.rejects(
				() => cached.putIfAbsent(badKey, payload, { sha256: sha, size: payload.byteLength }),
				isStoreError("invalid-key"),
			);
		}
		assert.deepEqual(counts, { put: 0, get: 0, getToFile: 0 });
		assert.deepEqual(await listFilesRecursive(join(tempDir, "cache")), []);
	});

	it("answers a key that names no content from the store, never from another key's cached bytes", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir: join(tempDir, "cache") });
		const manifest = new TextEncoder().encode('{"version":3}');
		const sha = sha256Bytes(manifest);
		await cached.putIfAbsent(manifestObjectKey("present"), manifest, { sha256: sha, size: manifest.byteLength });
		assert.deepEqual(await cached.get(manifestObjectKey("present"), { expectedSha256: sha }), manifest);

		assert.equal(await cached.get(manifestObjectKey("absent"), { expectedSha256: sha }), undefined);
		assert.equal(
			await cached.getToFile(manifestObjectKey("absent"), join(tempDir, "absent.json"), { expectedSha256: sha }),
			false,
		);
	});

	it.skipIf(process.platform === "win32")(
		"never evicts or counts files through a linked stores directory",
		async () => {
			const outside = join(tempDir, "outside");
			const fakeShard = join(outside, "a".repeat(64), "aa");
			await mkdir(fakeShard, { recursive: true });
			const victim = join(fakeShard, "a".repeat(64));
			await writeFile(victim, new Uint8Array(500));
			const cacheDir = join(tempDir, "cache");
			await mkdir(cacheDir, { recursive: true });
			await symlink(outside, join(cacheDir, "stores"), "dir");

			const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
			const cached = new CachedSnapshotObjectStore(raw, { cacheDir, cacheMaxBytes: 100 });
			const payload = new Uint8Array(80).fill(7);
			const sha = sha256Bytes(payload);
			await cached.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
			assert.deepEqual(await cached.get(dataObjectKey(sha)), payload);
			await cached.evictIfNeeded();

			assert.equal((await stat(victim)).size, 500);
			assert.equal((await cached.cacheStats()).files, 0);
		},
	);

	it("keeps an object over the cap out of eviction while it is being read", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const big = new Uint8Array(1001).fill(0x0e);
		const bigSha = sha256Bytes(big);
		const small = new Uint8Array(300).fill(0x0f);
		const smallSha = sha256Bytes(small);
		const other = new Uint8Array(600).fill(0x10);
		const otherSha = sha256Bytes(other);
		for (const [bytes, sha] of [
			[big, bigSha],
			[other, otherSha],
		] as const) {
			await raw.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
		}
		let releaseBig: () => void = () => {};
		const bigHeld = new Promise<void>((resolve) => {
			releaseBig = resolve;
		});
		let bigDownloaded: () => void = () => {};
		const bigStaged = new Promise<void>((resolve) => {
			bigDownloaded = resolve;
		});
		const gated = forwardingStore(raw, {
			getToFile: async (key, dest, options) => {
				const found = await raw.getToFile(key, dest, options);
				if (key === dataObjectKey(bigSha)) {
					bigDownloaded();
					await bigHeld;
				}
				return found;
			},
		});
		const cacheDir = join(tempDir, "cache");
		const cached = new CachedSnapshotObjectStore(gated, { cacheDir, cacheMaxBytes: 1000 });
		await cached.putIfAbsent(dataObjectKey(smallSha), small, { sha256: smallSha, size: small.byteLength });

		const bigRead = cached.getToFile(dataObjectKey(bigSha), join(tempDir, "big.bin"));
		await bigStaged;
		assert.equal(await cached.getToFile(dataObjectKey(otherSha), join(tempDir, "other.bin")), true);
		await cached.evictIfNeeded();
		releaseBig();
		assert.equal(await bigRead, true);

		assert.deepEqual(new Uint8Array(await readFile(join(tempDir, "big.bin"))), big);
		const kept = (await listFilesRecursive(cacheDir)).map((file) => file.slice(-64)).sort();
		assert.deepEqual(kept, [otherSha, smallSha].sort());
	});

	it("reads with its own store when a download it joined fails for another reader", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const payload = new TextEncoder().encode("one location, two credentials");
		const sha = sha256Bytes(payload);
		await raw.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		let enterDenied: () => void = () => {};
		const deniedEntered = new Promise<void>((resolve) => {
			enterDenied = resolve;
		});
		let releaseDenied: () => void = () => {};
		const deniedHeld = new Promise<void>((resolve) => {
			releaseDenied = resolve;
		});
		const revoked = forwardingStore(raw, {
			getToFile: async () => {
				enterDenied();
				await deniedHeld;
				throw accessDenied(raw.url);
			},
		});
		const cacheDir = join(tempDir, "cache");
		const cachedA = new CachedSnapshotObjectStore(revoked, { cacheDir });
		const cachedB = new CachedSnapshotObjectStore(forwardingStore(raw), { cacheDir });

		const readA = cachedA.get(dataObjectKey(sha));
		await deniedEntered;
		const readB = cachedB.get(dataObjectKey(sha));
		await new Promise((resolve) => setTimeout(resolve, 100));
		releaseDenied();
		await assert.rejects(readA, isStoreError("access-denied"));
		assert.deepEqual(await readB, payload);
	});

	it("lets a reader that joined another reader's download cancel on its own", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const payload = new TextEncoder().encode("shared download");
		const sha = sha256Bytes(payload);
		await raw.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		let entered: () => void = () => {};
		const downloadStarted = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const slow = forwardingStore(raw, {
			getToFile: async (key, dest, options) => {
				entered();
				await held;
				return raw.getToFile(key, dest, options);
			},
		});
		const cacheDir = join(tempDir, "cache");
		const cachedA = new CachedSnapshotObjectStore(slow, { cacheDir });
		const cachedB = new CachedSnapshotObjectStore(forwardingStore(raw), { cacheDir });
		const readA = cachedA.get(dataObjectKey(sha));
		await downloadStarted;
		const controller = new AbortController();
		const readB = cachedB.get(dataObjectKey(sha), { signal: controller.signal });
		await new Promise((resolve) => setTimeout(resolve, 100));
		controller.abort(new Error("reader B cancelled"));
		await assert.rejects(readB, /reader B cancelled/u);
		release();
		assert.deepEqual(await readA, payload);
	});

	it("asks its own store when a download it joined found nothing for another reader", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const payload = new TextEncoder().encode("visible to B only");
		const sha = sha256Bytes(payload);
		await raw.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		let entered: () => void = () => {};
		const downloadStarted = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const hidden = forwardingStore(raw, {
			getToFile: async () => {
				entered();
				await held;
				return false;
			},
		});
		const cacheDir = join(tempDir, "cache");
		const cachedA = new CachedSnapshotObjectStore(hidden, { cacheDir });
		const cachedB = new CachedSnapshotObjectStore(forwardingStore(raw), { cacheDir });
		const readA = cachedA.get(dataObjectKey(sha));
		await downloadStarted;
		const readB = cachedB.get(dataObjectKey(sha));
		await new Promise((resolve) => setTimeout(resolve, 100));
		release();
		assert.equal(await readA, undefined);
		assert.deepEqual(await readB, payload);
	});

	it.skipIf(process.platform === "win32")(
		"never uses a cache directory swapped for a link after first use",
		async () => {
			const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
			const cacheDir = join(tempDir, "cache");
			const cached = new CachedSnapshotObjectStore(raw, { cacheDir });
			const first = new TextEncoder().encode("first");
			const firstSha = sha256Bytes(first);
			const second = new TextEncoder().encode("second");
			const secondSha = sha256Bytes(second);
			for (const [bytes, sha] of [
				[first, firstSha],
				[second, secondSha],
			] as const) {
				await raw.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
			}
			assert.deepEqual(await cached.get(dataObjectKey(firstSha)), first);

			const outside = join(tempDir, "outside");
			await mkdir(outside, { recursive: true });
			await rename(cacheDir, join(tempDir, "old-cache"));
			await symlink(outside, cacheDir, "dir");

			assert.deepEqual(await cached.get(dataObjectKey(secondSha)), second);
			assert.deepEqual(await cached.get(dataObjectKey(firstSha)), first);
			await cached.evictIfNeeded();
			assert.deepEqual(await listFilesRecursive(outside), []);
		},
	);

	it("rejects an already-cancelled read even when the object is cached", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir: join(tempDir, "cache") });
		const payload = new TextEncoder().encode("cached and cancelled");
		const sha = sha256Bytes(payload);
		await cached.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });
		assert.deepEqual(await cached.get(dataObjectKey(sha)), payload);
		const controller = new AbortController();
		controller.abort(new Error("caller cancelled"));
		await assert.rejects(cached.get(dataObjectKey(sha), { signal: controller.signal }), /caller cancelled/u);
		await assert.rejects(
			cached.get(dataObjectKey(sha), { signal: controller.signal, range: { start: 0, endInclusive: 3 } }),
			/caller cancelled/u,
		);
		await assert.rejects(
			cached.getToFile(dataObjectKey(sha), join(tempDir, "cancelled.bin"), { signal: controller.signal }),
			/caller cancelled/u,
		);
		assert.equal(existsSync(join(tempDir, "cancelled.bin")), false);
	});

	it("skips the cache, without recreating it, when the bound cache directory is removed or replaced", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const objects = ["one", "two", "three"].map((text) => new TextEncoder().encode(text));
		for (const bytes of objects) {
			const sha = sha256Bytes(bytes);
			await raw.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
		}
		const cacheDir = join(tempDir, "cache");
		const cached = new CachedSnapshotObjectStore(raw, { cacheDir });
		assert.deepEqual(await cached.get(dataObjectKey(sha256Bytes(objects[0]!))), objects[0]);

		await rm(cacheDir, { recursive: true, force: true });
		assert.deepEqual(await cached.get(dataObjectKey(sha256Bytes(objects[1]!))), objects[1]);
		assert.equal(existsSync(cacheDir), false, "a removed cache directory is not created again");

		await mkdir(cacheDir, { recursive: true });
		assert.deepEqual(await cached.get(dataObjectKey(sha256Bytes(objects[2]!))), objects[2]);
		assert.deepEqual(await listFilesRecursive(cacheDir), [], "a different directory at the same path is not used");
	});

	it.skipIf(process.platform === "win32")(
		"keeps verified-object memo records out of a replaced cache directory",
		async () => {
			const cacheDir = join(tempDir, "memo-cache");
			const memo = new SnapshotVerifiedMemo("location-1", cacheDir);
			const sha = "b".repeat(64);
			await memo.record("data/one", sha, 1, '"etag-1"');
			assert.equal((await listFilesRecursive(join(cacheDir, "verified-memo"))).length, 1);

			const outside = join(tempDir, "outside");
			await mkdir(outside, { recursive: true });
			await rename(cacheDir, join(tempDir, "old-memo-cache"));
			await symlink(outside, cacheDir, "dir");
			await memo.record("data/two", sha, 1, '"etag-2"');
			assert.deepEqual(await listFilesRecursive(outside), []);
		},
	);

	it.skipIf(process.platform === "win32")("never trusts a verified-object memo file that is a link", async () => {
		const cacheDir = join(tempDir, "memo-cache");
		const sha = "c".repeat(64);
		await new SnapshotVerifiedMemo("location-1", cacheDir).record("data/one", sha, 1, '"etag-1"');
		const [memoFile] = await listFilesRecursive(join(cacheDir, "verified-memo"));
		assert.ok(memoFile !== undefined);
		const elsewhere = join(tempDir, "forged-record.json");
		await writeFile(elsewhere, await readFile(memoFile));
		await rm(memoFile);
		await symlink(elsewhere, memoFile, "file");
		assert.equal(await new SnapshotVerifiedMemo("location-1", cacheDir).has("data/one", sha, 1, '"etag-1"'), false);
	});

	it.skipIf(process.platform === "win32")(
		"never follows a symlink swapped into place during verified-object memo lookup, refuses FIFOs and oversized files, and replaces symlinks without modifying their targets",
		async () => {
			const cacheDir = join(tempDir, "memo-race");
			const forgedSha = "d".repeat(64);
			const benignSha = "e".repeat(64);
			await new SnapshotVerifiedMemo("location-1", cacheDir).record("data/race", forgedSha, 1, '"etag-race"');
			const [memoFile] = await listFilesRecursive(join(cacheDir, "verified-memo"));
			assert.ok(memoFile !== undefined);
			const forgedPath = join(tempDir, "forged-target.json");
			const benignPath = join(tempDir, "benign-record.json");
			await writeFile(forgedPath, await readFile(memoFile));
			await new SnapshotVerifiedMemo("location-1", cacheDir).record("data/race", benignSha, 1, '"etag-other"');
			await writeFile(benignPath, await readFile(memoFile));

			const linkScratch = `${memoFile}.swap-link`;
			const fileScratch = `${memoFile}.swap-file`;
			let flipping = true;
			const flipper = (async () => {
				let turn = 0;
				while (flipping) {
					turn += 1;
					try {
						if (turn % 2 === 0) {
							await rm(linkScratch, { force: true });
							await symlink(forgedPath, linkScratch, "file");
							await rename(linkScratch, memoFile);
						} else {
							await writeFile(fileScratch, await readFile(benignPath));
							await rename(fileScratch, memoFile);
						}
					} catch {
						// Ignore transient cleanup errors while racing.
					}
					await new Promise((resolve) => setImmediate(resolve));
				}
			})();
			try {
				for (let i = 0; i < 150; i += 1) {
					const hit = await new SnapshotVerifiedMemo("location-1", cacheDir).has(
						"data/race",
						forgedSha,
						1,
						'"etag-race"',
					);
					assert.equal(hit, false, `memo followed swapped symlink on iteration ${i}`);
				}
			} finally {
				flipping = false;
				await flipper;
				await rm(linkScratch, { force: true });
				await rm(fileScratch, { force: true });
			}

			// Named pipe (FIFO) does not block and returns false.
			await rm(memoFile, { force: true });
			execFileSync("mkfifo", [memoFile]);
			assert.equal(
				await new SnapshotVerifiedMemo("location-1", cacheDir).has("data/race", forgedSha, 1, '"etag-race"'),
				false,
			);

			// Oversized memo file (> 64 KiB) is refused.
			await rm(memoFile, { force: true });
			await writeFile(memoFile, " ".repeat(70 * 1024));
			assert.equal(
				await new SnapshotVerifiedMemo("location-1", cacheDir).has("data/race", forgedSha, 1, '"etag-race"'),
				false,
			);

			// Recording over a symlink at the target replaces the symlink without modifying its target.
			const victim = join(tempDir, "victim.json");
			await writeFile(victim, "untouched");
			await rm(memoFile, { force: true });
			await symlink(victim, memoFile, "file");
			await new SnapshotVerifiedMemo("location-1", cacheDir).record("data/race", benignSha, 1, '"etag-new"');
			assert.equal(await readFile(victim, "utf8"), "untouched");
			const st = await lstat(memoFile);
			assert.equal(st.isSymbolicLink(), false);
			assert.equal(st.isFile(), true);
			assert.equal(st.mode & 0o077, 0);
			const entries = await readdir(join(cacheDir, "verified-memo"));
			assert.equal(
				entries.some((entry) => entry.endsWith(".tmp")),
				false,
			);
		},
	);

	it("lets a probe waiting behind another probe of the same storage cancel on its own", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered: () => void = () => {};
		const firstWriting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const slow = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				entered();
				await held;
				await raw.writeProbe(payload, signal);
			},
		});
		const first = probeSnapshotStorage(slow);
		await firstWriting;
		const controller = new AbortController();
		const second = probeSnapshotStorage(slow, { signal: controller.signal });
		controller.abort(new Error("second probe cancelled"));
		await assert.rejects(second, /second probe cancelled/u);
		release();
		assert.equal((await first).ok, true);
	});

	it("releases the in-flight probe slot when an active probe throws so a waiting probe runs and succeeds", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let releaseFirst: () => void = () => {};
		const holdFirst = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let enteredFirst: () => void = () => {};
		const firstStarted = new Promise<void>((resolve) => {
			enteredFirst = resolve;
		});
		let probeRuns = 0;
		let urlReads = 0;
		const flakyUrlStore = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				probeRuns += 1;
				if (probeRuns === 1) {
					enteredFirst();
					await holdFirst;
				}
				await raw.writeProbe(payload, signal);
			},
		});
		Object.defineProperty(flakyUrlStore, "url", {
			get: () => {
				urlReads += 1;
				if (urlReads === 3) throw new Error("unexpected probe error");
				return raw.url;
			},
		});

		const first = probeSnapshotStorage(flakyUrlStore);
		await firstStarted;
		const second = probeSnapshotStorage(flakyUrlStore);
		releaseFirst();

		await assert.rejects(first, /unexpected probe error/u);
		const secondResult = await second;
		assert.equal(secondResult.ok, true, secondResult.message);
		assert.equal(probeRuns, 2);
	});

	it("keeps a third probe serialized behind the active probe after a waiting second probe cancels", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let releaseFirst: () => void = () => {};
		const holdFirst = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		let enteredFirst: () => void = () => {};
		const firstStarted = new Promise<void>((resolve) => {
			enteredFirst = resolve;
		});
		let active = 0;
		let maxActive = 0;
		let runs = 0;
		const serialized = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				active += 1;
				maxActive = Math.max(maxActive, active);
				runs += 1;
				try {
					if (runs === 1) {
						enteredFirst();
						await holdFirst;
					}
					await raw.writeProbe(payload, signal);
				} finally {
					active -= 1;
				}
			},
		});

		const first = probeSnapshotStorage(serialized);
		await firstStarted;
		const secondStop = new AbortController();
		const second = probeSnapshotStorage(serialized, { signal: secondStop.signal });
		secondStop.abort(new Error("second cancelled"));
		await assert.rejects(second, /second cancelled/u);

		const third = probeSnapshotStorage(serialized);
		await Promise.resolve();
		assert.equal(maxActive, 1);

		releaseFirst();
		const [firstResult, thirdResult] = await Promise.all([first, third]);
		assert.equal(firstResult.ok, true, firstResult.message);
		assert.equal(thirdResult.ok, true, thirdResult.message);
		assert.equal(maxActive, 1);
		assert.equal(runs, 2);
	});

	it("applies the lower cap when two caches with different caps evict at once", async () => {
		const cacheDir = join(tempDir, "shared-cache");
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const large = new CachedSnapshotObjectStore(raw, { cacheDir, cacheMaxBytes: 1000 });
		const small = new CachedSnapshotObjectStore(raw, { cacheDir, cacheMaxBytes: 250 });
		for (let i = 0; i < 6; i++) {
			const data = new Uint8Array(100).fill(0x40 + i);
			const sha = sha256Bytes(data);
			await large.putIfAbsent(dataObjectKey(sha), data, { sha256: sha, size: data.byteLength });
		}
		await Promise.all([large.evictIfNeeded(), small.evictIfNeeded()]);
		const stats = await small.cacheStats();
		assert.ok(stats.bytes <= 250, `${stats.bytes} cached bytes remain under a 250-byte cap`);
	});

	it.skipIf(process.platform === "win32")(
		"checks the cache directories again on every operation, not only the first",
		async () => {
			const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
			const cacheDir = join(tempDir, "cache");
			const cached = new CachedSnapshotObjectStore(raw, { cacheDir });
			const first = new TextEncoder().encode("first object");
			const firstSha = sha256Bytes(first);
			const second = new TextEncoder().encode("second object");
			const secondSha = sha256Bytes(second);
			for (const [bytes, sha] of [
				[first, firstSha],
				[second, secondSha],
			] as const) {
				await raw.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
			}
			assert.deepEqual(await cached.get(dataObjectKey(firstSha)), first);

			const outside = join(tempDir, "outside");
			await mkdir(outside, { recursive: true });
			await rename(join(cacheDir, "stores"), join(tempDir, "old-stores"));
			await symlink(outside, join(cacheDir, "stores"), "dir");

			assert.deepEqual(await cached.get(dataObjectKey(firstSha)), first);
			assert.deepEqual(await cached.get(dataObjectKey(secondSha)), second);
			assert.deepEqual(await listFilesRecursive(outside), []);
		},
	);

	it("keeps cacheMaxBytes as the total across every location sharing the cache directory", async () => {
		const cacheDir = join(tempDir, "shared-cache");
		const cachedA = new CachedSnapshotObjectStore(new LocalSnapshotObjectStore(join(tempDir, "a")), {
			cacheDir,
			cacheMaxBytes: 250,
		});
		const cachedB = new CachedSnapshotObjectStore(new LocalSnapshotObjectStore(join(tempDir, "b")), {
			cacheDir,
			cacheMaxBytes: 250,
		});
		for (let i = 0; i < 4; i++) {
			const data = new Uint8Array(100).fill(i + 1);
			const sha = sha256Bytes(data);
			const store = i % 2 === 0 ? cachedA : cachedB;
			await store.putIfAbsent(dataObjectKey(sha), data, { sha256: sha, size: data.byteLength });
			const kept = await listFilesRecursive(cacheDir);
			let keptBytes = 0;
			for (const file of kept) keptBytes += (await stat(file)).size;
			assert.ok(keptBytes <= 250, `after put ${i + 1}: ${keptBytes} cached bytes exceed the 250-byte cap`);
		}
		const files = await listFilesRecursive(cacheDir);
		let total = 0;
		for (const file of files) total += (await stat(file)).size;
		assert.ok(total <= 250, `expected at most 250 cached bytes across locations, got ${total}`);
		const stats = await cachedB.cacheStats();
		assert.equal(stats.bytes, total);
	});

	it("does not report read access from bytes the cache kept during the probe", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const denyRead = forwardingStore(raw, {
			get: async () => {
				throw accessDenied(raw.url);
			},
			getToFile: async () => {
				throw accessDenied(raw.url);
			},
		});
		const cached = new CachedSnapshotObjectStore(denyRead, { cacheDir: join(tempDir, "cache") });
		// A host wrapper without the optional writeProbe makes the probe write, then read back, a unique object.
		const hostWrapper = forwardingStore(cached);

		const probe = await probeSnapshotStorage(hostWrapper);
		assert.equal(probe.ok, false);
		assert.equal(probe.canWrite, true);
		assert.equal(probe.canRead, false);
		assert.equal(probe.errorCode, "access-denied");
	});

	it("passes every probe when several machines check the same storage at once", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const results = await Promise.all(Array.from({ length: 8 }, () => probeSnapshotStorage(raw)));
		for (const probe of results) {
			assert.equal(probe.ok, true, probe.message);
			assert.equal(probe.canRead, true);
			assert.equal(probe.canWrite, true);
		}
	});

	it("passes after another machine's write lands once, and names other machines when theirs keep landing", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let otherWrites = 0;
		const otherRecord = () => {
			otherWrites += 1;
			return new TextEncoder().encode(
				`${JSON.stringify({ format: "atomic-storage-probe", version: 1, nonce: `other-${otherWrites}`, writtenAt: new Date().toISOString() })}\n`,
			);
		};
		let mode: "once" | "always" = "once";
		let writes = 0;
		const racing = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				writes += 1;
				await raw.writeProbe(payload, signal);
				if (mode === "always" || writes === 1) await raw.writeProbe(otherRecord(), signal);
			},
		});
		const once = await probeSnapshotStorage(racing);
		assert.equal(once.ok, true, once.message);

		mode = "always";
		const busy = await probeSnapshotStorage(racing);
		assert.equal(busy.ok, false);
		assert.equal(busy.canRead, true);
		assert.equal(busy.canWrite, true);
		assert.match(busy.message, /another machine is probably checking the same storage/u);
	});

	it("never passes on other machines' records when its own writes are dropped", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let otherWrites = 0;
		const dropping = forwardingStore(raw, {
			writeProbe: async (_payload, signal) => {
				otherWrites += 1;
				await raw.writeProbe(
					new TextEncoder().encode(
						`${JSON.stringify({ format: "atomic-storage-probe", version: 1, nonce: `other-${otherWrites}`, writtenAt: new Date(Date.now() + 60_000).toISOString() })}\n`,
					),
					signal,
				);
			},
		});
		const probe = await probeSnapshotStorage(dropping);
		assert.equal(probe.ok, false);
	});

	it("fails when writes are acknowledged but every read returns the same recent record", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const recent = new TextEncoder().encode(
			`${JSON.stringify({ format: "atomic-storage-probe", version: 1, nonce: "cached-elsewhere", writtenAt: new Date(Date.now() - 60_000).toISOString() })}\n`,
		);
		await raw.writeProbe(recent);
		const discarding = forwardingStore(raw, { writeProbe: async () => {} });
		const probe = await probeSnapshotStorage(discarding);
		assert.equal(probe.ok, false);
		assert.equal(probe.canRead, true);
		assert.equal(probe.canWrite, true);
		assert.match(probe.message, /stale data/u);
	});

	it("fails when a newer-looking record comes back but the object never changed", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const future = new TextEncoder().encode(
			`${JSON.stringify({ format: "atomic-storage-probe", version: 1, nonce: "clock-ahead", writtenAt: new Date(Date.now() + 3_600_000).toISOString() })}\n`,
		);
		const cachedProxy = forwardingStore(raw, {
			writeProbe: (payload, signal) => raw.writeProbe(payload, signal),
			get: async (key, options) => (key === ".atomic-probe" ? future : raw.get(key, options)),
			head: async (key) => ({ key, size: future.byteLength, lastModified: new Date(0), etag: '"unchanged"' }),
		});
		const probe = await probeSnapshotStorage(cachedProxy);
		assert.equal(probe.ok, false);
		assert.match(probe.message, /stale data/u);
	});

	it("never accepts this probe's own record with altered bytes", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const altering = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				const record = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
				const altered = { ...record, writtenAt: new Date(0).toISOString() };
				await raw.writeProbe(new TextEncoder().encode(`${JSON.stringify(altered)}\n`), signal);
			},
		});
		const probe = await probeSnapshotStorage(altering);
		assert.equal(probe.ok, false);
		assert.match(probe.message, /stale data/u);
	});

	it("requires a unique probe object to read back exactly as written", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const fresh = new TextEncoder().encode(
			`${JSON.stringify({ format: "atomic-storage-probe", version: 1, nonce: "someone-else", writtenAt: new Date().toISOString() })}\n`,
		);
		const substituting = forwardingStore(raw, {
			get: async (key, options) => (key.startsWith(".probe/") ? fresh : raw.get(key, options)),
		});
		const probe = await probeSnapshotStorage(substituting);
		assert.equal(probe.ok, false);
		assert.equal(probe.canRead, true);
		assert.equal(probe.canWrite, true);
	});

	it("retries and reports both rights when the probe object keeps reading back as something else", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const garbage = new TextEncoder().encode("not a probe record\n");
		let overwrites = 1;
		const flaky = forwardingStore(raw, {
			writeProbe: async (payload, signal) => {
				await raw.writeProbe(payload, signal);
				if (overwrites > 0) {
					overwrites -= 1;
					await raw.writeProbe(garbage, signal);
				}
			},
		});
		assert.equal((await probeSnapshotStorage(flaky)).ok, true);

		overwrites = 3;
		const twice = await probeSnapshotStorage(flaky);
		assert.equal(twice.ok, false);
		assert.equal(twice.canRead, true);
		assert.equal(twice.canWrite, true);
		assert.match(twice.message, /stale data/u);
		assert.doesNotMatch(twice.message, /undefined/u);
	});

	it("treats a probe record this process wrote earlier as stale, not as another machine", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		assert.equal((await probeSnapshotStorage(raw)).ok, true);
		// A proxy that acknowledges writes but keeps serving the earlier object.
		const stale = forwardingStore(raw, { writeProbe: async () => {} });
		const probe = await probeSnapshotStorage(stale);
		assert.equal(probe.ok, false);
		assert.match(probe.message, /stale data/u);
	});

	it("names the stage when the recheck fails", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		let writes = 0;
		const denySecondWrite = forwardingStore(raw, {
			writeProbe: async (_payload, signal) => {
				writes += 1;
				if (writes > 1) throw accessDenied(raw.url);
				await raw.writeProbe(new TextEncoder().encode("garbage\n"), signal);
			},
		});
		const probe = await probeSnapshotStorage(denySecondWrite);
		assert.equal(probe.ok, false);
		assert.equal(probe.canRead, true);
		assert.equal(probe.canWrite, true);
		assert.equal(probe.errorCode, "access-denied");
		assert.match(probe.message, /writing the probe object again failed/u);
	});

	it("probes a cached custom store that has no fixed-key writeProbe", async () => {
		const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
		const cached = new CachedSnapshotObjectStore(forwardingStore(raw), { cacheDir: join(tempDir, "cache") });
		const probe = await probeSnapshotStorage(cached);
		assert.equal(probe.ok, true, probe.message);
		assert.equal(probe.canRead, true);
		assert.equal(probe.canWrite, true);
		assert.deepEqual(await listFilesRecursive(join(tempDir, "cache")), []);
	});

	it.skipIf(process.platform === "win32")(
		"never follows a cache directory that links outside the cache root",
		async () => {
			const raw = new LocalSnapshotObjectStore(join(tempDir, "origin"));
			const cacheDir = join(tempDir, "cache");
			const cached = new CachedSnapshotObjectStore(raw, { cacheDir });
			const payload = new TextEncoder().encode("served from the store");
			const sha = sha256Bytes(payload);
			await raw.putIfAbsent(dataObjectKey(sha), payload, { sha256: sha, size: payload.byteLength });

			const outside = join(tempDir, "outside");
			await mkdir(outside, { recursive: true });
			await writeFile(join(outside, sha), "not the object");
			const shardDir = join(cacheDir, "stores", snapshotCacheNamespace(raw), sha.slice(0, 2));
			await mkdir(dirname(shardDir), { recursive: true });
			await symlink(outside, shardDir, "dir");

			assert.deepEqual(await cached.get(dataObjectKey(sha)), payload);
			assert.equal(await readFile(join(outside, sha), "utf8"), "not the object");
			assert.deepEqual(await readdir(outside), [sha]);
		},
	);
});

describe("verified-object memo version tokens", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-memo-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	const sha = "a".repeat(64);

	it("matches only the exact strong ETag that was recorded, in memory and on disk", async () => {
		const memo = new SnapshotVerifiedMemo("location-1", tempDir);
		await memo.record("data/k", sha, 10, '"0x8DCAbC"');
		const reopened = new SnapshotVerifiedMemo("location-1", tempDir);
		for (const current of [memo, reopened]) {
			assert.equal(await current.has("data/k", sha, 10, '"0x8DCAbC"'), true);
			assert.equal(
				await current.has("data/k", sha, 10, "0x8DCAbC"),
				true,
				"an unquoted listing ETag is the same token",
			);
			assert.equal(
				await current.has("data/k", sha, 10, '"0x8dcabc"'),
				false,
				"ETags differing in case are different",
			);
			assert.equal(await current.has("data/k", sha, 10, 'W/"0x8DCAbC"'), false, "a weak validator never matches");
		}
		assert.equal(await new SnapshotVerifiedMemo("location-2", tempDir).has("data/k", sha, 10, '"0x8DCAbC"'), false);
	});

	it("never records a weak or empty version token", async () => {
		const memo = new SnapshotVerifiedMemo("location-1", tempDir);
		await memo.record("data/weak", sha, 10, 'W/"abc"');
		await memo.record("data/empty", sha, 10, '""');
		assert.equal(await memo.has("data/weak", sha, 10, 'W/"abc"'), false);
		assert.equal(await memo.has("data/weak", sha, 10, '"abc"'), false);
		assert.equal(await memo.has("data/empty", sha, 10, '""'), false);
		assert.deepEqual(await listFilesRecursive(tempDir), []);
	});
});

describe("stream helpers refuse a malformed expected SHA-256 before any file work", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-stream-sha-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("writeStreamToFileAtomic creates no directory or temporary file", async () => {
		const dest = join(tempDir, "not-created", "dest.bin");
		await assert.rejects(
			() =>
				writeStreamToFileAtomic(
					(async function* () {
						yield new Uint8Array([1, 2, 3]);
					})(),
					dest,
					{ expectedSha256: "../escape", storageUrl: "file:///x", key: "k" },
				),
			isStoreError("invalid-key"),
		);
		assert.equal(existsSync(join(tempDir, "not-created")), false);
	});

	it("verifyFileIntegrity rejects before hashing", async () => {
		await assert.rejects(
			() =>
				verifyFileIntegrity(join(tempDir, "missing.bin"), {
					expectedSha256: "ABC",
					storageUrl: "file:///x",
					key: "k",
				}),
			isStoreError("invalid-key"),
		);
	});
});

describe("read-through cache serves only verified bytes under random tampering (seeded)", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-cache-prop-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	function mulberry32(seed: number): () => number {
		let a = seed >>> 0;
		return () => {
			a = (a + 0x6d2b79f5) >>> 0;
			let t = a;
			t = Math.imul(t ^ (t >>> 15), t | 1);
			t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	for (const seed of [1, 7, 4242]) {
		it(`every read returns the named bytes, nothing, or a corrupt error (seed ${seed})`, async () => {
			const rand = mulberry32(seed);
			const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
			const cacheDir = join(tempDir, "cache");
			const rootA = join(tempDir, "a");
			const rootB = join(tempDir, "b");
			const stores = {
				a: new CachedSnapshotObjectStore(new LocalSnapshotObjectStore(rootA), { cacheDir, cacheMaxBytes: 600 }),
				b: new CachedSnapshotObjectStore(new LocalSnapshotObjectStore(rootB), { cacheDir, cacheMaxBytes: 600 }),
			};
			const payloads = Array.from({ length: 6 }, (_, i) => {
				const bytes = new Uint8Array(60 + i * 30);
				for (let j = 0; j < bytes.length; j++) bytes[j] = Math.floor(rand() * 256);
				return bytes;
			});
			const shas = payloads.map((p) => sha256Bytes(p));
			const held = { a: new Set<number>(), b: new Set<number>() };
			const originCorrupt = { a: new Set<number>(), b: new Set<number>() };

			const cacheFilesFor = async (sha: string) =>
				(await listFilesRecursive(cacheDir)).filter((file) => file.endsWith(sha));

			for (let step = 0; step < 120; step++) {
				const which = pick(["a", "b"] as const);
				const i = Math.floor(rand() * payloads.length);
				const key = dataObjectKey(shas[i]!);
				const op = pick(["put", "get", "range", "toFile", "tamper", "originCorrupt", "evict", "unlink"] as const);
				if (op === "put") {
					if (originCorrupt[which].has(i)) continue;
					await stores[which].putIfAbsent(key, payloads[i]!, { sha256: shas[i]!, size: payloads[i]!.byteLength });
					held[which].add(i);
				} else if (op === "get" || op === "range" || op === "toFile") {
					let result: Uint8Array | undefined;
					try {
						if (op === "get") {
							result = await stores[which].get(key);
						} else if (op === "range") {
							const slice = await stores[which].get(key, { range: { start: 5, endInclusive: 24 } });
							if (slice !== undefined) {
								assert.deepEqual(slice, payloads[i]!.subarray(5, 25), `seed ${seed} step ${step}: range bytes`);
							}
							result = slice === undefined ? undefined : payloads[i];
						} else {
							const out = join(tempDir, `out-${step}.bin`);
							result = (await stores[which].getToFile(key, out))
								? new Uint8Array(await readFile(out))
								: undefined;
						}
					} catch (error) {
						assert.ok(
							error instanceof SnapshotStoreError && error.code === "corrupt" && originCorrupt[which].has(i),
							`seed ${seed} step ${step}: unexpected ${String(error)}`,
						);
						continue;
					}
					if (result === undefined) {
						assert.equal(held[which].has(i), false, `seed ${seed} step ${step}: held object reported missing`);
					} else {
						assert.equal(sha256Bytes(result), shas[i], `seed ${seed} step ${step}: served other bytes`);
						assert.ok(
							held[which].has(i) || originCorrupt[which].has(i),
							`seed ${seed} step ${step}: store ${which} served an object it never held`,
						);
					}
				} else if (op === "tamper") {
					for (const file of await cacheFilesFor(shas[i]!)) {
						await chmod(file, 0o600);
						const before = await stat(file);
						const kind = pick(["overwrite", "replace", "truncate", "chmod"] as const);
						const bytes = new Uint8Array(await readFile(file));
						if (kind === "overwrite" && bytes.length > 0) {
							bytes[0] = bytes[0]! ^ 0xff;
							await writeFile(file, bytes);
							await utimes(file, before.atime, before.mtime);
						} else if (kind === "replace") {
							await writeFile(`${file}.swap`, randomBytes(bytes.length));
							await rename(`${file}.swap`, file);
						} else if (kind === "truncate") {
							await truncate(file, 0);
							await truncate(file, bytes.length);
						} else if (process.platform !== "win32") {
							await chmod(file, 0o000);
						}
					}
				} else if (op === "originCorrupt") {
					if (!held[which].has(i)) continue;
					const path = join(which === "a" ? rootA : rootB, ...key.split("/"));
					await writeFile(path, randomBytes(payloads[i]!.byteLength));
					originCorrupt[which].add(i);
					held[which].delete(i);
				} else if (op === "evict") {
					await stores[which].evictIfNeeded();
				} else {
					for (const file of await cacheFilesFor(shas[i]!)) await rm(file, { force: true });
				}
			}
		});
	}
});
