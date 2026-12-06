import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	collectSnapshotStoreGarbage,
	forgetManifest,
	publishSnapshot,
} from "../../packages/coding-agent/src/core/snapshot-storage/gc.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	gcLockObjectKey,
	manifestObjectKey,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";

describe("Snapshot publication and mark-and-sweep GC", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-gc-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	function backdateLocalFile(storeRoot: string, key: string, ageSeconds: number): Promise<void> {
		const past = new Date(Date.now() - ageSeconds * 1000);
		return utimes(join(storeRoot, ...key.split("/")), past, past);
	}

	it("preserves blobs reachable from any manifest (distributed roots) and collects unreferenced old blobs past grace", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);

		const liveData = new TextEncoder().encode("live-machine-b-blob");
		const liveHash = sha256Bytes(liveData);
		const liveKey = dataObjectKey(liveHash);

		const deadOldData = new TextEncoder().encode("dead-old-orphan");
		const deadOldHash = sha256Bytes(deadOldData);
		const deadOldKey = dataObjectKey(deadOldHash);

		const deadFreshData = new TextEncoder().encode("dead-fresh-within-grace");
		const deadFreshHash = sha256Bytes(deadFreshData);
		const deadFreshKey = dataObjectKey(deadFreshHash);

		// Machine B published a manifest referencing liveHash
		const manifestBytes = new TextEncoder().encode(
			JSON.stringify({ version: 2, files: [{ path: "a.txt", blobSha256: liveHash }] }),
		);
		await publishSnapshot(store, {
			snapshotId: "machine-b-snap-1",
			blobs: [{ sha256: liveHash, size: liveData.byteLength, source: liveData }],
			manifestBytes,
			chain: {
				chainId: "doc-b",
				writerId: "vm-b",
				baseFingerprint: "f".repeat(64),
				expectedHeadGeneration: 0,
			},
			graceSeconds: 3600,
		});

		// Orphan blobs exist in the bucket (one older than grace, one fresh)
		await store.putIfAbsent(deadOldKey, deadOldData, { sha256: deadOldHash, size: deadOldData.byteLength });
		await store.putIfAbsent(deadFreshKey, deadFreshData, { sha256: deadFreshHash, size: deadFreshData.byteLength });
		await backdateLocalFile(root, liveKey, 7200);
		await backdateLocalFile(root, deadOldKey, 7200);

		// Dry-run identifies only deadOldKey without deleting anything
		const dry = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, dryRun: true });
		assert.equal(dry.status, "dry-run");
		assert.deepEqual(dry.candidateObjects, [deadOldKey]);
		assert.deepEqual(dry.deleted, []);
		assert.ok(await store.head(deadOldKey));

		// Real sweep deletes ONLY deadOldKey; liveKey and deadFreshKey survive!
		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.equal(swept.status, "collected");
		assert.deepEqual(swept.deleted, [deadOldKey]);
		assert.equal(await store.head(deadOldKey), undefined);
		assert.deepEqual(await store.get(liveKey, { expectedSha256: liveHash }), liveData);
		assert.deepEqual(await store.get(deadFreshKey, { expectedSha256: deadFreshHash }), deadFreshData);

		// Explicit forget removes manifest, then sweep with grace=0 collects liveKey
		await forgetManifest(store, "machine-b-snap-1");
		await store.deleteMany(["heads/doc-b.json"]);
		const afterForget = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.ok(afterForget.deleted.includes(liveKey));
	});

	it("keeps a slow writer's blob via post-manifest re-stamp + conditional delete", async () => {
		const root = join(tempDir, "store");
		const base = new LocalSnapshotObjectStore(root);

		// Controlled store clock replaying a slow writer racing the collector:
		// t=2: writer uploads b1; writer stalls until t=6; collector scans at t=6 (b1 age=4 >= grace=4);
		// writer writes manifest at t=6 -> post-manifest re-stamp detects m - τ = 4 >= grace/2 -> re-stamps b1!
		// collector's pending conditional delete with old ETag then runs and MUST skip b1!
		let storeClockMs = Date.parse("2026-12-05T12:00:02.000Z");
		const clockedStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: async (k, s, o) => {
				const res = await base.putIfAbsent(k, s, o);
				const stamped = new Date(storeClockMs);
				await utimes(join(root, ...k.split("/")), stamped, stamped).catch(() => {});
				return { ...res, lastModified: stamped, storeNow: stamped };
			},
			head: async (k, o) => {
				const res = await base.head(k, o);
				return res === undefined ? undefined : { ...res, storeNow: new Date(storeClockMs) };
			},
			get: (k, o) => base.get(k, o),
			getToFile: (k, d, o) => base.getToFile(k, d, o),
			listPage: async (p, o) => {
				const res = await base.listPage(p, o);
				return { ...res, storeNow: new Date(storeClockMs) };
			},
			list: (p, o) => base.list(p, o),
			deleteMany: (k, o) => base.deleteMany(k, o),
			touch: (k, o) => base.touch(k, o),
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: (c, n, o) => base.compareAndSwapHead(c, n, o),
			close: () => base.close(),
		};

		const payload = new TextEncoder().encode("slow-writer-protected-blob");
		const hash = sha256Bytes(payload);
		const key = dataObjectKey(hash);
		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] }));

		let gcPromise: Promise<Awaited<ReturnType<typeof collectSnapshotStoreGarbage>>> | undefined;
		let releaseGcDelete!: () => void;
		const gcReadyToDelete = new Promise<void>((resolve) => {
			releaseGcDelete = resolve;
		});
		let gcReachedDelete!: () => void;
		const waitGcAtDelete = new Promise<void>((resolve) => {
			gcReachedDelete = resolve;
		});

		const gcStore: SnapshotObjectStore = {
			...clockedStore,
			deleteMany: async (k, o) => {
				if (k.some((item) => (typeof item === "string" ? item : item.key) === key)) {
					gcReachedDelete();
					await gcReadyToDelete;
				}
				return clockedStore.deleteMany(k, o);
			},
		};
		const writerStore: SnapshotObjectStore = {
			...clockedStore,
			putIfAbsent: async (k, s, o) => {
				if (k.startsWith("manifests/")) {
					// Simulate writer stalling 4 seconds (past grace=4) while GC scans and finishes Mark Pass 2!
					const oldMtime = new Date(storeClockMs - 10_000);
					await utimes(join(root, ...key.split("/")), oldMtime, oldMtime);
					storeClockMs = Date.parse("2026-12-05T12:00:06.000Z");
					// Writer and collector both use a 4 s grace here; noActiveWriters only lifts the 1800 s floor that
					// protects writers on the default grace, and the local store still fences every delete.
					gcPromise = collectSnapshotStoreGarbage(gcStore, { graceSeconds: 4, noActiveWriters: true });
					await waitGcAtDelete;
				}
				return clockedStore.putIfAbsent(k, s, o);
			},
		};

		const publishResult = await publishSnapshot(writerStore, {
			snapshotId: "slow-snap",
			blobs: [{ sha256: hash, size: payload.byteLength, source: payload }],
			manifestBytes,
			graceSeconds: 4,
		});

		// Post-manifest re-stamp MUST have run (m - τ = 4s >= 2s)!
		assert.equal(publishResult.restampedBlobs, 1);

		// Now let the collector's pending conditional delete run!
		releaseGcDelete();
		const gcResult = await gcPromise!;
		assert.deepEqual(gcResult.deleted, []);
		assert.deepEqual(gcResult.skippedPrecondition, [key]);

		// The saved snapshot's blob MUST still exist and verify cleanly!
		assert.deepEqual(await base.get(key, { expectedSha256: hash }), payload);
	});

	it("closes dedup-versus-sweep race via re-stamp on dedup and spares blobs appearing before Mark Pass 2", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);

		const data = new TextEncoder().encode("old-deduped-blob");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });
		await backdateLocalFile(root, key, 7200);

		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] }));
		// Simulate writer publishing concurrently right after GC scans data/ and before Mark Pass 2 lists manifests/!
		let manifestListCalls = 0;
		const gcStore: SnapshotObjectStore = {
			storageType: store.storageType,
			url: store.url,
			putIfAbsent: (k, s, o) => store.putIfAbsent(k, s, o),
			head: (k, o) => store.head(k, o),
			get: (k, o) => store.get(k, o),
			getToFile: (k, d, o) => store.getToFile(k, d, o),
			listPage: async (p, o) => {
				if (p === "manifests/") {
					manifestListCalls += 1;
					if (manifestListCalls === 2) {
						const pub = await publishSnapshot(store, {
							snapshotId: "concurrent-dedup-snap",
							blobs: [{ sha256: hash, size: data.byteLength, source: data }],
							manifestBytes,
							graceSeconds: 3600,
						});
						assert.equal(pub.dedupedBlobs, 1);
					}
				}
				return store.listPage(p, o);
			},
			list: (p, o) => store.list(p, o),
			deleteMany: (k, o) => store.deleteMany(k, o),
			touch: (k, o) => store.touch(k, o),
			getHead: (c, o) => store.getHead(c, o),
			compareAndSwapHead: (c, n, o) => store.compareAndSwapHead(c, n, o),
			close: () => store.close(),
		};
		const gcResult = await collectSnapshotStoreGarbage(gcStore, { graceSeconds: 3600 });

		assert.deepEqual(gcResult.deleted, []);
		assert.deepEqual(await store.get(key, { expectedSha256: hash }), data);
	});

	it("fails closed on unreadable manifests and yields when an earlier unexpired operator GC lock exists", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);

		const data = new TextEncoder().encode("precious-blob");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });
		await backdateLocalFile(root, key, 7200);

		// Place an earlier active operator GC lock -> new collector yields safely
		const lockKey = gcLockObjectKey("00000000-active-gc");
		const lockBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				gcId: "00000000-active-gc",
				createdAt: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
			}),
		);
		await store.putIfAbsent(lockKey, lockBytes, { sha256: sha256Bytes(lockBytes), size: lockBytes.byteLength });
		const skipped = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.equal(skipped.status, "skipped");
		assert.equal(skipped.skipReason, "active-gc");
		assert.ok(await store.head(key));
		await store.deleteMany([lockKey]);

		// Corrupt manifest -> collector aborts with corrupt and deletes NOTHING
		const mKey = manifestObjectKey("broken-manifest");
		await mkdir(join(root, "manifests"), { recursive: true });
		await writeFile(join(root, ...mKey.split("/")), "{not-valid-json");
		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.ok(await store.head(key));
	});

	async function seedLiveAndOrphan(root: string, store: SnapshotObjectStore) {
		const liveData = new TextEncoder().encode("blob a saved snapshot uses");
		const liveHash = sha256Bytes(liveData);
		const orphanData = new TextEncoder().encode("blob no snapshot uses");
		const orphanHash = sha256Bytes(orphanData);
		await publishSnapshot(store, {
			snapshotId: "fence-snap-1",
			blobs: [{ sha256: liveHash, size: liveData.byteLength, source: liveData }],
			manifestBytes: new TextEncoder().encode(
				JSON.stringify({ version: 2, files: [{ path: "a.txt", blobSha256: liveHash }] }),
			),
			graceSeconds: 3600,
		});
		await store.putIfAbsent(dataObjectKey(orphanHash), orphanData, {
			sha256: orphanHash,
			size: orphanData.byteLength,
		});
		await backdateLocalFile(root, dataObjectKey(liveHash), 7200);
		await backdateLocalFile(root, dataObjectKey(orphanHash), 7200);
		return { liveKey: dataObjectKey(liveHash), orphanKey: dataObjectKey(orphanHash) };
	}

	async function lockFolderEntries(root: string): Promise<string[]> {
		return readdir(join(root, "locks")).catch(() => []);
	}

	it("deletes nothing on a store whose re-stamp leaves the delete precondition unchanged, unless no saves are running", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { liveKey, orphanKey } = await seedLiveAndOrphan(root, store);
		// A re-stamp that keeps the store time, like a self-copy that S3 general-purpose buckets can't fence.
		store.touch = async (key) => (await store.head(key)) !== undefined;

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "conditional-delete-unsupported" &&
				/local folder/u.test(err.summary) &&
				err.hint.includes("noActiveWriters: true"),
		);
		assert.ok(await store.head(orphanKey), "the refusal deletes nothing");
		assert.deepEqual(await lockFolderEntries(root), [], "the GC lock and the check object are removed");

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, noActiveWriters: true });
		assert.equal(swept.status, "collected");
		assert.deepEqual(swept.deleted, [orphanKey]);
		assert.ok(await store.head(liveKey));
		assert.deepEqual(await lockFolderEntries(root), []);
	});

	it("says plainly that nothing was deleted when the store rejects the delete check, and keeps the store's answer out of the error", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);
		const deleteMany = store.deleteMany.bind(store);
		// A store that refuses the condition itself, answering with its own text.
		store.deleteMany = async (targets, options) => {
			const conditioned = targets.filter((target) => typeof target !== "string" && target.ifUnmodifiedSince);
			if (conditioned.length === 0) return deleteMany(targets, options);
			return {
				deleted: [],
				skippedPrecondition: [],
				failed: conditioned.map((target) => ({
					key: typeof target === "string" ? target : target.key,
					code: "request-rejected",
					message: "NotImplemented: x-amz-if-match-last-modified-time from 203.0.113.7",
				})),
			};
		};

		const refusal = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }).then(
			() => assert.fail("collection should refuse"),
			(err: unknown) => err,
		);

		assert.ok(refusal instanceof SnapshotStoreError);
		assert.equal(refusal.code, "conditional-delete-unsupported");
		assert.match(refusal.summary, /^Nothing was deleted: /u);
		assert.doesNotMatch(`${refusal.message} ${refusal.hint}`, /NotImplemented|203\.0\.113\.7/u);
		assert.match(String((refusal.cause as Error | undefined)?.message), /rejected a delete conditioned/u);
		assert.ok(await store.head(orphanKey), "the refusal deletes nothing");
	});

	it("collects while saves may run on a store that refuses a delete after a re-stamp, and a dry run writes nothing", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { liveKey, orphanKey } = await seedLiveAndOrphan(root, store);

		let writes = 0;
		const putIfAbsent = store.putIfAbsent.bind(store);
		store.putIfAbsent = (...args) => {
			writes += 1;
			return putIfAbsent(...args);
		};
		const dry = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, dryRun: true });
		assert.deepEqual(dry.candidateObjects, [orphanKey]);
		assert.equal(writes, 0, "a dry run neither locks nor checks the store");

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.deepEqual(swept.deleted, [orphanKey]);
		assert.ok(await store.head(liveKey));
		assert.deepEqual(await lockFolderEntries(root), []);
	});

	it("never lets an ETag that a re-stamp keeps decide a fenced delete", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);
		// Like unencrypted S3: every version reports the same ETag, and the server lets If-Match decide when it is sent.
		const listPage = store.listPage.bind(store);
		store.listPage = async (prefix, options) => {
			const page = await listPage(prefix, options);
			return { ...page, objects: page.objects.map((o) => ({ ...o, etag: '"stable"' })) };
		};
		const head = store.head.bind(store);
		store.head = async (key, options) => {
			const meta = await head(key, options);
			return meta === undefined ? undefined : { ...meta, etag: '"stable"' };
		};
		const deleteMany = store.deleteMany.bind(store);
		store.deleteMany = async (targets, options) => {
			if (targets.some((t) => typeof t !== "string" && t.key === orphanKey)) {
				// A save reuses the orphan just before the collector's delete arrives.
				await store.touch(orphanKey);
			}
			const evaluated = targets.map((t) =>
				typeof t === "string" || t.ifMatchEtag === undefined
					? t
					: t.ifMatchEtag === '"stable"'
						? t.key
						: { key: t.key, ifMatchEtag: t.ifMatchEtag },
			);
			return deleteMany(evaluated, options);
		};

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.deepEqual(swept.skippedPrecondition, [orphanKey]);
		assert.ok(await store.head(orphanKey), "the object a save reused survives");
	});

	it("refuses a grace shorter than the window in which saves re-stamp reused data, unless no saves are running", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);

		for (const graceSeconds of [0, 60, 1799]) {
			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds }),
				(err: unknown) =>
					err instanceof SnapshotStoreError && err.code === "invalid-setting" && /at least 1800/u.test(err.hint),
			);
		}
		assert.ok(await store.head(orphanKey));
		assert.deepEqual(await lockFolderEntries(root), []);

		const dry = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, dryRun: true });
		assert.ok(dry.candidateObjects.includes(orphanKey));
		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.ok(swept.deleted.includes(orphanKey));
	});

	it("releases its lock and removes its check object when the collection fails or is cancelled", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		await seedLiveAndOrphan(root, store);

		const listPage = store.listPage.bind(store);
		store.listPage = async (prefix, options) => {
			if (prefix.startsWith("locks/probe-")) throw new Error("listing failed");
			return listPage(prefix, options);
		};
		await assert.rejects(() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }), /listing failed/u);
		assert.deepEqual(await lockFolderEntries(root), [], "the lock is released after a failure");
		store.listPage = listPage;

		const controller = new AbortController();
		const putIfAbsent = store.putIfAbsent.bind(store);
		store.putIfAbsent = async (key, source, options) => {
			const result = await putIfAbsent(key, source, options);
			if (key.startsWith("locks/probe-")) controller.abort(new Error("cancelled"));
			return result;
		};
		await assert.rejects(() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600, signal: controller.signal }));
		assert.deepEqual(await lockFolderEntries(root), [], "the lock and the check object are removed after a cancel");
	});

	it("never reports a store as unprotected when its check object vanishes, and retries the check once", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);
		const touch = store.touch.bind(store);
		let vanishings = 1;
		store.touch = async (key, options) => {
			if (key.startsWith("locks/probe-") && vanishings > 0) {
				// Another collector removes the check object while this one is stalled.
				vanishings -= 1;
				await store.deleteMany([key]);
			}
			return touch(key, options);
		};

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.deepEqual(swept.deleted, [orphanKey], "one interrupted check is retried and then passes");

		const { orphanKey: secondOrphan } = await seedLiveAndOrphan(root, store);
		vanishings = 2;
		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "gc-active" && err.retryable,
		);
		assert.ok(await store.head(secondOrphan), "an interrupted check deletes nothing");
		assert.deepEqual(await lockFolderEntries(root), []);
	});

	it("treats a check that ends after the collector's lock expired as interrupted", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);
		const realNow = performance.now.bind(performance);
		let stalledMs = 0;
		const now = vi.spyOn(performance, "now").mockImplementation(() => realNow() + stalledMs);
		const deleteMany = store.deleteMany.bind(store);
		store.deleteMany = async (targets, options) => {
			if (targets.some((t) => typeof t !== "string" && t.key.startsWith("locks/probe-"))) {
				// The collector stalls longer than its lock TTL right at the check's delete.
				stalledMs += 901_000;
			}
			return deleteMany(targets, options);
		};
		try {
			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600, lockTtlSeconds: 900 }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "gc-active",
			);
		} finally {
			now.mockRestore();
		}
		assert.ok(await store.head(orphanKey));
	});

	it("releases its lock when cancelled while another collector holds an earlier lock", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const earlier = gcLockObjectKey("--earlier");
		const lock = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				gcId: "--earlier",
				createdAt: new Date().toISOString(),
				expiresAt: new Date(Date.now() + 600_000).toISOString(),
			}),
		);
		await store.putIfAbsent(earlier, lock, { sha256: sha256Bytes(lock), size: lock.byteLength });
		const controller = new AbortController();
		const listPage = store.listPage.bind(store);
		store.listPage = async (prefix, options) => {
			const page = await listPage(prefix, options);
			if (prefix === "locks/gc-") controller.abort(new Error("cancelled"));
			return page;
		};

		await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, signal: controller.signal }).catch(() => {});
		assert.deepEqual(await lockFolderEntries(root), ["gc---earlier.json"]);
	});

	it("stops before deleting anything when the data listing returns a key outside data/sha256/", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		await seedLiveAndOrphan(root, store);
		const manifestKey = manifestObjectKey("fence-snap-1");
		const listPage = store.listPage.bind(store);
		store.listPage = async (prefix, options) => {
			const page = await listPage(prefix, options);
			if (prefix !== "data/sha256/") return page;
			const manifest = await store.head(manifestKey);
			assert.ok(manifest);
			return { ...page, objects: [...page.objects, { ...manifest, lastModified: new Date(0) }] };
		};

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.ok(await store.head(manifestKey), "a manifest listed as data is never deleted");
	});

	it("keeps a stale check object while the collector that owns it still holds its lock", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const ownerId = "11111111-1111-4111-8111-111111111111";
		const json = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
		const lock = json({
			version: 1,
			gcId: ownerId,
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 600_000).toISOString(),
		});
		await store.putIfAbsent(gcLockObjectKey(ownerId), lock, { sha256: sha256Bytes(lock), size: lock.byteLength });
		const probeKey = `locks/probe-${ownerId}-1.json`;
		const probe = json({});
		await store.putIfAbsent(probeKey, probe, { sha256: sha256Bytes(probe), size: probe.byteLength });
		await backdateLocalFile(root, probeKey, 3600);

		await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, lockTtlSeconds: 900 });
		assert.ok(await store.head(probeKey), "the owner's check object is left to its owner");
	});

	it("never deletes a candidate listed without a version condition that the check relied on", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { orphanKey } = await seedLiveAndOrphan(root, store);
		// Like a GCS listing that omits metageneration while HEAD reports it.
		const head = store.head.bind(store);
		store.head = async (key, options) => {
			const meta = await head(key, options);
			return meta === undefined ? undefined : { ...meta, generation: "1", metageneration: "1" };
		};

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.deepEqual(swept.deleted, []);
		assert.ok(swept.skippedPrecondition.includes(orphanKey));
		assert.ok(await store.head(orphanKey));
	});

	it("stops before deleting anything when a lock listing returns a key outside its prefix", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const { liveKey } = await seedLiveAndOrphan(root, store);
		const listPage = store.listPage.bind(store);
		store.listPage = async (prefix, options) => {
			const page = await listPage(prefix, options);
			if (!prefix.startsWith("locks/probe-")) return page;
			const live = await store.head(liveKey);
			assert.ok(live);
			return { ...page, objects: [...page.objects, { ...live, lastModified: new Date(0) }] };
		};

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
			(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
		);
		assert.ok(await store.head(liveKey), "a key outside the listed prefix is never deleted");
		assert.deepEqual(await lockFolderEntries(root), []);
	});

	it("removes a check object that an interrupted collection left behind once it is older than the lock TTL", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const leftover = "locks/probe-00000000-0000-4000-8000-000000000000-1.json";
		const bytes = new TextEncoder().encode("{}");
		await store.putIfAbsent(leftover, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
		await backdateLocalFile(root, leftover, 3600);

		await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, lockTtlSeconds: 900 });
		assert.equal(await store.head(leftover), undefined);
	});

	it("performs zero list and zero delete calls during publishSnapshot (sp=rcw least privilege)", async () => {
		const base = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const rcwOnlyStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: (k, s, o) => base.putIfAbsent(k, s, o),
			head: (k, o) => base.head(k, o),
			get: (k, o) => base.get(k, o),
			getToFile: (k, d, o) => base.getToFile(k, d, o),
			touch: (k, o) => base.touch(k, o),
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: (c, n, o) => base.compareAndSwapHead(c, n, o),
			listPage: () => {
				throw new Error("listPage MUST NOT be called on the hot publish path");
			},
			list: () => {
				throw new Error("list MUST NOT be called on the hot publish path");
			},
			deleteMany: () => {
				throw new Error("deleteMany MUST NOT be called on the hot publish path");
			},
			close: () => base.close(),
		};

		const data = new TextEncoder().encode("rcw-hot-path-data");
		const hash = sha256Bytes(data);
		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] }));
		const res = await publishSnapshot(rcwOnlyStore, {
			snapshotId: "rcw-snap-1",
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes,
			chain: {
				chainId: "doc-rcw",
				writerId: "vm-1",
				baseFingerprint: "c".repeat(64),
				expectedHeadGeneration: 0,
			},
		});
		assert.equal(res.uploadedBlobs, 1);
		assert.equal(res.headGeneration, 1);
	});

	it("anchors τ to a lower bound of object lastModified (a writer stalled between touch and head)", async () => {
		const root = join(tempDir, "store");
		const base = new LocalSnapshotObjectStore(root);

		const data = new TextEncoder().encode("gc-tau-regression-blob");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await base.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });

		// Replay a writer stalled between touch and head (Grace=4, Half=2):
		// t=1: deduped object touched -> its actual lastModified is t=1.
		// Writer stalls until t=5 BEFORE head() runs -> head() returns Date=5 (storeNow=5) while lastModified=1!
		// Collector runs at t=5 (age = 4 >= grace=4) and schedules conditional delete.
		// Manifest PUT lands at t=5 (m=5). Because τ was anchored to lastModified=1 (NOT Date=5),
		// m - τ = 4 >= 2 triggers post-manifest re-stamp and saves the blob!
		const t1 = Date.parse("2026-12-05T12:00:01.000Z");
		const t5 = Date.parse("2026-12-05T12:00:05.000Z");
		let storeClockMs = t1;
		const clockedStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: async (k, s, o) => {
				const res = await base.putIfAbsent(k, s, o);
				return { ...res, storeNow: new Date(storeClockMs) };
			},
			head: async (k, o) => {
				const res = await base.head(k, o);
				return res === undefined ? undefined : { ...res, storeNow: new Date(storeClockMs) };
			},
			get: (k, o) => base.get(k, o),
			getToFile: (k, d, o) => base.getToFile(k, d, o),
			listPage: async (p, o) => {
				const res = await base.listPage(p, o);
				return { ...res, storeNow: new Date(storeClockMs) };
			},
			list: (p, o) => base.list(p, o),
			deleteMany: (k, o) => base.deleteMany(k, o),
			touch: async (k, o) => {
				const ok = await base.touch(k, o);
				if (ok && storeClockMs === t1) {
					await utimes(join(root, ...k.split("/")), new Date(t1), new Date(t1));
					// Stall happens BETWEEN touch (lastModified=t1) and head() (Date=t5)!
					storeClockMs = t5;
				}
				return ok;
			},
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: (c, n, o) => base.compareAndSwapHead(c, n, o),
			close: () => base.close(),
		};

		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] }));
		const pub = await publishSnapshot(clockedStore, {
			snapshotId: "tau-stall-snap",
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes,
			graceSeconds: 4,
		});

		assert.equal(pub.dedupedBlobs, 1);
		assert.equal(pub.restampedBlobs, 1, "expected post-manifest re-stamp because m(t5) - lastModified(t1) = 4 >= 2");
		assert.deepEqual(await base.get(key, { expectedSha256: hash }), data);
	});

	it("re-stamps an object 1800 s old after the manifest even when the save was given a longer grace", async () => {
		const root = join(tempDir, "store");
		const base = new LocalSnapshotObjectStore(root);
		const data = new TextEncoder().encode("blob uploaded early in a slow save");
		const hash = sha256Bytes(data);
		const uploadedAt = Math.floor(Date.now() / 1000) * 1000;
		let storeClockMs = uploadedAt;
		const clockedStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: async (k, s, o) => {
				const res = await base.putIfAbsent(k, s, o);
				if (k.startsWith("data/")) {
					// The save stalls for 1801 s between its upload and its manifest.
					storeClockMs = uploadedAt + 1_801_000;
					return { ...res, lastModified: new Date(uploadedAt), storeNow: new Date(uploadedAt) };
				}
				return { ...res, storeNow: new Date(storeClockMs) };
			},
			head: async (k, o) => {
				const res = await base.head(k, o);
				return res === undefined ? undefined : { ...res, storeNow: new Date(storeClockMs) };
			},
			get: (k, o) => base.get(k, o),
			getToFile: (k, d, o) => base.getToFile(k, d, o),
			listPage: (p, o) => base.listPage(p, o),
			list: (p, o) => base.list(p, o),
			deleteMany: (k, o) => base.deleteMany(k, o),
			touch: (k, o) => base.touch(k, o),
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: (c, n, o) => base.compareAndSwapHead(c, n, o),
			close: () => base.close(),
		};

		const pub = await publishSnapshot(clockedStore, {
			snapshotId: "slow-save",
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] })),
			graceSeconds: 7200,
		});
		assert.equal(pub.uploadedBlobs, 1);
		assert.equal(pub.restampedBlobs, 1, "a collector may use the 1800 s floor, so the save re-stamps after 1800 s");
	});

	it("refuses a publish grace that isn't a non-negative integer before writing anything", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const data = new TextEncoder().encode("blob of a save with a bad grace");
		const hash = sha256Bytes(data);
		for (const graceSeconds of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				() =>
					publishSnapshot(store, {
						snapshotId: "bad-grace",
						blobs: [{ sha256: hash, size: data.byteLength, source: data }],
						manifestBytes: new TextEncoder().encode("{}"),
						graceSeconds,
					}),
				(err: unknown) =>
					err instanceof SnapshotStoreError && err.code === "invalid-setting" && /graceSeconds/u.test(err.summary),
			);
		}
		assert.equal(await store.head(dataObjectKey(hash)), undefined, "nothing is written");
	});

	it("publishSnapshot uploads blobs with bounded concurrency and writes the manifest strictly last", async () => {
		const base = new LocalSnapshotObjectStore(join(tempDir, "concurrent-publish-store"));
		let activePuts = 0;
		let peakActivePuts = 0;
		let completedDataPuts = 0;
		let manifestSeenBeforeAllDataDone = false;

		const totalBlobs = 48;
		const concurrency = 12;
		const delayedStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: async (k, s, o) => {
				if (k.startsWith("manifests/")) {
					if (completedDataPuts < totalBlobs) {
						manifestSeenBeforeAllDataDone = true;
					}
					return base.putIfAbsent(k, s, o);
				}
				activePuts += 1;
				if (activePuts > peakActivePuts) peakActivePuts = activePuts;
				try {
					await new Promise((r) => setTimeout(r, 15));
					const res = await base.putIfAbsent(k, s, o);
					completedDataPuts += 1;
					return res;
				} finally {
					activePuts -= 1;
				}
			},
			head: (k, o) => base.head(k, o),
			get: (k, o) => base.get(k, o),
			getToFile: (k, d, o) => base.getToFile(k, d, o),
			listPage: (p, o) => base.listPage(p, o),
			list: (p, o) => base.list(p, o),
			deleteMany: (k, o) => base.deleteMany(k, o),
			touch: (k, o) => base.touch(k, o),
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: (c, n, o) => base.compareAndSwapHead(c, n, o),
			close: () => base.close(),
		};

		const blobs = Array.from({ length: totalBlobs }, (_, i) => {
			const data = new TextEncoder().encode(`concurrent-publish-blob-${i}`);
			return { sha256: sha256Bytes(data), size: data.byteLength, source: data };
		});
		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: blobs.map((b) => b.sha256) }));

		const result = await publishSnapshot(delayedStore, {
			snapshotId: "concurrent-publish-snap",
			blobs,
			manifestBytes,
			concurrency,
		});
		assert.equal(result.uploadedBlobs, totalBlobs);
		assert.equal(manifestSeenBeforeAllDataDone, false, "manifest must be written strictly after all data blobs");
		assert.ok(peakActivePuts >= 4, `expected concurrent uploads >= 4, observed peak=${peakActivePuts}`);
		assert.ok(
			peakActivePuts <= concurrency,
			`expected peak concurrency <= ${concurrency}, observed ${peakActivePuts}`,
		);
	});

	it("rejects invalid publishSnapshot concurrency and collectSnapshotStoreGarbage graceSeconds with invalid-setting", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "invalid-setting-store"));
		const manifestBytes = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [] }));

		for (const badConcurrency of [0, -1, 1.5, Number.NaN]) {
			await assert.rejects(
				() =>
					publishSnapshot(store, {
						snapshotId: "bad-concurrency-snap",
						blobs: [],
						manifestBytes,
						concurrency: badConcurrency,
					}),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-setting",
			);
		}

		for (const badGrace of [-1, 0.5, Number.NaN]) {
			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds: badGrace }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-setting",
			);
		}
	});
});
