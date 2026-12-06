import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	collectSnapshotStoreGarbage,
	LocalSnapshotObjectStore,
	manifestObjectKey,
	openSnapshotObjectStore,
	parseSnapshotStorageUrl,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	ensureLocalBaseImage,
	forkSnapshot,
	initSnapshotWorktree,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	restoreSnapshotInternal,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readRestoreMarker,
	resolveWorktreeStateDir,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createInMemoryMountController(options?: {
	readonly backingByMount?: Map<string, string>;
}): SnapshotMountController {
	const mounted = options?.backingByMount ?? new Map<string, string>();
	// A mount table names the folder by its real path, whatever path reached it.
	const key = (mountPoint: string): string => {
		try {
			return realpathSync(mountPoint);
		} catch {
			return resolve(mountPoint);
		}
	};
	return {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(key(mountPoint), resolve(imagePath));
		},
		async unmount({ mountPoint }) {
			mounted.delete(key(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(key(mountPoint));
		},
		async mountedImagePath(mountPoint) {
			return mounted.get(key(mountPoint));
		},
	};
}

function writeAtOffset(filePath: string, offset: number, fillByte: number, length = 4096): void {
	const data = readFileSync(filePath);
	data.fill(fillByte, offset, offset + length);
	writeFileSync(filePath, data);
}

/** An edit made through a mounted worktree: the image's bytes change, and so does a file in the folder. */
function editWorktree(imagePath: string, mountPoint: string, offset: number, fillByte: number): void {
	writeAtOffset(imagePath, offset, fillByte);
	writeFileSync(join(mountPoint, "edited.txt"), `${offset}:${fillByte}\n`);
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("snapshot restore, fork, security, and platform regressions", () => {
	test("symlinked worktree path and realpath resolve to one worktree slot and image", async () => {
		if (process.platform === "win32") return;
		const root = makeTempDir("snap-symlink-slot-");
		const storeDir = join(root, "store");
		const realParent = join(root, "real");
		const linkParent = join(root, "link");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(realParent, { recursive: true });
		symlinkSync(realParent, linkParent);

		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:symlink-test",
			agentDir,
			env: {},
			snapshots,
		});

		const linkWork = join(linkParent, "work");
		const realWork = join(realParent, "work");
		const init = await initSnapshotWorktree({
			cwd: linkWork,
			baseId: prepared.base.baseId,
			chain: "sym-chain",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, linkWork, 4096, 0x33);

		const saved1 = await saveSnapshot({ cwd: linkWork, chain: "sym-chain", agentDir, env: {}, snapshots });
		assert.equal(saved1.saved, true);

		// Accessing the same worktree via its real path must share the exact same state dir and chain marker.
		const [slotLink, slotReal] = await Promise.all([
			resolveWorktreeStateDir(imageDir, linkWork),
			resolveWorktreeStateDir(imageDir, realWork),
		]);
		assert.equal(slotLink.worktreeId, slotReal.worktreeId);
		assert.equal(slotLink.stateDir, slotReal.stateDir);

		const headViaReal = await snapshotHead({ cwd: realWork, chain: "sym-chain", agentDir, env: {}, snapshots });
		assert.equal(headViaReal.saved, true);
		assert.equal(headViaReal.generation, 1);

		// A session opened through the real path finds the same worktree current. (The host's controller records no list
		// of its files, so an explicit restore would refuse rather than call it current.)
		const restoredViaReal = await restoreSnapshotInternal({
			cwd: realWork,
			chain: "sym-chain",
			allowOverwrite: false,
			agentDir,
			env: {},
			snapshots,
		});
		assert.equal(restoredViaReal.status, "current");
	});

	test("forking a generation published by rollback produces a valid, readable gen-1 chain", async () => {
		const root = makeTempDir("snap-fork-after-rollback-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		const workB = join(root, "work-b");
		mkdirSync(storeDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:fork-rb",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x11);
		const s1 = await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(s1.saved, true);

		editWorktree(init.imagePath, workA, 4096, 0x22);
		const s2 = await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(s2.saved, true);

		const rb = await rollbackSnapshot({ cwd: workA, chain: "c1", to: 1, force: true, agentDir, env: {}, snapshots });
		assert.equal(rb.status, "restored");
		if (rb.status === "restored") {
			assert.equal(rb.generation, 3);
		}

		// Forking gen 3 (which carries rolledBackFromGeneration: 1) must strip rolledBackFromGeneration on gen 1.
		const forked = await forkSnapshot({
			fromChain: "c1",
			chain: "c2",
			cwd: workB,
			agentDir,
			env: {},
			snapshots,
		});
		assert.equal(forked.chain, "c2");
		assert.equal(forked.generation, 1);
		assert.equal(forked.restored?.status, "restored");

		const listed = await listSnapshotGenerations({ chain: "c2", agentDir, env: {}, snapshots });
		assert.equal(listed.generations.length, 1);
		assert.equal(listed.generations[0]!.generation, 1);
		assert.equal(listed.generations[0]!.rolledBackFromGeneration, undefined);
	});

	test("journal-less restore never moves an unrelated sibling .atomic-restore-prev-* backup", async () => {
		const root = makeTempDir("snap-sibling-backup-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		const workB = join(root, "work-b");
		mkdirSync(storeDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:sibling",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x44);
		const s1 = await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(s1.saved, true);

		// Plant an unrelated sibling backup file in workB's state directory with NO restore.json journal.
		const { stateDir } = await resolveWorktreeStateDir(imageDir, workB);
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const unrelatedBackup = join(stateDir, ".atomic-restore-prev-99999-unrelated.img");
		writeFileSync(unrelatedBackup, Buffer.from("unrelated-backup-data"));

		const res = await restoreSnapshot({ cwd: workB, chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(res.status, "restored");
		assert.equal(existsSync(unrelatedBackup), true, "unrelated sibling backup must stay untouched");
		assert.equal(readFileSync(unrelatedBackup, "utf8"), "unrelated-backup-data");
	});

	test("interrupted pre-swap staged restore marker never authorizes discarding later local edits without force", async () => {
		const root = makeTempDir("snap-staged-dirty-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		const workB = join(root, "work-b");
		mkdirSync(storeDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:staged",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x10);
		assert.equal((await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots })).saved, true);

		const wake1 = await restoreSnapshot({ cwd: workB, chain: "c1", agentDir, env: {}, snapshots });
		assert.equal(wake1.status, "restored");

		// Advance remote head on workA so workB is behind head.
		editWorktree(init.imagePath, workA, 4096, 0x20);
		assert.equal((await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots })).saved, true);

		// Simulate a crash right after writing the pre-swap `staged` restore marker on workB.
		const { stateDir } = await resolveWorktreeStateDir(imageDir, workB);
		const workBImagePath = wake1.status === "restored" ? wake1.imagePath : "";
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "c1",
			snapshotId: "snap-interrupted",
			generation: 2,
			targetImagePath: workBImagePath,
			phase: "staged",
			startedAt: new Date().toISOString(),
		});
		assert.equal((await readRestoreMarker(stateDir))?.phase, "staged");

		// Now edit workB's local image (unsaved local work) and retry restore WITHOUT --force.
		editWorktree(workBImagePath, workB, 8192, 0x77);
		const beforeBytes = readFileSync(workBImagePath);

		await assert.rejects(
			() => restoreSnapshot({ cwd: workB, chain: "c1", agentDir, env: {}, snapshots }),
			(err: unknown) => err instanceof SnapshotError && err.code === "chain-conflict",
		);
		assert.deepEqual(readFileSync(workBImagePath), beforeBytes, "unsaved local edit must be preserved");
	});

	test("mismatched mounted backing image at mountPoint refuses to report current", async () => {
		const root = makeTempDir("snap-wrong-mount-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		mkdirSync(storeDir, { recursive: true });

		const backingByMount = new Map<string, string>();
		const controller = createInMemoryMountController({ backingByMount });
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:mount-id",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x55);
		assert.equal((await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots })).saved, true);

		// Replace the mounted backing path with an unrelated image while keeping the marker at head.
		const unrelatedImage = join(root, "unrelated.img");
		writeFileSync(unrelatedImage, Buffer.alloc(4096, 0xaa));
		backingByMount.set(realpathSync(workA), unrelatedImage);

		await assert.rejects(
			() => restoreSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots }),
			(err: unknown) => err instanceof SnapshotError && err.code === "chain-conflict",
		);
	});

	test("late-appearing target file during staging rejects cleanly with zero unhandledRejection events", async () => {
		const root = makeTempDir("snap-unhandled-rej-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		const workB = join(root, "work-b");
		const customTarget = join(imageDir, "late-target.img");
		mkdirSync(storeDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:no-unhandled",
			agentDir,
			env: {},
			snapshots,
		});
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "c1",
			agentDir,
			env: {},
			snapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x66);
		assert.equal((await saveSnapshot({ cwd: workA, chain: "c1", agentDir, env: {}, snapshots })).saved, true);

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			await assert.rejects(
				() =>
					restoreSnapshot({
						cwd: workB,
						chain: "c1",
						imagePath: customTarget,
						agentDir,
						env: {},
						snapshots,
						// Appear right before swap after staging finished.
						mountController: {
							...controller,
							async unmount(ctx) {
								writeFileSync(customTarget, Buffer.from("concurrently-created-file"));
								await controller.unmount(ctx);
							},
						},
					}),
				(err: unknown) => err instanceof SnapshotError && err.code === "chain-conflict",
			);
			await new Promise((r) => setTimeout(r, 30));
			assert.deepEqual(unhandled, [], "no unhandledRejection may fire when late-target guard rejects");
			assert.equal(readFileSync(customTarget, "utf8"), "concurrently-created-file");
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	test("truncated external baseStorage compact object refuses save even on warm local base cache", async () => {
		const root = makeTempDir("snap-trunc-ext-base-");
		const docStoreDir = join(root, "doc-store");
		const baseStoreDir = join(root, "base-store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const workA = join(root, "work-a");
		mkdirSync(docStoreDir, { recursive: true });
		mkdirSync(baseStoreDir, { recursive: true });

		const controller = createInMemoryMountController();
		const baseSnapshots = {
			on: true,
			storage: pathToFileURL(baseStoreDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:ext-trunc",
			agentDir,
			env: {},
			snapshots: baseSnapshots,
		});

		const splitSnapshots = {
			on: true,
			storage: pathToFileURL(docStoreDir).toString(),
			baseStorage: pathToFileURL(baseStoreDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir,
			mountController: controller,
		};
		const init = await initSnapshotWorktree({
			cwd: workA,
			baseId: prepared.base.baseId,
			chain: "split-c1",
			agentDir,
			env: {},
			snapshots: splitSnapshots,
		});
		editWorktree(init.imagePath, workA, 4096, 0x88);

		// Truncate the compact base object in external base storage while the local base cache stays warm.
		const compactDiskPath = join(baseStoreDir, prepared.base.compactKey);
		truncateSync(compactDiskPath, Math.max(1, prepared.base.compactBytes - 10));

		const saved = await saveSnapshot({
			cwd: workA,
			chain: "split-c1",
			agentDir,
			env: {},
			snapshots: splitSnapshots,
		});
		assert.equal(saved.saved, false);
		if (!saved.saved) {
			assert.equal(saved.error.code, "corrupt");
		}
	});

	test("ensureLocalBaseImage verifies reconstructed raw SHA-256 before admitting a base to cache", async () => {
		const root = makeTempDir("snap-poisoned-base-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const victimCacheDir = join(root, "victim-bases");
		mkdirSync(storeDir, { recursive: true });

		const controller = createInMemoryMountController();
		const snapshots = {
			on: true,
			storage: pathToFileURL(storeDir).toString(),
			imageSizeBytes: IMAGE_BYTES,
			baseCacheDir,
			imageDir: join(root, "images"),
			mountController: controller,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			envHash: "sha256:poison-base",
			agentDir,
			env: {},
			snapshots,
		});

		// Craft a poisoned base ref that keeps valid compactSha256/compactRawSha256 for the compact .bdiff
		// but claims a DIFFERENT rawSha256 (matching a victim base's cache key).
		const victimRawSha = "a".repeat(64);
		const victimBaseId = `base-${createHash("sha256").update(`${prepared.base.imageFormat}:${victimRawSha}`).digest("hex").slice(0, 32)}`;
		const poisonedRef = {
			...prepared.base,
			baseId: victimBaseId,
			rawSha256: victimRawSha,
		};

		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
		try {
			await assert.rejects(
				() => ensureLocalBaseImage(store, poisonedRef, { baseCacheDir: victimCacheDir }),
				(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
			);
		} finally {
			await store.close();
		}
	});

	test("collectSnapshotStoreGarbage fails closed when a head points to a manifest from another chain or generation", async () => {
		const root = makeTempDir("snap-gc-bind-");
		const store = new LocalSnapshotObjectStore(join(root, "store"));
		const orphan = new TextEncoder().encode("must-not-delete");
		const orphanKey = `data/sha256/${sha256Bytes(orphan).slice(0, 2)}/${sha256Bytes(orphan)}`;
		await store.putIfAbsent(orphanKey, orphan, { sha256: sha256Bytes(orphan), size: orphan.byteLength });

		const badManifestBytes = new TextEncoder().encode(
			JSON.stringify({ version: 3, chain: "other-chain", snapshotId: "snap-1", generation: 1, blobs: [] }),
		);
		const badManifestSha = sha256Bytes(badManifestBytes);
		await store.putIfAbsent(manifestObjectKey("snap-1"), badManifestBytes, {
			sha256: badManifestSha,
			size: badManifestBytes.byteLength,
		});
		const headBytes = new TextEncoder().encode(
			JSON.stringify({
				version: 1,
				generation: 1,
				writerId: "w1",
				snapshotId: "snap-1",
				manifestKey: manifestObjectKey("snap-1"),
				manifestSha256: badManifestSha,
				baseFingerprint: "f".repeat(64),
				updatedAt: new Date().toISOString(),
			}),
		);
		await store.putIfAbsent("heads/c1.json", headBytes, {
			sha256: sha256Bytes(headBytes),
			size: headBytes.byteLength,
		});

		await assert.rejects(
			() => collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true }),
			(err: unknown) => err instanceof Error && /other-chain/.test(err.message),
		);
		assert.ok(await store.head(orphanKey), "orphan must stay untouched when mark fails closed");
	});

	test("status probes the nearest existing ancestor of imageDir and rejects empty/relative/tilde file: URLs", async () => {
		const root = makeTempDir("snap-ancestor-probe-");
		const deepNonExistentImageDir = join(root, "does", "not", "exist", "yet");
		const status = await snapshotStatus({
			cwd: root,
			agentDir: join(root, "agent"),
			env: {},
			snapshots: { imageDir: deepNonExistentImageDir },
		});
		assert.ok(status.fsType && status.fsType.length > 0, "status must probe nearest existing ancestor of imageDir");

		for (const bad of ["file://", "file:", "file://localhost", "file:snapshots", "file:~/snap"]) {
			assert.throws(() => parseSnapshotStorageUrl(bad), /bad-storage-url/u);
		}
	});
});
