/**
 * Reusable SnapshotObjectStore conformance suite.
 *
 * Every snapshot storage implementation (local filesystem, Azure Blob / ADLS Gen2, S3 and
 * S3-compatible stores, Google Cloud Storage, and custom providers) must pass this suite.
 *
 * Each run scopes itself to a unique random sub-prefix and cleans up its objects in `afterAll`
 * so multiple machines or CI jobs can safely share one bucket or container concurrently.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CachedSnapshotObjectStore } from "./cache.js";
import { SnapshotStoreError } from "./errors.js";
import { collectSnapshotStoreGarbage, forgetManifest, publishSnapshot } from "./gc.js";
import { sha256Bytes } from "./stream-utils.js";
import { dataObjectKey, manifestObjectKey, type SnapshotChainHead, type SnapshotObjectStore } from "./types.js";
import { probeSnapshotStorage } from "./verify.js";

export interface ConformanceRunner {
	describe(name: string, fn: () => void): void;
	it(name: string, fn: () => Promise<void> | void, timeoutMs?: number): void;
	beforeAll(fn: () => Promise<void> | void, timeoutMs?: number): void;
	afterAll(fn: () => Promise<void> | void, timeoutMs?: number): void;
}

export interface SnapshotConformanceSubject {
	/** Fresh SnapshotObjectStore scoped to an isolated unique prefix for this test run. */
	readonly store: SnapshotObjectStore;
	/** Optional second store configured with a smaller multipartThresholdBytes/multipartPartBytes for multipart tests. */
	readonly multipartStore?: SnapshotObjectStore;
	/** Byte size to use for the multipart upload test (defaults to 6 MiB for S3, 600 KiB for others). */
	readonly multipartPayloadBytes?: number;
	/**
	 * Whether this backend's conditional delete token changes on `touch()` and is enforced by the server.
	 * True for Local, Azure Blob/ADLS Gen2, GCS, and AWS S3 (IfMatchLastModifiedTime);
	 * some S3-compatible emulators (e.g. MinIO) may not enforce `IfMatchLastModifiedTime` on DeleteObject.
	 */
	readonly supportsConditionalDeleteOnTouch?: boolean;
	/** Optional cleanup hook called in afterAll after removing all objects under the prefix. */
	cleanup?(): Promise<void>;
}

const CONFORMANCE_TEST_TIMEOUT_MS = 90_000;

export function registerSnapshotObjectStoreConformance(
	runner: ConformanceRunner,
	label: string,
	createSubject: () => Promise<SnapshotConformanceSubject>,
): void {
	runner.describe(`SnapshotObjectStore conformance (${label})`, () => {
		let subject: SnapshotConformanceSubject;
		let tempDir: string;

		runner.beforeAll(async () => {
			tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-conf-"));
			subject = await createSubject();
		}, CONFORMANCE_TEST_TIMEOUT_MS);

		runner.afterAll(async () => {
			try {
				if (subject?.store) {
					const keys: string[] = [];
					for await (const obj of subject.store.list("")) {
						keys.push(obj.key);
					}
					if (keys.length > 0) {
						await subject.store.deleteMany(keys).catch(() => {});
					}
					await subject.store.close().catch(() => {});
				}
				if (subject?.multipartStore && subject.multipartStore !== subject.store) {
					await subject.multipartStore.close().catch(() => {});
				}
				await subject?.cleanup?.();
			} finally {
				if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
			}
		}, CONFORMANCE_TEST_TIMEOUT_MS);

		runner.it(
			"ConditionalCreateIdempotent: concurrent putIfAbsent creates once and rejects mismatched content",
			async () => {
				const payload = new TextEncoder().encode(`conditional-create-${randomUUID()}`);
				const hash = sha256Bytes(payload);
				const key = dataObjectKey(hash);

				const [r1, r2] = await Promise.all([
					subject.store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength }),
					subject.store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength }),
				]);
				assert.equal(r1.bytes, payload.byteLength);
				assert.equal(r2.bytes, payload.byteLength);
				// Across two concurrent writers on a strongly consistent conditional-create store,
				// at least one reports created=true and a sequential repeat ALWAYS reports created=false.
				assert.ok(r1.created || r2.created);
				const third = await subject.store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });
				assert.equal(third.created, false);

				// Conflicting content at an existing manifest key must fail with `corrupt` without overwriting.
				const mKey = manifestObjectKey(`conflict-${randomUUID()}`);
				const m1 = new TextEncoder().encode('{"version":2,"snap":1}');
				const m1Hash = sha256Bytes(m1);
				assert.equal(
					(await subject.store.putIfAbsent(mKey, m1, { sha256: m1Hash, size: m1.byteLength })).created,
					true,
				);

				const m2 = new TextEncoder().encode('{"version":2,"snap":2,"extra":true}');
				const m2Hash = sha256Bytes(m2);
				await assert.rejects(
					() => subject.store.putIfAbsent(mKey, m2, { sha256: m2Hash, size: m2.byteLength }),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
				);
				const unchanged = await subject.store.get(mKey, { expectedSha256: m1Hash });
				assert.deepEqual(unchanged, m1);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"ChecksumVerifiedOnRead: head, full get, getToFile, and cached range reads verify SHA-256",
			async () => {
				const payload = new Uint8Array(4096);
				for (let i = 0; i < payload.length; i++) payload[i] = (i * 17 + 3) & 0xff;
				const hash = sha256Bytes(payload);
				const key = dataObjectKey(hash);

				await subject.store.putIfAbsent(key, payload, { sha256: hash, size: payload.byteLength });

				const meta = await subject.store.head(key);
				assert.ok(meta);
				assert.equal(meta.key, key);
				assert.equal(meta.size, payload.byteLength);
				assert.ok(meta.lastModified instanceof Date);

				const full = await subject.store.get(key, { expectedSha256: hash });
				assert.deepEqual(full, payload);

				// Wrong expectedSha256 must fail with corrupt and return no bytes.
				await assert.rejects(
					() => subject.store.get(key, { expectedSha256: "0".repeat(64) }),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
				);

				// Streaming getToFile verifies SHA-256 and writes atomically.
				const dest = join(tempDir, `download-${randomUUID()}.bin`);
				assert.equal(await subject.store.getToFile(key, dest, { expectedSha256: hash }), true);
				assert.deepEqual(new Uint8Array(await readFile(dest)), payload);

				// Verified read-through cache serves range reads from verified local file.
				const cached = new CachedSnapshotObjectStore(subject.store, {
					cacheDir: join(tempDir, `cache-${randomUUID()}`),
				});
				const slice = await cached.get(key, { range: { start: 100, endInclusive: 299 } });
				assert.deepEqual(slice, payload.subarray(100, 300));
				const slice2 = await cached.get(key, { range: { start: 3000, endInclusive: 3099 } });
				assert.deepEqual(slice2, payload.subarray(3000, 3100));
				const stats = await cached.cacheStats();
				assert.equal(stats.hits, 1);
				assert.equal(stats.misses, 1);

				// Direct backend range read also returns exact bytes.
				const directSlice = await subject.store.get(key, { range: { start: 16, endInclusive: 47 } });
				assert.deepEqual(directSlice, payload.subarray(16, 48));

				// Missing object returns undefined / false.
				const missingKey = manifestObjectKey(`missing-${randomUUID()}`);
				assert.equal(await subject.store.head(missingKey), undefined);
				assert.equal(await subject.store.get(missingKey), undefined);
				assert.equal(await subject.store.getToFile(missingKey, join(tempDir, "missing.bin")), false);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"uploads large files via multipart above threshold and streams back identically",
			async () => {
				const mpStore = subject.multipartStore ?? subject.store;
				const size = subject.multipartPayloadBytes ?? (mpStore.storageType === "s3" ? 6 * 1024 * 1024 : 600 * 1024);
				const bytes = new Uint8Array(size);
				for (let i = 0; i < size; i += 4096) {
					bytes[i] = (i >>> 12) & 0xff;
					if (i + 1 < size) bytes[i + 1] = 0xa5;
				}
				const hash = sha256Bytes(bytes);
				const key = dataObjectKey(hash);
				const srcPath = join(tempDir, `mp-src-${randomUUID()}.bin`);
				await writeFile(srcPath, bytes);

				const first = await mpStore.putIfAbsent(key, { filePath: srcPath, size }, { sha256: hash, size });
				assert.equal(first.created, true);
				assert.equal(first.bytes, size);

				const dup = await mpStore.putIfAbsent(key, { filePath: srcPath, size }, { sha256: hash, size });
				assert.equal(dup.created, false);

				const dstPath = join(tempDir, `mp-dst-${randomUUID()}.bin`);
				assert.equal(await mpStore.getToFile(key, dstPath, { expectedSha256: hash }), true);
				assert.equal((await readFile(dstPath)).byteLength, size);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"paginates listPage across multiple pages and deletes batches idempotently",
			async () => {
				const tag = randomUUID().slice(0, 8);
				const createdKeys: string[] = [];
				for (let i = 0; i < 5; i++) {
					const bytes = new TextEncoder().encode(`page-item-${tag}-${i}`);
					const hash = sha256Bytes(bytes);
					const key = manifestObjectKey(`page-${tag}-${i}`);
					await subject.store.putIfAbsent(key, bytes, { sha256: hash, size: bytes.byteLength });
					createdKeys.push(key);
				}
				createdKeys.sort();

				const seen: string[] = [];
				let cursor: string | undefined;
				let pageCount = 0;
				for (;;) {
					const page = await subject.store.listPage(`manifests/page-${tag}-`, { pageSize: 2, cursor });
					pageCount += 1;
					for (const item of page.objects) seen.push(item.key);
					if (page.nextCursor === undefined) break;
					cursor = page.nextCursor;
				}
				seen.sort();
				assert.ok(pageCount >= 3, `expected >= 3 pages for 5 items at pageSize=2, got ${pageCount}`);
				assert.deepEqual(seen, createdKeys);

				// Batched delete including an already-missing key succeeds idempotently.
				const missing = manifestObjectKey(`already-gone-${tag}`);
				const delRes = await subject.store.deleteMany([...createdKeys, missing]);
				assert.deepEqual(delRes.failed, []);
				assert.equal(delRes.deleted.length, createdKeys.length + 1);
				for (const k of createdKeys) {
					assert.equal(await subject.store.head(k), undefined);
				}
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"SingleWriterChain: compareAndSwapHead allows exactly one winner and refuses stale writers with chain-conflict",
			async () => {
				const chainId = `chain-${randomUUID().slice(0, 8)}`;
				const mk = (generation: number, writerId: string, snapshotId: string): SnapshotChainHead => ({
					version: 1,
					generation,
					writerId,
					snapshotId,
					manifestKey: manifestObjectKey(snapshotId),
					manifestSha256: "1".repeat(64),
					baseFingerprint: "2".repeat(64),
					updatedAt: new Date().toISOString(),
				});

				const [a, b] = await Promise.allSettled([
					subject.store.compareAndSwapHead(chainId, mk(1, "vm-1", `s1-${chainId}`), { expectedHeadGeneration: 0 }),
					subject.store.compareAndSwapHead(chainId, mk(1, "vm-2", `s2-${chainId}`), { expectedHeadGeneration: 0 }),
				]);
				const wins = [a, b].filter((r) => r.status === "fulfilled");
				const losses = [a, b].filter((r) => r.status === "rejected");
				assert.equal(wins.length, 1);
				assert.equal(losses.length, 1);
				assert.ok(losses[0]!.reason instanceof SnapshotStoreError);
				assert.equal(losses[0]!.reason.code, "chain-conflict");

				const head1 = await subject.store.getHead(chainId);
				assert.ok(head1);
				assert.equal(head1.head.generation, 1);

				// Advance 1 -> 2 using observed concurrency token
				const next2 = mk(2, "vm-3", `s3-${chainId}`);
				await subject.store.compareAndSwapHead(chainId, next2, {
					expectedHeadGeneration: 1,
					expectedEtag: head1.etag,
					expectedGeneration: head1.generation,
				});

				// Stale writer still holding generation 1's token must be refused with chain-conflict
				await assert.rejects(
					() =>
						subject.store.compareAndSwapHead(chainId, mk(2, "vm-stale", `s4-${chainId}`), {
							expectedHeadGeneration: 1,
							expectedEtag: head1.etag,
							expectedGeneration: head1.generation,
						}),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "chain-conflict",
				);
				// This head names manifests that were never written; collect refuses to sweep past such a head.
				await subject.store.deleteMany([`heads/${chainId}.json`]);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"TenantIsolation: rejects prefix traversal, absolute paths, backslashes, and NUL bytes",
			async () => {
				for (const bad of ["../escape", "a/../b", "/leading-slash", "back\\slash", "nul\0byte", ""]) {
					await assert.rejects(
						() => subject.store.head(bad),
						(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-key",
						`expected invalid-key for ${JSON.stringify(bad)}`,
					);
				}
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"SavedImpliesDurable & LiveRefsNeverCollected: publishSnapshot, touch-token precondition, and GC sweep",
			async () => {
				const liveBytes = new TextEncoder().encode(`gc-live-${randomUUID()}`);
				const liveHash = sha256Bytes(liveBytes);
				const liveKey = dataObjectKey(liveHash);

				const orphanBytes = new TextEncoder().encode(`gc-orphan-${randomUUID()}`);
				const orphanHash = sha256Bytes(orphanBytes);
				const orphanKey = dataObjectKey(orphanHash);

				const snapId = `snap-gc-${randomUUID().slice(0, 8)}`;
				const chainId = `chain-gc-${randomUUID().slice(0, 8)}`;
				const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [liveHash] }));

				const published = await publishSnapshot(subject.store, {
					snapshotId: snapId,
					blobs: [{ sha256: liveHash, size: liveBytes.byteLength, source: liveBytes }],
					manifestBytes,
					chain: {
						chainId,
						writerId: "vm-gc",
						baseFingerprint: "9".repeat(64),
						expectedHeadGeneration: 0,
					},
					graceSeconds: 3600,
				});
				assert.equal(published.uploadedBlobs, 1);
				assert.equal(published.headGeneration, 1);

				await subject.store.putIfAbsent(orphanKey, orphanBytes, {
					sha256: orphanHash,
					size: orphanBytes.byteLength,
				});

				// Verify touch() rotates the precondition a collector sends, and a delete with the stale precondition fails when
				// supported. Collectors send the time and version conditions only, never If-Match beside them.
				if (subject.supportsConditionalDeleteOnTouch ?? true) {
					const before = await subject.store.head(orphanKey);
					assert.ok(before);
					await new Promise((resolve) => setTimeout(resolve, 1100));
					assert.equal(await subject.store.touch(orphanKey, { expectedSha256: orphanHash }), true);
					const staleDelete = await subject.store.deleteMany([
						{
							key: orphanKey,
							...(before.generation !== undefined ? { ifGenerationMatch: before.generation } : {}),
							...(before.metageneration !== undefined ? { ifMetagenerationMatch: before.metageneration } : {}),
							ifUnmodifiedSince: before.lastModified,
						},
					]);
					assert.deepEqual(staleDelete.skippedPrecondition, [orphanKey]);
					assert.ok(await subject.store.head(orphanKey));
				}

				// While saves may run, collection first checks that the store refuses a stale delete: a store that can't refuses
				// to collect, and one that can collects (the fresh orphan is still inside the grace window). With no save running,
				// collection with graceSeconds 0 deletes the orphan and keeps the live blob.
				if (subject.supportsConditionalDeleteOnTouch ?? true) {
					const fencedRun = await collectSnapshotStoreGarbage(subject.store, { graceSeconds: 3600 });
					assert.equal(fencedRun.status, "collected");
					assert.deepEqual(fencedRun.deleted, []);
				} else {
					await assert.rejects(
						() => collectSnapshotStoreGarbage(subject.store, { graceSeconds: 3600 }),
						(err: unknown) => err instanceof SnapshotStoreError && err.code === "conditional-delete-unsupported",
					);
				}
				assert.ok(await subject.store.head(orphanKey));
				const gc = await collectSnapshotStoreGarbage(subject.store, { graceSeconds: 0, noActiveWriters: true });
				assert.equal(gc.status, "collected");
				assert.ok(gc.deleted.includes(orphanKey), `expected orphanKey in deleted: ${JSON.stringify(gc.deleted)}`);
				assert.equal(await subject.store.head(orphanKey), undefined);
				assert.deepEqual(await subject.store.get(liveKey, { expectedSha256: liveHash }), liveBytes);

				// Forget manifest & chain head so afterAll cleanup leaves a clean store.
				await forgetManifest(subject.store, snapId);
				await subject.store.deleteMany([`heads/${chainId}.json`]);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);

		runner.it(
			"probeSnapshotStorage verifies read/write reachability using one fixed probe key",
			async () => {
				const probe = await probeSnapshotStorage(subject.store);
				assert.equal(probe.ok, true, probe.message);
				assert.equal(probe.canRead, true);
				assert.equal(probe.canWrite, true);
			},
			CONFORMANCE_TEST_TIMEOUT_MS,
		);
	});
}
