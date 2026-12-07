import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { SnapshotStoreError } from "../../packages/coding-agent/src/core/snapshot-storage/errors.js";
import {
	collectSnapshotStoreGarbage,
	deleteCollectedObjects,
	forgetManifest,
	publishSnapshot,
} from "../../packages/coding-agent/src/core/snapshot-storage/gc.js";
import {
	CachedSnapshotObjectStore,
	EncryptedSnapshotObjectStore,
	probeSnapshotStorage,
	registerSnapshotObjectStoreProvider,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import { sha256Bytes } from "../../packages/coding-agent/src/core/snapshot-storage/stream-utils.js";
import {
	dataObjectKey,
	gcLockObjectKey,
	manifestObjectKey,
	type SnapshotDeleteTarget,
	type SnapshotObjectMeta,
	type SnapshotObjectStore,
	sha256FromDataObjectKey,
} from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import {
	cachedBaseImagePath,
	computeBaseId,
	ensureLocalBaseImage,
	loadBaseRefFromStore,
	sanitizeBaseRepoUrl,
	verifyLocalBaseCache,
} from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	type BlockdiffImageBaseRef,
	initSnapshotWorktree,
	platformImageFormat,
	prepareSnapshotBaseInternal as prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { checkpointOfCopy, releaseCheckpointCopy } from "../helpers/snapshot-image-fixtures.js";

/** Drops the store's Date header from an object description, as a store that sends none would. */
function withoutDateHeader(meta: SnapshotObjectMeta | undefined): SnapshotObjectMeta | undefined {
	if (meta === undefined) return undefined;
	const { storeNow: _dropped, ...rest } = meta;
	return rest;
}

/**
 * A local store whose replies carry no Date header and whose object times follow `storeClockMs`
 * (which can differ from this machine's clock). Listings carry `listClockMs()` when given.
 */
function storeWithOwnClock(
	local: LocalSnapshotObjectStore,
	root: string,
	storeClockMs: () => number,
	listClockMs?: () => number,
): SnapshotObjectStore {
	const stamp = async (key: string): Promise<Date> => {
		const time = new Date(storeClockMs());
		await utimes(join(root, ...key.split("/")), time, time);
		return time;
	};
	return {
		storageType: local.storageType,
		url: local.url,
		putIfAbsent: async (k, s, o) => {
			const res = await local.putIfAbsent(k, s, o);
			return {
				created: res.created,
				bytes: res.bytes,
				lastModified: res.created ? await stamp(k) : res.lastModified,
			};
		},
		head: async (k, o) => withoutDateHeader(await local.head(k, o)),
		get: (k, o) => local.get(k, o),
		getToFile: (k, d, o) => local.getToFile(k, d, o),
		listPage: async (p, o) => {
			const { storeNow: _dropped, ...page } = await local.listPage(p, o);
			return listClockMs === undefined ? page : { ...page, storeNow: new Date(listClockMs()) };
		},
		list: (p, o) => local.list(p, o),
		deleteMany: (k, o) => local.deleteMany(k, o),
		touch: async (k, o) => {
			const touched = await local.touch(k, o);
			if (touched) await stamp(k);
			return touched;
		},
		getHead: (c, o) => local.getHead(c, o),
		compareAndSwapHead: (c, n, o) => local.compareAndSwapHead(c, n, o),
		close: () => local.close(),
	};
}

/** Mount controller that writes a small sparse image and mounts nothing, so prepared bases need no root. */
const fileOnlyMountController: SnapshotMountController = {
	async createImage({ imagePath, sizeBytes }) {
		const handle = await open(imagePath, "w");
		try {
			await handle.write(Buffer.alloc(4096, 0x11), 0, 4096, 0);
			await handle.write(Buffer.from("END!"), 0, 4, sizeBytes - 4);
		} finally {
			await handle.close();
		}
	},
	async mount({ mountPoint }) {
		await mkdir(mountPoint, { recursive: true });
	},
	async unmount() {},
	async checkpoint() {
		throw new Error("checkpoint is not used by these tests");
	},
	async release() {},
	async isMounted() {
		return false;
	},
};

async function prepareTestBase(
	root: string,
	storeRoot: string,
	machine = "a",
): Promise<{ readonly base: BlockdiffImageBaseRef; readonly localBasePath: string }> {
	const agentDir = join(root, `${machine}-agent`);
	await mkdir(agentDir, { recursive: true });
	return prepareSnapshotBase({
		imageSizeBytes: 16 * 1024 * 1024,
		envHash: "sha256:test-env",
		snapshots: {
			on: true,
			storage: pathToFileURL(storeRoot).toString(),
			imageSizeBytes: 16 * 1024 * 1024,
			compression: "zstd",
			mountController: fileOnlyMountController,
			baseCacheDir: join(root, `${machine}-bases`),
			imageDir: join(root, `${machine}-images`),
		},
		agentDir,
		env: {},
	});
}

/** Mount controller that keeps images as plain files and checkpoints by copying the image, so saves need no root. */
function copyingMountController(): SnapshotMountController {
	const mounted = new Set<string>();
	return {
		...fileOnlyMountController,
		async mount({ mountPoint }) {
			await mkdir(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			const clonePath = `${imagePath}.copy-${Date.now()}`;
			await writeFile(clonePath, await readFile(imagePath));
			return checkpointOfCopy(clonePath);
		},
		async release({ handle }) {
			releaseCheckpointCopy(handle);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

/** A prepared base and a worktree initialized from it, with the options a save on that machine uses. */
async function initTestWorktree(root: string, storeRoot: string, chain: string) {
	const prepared = await prepareTestBase(root, storeRoot, "a");
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeRoot).toString(),
		imageSizeBytes: 16 * 1024 * 1024,
		compression: "zstd" as const,
		mountController: copyingMountController(),
		baseCacheDir: join(root, "a-bases"),
		imageDir: join(root, "a-images"),
	};
	const saveOptions = { cwd: join(root, "mnt-a"), chain, snapshots, agentDir: join(root, "a-agent"), env: {} };
	const init = await initSnapshotWorktree({ ...saveOptions, baseId: prepared.base.baseId });
	return { prepared, init, saveOptions };
}

async function findFiles(dir: string, name: string): Promise<string[]> {
	const found: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
		if (entry.isFile() && entry.name === name) found.push(join(entry.parentPath, entry.name));
	}
	return found;
}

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
		const afterForget = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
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
		assert.equal(skipped.skipReason, "another-cleanup-running");
		assert.ok(await store.head(key));
		await store.deleteMany([lockKey]);

		// Corrupt manifest -> collector aborts with corrupt and deletes NOTHING
		const mKey = manifestObjectKey("broken-manifest");
		await mkdir(join(root, "manifests"), { recursive: true });
		await writeFile(join(root, ...mKey.split("/")), "{not-valid-json");
		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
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

	it("refuses a save grace that is not a whole number of seconds before writing anything", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		const data = new TextEncoder().encode("blob for an invalid grace");
		for (const graceSeconds of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
			await assert.rejects(
				() =>
					publishSnapshot(store, {
						snapshotId: "invalid-grace",
						blobs: [{ sha256: sha256Bytes(data), size: data.byteLength, source: data }],
						manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [sha256Bytes(data)] })),
						graceSeconds,
					}),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "invalid-setting",
				String(graceSeconds),
			);
		}
		assert.deepEqual((await store.listPage("")).objects, [], "nothing was written");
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

	it("preserves an in-flight v3 manifest and its blobs when a slow save stalls past the GC grace window before head CAS", async () => {
		const root = join(tempDir, "slow-save-v3-gc");
		const base = new LocalSnapshotObjectStore(root);
		const data = new TextEncoder().encode("in-flight-v3-chunk-payload");
		const hash = sha256Bytes(data);
		const blobKey = dataObjectKey(hash);
		const snapshotId = "snap-slow-inflight-1";
		const manifestKey = `manifests/${snapshotId}.json`;

		const t0 = Date.now() - 30_000;
		const tPastGrace = t0 + 10_000;
		let storeClockMs = t0;

		let manifestUploadedResolve!: () => void;
		const manifestUploaded = new Promise<void>((r) => {
			manifestUploadedResolve = r;
		});
		let allowCasResolve!: () => void;
		const allowCas = new Promise<void>((r) => {
			allowCasResolve = r;
		});

		const clockedStore: SnapshotObjectStore = {
			storageType: base.storageType,
			url: base.url,
			putIfAbsent: async (k, s, o) => {
				const res = await base.putIfAbsent(k, s, o);
				await utimes(join(root, ...k.split("/")), new Date(storeClockMs), new Date(storeClockMs));
				if (k === manifestKey) {
					manifestUploadedResolve();
				}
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
			touch: (k, o) => base.touch(k, o),
			getHead: (c, o) => base.getHead(c, o),
			compareAndSwapHead: async (c, n, o) => {
				// Stall after manifest PUT until garbage collection finishes past grace.
				await allowCas;
				return base.compareAndSwapHead(c, n, o);
			},
			close: () => base.close(),
		};

		const manifestBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 3,
				chain: "chain-slow",
				snapshotId,
				generation: 1,
				blobs: [blobKey],
			}),
		);

		const publishPromise = publishSnapshot(clockedStore, {
			snapshotId,
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes,
			chain: {
				chainId: "chain-slow",
				writerId: "writer-slow",
				baseFingerprint: "base-fp-1",
				expectedHeadGeneration: 0,
			},
			graceSeconds: 4,
		});

		await manifestUploaded;
		// Advance store clock well past the 4s grace window while the writer is stalled before head CAS.
		storeClockMs = tPastGrace;

		const gcRes = await collectSnapshotStoreGarbage(clockedStore, { graceSeconds: 4, noActiveWriters: true });
		assert.equal(gcRes.status, "collected");
		assert.equal(gcRes.deleted.length, 0, "GC must not delete blobs of an in-flight v3 manifest");
		assert.equal(gcRes.prunedManifests?.length ?? 0, 0, "GC must not prune an in-flight v3 manifest");

		allowCasResolve();
		const pub = await publishPromise;
		assert.equal(pub.headGeneration, 1);
		assert.ok(await base.get(manifestKey), "published head's manifest must still exist");
		assert.deepEqual(await base.get(blobKey, { expectedSha256: hash }), data);
	});

	it("keeps a prepared base's compact object with no snapshots, and collects it once the base record is removed", async () => {
		const storeRoot = join(tempDir, "store");
		const prepared = await prepareTestBase(tempDir, storeRoot);
		const store = new LocalSnapshotObjectStore(storeRoot);
		const orphan = new TextEncoder().encode("unreferenced-orphan");
		const orphanKey = dataObjectKey(sha256Bytes(orphan));
		await store.putIfAbsent(orphanKey, orphan, { sha256: sha256Bytes(orphan), size: orphan.byteLength });

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.equal(swept.status, "collected");
		assert.deepEqual(swept.deleted, [orphanKey]);
		assert.ok(await store.head(prepared.base.compactKey), "a prepared base must keep its compact object");
		const freshMachine = await ensureLocalBaseImage(store, prepared.base, {
			baseCacheDir: join(tempDir, "fresh-bases"),
		});
		assert.equal(freshMachine.cacheHit, false);

		await store.deleteMany([`bases/${prepared.base.baseId}.json`]);
		const retired = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.deepEqual(retired.deleted, [prepared.base.compactKey]);
	});

	it("keeps a compact object whose base record appears between the data scan and Mark Pass 2", async () => {
		const storeRoot = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(storeRoot);
		const compact = new TextEncoder().encode("old-compact-base-object");
		const compactSha256 = sha256Bytes(compact);
		const compactKey = dataObjectKey(compactSha256);
		await store.putIfAbsent(compactKey, compact, { sha256: compactSha256, size: compact.byteLength });
		await backdateLocalFile(storeRoot, compactKey, 7200);

		const record = new TextEncoder().encode(
			JSON.stringify({ version: 1, baseId: "base-late", compactKey, compactSha256 }),
		);
		let baseListings = 0;
		const gcStore: SnapshotObjectStore = {
			storageType: store.storageType,
			url: store.url,
			putIfAbsent: (k, s, o) => store.putIfAbsent(k, s, o),
			head: (k, o) => store.head(k, o),
			get: (k, o) => store.get(k, o),
			getToFile: (k, d, o) => store.getToFile(k, d, o),
			listPage: async (p, o) => {
				if (p === "bases/") {
					baseListings += 1;
					if (baseListings === 2) {
						await store.putIfAbsent("bases/base-late.json", record, {
							sha256: sha256Bytes(record),
							size: record.byteLength,
						});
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

		const swept = await collectSnapshotStoreGarbage(gcStore, { graceSeconds: 3600 });
		assert.equal(baseListings, 2);
		assert.deepEqual(swept.deleted, []);
		assert.deepEqual(await store.get(compactKey, { expectedSha256: compactSha256 }), compact);
	});

	it("deletes nothing when a prepared base record is unreadable or names an object that is not its hash", async () => {
		const storeRoot = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(storeRoot);
		const data = new TextEncoder().encode("blob-a-base-may-need");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });

		const records = [
			"{not-json",
			JSON.stringify({ compactKey: key, compactSha256: "f".repeat(64) }),
			JSON.stringify({ compactKey: "heads/chain.json", compactSha256: hash }),
			JSON.stringify({ compactKey: key, compactSha256: "../escape" }),
		];
		for (const text of records) {
			const bytes = new TextEncoder().encode(text);
			await store.putIfAbsent("bases/base-hostile.json", bytes, {
				sha256: sha256Bytes(bytes),
				size: bytes.byteLength,
			});
			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "corrupt",
				text,
			);
			assert.ok(await store.head(key), text);
			await store.deleteMany(["bases/base-hostile.json"]);
		}
	});

	it("keeps a superseded manifest and its blob when its chain head disappears between the two mark passes", async () => {
		const storeRoot = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(storeRoot);
		const publishGeneration = async (generation: number, payload: string) => {
			const data = new TextEncoder().encode(payload);
			const hash = sha256Bytes(data);
			const snapshotId = `snap-lost-head-${generation}`;
			await publishSnapshot(store, {
				snapshotId,
				blobs: [{ sha256: hash, size: data.byteLength, source: data }],
				manifestBytes: new TextEncoder().encode(
					JSON.stringify({
						version: 3,
						chain: "chain-lost",
						snapshotId,
						generation,
						blobs: [dataObjectKey(hash)],
					}),
				),
				chain: {
					chainId: "chain-lost",
					writerId: "writer-a",
					baseFingerprint: "b".repeat(64),
					expectedHeadGeneration: generation - 1,
				},
			});
			return { key: dataObjectKey(hash), manifestKey: manifestObjectKey(snapshotId) };
		};
		const gen1 = await publishGeneration(1, "generation-one-only-blob");
		const gen2 = await publishGeneration(2, "generation-two-only-blob");
		for (const key of [gen1.key, gen1.manifestKey, gen2.key, gen2.manifestKey]) {
			await backdateLocalFile(storeRoot, key, 7200);
		}

		let headListings = 0;
		const gcStore: SnapshotObjectStore = {
			storageType: store.storageType,
			url: store.url,
			putIfAbsent: (k, s, o) => store.putIfAbsent(k, s, o),
			head: (k, o) => store.head(k, o),
			get: (k, o) => store.get(k, o),
			getToFile: (k, d, o) => store.getToFile(k, d, o),
			listPage: async (p, o) => {
				if (p === "heads/") {
					headListings += 1;
					if (headListings === 2) await store.deleteMany(["heads/chain-lost.json"]);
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

		const swept = await collectSnapshotStoreGarbage(gcStore, { graceSeconds: 3600 });
		assert.equal(headListings, 2);
		assert.deepEqual(swept.deleted, []);
		assert.deepEqual(swept.prunedManifests ?? [], []);
		assert.ok(await store.head(gen1.manifestKey), "generation 1 manifest must survive the head loss");
		assert.ok(await store.head(gen1.key), "generation 1 blob must survive the head loss");
	});

	it("re-creates a blob a collector deleted during a writer stall when the store sends no Date header and the writer's clock runs behind", async () => {
		const root = join(tempDir, "store");
		const local = new LocalSnapshotObjectStore(root);
		// The store's clock runs 6 minutes ahead of this machine's.
		let storeAheadMs = 6 * 60_000;
		const storeClockMs = () => Date.now() + storeAheadMs;
		const collectorStore = storeWithOwnClock(local, root, storeClockMs, storeClockMs);
		const writerBase = storeWithOwnClock(local, root, storeClockMs);
		let collected: Awaited<ReturnType<typeof collectSnapshotStoreGarbage>> | undefined;
		const writerStore: SnapshotObjectStore = {
			...writerBase,
			putIfAbsent: async (k, s, o) => {
				if (k.startsWith("manifests/")) {
					// The writer stalls 80 s before its manifest; a collector with a 60 s grace runs meanwhile.
					storeAheadMs += 80_000;
					collected = await collectSnapshotStoreGarbage(collectorStore, {
						graceSeconds: 60,
						noActiveWriters: true,
					});
					storeAheadMs += 40_000;
				}
				return writerBase.putIfAbsent(k, s, o);
			},
		};

		const data = new TextEncoder().encode("blob-written-before-a-long-stall");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		const pub = await publishSnapshot(writerStore, {
			snapshotId: "skewed-writer-snap",
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] })),
			chain: {
				chainId: "chain-skewed",
				writerId: "writer-behind",
				baseFingerprint: "d".repeat(64),
				expectedHeadGeneration: 0,
			},
			graceSeconds: 60,
		});

		assert.deepEqual(collected?.deleted, [key], "the collector deleted the blob during the stall");
		assert.equal(pub.headGeneration, 1);
		assert.equal(pub.restampedBlobs, 1);
		assert.deepEqual(await local.get(key, { expectedSha256: hash }), data);
	});

	it("judges grace on the store's clock when listings carry no Date header and this machine's clock runs ahead", async () => {
		const root = join(tempDir, "store");
		const local = new LocalSnapshotObjectStore(root);
		const data = new TextEncoder().encode("fresh-unreferenced-blob");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await local.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });
		const store = storeWithOwnClock(local, root, () => Date.now());

		vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
		vi.setSystemTime(Date.now() + 10 * 60_000);
		let swept: Awaited<ReturnType<typeof collectSnapshotStoreGarbage>>;
		try {
			swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 60, noActiveWriters: true });
		} finally {
			vi.useRealTimers();
		}
		assert.equal(swept.status, "collected");
		assert.deepEqual(swept.deleted, []);
		assert.ok(await local.head(key));
	});

	it("does not expire another collector's lock early because that collector's clock runs behind the store's", async () => {
		const root = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(root);
		// Written just now by a collector whose clock is 20 minutes behind, with a 15 minute TTL on that clock.
		const holderNowMs = Date.now() - 20 * 60_000;
		const lockKey = gcLockObjectKey("00000000-skewed-collector");
		const lockBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				gcId: "00000000-skewed-collector",
				createdAt: new Date(holderNowMs).toISOString(),
				expiresAt: new Date(holderNowMs + 15 * 60_000).toISOString(),
			}),
		);
		await store.putIfAbsent(lockKey, lockBytes, { sha256: sha256Bytes(lockBytes), size: lockBytes.byteLength });

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
		assert.equal(swept.status, "skipped");
		assert.ok(await store.head(lockKey), "the other collector's lock must stay");
	});

	it("deletes nothing when a chain head or its history names anything but its own snapshot's manifest", async () => {
		const storeRoot = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(storeRoot);
		const putText = async (key: string, text: string) => {
			const bytes = new TextEncoder().encode(text);
			await store.deleteMany([key]);
			await store.putIfAbsent(key, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
			return sha256Bytes(bytes);
		};
		const data = new TextEncoder().encode("blob-only-a-hostile-head-names");
		const hash = sha256Bytes(data);
		const key = dataObjectKey(hash);
		await store.putIfAbsent(key, data, { sha256: hash, size: data.byteLength });
		const goodSha = "a".repeat(64);
		const head = (fields: Record<string, unknown>) =>
			JSON.stringify({
				version: 1,
				generation: 1,
				writerId: "w",
				snapshotId: "snap-1",
				manifestKey: "manifests/snap-1.json",
				manifestSha256: goodSha,
				baseFingerprint: "f",
				updatedAt: "2026-12-05T12:00:00.000Z",
				...fields,
			});
		const manifest = (history: unknown) =>
			JSON.stringify({ version: 3, chain: "chain-x", snapshotId: "snap-1", generation: 1, blobs: [], history });

		const cases: readonly (readonly [string, Record<string, unknown>, string?, RegExp?])[] = [
			["manifestKey outside manifests/", { manifestKey: key }],
			["manifestKey of another snapshot", { manifestKey: "manifests/snap-2.json" }],
			["snapshotId that escapes its folder", { snapshotId: "../snap-1", manifestKey: "manifests/../snap-1.json" }],
			["manifestSha256 that is not a hash", { manifestSha256: "../x" }],
			["generation that is not a number", { generation: "1" }],
			["history that is not a list", {}, manifest("snap-0"), /history/u],
			[
				"history record naming another object",
				{},
				manifest([{ snapshotId: "snap-0", manifestKey: key, manifestSha256: goodSha }]),
				/history/u,
			],
		];
		for (const [label, fields, manifestText, message] of cases) {
			const manifestSha256 =
				manifestText === undefined ? goodSha : await putText("manifests/snap-1.json", manifestText);
			await putText("heads/chain-x.json", head({ manifestSha256, ...fields }));
			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
				(err: unknown) =>
					err instanceof SnapshotStoreError && err.code === "corrupt" && (message?.test(err.message) ?? true),
				label,
			);
			assert.ok(await store.head(key), label);
			await store.deleteMany(["heads/chain-x.json", "manifests/snap-1.json"]);
		}
	});

	it("never reads or deletes listed objects whose keys are not in the store's layout", async () => {
		const storeRoot = join(tempDir, "store");
		const store = new LocalSnapshotObjectStore(storeRoot);
		const putText = async (key: string, text: string) => {
			const bytes = new TextEncoder().encode(text);
			await store.putIfAbsent(key, bytes, { sha256: sha256Bytes(bytes), size: bytes.byteLength });
		};
		const misplacedHash = sha256Bytes(new TextEncoder().encode("misplaced"));
		const strays = [
			"data/sha256/zz/not-a-hash",
			`data/sha256/${misplacedHash.startsWith("00") ? "11" : "00"}/${misplacedHash}`,
			"manifests/notes.txt",
			"heads/README",
			"bases/README.md",
			"locks/gc-notes.txt",
		];
		for (const key of strays) await putText(key, "{not-json");
		const orphan = new TextEncoder().encode("orphan-in-the-layout");
		const orphanKey = dataObjectKey(sha256Bytes(orphan));
		await store.putIfAbsent(orphanKey, orphan, { sha256: sha256Bytes(orphan), size: orphan.byteLength });

		const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.equal(swept.status, "collected");
		assert.deepEqual(swept.deleted, [orphanKey]);
		for (const key of strays) assert.ok(await store.head(key), key);
	});

	it("refuses a grace shorter than the age at which writers re-stamp reused objects unless no save is running", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const orphan = new TextEncoder().encode("orphan-under-a-short-grace");
		const orphanKey = dataObjectKey(sha256Bytes(orphan));
		await store.putIfAbsent(orphanKey, orphan, { sha256: sha256Bytes(orphan), size: orphan.byteLength });

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 1799 }),
			(err: unknown) =>
				err instanceof SnapshotStoreError && err.code === "invalid-setting" && /at least 1800/u.test(err.message),
		);
		assert.ok(await store.head(orphanKey));
		const dry = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, dryRun: true });
		assert.deepEqual(dry.candidateObjects, [orphanKey]);
		const atFloor = await collectSnapshotStoreGarbage(store, { graceSeconds: 1800 });
		assert.deepEqual(atFloor.deleted, []);
		const forced = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
		assert.deepEqual(forced.deleted, [orphanKey]);
	});

	it("deletes nothing when a manifest a live head names differs from the SHA-256 the head recorded", async () => {
		const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
		const data = new TextEncoder().encode("blob-the-real-manifest-names");
		const hash = sha256Bytes(data);
		const published = await publishSnapshot(store, {
			snapshotId: "snap-swapped",
			blobs: [{ sha256: hash, size: data.byteLength, source: data }],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [hash] })),
			chain: { chainId: "chain-swapped", writerId: "w", baseFingerprint: "f", expectedHeadGeneration: 0 },
		});
		const swapped = new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [] }));
		await store.deleteMany([published.manifestKey]);
		await store.putIfAbsent(published.manifestKey, swapped, {
			sha256: sha256Bytes(swapped),
			size: swapped.byteLength,
		});

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
			(err: unknown) =>
				err instanceof SnapshotStoreError &&
				err.code === "corrupt" &&
				err.message.includes('"manifests/snap-swapped.json", named by chain head "heads/chain-swapped.json"'),
		);
		assert.ok(await store.head(dataObjectKey(hash)));
	});

	it("probes a store without a fixed-key probe through the cache and encryption wrappers by writing a temporary object", async () => {
		const local = new LocalSnapshotObjectStore(join(tempDir, "store"));
		// A custom provider that implements everything except writeProbe.
		const custom: SnapshotObjectStore = {
			storageType: local.storageType,
			url: local.url,
			putIfAbsent: (k, s, o) => local.putIfAbsent(k, s, o),
			head: (k, o) => local.head(k, o),
			get: (k, o) => local.get(k, o),
			getToFile: (k, d, o) => local.getToFile(k, d, o),
			listPage: (p, o) => local.listPage(p, o),
			list: (p, o) => local.list(p, o),
			deleteMany: (k, o) => local.deleteMany(k, o),
			touch: (k, o) => local.touch(k, o),
			getHead: (c, o) => local.getHead(c, o),
			compareAndSwapHead: (c, n, o) => local.compareAndSwapHead(c, n, o),
			close: () => local.close(),
		};
		const wrappers = [
			new CachedSnapshotObjectStore(custom, { cacheDir: join(tempDir, "cache") }),
			new EncryptedSnapshotObjectStore(custom, new Uint8Array(32).fill(7)),
		];
		for (const wrapper of wrappers) {
			assert.equal(wrapper.writeProbe, undefined);
			const probe = await probeSnapshotStorage(wrapper);
			assert.equal(probe.ok, true, probe.message);
			assert.equal(probe.canWrite, true);
		}
		assert.equal(
			typeof new CachedSnapshotObjectStore(local, { cacheDir: join(tempDir, "cache") }).writeProbe,
			"function",
		);
	});

	describe("stores that cannot refuse a delete after a re-stamp", () => {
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
					err.hint.includes("atomic snapshots cleanup --no-active-writers"),
			);
			assert.ok(await store.head(orphanKey), "the refusal deletes nothing");
			assert.deepEqual(await lockFolderEntries(root), [], "the GC lock and the check object are removed");

			const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, noActiveWriters: true });
			assert.equal(swept.status, "collected");
			assert.deepEqual(swept.deleted, [orphanKey]);
			assert.ok(await store.head(liveKey));
			assert.deepEqual(await lockFolderEntries(root), []);
		});

		it("prunes a superseded manifest on such a store only when no saves are running", async () => {
			const root = join(tempDir, "store");
			const store = new LocalSnapshotObjectStore(root);
			const publishGeneration = async (generation: number, payload: string) => {
				const data = new TextEncoder().encode(payload);
				const hash = sha256Bytes(data);
				const snapshotId = `snap-unfenced-${generation}`;
				await publishSnapshot(store, {
					snapshotId,
					blobs: [{ sha256: hash, size: data.byteLength, source: data }],
					manifestBytes: new TextEncoder().encode(
						JSON.stringify({
							version: 3,
							chain: "chain-unfenced",
							snapshotId,
							generation,
							blobs: [dataObjectKey(hash)],
						}),
					),
					chain: {
						chainId: "chain-unfenced",
						writerId: "w",
						baseFingerprint: "f",
						expectedHeadGeneration: generation - 1,
					},
				});
				return { key: dataObjectKey(hash), manifestKey: manifestObjectKey(snapshotId) };
			};
			const gen1 = await publishGeneration(1, "only generation one uses this");
			await publishGeneration(2, "generation two uses this");
			await backdateLocalFile(root, gen1.key, 7200);
			await backdateLocalFile(root, gen1.manifestKey, 7200);
			store.touch = async (key) => (await store.head(key)) !== undefined;

			await assert.rejects(
				() => collectSnapshotStoreGarbage(store, { graceSeconds: 3600 }),
				(err: unknown) => err instanceof SnapshotStoreError && err.code === "conditional-delete-unsupported",
			);
			assert.ok(await store.head(gen1.manifestKey), "the refusal keeps the superseded manifest");
			assert.ok(await store.head(gen1.key));

			const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600, noActiveWriters: true });
			assert.deepEqual(swept.prunedManifests, [gen1.manifestKey]);
			assert.deepEqual(swept.deleted, [gen1.key]);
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
			await assert.rejects(() =>
				collectSnapshotStoreGarbage(store, { graceSeconds: 3600, signal: controller.signal }),
			);
			assert.deepEqual(
				await lockFolderEntries(root),
				[],
				"the lock and the check object are removed after a cancel",
			);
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

		it("sends data deletes and manifest prunes with only the time or version condition, never an If-Match beside it", async () => {
			const root = join(tempDir, "store");
			const store = new LocalSnapshotObjectStore(root);
			const publishGeneration = async (generation: number, payload: string) => {
				const data = new TextEncoder().encode(payload);
				const hash = sha256Bytes(data);
				const snapshotId = `snap-shape-${generation}`;
				await publishSnapshot(store, {
					snapshotId,
					blobs: [{ sha256: hash, size: data.byteLength, source: data }],
					manifestBytes: new TextEncoder().encode(
						JSON.stringify({
							version: 3,
							chain: "chain-shape",
							snapshotId,
							generation,
							blobs: [dataObjectKey(hash)],
						}),
					),
					chain: {
						chainId: "chain-shape",
						writerId: "w",
						baseFingerprint: "f",
						expectedHeadGeneration: generation - 1,
					},
				});
				return { key: dataObjectKey(hash), manifestKey: manifestObjectKey(snapshotId) };
			};
			const gen1 = await publishGeneration(1, "shape: only generation one");
			await publishGeneration(2, "shape: generation two");
			await backdateLocalFile(root, gen1.key, 7200);
			await backdateLocalFile(root, gen1.manifestKey, 7200);

			// Report the version tokens a GCS-style store lists, so the collector has an ETag and a generation to choose from.
			const listPage = store.listPage.bind(store);
			store.listPage = async (prefix, options) => {
				const page = await listPage(prefix, options);
				return {
					...page,
					objects: page.objects.map((o) => ({ ...o, etag: '"v1"', generation: "7", metageneration: "1" })),
				};
			};
			const sent: SnapshotDeleteTarget[] = [];
			const deleteMany = store.deleteMany.bind(store);
			store.deleteMany = async (targets, options) => {
				sent.push(...targets.filter((t) => typeof t !== "string" && !t.key.startsWith("locks/")));
				const local = targets.map((t) =>
					typeof t === "string" ? t : { key: t.key, ifUnmodifiedSince: t.ifUnmodifiedSince },
				);
				return deleteMany(local, options);
			};

			const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
			assert.deepEqual(swept.deleted, [gen1.key]);
			assert.deepEqual(swept.prunedManifests, [gen1.manifestKey]);
			assert.deepEqual(
				sent.map((t) => (typeof t === "string" ? t : t.key)).sort(),
				[gen1.key, gen1.manifestKey].sort(),
			);
			for (const target of sent) {
				assert.ok(typeof target !== "string");
				assert.equal(target.ifMatchEtag, undefined, `${target.key} must not carry If-Match`);
				assert.ok(target.ifUnmodifiedSince instanceof Date, `${target.key} carries the time condition`);
				assert.equal(target.ifGenerationMatch, "7");
				assert.equal(target.ifMetagenerationMatch, "1");
			}
		});

		it("deletes nothing when the delete step runs without this run's delete check, unless no save is running", async () => {
			const root = join(tempDir, "store");
			const store = new LocalSnapshotObjectStore(root);
			const { orphanKey } = await seedLiveAndOrphan(root, store);
			const orphan = await store.head(orphanKey);
			assert.ok(orphan);
			const sent: SnapshotDeleteTarget[] = [];
			const deleteMany = store.deleteMany.bind(store);
			store.deleteMany = async (targets, options) => {
				sent.push(...targets);
				return deleteMany(targets, options);
			};

			type Verdict = Parameters<typeof deleteCollectedObjects>[1]["probeVerdict"];
			const verdicts: Verdict[] = [
				undefined,
				{ outcome: "not-enforced", reason: "the store deleted a re-stamped object" },
				{ outcome: "interrupted", cause: "vanished" },
			];
			for (const probeVerdict of verdicts) {
				await assert.rejects(
					() =>
						deleteCollectedObjects(store, {
							candidates: [orphan],
							manifests: [],
							probeVerdict,
							noActiveWriters: false,
						}),
					(err: unknown) => err instanceof SnapshotStoreError && err.code === "conditional-delete-unsupported",
					probeVerdict?.outcome ?? "no check",
				);
			}
			assert.deepEqual(sent, [], "a refused delete step sends no delete at all");
			assert.ok(await store.head(orphanKey));

			const unchecked = await deleteCollectedObjects(store, {
				candidates: [orphan],
				manifests: [],
				probeVerdict: undefined,
				noActiveWriters: true,
			});
			assert.deepEqual(unchecked.deleteRes.deleted, [orphanKey]);
			const first = sent[0] as SnapshotDeleteTarget | undefined;
			assert.ok(first !== undefined && typeof first !== "string");
			assert.equal(first.ifUnmodifiedSince, undefined, "no time condition without the check");
		});

		it("keeps an object listed without a version token the store's delete fence relies on", async () => {
			const root = join(tempDir, "store");
			const store = new LocalSnapshotObjectStore(root);
			const { liveKey, orphanKey } = await seedLiveAndOrphan(root, store);
			// Like GCS: a single-object read reports generation and metageneration, but this listing leaves them out.
			const head = store.head.bind(store);
			store.head = async (key, options) => {
				const meta = await head(key, options);
				return meta === undefined ? undefined : { ...meta, generation: "1", metageneration: "1" };
			};
			const deleteMany = store.deleteMany.bind(store);
			store.deleteMany = async (targets, options) =>
				deleteMany(
					targets.map((t) => (typeof t === "string" ? t : { key: t.key, ifUnmodifiedSince: t.ifUnmodifiedSince })),
					options,
				);

			const swept = await collectSnapshotStoreGarbage(store, { graceSeconds: 3600 });
			assert.deepEqual(swept.deleted, []);
			assert.deepEqual(swept.skippedPrecondition, [orphanKey]);
			assert.ok(await store.head(orphanKey), "an object the fence can't protect is never deleted");
			assert.ok(await store.head(liveKey));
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
	});

	describe("saves", () => {
		it("leaves no pending-save record after a save whose head swap the store refused", async () => {
			const storeRoot = join(tempDir, "store");
			const { init, saveOptions } = await initTestWorktree(tempDir, storeRoot, "chain-refused");
			const imageHandle = await open(init.imagePath, "r+");
			await imageHandle.write(Buffer.alloc(4096, 0xab), 0, 4096, 8192);
			await imageHandle.close();
			// The store refuses the head swap, as a store that denies this credential the chain head would.
			const unregister = registerSnapshotObjectStoreProvider("file", () => {
				const local = new LocalSnapshotObjectStore(storeRoot, saveOptions.snapshots.storage);
				return {
					storageType: local.storageType,
					url: local.url,
					putIfAbsent: (k, s, o) => local.putIfAbsent(k, s, o),
					head: (k, o) => local.head(k, o),
					get: (k, o) => local.get(k, o),
					getToFile: (k, d, o) => local.getToFile(k, d, o),
					listPage: (p, o) => local.listPage(p, o),
					list: (p, o) => local.list(p, o),
					deleteMany: (k, o) => local.deleteMany(k, o),
					touch: (k, o) => local.touch(k, o),
					getHead: (c, o) => local.getHead(c, o),
					compareAndSwapHead: async () => {
						throw new SnapshotStoreError({
							code: "access-denied",
							storageUrl: local.url,
							operation: "compareAndSwapHead",
							summary: "Writing the chain head was denied",
							hint: "Grant write access to heads/.",
							retryable: false,
						});
					},
					writeProbe: (payload, signal) => local.writeProbe(payload, signal),
					close: () => local.close(),
				} satisfies SnapshotObjectStore;
			});
			try {
				const saved = await saveSnapshot(saveOptions);
				assert.equal(saved.saved, false);
				if (!saved.saved) assert.equal(saved.error.code, "access-denied");
			} finally {
				unregister();
			}
			assert.deepEqual(await findFiles(join(tempDir, "a-images"), "pending-save.json"), []);
		});

		it("removes a killed restore's staged image and download folder even when the worktree is already current", async () => {
			const storeRoot = join(tempDir, "store");
			const { init, saveOptions } = await initTestWorktree(tempDir, storeRoot, "chain-current");
			const saved = await saveSnapshot(saveOptions);
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			const imageFolder = dirname(init.imagePath);
			const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
			assert.ok(deadPid !== undefined && deadPid > 0);
			const owner = `${deadPid}-${await tempOwnerTag()}`;
			const stagedImage = join(imageFolder, `.atomic-restore-stage-${owner}-1.img`);
			const downloadFolder = join(imageFolder, ".atomic-restore-tmp", `wake-${owner}-abc123`);
			await mkdir(downloadFolder, { recursive: true });
			await writeFile(join(downloadFolder, "reassembled.bdiff"), "partial");
			await writeFile(stagedImage, "partial");

			const restored = await restoreSnapshot(saveOptions);
			assert.equal(restored.status, "current");
			await assert.rejects(() => stat(stagedImage), /ENOENT/u);
			await assert.rejects(() => stat(downloadFolder), /ENOENT/u);
		});

		it("removes the temporary images and markers a killed save left beside the worktree image", async () => {
			const storeRoot = join(tempDir, "store");
			const { init, saveOptions } = await initTestWorktree(tempDir, storeRoot, "chain-sweep");
			const imageFolder = dirname(init.imagePath);
			const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
			assert.ok(deadPid !== undefined && deadPid > 0);
			const owner = `${deadPid}-${await tempOwnerTag()}`;
			const leftovers = [".atomic-checkpoint-", ".atomic-mkfs-", ".atomic-clean-", ".atomic-clone-"].map((prefix) =>
				join(imageFolder, `${prefix}${owner}-1.img`),
			);
			leftovers.push(join(imageFolder, `.atomic-marker-${owner}-1.tmp`));
			const running = join(imageFolder, `.atomic-checkpoint-${process.pid}-${await tempOwnerTag()}-1.img`);
			for (const file of [...leftovers, running]) await writeFile(file, "partial");

			const saved = await saveSnapshot(saveOptions);
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			for (const file of leftovers) await assert.rejects(() => stat(file), /ENOENT/u, file);
			assert.ok(await stat(running), "a running process's image is kept");
		});
	});

	describe("prepared bases", () => {
		it("returns one published base when the same image is prepared twice, one after the other or at once", async () => {
			const storeRoot = join(tempDir, "store");
			const first = await prepareTestBase(tempDir, storeRoot, "a");
			const second = await prepareTestBase(tempDir, storeRoot, "b");
			assert.deepEqual(second.base, first.base);

			const raceRoot = join(tempDir, "race-store");
			const [left, right] = await Promise.all([
				prepareTestBase(tempDir, raceRoot, "c"),
				prepareTestBase(tempDir, raceRoot, "d"),
			]);
			assert.deepEqual(right.base, left.base);
			const store = new LocalSnapshotObjectStore(raceRoot);
			assert.deepEqual(await loadBaseRefFromStore(store, left.base.baseId), left.base);
			assert.ok(await store.head(left.base.compactKey));
		});

		it("re-uploads a published base's missing compact object when the same image is prepared again", async () => {
			const storeRoot = join(tempDir, "store");
			const first = await prepareTestBase(tempDir, storeRoot, "a");
			const store = new LocalSnapshotObjectStore(storeRoot);
			await store.deleteMany([first.base.compactKey]);

			const again = await prepareTestBase(tempDir, storeRoot, "b");
			assert.deepEqual(again.base, first.base);
			assert.ok(await store.head(first.base.compactKey));
		});

		it("refuses to reuse a published base record that describes a different image", async () => {
			const storeRoot = join(tempDir, "store");
			const first = await prepareTestBase(tempDir, storeRoot, "a");
			const store = new LocalSnapshotObjectStore(storeRoot);
			const recordKey = `bases/${first.base.baseId}.json`;
			const altered = new TextEncoder().encode(
				JSON.stringify({ ...first.base, imageBytes: first.base.imageBytes + 4096 }),
			);
			await store.deleteMany([recordKey]);
			await store.putIfAbsent(recordKey, altered, { sha256: sha256Bytes(altered), size: altered.byteLength });

			await assert.rejects(
				() => prepareTestBase(tempDir, storeRoot, "b"),
				(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
			);
		});

		it("rejects base ids, hashes, keys, formats and sizes that could leave the base cache or the store layout", async () => {
			const storeRoot = join(tempDir, "store");
			const prepared = await prepareTestBase(tempDir, storeRoot, "a");
			const store = new LocalSnapshotObjectStore(storeRoot);
			const cacheRoot = join(tempDir, "victim-machine", "bases");
			const victim = join(tempDir, "victim-machine", "precious", "other-worktree.img");
			await mkdir(dirname(victim), { recursive: true });
			await writeFile(victim, "user data that must survive");

			const hostile: readonly (readonly [string, Record<string, unknown>])[] = [
				["rawSha256 path", { rawSha256: "../../precious/other-worktree" }],
				["compactKey outside data/", { compactKey: "heads/chain.json" }],
				["compactSha256 not a hash", { compactSha256: "../x" }],
				["compactRawSha256 not a hash", { compactRawSha256: "ZZ" }],
				["imageFormat unknown", { imageFormat: "../x" }],
				["compactEncoding unknown", { compactEncoding: "gzip" }],
				["imageBytes negative", { imageBytes: -1 }],
				["compactRawBytes fractional", { compactRawBytes: 0.5 }],
				["imageBytes over 1 TiB", { imageBytes: 2 ** 40 + 4096 }],
				["compactRawBytes larger than any .bdiff of the image", { compactRawBytes: prepared.base.imageBytes * 2 }],
				["baseId of another image", { baseId: computeBaseId(prepared.base.imageFormat, "e".repeat(64)) }],
			];
			const recordKey = `bases/${prepared.base.baseId}.json`;
			for (const [label, fields] of hostile) {
				const base = { ...prepared.base, ...fields } as BlockdiffImageBaseRef;
				await assert.rejects(
					() => ensureLocalBaseImage(store, base, { baseCacheDir: cacheRoot }),
					(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
					label,
				);
				assert.equal(await readFile(victim, "utf8"), "user data that must survive", label);

				const record = new TextEncoder().encode(JSON.stringify(base));
				await store.deleteMany([recordKey]);
				await store.putIfAbsent(recordKey, record, { sha256: sha256Bytes(record), size: record.byteLength });
				await assert.rejects(
					() => loadBaseRefFromStore(store, prepared.base.baseId),
					(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
					label,
				);
			}
			await assert.rejects(
				() => loadBaseRefFromStore(store, "../heads/chain"),
				(err: unknown) => err instanceof SnapshotError && err.code === "base-unavailable",
			);
		});

		it("refuses a compact base object that describes an image of another size before writing or hashing it", async () => {
			const store = new LocalSnapshotObjectStore(join(tempDir, "store"));
			// A 4 KiB .bdiff whose header claims a 1 TiB target with no ranges.
			const bdiff = Buffer.alloc(4096);
			bdiff.write("BDIFFv1\0", 0, "ascii");
			bdiff.writeBigUInt64LE(2n ** 40n, 8);
			const compactSha256 = sha256Bytes(bdiff);
			await store.putIfAbsent(dataObjectKey(compactSha256), bdiff, {
				sha256: compactSha256,
				size: bdiff.byteLength,
			});
			const imageFormat = platformImageFormat();
			const rawSha256 = "a".repeat(64);
			const base = {
				baseId: computeBaseId(imageFormat, rawSha256),
				imageFormat,
				imageBytes: 16 * 1024 * 1024,
				rawSha256,
				compactKey: dataObjectKey(compactSha256),
				compactSha256,
				compactBytes: bdiff.byteLength,
				compactEncoding: "bdiff" as const,
				compactRawSha256: compactSha256,
				compactRawBytes: bdiff.byteLength,
			};
			const cacheRoot = join(tempDir, "bases");

			await assert.rejects(
				() => ensureLocalBaseImage(store, base, { baseCacheDir: cacheRoot }),
				(err: unknown) =>
					err instanceof SnapshotError && err.code === "corrupt" && /1099511627776-byte/.test(err.message),
			);
			assert.deepEqual(await verifyLocalBaseCache(cacheRoot, { all: true }), {
				cached: 0,
				checked: 0,
				valid: 0,
				evicted: 0,
			});
			assert.deepEqual(
				(await readdir(cacheRoot)).filter((name) => !name.startsWith(".")),
				[],
				"a refused base leaves nothing in the cache",
			);
		});

		it("reports a base download that fails for another reason with that reason, not as a damaged object", async () => {
			const storeRoot = join(tempDir, "store");
			const prepared = await prepareTestBase(tempDir, storeRoot);
			const local = new LocalSnapshotObjectStore(storeRoot);
			const outage = new SnapshotStoreError({
				code: "unreachable",
				storageUrl: local.url,
				key: prepared.base.compactKey,
				operation: "getToFile",
				summary: "Couldn't reach the store",
				hint: "Check the network.",
				retryable: true,
			});
			const unreachable: SnapshotObjectStore = Object.assign(Object.create(local) as SnapshotObjectStore, {
				getToFile: async () => {
					throw outage;
				},
			});
			await assert.rejects(
				() => ensureLocalBaseImage(unreachable, prepared.base, { baseCacheDir: join(tempDir, "fresh-bases") }),
				(err: unknown) => err === outage,
			);
		});

		it("builds a base while a save on another machine re-stamps its compact object", async () => {
			const storeRoot = join(tempDir, "store");
			const prepared = await prepareTestBase(tempDir, storeRoot);
			const local = new LocalSnapshotObjectStore(storeRoot);
			// A cloud store reads a large object in ranges. A save elsewhere re-stamps the object's metadata, which gives it
			// a new version with the same bytes: a download with a SHA-256 to check finishes anyway, but one without has to
			// keep every range on the version it started with, so it fails with precondition-failed.
			const restampedWhileRead: SnapshotObjectStore = Object.assign(Object.create(local) as SnapshotObjectStore, {
				async getToFile(key: string, destPath: string, options?: Parameters<SnapshotObjectStore["getToFile"]>[2]) {
					const digest =
						options?.expectedSha256 === null
							? undefined
							: (options?.expectedSha256 ?? sha256FromDataObjectKey(key));
					if (digest === undefined) {
						throw new SnapshotStoreError({
							code: "precondition-failed",
							storageUrl: local.url,
							key,
							operation: "getToFile",
							summary: `Precondition failed during getToFile on "${key}"`,
							hint: "The object's version changed while it was read.",
							retryable: false,
						});
					}
					return local.getToFile(key, destPath, options);
				},
			});

			const built = await ensureLocalBaseImage(restampedWhileRead, prepared.base, {
				baseCacheDir: join(tempDir, "fresh-bases"),
			});
			assert.equal(built.cacheHit, false);
			assert.equal((await stat(built.filePath)).size, prepared.base.imageBytes);
		});

		it("refuses a compact base object whose length isn't the one its record names, before building any image", async () => {
			const storeRoot = join(tempDir, "store");
			const prepared = await prepareTestBase(tempDir, storeRoot);
			const cacheRoot = join(tempDir, "fresh-bases");
			const recordedBytes = prepared.base.compactBytes + 1;

			await assert.rejects(
				() =>
					ensureLocalBaseImage(
						new LocalSnapshotObjectStore(storeRoot),
						{ ...prepared.base, compactBytes: recordedBytes },
						{ baseCacheDir: cacheRoot },
					),
				// The download itself refuses an object of another length than the record names.
				(err: unknown) =>
					err instanceof SnapshotError &&
					err.code === "corrupt" &&
					err.message.includes(`doesn't match the ${recordedBytes} bytes`) &&
					err.message.includes(`expected ${recordedBytes} bytes, got ${prepared.base.compactBytes}`),
			);
			assert.deepEqual(
				(await readdir(cacheRoot)).filter((name) => !name.startsWith(".")),
				[],
				"a refused base leaves nothing in the cache",
			);
		});

		it("refuses a compact base object whose stored bytes changed, before building any image", async () => {
			const storeRoot = join(tempDir, "store");
			const prepared = await prepareTestBase(tempDir, storeRoot);
			const objectPath = join(storeRoot, ...prepared.base.compactKey.split("/"));
			const bytes = await readFile(objectPath);
			bytes[bytes.byteLength - 1] = bytes[bytes.byteLength - 1]! ^ 0x01;
			await rm(objectPath, { force: true });
			await writeFile(objectPath, bytes);
			const cacheRoot = join(tempDir, "fresh-bases");

			await assert.rejects(
				() =>
					ensureLocalBaseImage(new LocalSnapshotObjectStore(storeRoot), prepared.base, {
						baseCacheDir: cacheRoot,
					}),
				(err: unknown) =>
					err instanceof SnapshotError &&
					err.code === "corrupt" &&
					err.message.includes(
						`doesn't match the ${prepared.base.compactBytes} bytes with SHA-256 ${prepared.base.compactSha256}`,
					),
			);
			assert.deepEqual(
				(await readdir(cacheRoot)).filter((name) => !name.startsWith(".")),
				[],
				"a refused base leaves nothing in the cache",
			);
		});

		it("never serves a base cached from one store to a session that uses another store", async () => {
			const prepared = await prepareTestBase(tempDir, join(tempDir, "store-a"), "a");
			const otherStore = new LocalSnapshotObjectStore(join(tempDir, "store-b"));

			await assert.rejects(
				() => ensureLocalBaseImage(otherStore, prepared.base, { baseCacheDir: join(tempDir, "a-bases") }),
				(err: unknown) => err instanceof SnapshotError && err.code === "base-unavailable",
			);
			assert.ok(await stat(prepared.localBasePath), "the first store's cached base stays in place");
		});

		it("removes what a killed process left in the base cache and keeps a running process's files", async () => {
			const storeRoot = join(tempDir, "store");
			const first = await prepareTestBase(tempDir, storeRoot, "a");
			const cacheRoot = join(tempDir, "a-bases");
			const storeFolder = dirname(first.localBasePath);
			const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
			assert.ok(deadPid !== undefined && deadPid > 0);
			const owner = `${deadPid}-${await tempOwnerTag()}`;
			const leftovers = [
				join(storeFolder, `.atomic-base-${owner}-1.tmp`),
				join(storeFolder, `.atomic-stamp-${owner}-1.tmp`),
				join(cacheRoot, `.atomic-clone-${owner}-1.tmp`),
				join(cacheRoot, ".tmp", `base-dl-${owner}-abc123`, "base.bdiff"),
				join(cacheRoot, ".tmp", `base-build-${owner}-abc123`, "base.img"),
			];
			const running = join(storeFolder, `.atomic-base-${process.pid}-${await tempOwnerTag()}-1.tmp`);
			for (const file of [...leftovers, running]) {
				await mkdir(dirname(file), { recursive: true });
				await writeFile(file, "partial");
			}

			await prepareTestBase(tempDir, storeRoot, "a");
			for (const file of leftovers) {
				await assert.rejects(() => stat(file), /ENOENT/u, file);
			}
			await assert.rejects(() => stat(join(cacheRoot, ".tmp", `base-dl-${owner}-abc123`)));
			assert.ok(await stat(running), "a running process's file is kept");
		});

		it("re-verifies cached bases on demand and evicts one whose bytes changed", async () => {
			const prepared = await prepareTestBase(tempDir, join(tempDir, "store"), "a");
			const cacheRoot = join(tempDir, "a-bases");
			assert.equal(
				prepared.localBasePath,
				cachedBaseImagePath(dirname(prepared.localBasePath), prepared.base.rawSha256, prepared.base.imageFormat),
			);

			assert.deepEqual(await verifyLocalBaseCache(cacheRoot), { cached: 1, checked: 0, valid: 0, evicted: 0 });
			assert.deepEqual(await verifyLocalBaseCache(cacheRoot, { all: true }), {
				cached: 1,
				checked: 1,
				valid: 1,
				evicted: 0,
			});

			if (process.platform !== "win32") await chmod(prepared.localBasePath, 0o644);
			const handle = await open(prepared.localBasePath, "r+");
			try {
				await handle.write(Buffer.alloc(4096, 0xee), 0, 4096, 8192);
			} finally {
				await handle.close();
			}
			assert.deepEqual(await verifyLocalBaseCache(cacheRoot, { all: true }), {
				cached: 1,
				checked: 1,
				valid: 0,
				evicted: 1,
			});
			await assert.rejects(() => stat(prepared.localBasePath));
		});
		it("records a base's Git remote without any credential, dropping a remote it cannot parse safely", () => {
			const cases: readonly (readonly [string, string | undefined])[] = [
				["https://user:tok123@host:99999/r", undefined],
				["https://x-access-token:tok123@git hub.com/o/r", undefined],
				["user:tok123@host:path/r", "user@host:path/r"],
				["https://x-access-token:abc@github.com/o/r.git?token=zz&ref=main", "https://github.com/o/r.git?ref=main"],
				["git@github.com:o/r.git", "git@github.com:o/r.git"],
				["ssh://git:pw@host:22/o/r", "ssh://host:22/o/r"],
				["/home/me/repo", "/home/me/repo"],
				["C:\\repos\\x", "C:\\repos\\x"],
				["ftp://user:pw@host/r", undefined],
				["mirror@internal", undefined],
			];
			for (const [input, expected] of cases) assert.equal(sanitizeBaseRepoUrl(input), expected, input);
		});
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
