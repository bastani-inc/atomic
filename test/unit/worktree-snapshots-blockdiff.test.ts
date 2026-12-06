import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	rmSync,
	symlinkSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	createAgentSession,
	ensureSnapshotBase,
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshotGenerations,
	prepareSnapshotBase,
	restoreSnapshot,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountContext,
	type SnapshotMountController,
	type SnapshotRestoreProgress,
	saveSnapshot,
	snapshotHead,
	snapshotStatus,
} from "@bastani/atomic";
import { blockdiffCreate, blockdiffView } from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	collectSnapshotStoreGarbage,
	openSnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	baseCacheDirForStore,
	cachedBaseImagePath,
	computeBaseId,
	createDefaultMountController,
	PINNED_XFS_MKFS_ARGS,
	platformImageFormat,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	reverifyCachedBaseIfDue,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { assertRpcSuccess } from "../../packages/coding-agent/src/modes/rpc/rpc-error-decoding.js";
import { createRpcErrorResponse } from "../../packages/coding-agent/src/modes/rpc/rpc-responses.js";
import { checkpointOfCopy, releaseCheckpointCopy } from "../helpers/snapshot-image-fixtures.js";

const XFS_SLEEP_PERF_BUDGET_MS = 5_000;

const tempDirs: string[] = [];
const activeCleanups: (() => void)[] = [];

function makeTempDir(prefix: string, baseDir = tmpdir()): string {
	const dir = mkdtempSync(join(baseDir, prefix));
	tempDirs.push(dir);
	return dir;
}

function fileUrl(dir: string): string {
	return pathToFileURL(dir).toString();
}

/**
 * In-process cross-platform mock `SnapshotMountController` that operates on real sparse files so
 * `blockdiffCreate` / `blockdiffApply` / zstd / base caching / fencing / base durability run with
 * real native blockdiff bindings on Linux, macOS, and Windows without requiring root/Admin.
 */
function createMockMountController(
	options: {
		readonly attestationFactory?: (ctx: { chain: string; generation: number; baseId: string }) => unknown;
		readonly failMount?: () => Error | undefined;
	} = {},
): {
	readonly controller: SnapshotMountController;
	readonly mounted: Map<string, string>;
	readonly calls: string[];
	readonly lastExpects: unknown[];
} {
	const mounted = new Map<string, string>();
	const calls: string[] = [];
	const lastExpects: unknown[] = [];
	const controller: SnapshotMountController = {
		async createImage({ imagePath, sizeBytes }) {
			calls.push(`createImage:${sizeBytes}`);
			const fd = openSync(imagePath, "w");
			try {
				const header = Buffer.alloc(4096, 0x11);
				header.write("MOCKIMG1", 0, "utf8");
				writeSync(fd, header, 0, header.length, 0);
				// Ensure sparse logical length without materializing zeros
				const tail = Buffer.from("END!");
				writeSync(fd, tail, 0, tail.length, sizeBytes - tail.length);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ imagePath, mountPoint, expect }: SnapshotMountContext) {
			calls.push(`mount:${mountPoint}`);
			lastExpects.push(expect);
			const failure = options.failMount?.();
			if (failure) throw failure;
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(mountPoint, imagePath);
		},
		async unmount({ mountPoint }: SnapshotMountContext) {
			calls.push(`unmount:${mountPoint}`);
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath, mountPoint, chain, generation, baseId }) {
			calls.push(`checkpoint:${mountPoint}`);
			const clonePath = `${imagePath}.checkpoint.${Date.now()}.${Math.random().toString(16).slice(2)}`;
			copyFileSync(imagePath, clonePath);
			const attestation = options.attestationFactory?.({ chain, generation, baseId });
			return { ...checkpointOfCopy(clonePath), ...(attestation !== undefined ? { attestation } : {}) };
		},
		async release({ handle }) {
			calls.push("release");
			releaseCheckpointCopy(handle);
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
	return { controller, mounted, calls, lastExpects };
}

function writeImageBlock(imagePath: string, offset: number, fillByte: number, length = 4096): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(length, fillByte), 0, length, offset);
	} finally {
		closeSync(fd);
	}
}

function readImageSlice(imagePath: string, offset: number, length = 4096): Buffer {
	const buf = readFileSync(imagePath);
	return buf.subarray(offset, offset + length);
}

afterEach(() => {
	while (activeCleanups.length > 0) {
		try {
			activeCleanups.pop()!();
		} catch {}
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("Disk-image worktree snapshots (Manifest v3, base cache, fencing, os-mismatch)", () => {
	test("prepares a base, clones worktree, sleeps via checkpoint + zstd, wakes byte-identically, enforces ABA fencing and conflict detail across SDK/CLI/RPC", async () => {
		const root = makeTempDir("atomic-img-e2e-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		const mountC = join(root, "mnt-c");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024; // 16 MiB sparse mock disk image
		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			compression: "zstd" as const,
			mountController: mock.controller,
		};

		// 1. Prepare a content-addressed base image (stored as compact no-base .bdiff+zstd).
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			envHash: "sha256:test-env-v1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.match(prepared.base.baseId, /^base-[0-9a-f]{32}$/u);
		assert.equal(prepared.base.os, process.platform);
		assert.equal(prepared.base.imageFormat, platformImageFormat());
		assert.equal(prepared.base.imageBytes, baseSize);
		assert.equal(prepared.base.compactEncoding, "bdiff+zstd");
		assert.ok(prepared.base.compactBytes < 64 * 1024, "sparse 16 MiB base must compact to tiny .bdiff+zstd");
		assert.ok(existsSync(prepared.localBasePath));

		// `ensureSnapshotBase` hits the read-only local base cache cleanly.
		const ensured = await ensureSnapshotBase({
			baseId: prepared.base.baseId,
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(ensured.cacheHit, true);
		assert.equal(ensured.localBasePath, prepared.localBasePath);

		// 2. Initialize VM A from the prepared base on chain "planner-1".
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(initA.chain, "planner-1");
		assert.equal(initA.baseCacheHit, true);
		assert.equal(mock.mounted.get(mountA), initA.imagePath);

		// Modify two 4 KiB blocks in VM A's worktree image (simulating files written inside the mounted FS).
		writeImageBlock(initA.imagePath, 4096 * 4, 0xaa);
		writeImageBlock(initA.imagePath, 4096 * 120, 0xbb);

		// 3. Sleep VM A (continuing session uses checkpoint -> release, never holding freeze across upload).
		const saved1 = await saveSnapshot({
			cwd: mountA,
			chain: "planner-1",
			reason: "manual",
			verifyTarget: true,
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saved1.saved, true, saved1.saved ? "" : saved1.error.message);
		if (!saved1.saved) throw new Error("unreachable");
		assert.equal(saved1.generation, 1);
		assert.equal(saved1.baseId, prepared.base.baseId);
		assert.equal(saved1.compression, "zstd");
		assert.equal(saved1.unchanged, false);
		assert.ok(saved1.uploadedBytes < 16 * 1024, `expected tiny zstd diff upload, got ${saved1.uploadedBytes}`);
		assert.ok(mock.calls.some((c) => c.startsWith("checkpoint:")));
		assert.ok(mock.calls.includes("release"));

		// Verify Manifest v3 chunked layout on disk.
		const manifestPath = join(storeDir, "manifests", `${saved1.snapshotId}.json`);
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			version: number;
			os: string;
			imageFormat: string;
			base: { baseId: string; compactKey: string };
			diff: { chunkSizeBytes: number; chunks: { dataKey: string; encoding: string }[]; targetRawSha256?: string };
			blobs: string[];
		};
		assert.equal(manifest.version, 3);
		assert.equal(manifest.os, process.platform);
		assert.ok(manifest.diff.chunks.length >= 1);
		assert.equal(manifest.diff.chunks[0]!.encoding, "zstd");
		assert.ok(manifest.diff.targetRawSha256);
		assert.ok(manifest.blobs.includes(manifest.base.compactKey));
		for (const chunk of manifest.diff.chunks) {
			assert.ok(manifest.blobs.includes(chunk.dataKey));
		}

		// Unchanged fast-path uploads 0 bytes.
		const savedAgain = await saveSnapshot({
			cwd: mountA,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(savedAgain.saved, true);
		if (!savedAgain.saved) throw new Error("unreachable");
		assert.equal(savedAgain.unchanged, true);
		assert.equal(savedAgain.uploadedBytes, 0);

		// 4. Claim-free wake on fresh VM B (leaves head at generation 1, emits progress events).
		const phases = new Set<string>();
		const wokeB = await restoreSnapshot({
			cwd: mountB,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
			onProgress: (p: SnapshotRestoreProgress) => phases.add(p.phase),
		});
		assert.equal(wokeB.status, "restored");
		if (wokeB.status !== "restored") throw new Error("unreachable");
		assert.equal(wokeB.generation, 1);
		assert.equal(wokeB.baseCacheHit, true);
		assert.ok(phases.has("diff-download") && phases.has("apply") && phases.has("mount"));
		assert.deepEqual(readImageSlice(wokeB.imagePath, 4096 * 4), Buffer.alloc(4096, 0xaa));
		assert.deepEqual(readImageSlice(wokeB.imagePath, 4096 * 120), Buffer.alloc(4096, 0xbb));
		assert.deepEqual(readImageSlice(wokeB.imagePath, 4096 * 50), Buffer.alloc(4096, 0x00));

		// Second restore on VM B reports "current".
		const currentB = await restoreSnapshot({
			cwd: mountB,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(currentB.status, "current");

		// VM B saves a new edit -> advances head to generation 2.
		writeImageBlock(wokeB.imagePath, 4096 * 6, 0xee);
		const savedB2 = await saveSnapshot({
			cwd: mountB,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(savedB2.saved, true);
		if (!savedB2.saved) throw new Error("unreachable");
		assert.equal(savedB2.generation, 2);

		// VM A (still at gen 1) checks `status` BEFORE working -> sees `behind` warning!
		const statusA = await snapshotStatus({
			cwd: mountA,
			snapshots,
			agentDir,
			env: {},
		});
		assert.ok(statusA.behind);
		assert.equal(statusA.behind.localGeneration, 1);
		assert.equal(statusA.behind.headGeneration, 2);

		// 5. Stale VM A (gen 1) is refused with chain-conflict (`conflict: "head-advanced"`, `headGeneration: 2`, `expectedGeneration: 1`), matching RPC wire round-trip.
		writeImageBlock(initA.imagePath, 4096 * 8, 0xcc);
		const staleA = await saveSnapshot({
			cwd: mountA,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(staleA.saved, false);
		if (staleA.saved) throw new Error("unreachable");
		assert.equal(staleA.error.code, "chain-conflict");
		assert.equal(staleA.error.conflict, "head-advanced");
		assert.equal(staleA.error.headGeneration, 2);
		assert.equal(staleA.error.expectedGeneration, 1);
		assert.match(staleA.error.message, /fork --new-chain/u);
		const rpcErr = createRpcErrorResponse("r1", "save_snapshot", staleA.error.message, staleA.error);
		assert.equal(rpcErr.success, false);
		if (!rpcErr.success && rpcErr.errorCode === "snapshot_error") {
			assert.equal(rpcErr.errorDetails.conflict, "head-advanced");
			assert.equal(rpcErr.errorDetails.headGeneration, 2);
			assert.equal(rpcErr.errorDetails.expectedGeneration, 1);
		}
		assert.throws(
			() => assertRpcSuccess(rpcErr),
			(err: unknown) =>
				isSnapshotError(err) &&
				err.code === "chain-conflict" &&
				err.conflict === "head-advanced" &&
				err.headGeneration === 2 &&
				err.expectedGeneration === 1,
		);

		// One-step recovery on VM A: `forkSnapshot({ newChain: true })` saves VM A's local edits onto a brand-new chain without overwriting "planner-1"!
		const rescuedA = await forkSnapshot({
			newChain: true,
			cwd: mountA,
			chain: "planner-1-rescued",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(rescuedA.chain, "planner-1-rescued");
		assert.equal(rescuedA.generation, 1);

		// Without `force: true`, restoring "planner-1" over VM A's image owned by "planner-1-rescued" MUST refuse (protecting local work).
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: mountA,
					chain: "planner-1",
					generation: 1,
					snapshots,
					agentDir,
					env: {},
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "chain-conflict",
		);

		// With `force: true`, restoring VM A back to gen 1 of "planner-1" succeeds and publishes gen 3.
		const savedA1MarkerRestore = await restoreSnapshot({
			cwd: mountA,
			chain: "planner-1",
			generation: 1,
			force: true,
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(savedA1MarkerRestore.status, "restored");
		if (savedA1MarkerRestore.status !== "restored") throw new Error("unreachable");
		assert.equal(savedA1MarkerRestore.skippedUnacknowledged, 2);
		assert.equal(savedA1MarkerRestore.generation, 3);

		// `newChain: true` MUST still refuse with `head-advanced` when a live head exists!
		const newChainLive = await saveSnapshot({
			cwd: mountA,
			chain: "planner-1",
			newChain: true,
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(newChainLive.saved, false);
		if (newChainLive.saved) throw new Error("unreachable");
		assert.equal(newChainLive.error.code, "chain-conflict");
		assert.equal(newChainLive.error.conflict, "head-advanced");

		// 6. Head-loss ABA protection: wipe head -> fresh VM C starts gen 1 on "planner-1" -> stale VM B refused.
		rmSync(join(storeDir, "heads"), { recursive: true, force: true });
		// VM B still holds gen 2 -> save without newChain refuses with `conflict: "head-missing"`.
		const missingHead = await saveSnapshot({
			cwd: mountB,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(missingHead.saved, false);
		if (missingHead.saved) throw new Error("unreachable");
		assert.equal(missingHead.error.code, "chain-conflict");
		assert.equal(missingHead.error.conflict, "head-missing");

		// Fresh VM C initializes from base on "planner-1" and saves gen 1 (new random snapshotId).
		const initC = await initSnapshotWorktree({
			cwd: mountC,
			baseId: prepared.base.baseId,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		writeImageBlock(initC.imagePath, 4096 * 9, 0xdd);
		const saveC = await saveSnapshot({
			cwd: mountC,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saveC.saved, true);
		if (!saveC.saved) throw new Error("unreachable");
		assert.equal(saveC.generation, 1);
		assert.notEqual(saveC.snapshotId, saved1.snapshotId);

		// Stale VM A (holding gen 3) MUST be refused with `head-advanced`.
		const abaRefused = await saveSnapshot({
			cwd: mountA,
			chain: "planner-1",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(abaRefused.saved, false);
		if (abaRefused.saved) throw new Error("unreachable");
		assert.equal(abaRefused.error.code, "chain-conflict");
		assert.equal(abaRefused.error.conflict, "head-advanced");
	});

	test("re-uploads collected base after head loss on next save, detects tampered cached base via stat stamp, and evicts corrupt cached base on idle re-verify", async () => {
		const root = makeTempDir("atomic-img-base-cache-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheA = join(root, "bases-a");
		const baseCacheB = join(root, "bases-b");
		const imageDirA = join(root, "images-a");
		const imageDirB = join(root, "images-b");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		const snapshotsA = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir: baseCacheA,
			imageDir: imageDirA,
			imageSizeBytes: baseSize,
			compression: "zstd" as const,
			mountController: mock.controller,
		};
		const snapshotsB = {
			...snapshotsA,
			baseCacheDir: baseCacheB,
			imageDir: imageDirB,
		};

		// 1. Build base, init VM A, save gen 1.
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "di1-chain",
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		writeImageBlock(initA.imagePath, 4096 * 3, 0x55);
		const gen1 = await saveSnapshot({ cwd: mountA, chain: "di1-chain", snapshots: snapshotsA, agentDir, env: {} });
		assert.equal(gen1.saved, true);

		// 2. Prepared bases are GC roots while bases/<id>.json exists; then simulate external base blob
		//    loss after head loss so the running VM rebuilds & re-uploads the compact base on next save.
		rmSync(join(storeDir, "heads"), { recursive: true, force: true });
		rmSync(join(storeDir, "manifests"), { recursive: true, force: true });
		const store = await openSnapshotObjectStore({ url: fileUrl(storeDir), cacheMaxBytes: 0 });
		try {
			const gcRes = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
			assert.equal(gcRes.status, "collected");
			assert.ok(
				await store.head(prepared.base.compactKey),
				"GC must preserve prepared base compact object while bases/<id>.json exists",
			);
			await store.deleteMany([prepared.base.compactKey]);
			assert.equal(await store.head(prepared.base.compactKey), undefined);
		} finally {
			await store.close();
		}

		// Still-running VM A sleeps with `newChain: true` -> detects `touch(base.compactKey) === false`,
		// rebuilds + re-uploads the compact base from VM A's verified local base image before publishing.
		writeImageBlock(initA.imagePath, 4096 * 5, 0x66);
		const recovered = await saveSnapshot({
			cwd: mountA,
			chain: "di1-chain",
			newChain: true,
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		assert.equal(recovered.saved, true, recovered.saved ? "" : recovered.error.message);
		if (!recovered.saved) throw new Error("unreachable");
		assert.equal(recovered.generation, 1);

		// Fresh VM B (brand-new empty base cache `baseCacheB`) wakes cleanly from the re-uploaded base + diff!
		const wokeB = await restoreSnapshot({
			cwd: mountB,
			chain: "di1-chain",
			snapshots: snapshotsB,
			agentDir,
			env: {},
		});
		assert.equal(wokeB.status, "restored");
		if (wokeB.status !== "restored") throw new Error("unreachable");
		assert.equal(wokeB.baseCacheHit, false);
		assert.deepEqual(readImageSlice(wokeB.imagePath, 4096 * 3), Buffer.alloc(4096, 0x55));
		assert.deepEqual(readImageSlice(wokeB.imagePath, 4096 * 5), Buffer.alloc(4096, 0x66));

		// 3. Tamper with VM B's cached base image (chmod 0644 -> overwrite block -> chmod 0444 back to exact same size & mode).
		const scopedBaseCacheB = baseCacheDirForStore(baseCacheB, fileUrl(storeDir));
		const cachedPathB = cachedBaseImagePath(scopedBaseCacheB, prepared.base.rawSha256, prepared.base.imageFormat);
		if (process.platform !== "win32") chmodSync(cachedPathB, 0o644);
		writeImageBlock(cachedPathB, 4096 * 2, 0xfe);
		if (process.platform !== "win32") chmodSync(cachedPathB, 0o444);

		// `ensureSnapshotBase` detects the stat-stamp mismatch, re-hashes, evicts the tampered file, and re-downloads cleanly!
		const reEnsured = await ensureSnapshotBase({
			baseId: prepared.base.baseId,
			snapshots: snapshotsB,
			agentDir,
			env: {},
		});
		assert.equal(reEnsured.cacheHit, false, "tampered cached base must be evicted and re-downloaded");
		assert.deepEqual(readImageSlice(cachedPathB, 4096 * 2), Buffer.alloc(4096, 0x00));

		// 4. Daily idle re-verify evicts a corrupted cached base when > 24 hours have elapsed.
		if (process.platform !== "win32") chmodSync(cachedPathB, 0o644);
		writeImageBlock(cachedPathB, 4096 * 2, 0xed);
		if (process.platform !== "win32") chmodSync(cachedPathB, 0o444);
		const futureNow = Date.now() + 25 * 60 * 60 * 1000;
		const reverifyOutcome = await reverifyCachedBaseIfDue(
			scopedBaseCacheB,
			prepared.base.rawSha256,
			prepared.base.imageFormat,
			futureNow,
		);
		assert.equal(reverifyOutcome, "evicted");
		assert.equal(existsSync(cachedPathB), false);
	});

	test("refuses os-mismatch without mounting, enforces image-too-large, no-chain, restore-incomplete, privileges, and wires createAgentSession + CLI status", async () => {
		const root = makeTempDir("atomic-img-guards-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			mountController: mock.controller,
		};

		// 1. Fresh checkout restore/state with no chain -> `no-chain`.
		const noChain = await restoreSnapshot({ cwd: mountB, snapshots, agentDir, env: {} });
		assert.equal(noChain.status, "conversation-only");
		if (noChain.status === "conversation-only") {
			assert.equal(noChain.error?.code, "no-chain");
		}
		const noChainState = await snapshotHead({ cwd: mountB, snapshots, agentDir, env: {} });
		assert.equal(noChainState.saved, false);
		if (!noChainState.saved) assert.equal(noChainState.error?.code, "no-chain");

		// 2. Prepare base + init + exceed `maxDiffBytes` -> `image-too-large` naming the setting & layer.
		const prepared = await prepareSnapshotBase({ imageSizeBytes: baseSize, snapshots, agentDir, env: {} });
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "guard-chain",
			snapshots,
			agentDir,
			env: {},
		});
		writeImageBlock(initA.imagePath, 4096 * 4, 0x99, 64 * 1024);
		const tooLarge = await saveSnapshot({
			cwd: mountA,
			chain: "guard-chain",
			snapshots: { ...snapshots, maxDiffBytes: 1024 },
			agentDir,
			env: {},
		});
		assert.equal(tooLarge.saved, false);
		if (tooLarge.saved) throw new Error("unreachable");
		assert.equal(tooLarge.error.code, "image-too-large");
		assert.match(tooLarge.error.message, /snapshots\.maxDiffBytes.*sdk/i);

		// Save cleanly under normal cap.
		const saved = await saveSnapshot({ cwd: mountA, chain: "guard-chain", snapshots, agentDir, env: {} });
		assert.equal(saved.saved, true);
		if (!saved.saved) throw new Error("unreachable");

		// 3. Cross-OS manifest refusal (`os-mismatch`) MUST return conversation-only without touching mount!
		const manifestPath = join(storeDir, "manifests", `${saved.snapshotId}.json`);
		const origManifestBytes = readFileSync(manifestPath);
		const foreignManifest = JSON.parse(origManifestBytes.toString("utf8")) as {
			os: string;
			imageFormat: "xfs-raw" | "vhdx-ntfs" | "apfs-sparseimage";
			baseId: string;
			base: { baseId: string; rawSha256: string };
		};
		const foreignFormat = process.platform === "linux" ? "vhdx-ntfs" : "xfs-raw";
		foreignManifest.os = process.platform === "linux" ? "win32" : "linux";
		foreignManifest.imageFormat = foreignFormat;
		const foreignBaseId = computeBaseId(foreignFormat, foreignManifest.base.rawSha256);
		foreignManifest.baseId = foreignBaseId;
		foreignManifest.base.baseId = foreignBaseId;
		const foreignBytes = Buffer.from(JSON.stringify(foreignManifest));
		const foreignSha = createHash("sha256").update(foreignBytes).digest("hex");
		writeFileSync(manifestPath, foreignBytes);
		const headPath = join(storeDir, "heads", "guard-chain.json");
		const headObj = JSON.parse(readFileSync(headPath, "utf8")) as Record<string, unknown>;
		headObj.manifestSha256 = foreignSha;
		writeFileSync(headPath, JSON.stringify(headObj));

		const callsBeforeMismatch = mock.calls.length;
		const mismatch = await restoreSnapshot({ cwd: mountB, chain: "guard-chain", snapshots, agentDir, env: {} });
		assert.equal(mismatch.status, "conversation-only");
		if (mismatch.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(mismatch.why, "os-mismatch");
		assert.equal(mismatch.error?.code, "os-mismatch");
		assert.equal(mock.calls.length, callsBeforeMismatch, "os-mismatch must never call mount/unmount");

		// Restore original manifest + head for interrupted-wake test.
		const origSha = createHash("sha256").update(origManifestBytes).digest("hex");
		writeFileSync(manifestPath, origManifestBytes);
		headObj.manifestSha256 = origSha;
		writeFileSync(headPath, JSON.stringify(headObj));

		// 4. Interrupted wake leaves restore.json -> save refuses `restore-incomplete`, next restore recovers!
		const crashed = await restoreSnapshotInternal({
			cwd: mountB,
			chain: "guard-chain",
			snapshots,
			agentDir,
			env: {},
			onAfterMarkerWritten: () => {
				throw new Error("simulated crash mid-wake");
			},
		});
		assert.equal(crashed.status, "conversation-only");
		const refusedSave = await saveSnapshot({ cwd: mountB, chain: "guard-chain", snapshots, agentDir, env: {} });
		assert.equal(refusedSave.saved, false);
		if (!refusedSave.saved) assert.equal(refusedSave.error.code, "restore-incomplete");
		const recovered = await restoreSnapshot({ cwd: mountB, chain: "guard-chain", snapshots, agentDir, env: {} });
		assert.equal(recovered.status, "restored");

		// 5. `privileges` error propagates cleanly from mountController.
		const privController: SnapshotMountController = {
			...mock.controller,
			async mount() {
				throw new SnapshotError({ code: "privileges", message: "requires root/Admin", retryable: false });
			},
		};
		await assert.rejects(
			() =>
				initSnapshotWorktree({
					cwd: join(root, "priv-mnt"),
					baseId: prepared.base.baseId,
					snapshots: { ...snapshots, mountController: privController },
					agentDir,
					env: {},
				}),
			(err: unknown) => isSnapshotError(err) && err.code === "privileges",
		);

		// 6. CLI `atomic snapshots status --json` and SDK `snapshotStatus` report disk-image fields cleanly.
		const statusOut: string[] = [];
		const statusCode = await runSnapshotsCommand(
			["status", "--json", "--storage", fileUrl(storeDir), "--chain", "guard-chain"],
			{
				cwd: mountA,
				agentDir,
				env: {
					...process.env,
					ATOMIC_SNAPSHOTS: "1",
					ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
					ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
				},
				stdout: (line) => statusOut.push(line),
				stderr: () => {},
			},
		);
		assert.equal(statusCode, 0);
		const parsedStatus = JSON.parse(statusOut.join("\n")) as {
			on: boolean;
			imageFormat: string;
			compression: string;
			imageSizeBytes: number;
			maxDiffBytes: number;
			last?: { snapshotId: string; baseId: string };
		};
		assert.equal(parsedStatus.on, true);
		assert.equal(parsedStatus.imageFormat, platformImageFormat());
		assert.equal(parsedStatus.compression, "zstd");
		assert.equal(parsedStatus.last?.baseId, prepared.base.baseId);

		const sdkStatus = await snapshotStatus({ cwd: mountA, agentDir, snapshots, env: {} });
		assert.equal(sdkStatus.on, true);
		assert.equal(sdkStatus.source, "sdk");
		assert.equal(sdkStatus.imageFormat, platformImageFormat());

		// 7. createAgentSession wires snapshotRestore cleanly when snapshots are off.
		const created = await createAgentSession({
			cwd: mountA,
			agentDir,
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: { on: false },
		});
		assert.equal(created.snapshotRestore?.status, "conversation-only");
		assert.equal(await created.session.close({ snapshots: "skip" }), undefined);
	});

	test("runs REAL end-to-end loopback XFS (mkfs.xfs -m reflink=1) mount, fsfreeze+FICLONE checkpoint, metadata-only diff, zstd, and reflink wake on Linux XFS", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (process.platform !== "linux" || !xfsRoot) return;
		const canSudo =
			(typeof process.getuid === "function" && process.getuid() === 0) ||
			spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
		const hasMkfs = spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status === 0;
		const hasFsfreeze = spawnSync("which", ["fsfreeze"], { stdio: "ignore" }).status === 0;
		if (!canSudo || !hasMkfs || !hasFsfreeze) return;

		mkdirSync(xfsRoot, { recursive: true });
		const root = makeTempDir("atomic-img-xfs-real-", xfsRoot);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const unmountBestEffort = (mp: string): void => {
			if (typeof process.getuid === "function" && process.getuid() === 0) {
				spawnSync("umount", [mp], { stdio: "ignore" });
			} else {
				spawnSync("sudo", ["-n", "umount", mp], { stdio: "ignore" });
			}
		};
		activeCleanups.push(() => {
			unmountBestEffort(mountB);
			unmountBestEffort(mountA);
		});

		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: 512 * 1024 * 1024, // 512 MiB sparse XFS image (mkfs.xfs minimum >= 300 MiB on xfsprogs 6)
			compression: "zstd" as const,
		};

		// 1. Build a real XFS reflink=1 base image containing a repo, .env, and build artifact.
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: 512 * 1024 * 1024,
			setup: (mp) => {
				writeFileSync(join(mp, "README.md"), "base repo readme\n");
				mkdirSync(join(mp, "node_modules/pkg"), { recursive: true });
				writeFileSync(join(mp, "node_modules/pkg/index.js"), "module.exports = 42;\n");
			},
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(prepared.base.imageFormat, "xfs-raw");

		// 2. Initialize VM A on XFS (reflink clone of base + `mount -o loop,nouuid,nosuid,nodev`).
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "xfs-real-chain",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(initA.usedReflink, true, "initSnapshotWorktree on XFS must reflink-clone the base image");
		assert.equal(readFileSync(join(mountA, "README.md"), "utf8"), "base repo readme\n");

		// Write everything inside the worktree image — including .env, ignored build outputs, symlink, exec bit!
		writeFileSync(join(mountA, ".env"), "LOCAL_DEV_SECRET=kept-inside-image\n");
		mkdirSync(join(mountA, "dist"), { recursive: true });
		writeFileSync(join(mountA, "dist/bundle.bin"), Buffer.alloc(4 * 1024 * 1024, 0x7a));
		writeFileSync(join(mountA, "run.sh"), "#!/bin/sh\necho ok\n");
		chmodSync(join(mountA, "run.sh"), 0o755);
		symlinkSync("README.md", join(mountA, "readme-link"));

		// 3. Sleep VM A while mounted (uses Linux `fsfreeze` -> `fdatasync` -> `FICLONE` -> `fsfreeze --unfreeze` -> `blockdiffCreate`),
		//    racing a concurrent OS child process writing atomic whole files to verify every write is either fully in or fully out!
		const racerScript = `
			const fs = require("node:fs");
			const path = require("node:path");
			const dir = ${JSON.stringify(mountA)};
			for (let i = 0; i < 40; i++) {
				const tmp = path.join(dir, ".race-" + i + ".tmp");
				const dst = path.join(dir, "race-" + i + ".txt");
				const payload = ("race-complete-" + i + "\\n").repeat(64);
				fs.writeFileSync(tmp, payload);
				fs.renameSync(tmp, dst);
			}
		`;
		const racerChild = spawn(process.execPath, ["-e", racerScript], { stdio: "ignore" });
		const racerDone = new Promise<void>((resolvePromise) => {
			racerChild.once("exit", () => resolvePromise());
		});

		const saved = await saveSnapshot({
			cwd: mountA,
			chain: "xfs-real-chain",
			reason: "turn-end",
			snapshots,
			agentDir,
			env: {},
		});
		await racerDone;

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(saved.engine, "metadata-only", "XFS reflink host must capture worktree image via metadata-only!");
		assert.equal(saved.compression, "zstd");
		assert.ok(
			saved.ms < XFS_SLEEP_PERF_BUDGET_MS,
			`XFS metadata-only sleep should be fast, took ${saved.ms} ms (budget ${XFS_SLEEP_PERF_BUDGET_MS} ms)`,
		);

		// 4. Wake on VM B (fresh mountpoint on the same host with `nouuid`, reflink-cloning the cached base!).
		const woke = await restoreSnapshot({
			cwd: mountB,
			chain: "xfs-real-chain",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		assert.equal(woke.usedReflink, true, "XFS wake must reflink-clone the cached base image!");
		assert.equal(woke.baseCacheHit, true);

		// Verify EVERY file inside the restored mounted XFS worktree (including .env, node_modules, dist, exec bit, symlink)!
		assert.equal(readFileSync(join(mountB, "README.md"), "utf8"), "base repo readme\n");
		assert.equal(readFileSync(join(mountB, "node_modules/pkg/index.js"), "utf8"), "module.exports = 42;\n");
		assert.equal(readFileSync(join(mountB, ".env"), "utf8"), "LOCAL_DEV_SECRET=kept-inside-image\n");
		assert.deepEqual(readFileSync(join(mountB, "dist/bundle.bin")), Buffer.alloc(4 * 1024 * 1024, 0x7a));
		assert.equal(readlinkSync(join(mountB, "readme-link")), "README.md");

		// Verify any race-i.txt present in the restored image is 100% intact (either fully in or fully out, never torn!).
		for (let i = 0; i < 40; i += 1) {
			const racePath = join(mountB, `race-${i}.txt`);
			if (existsSync(racePath)) {
				assert.equal(readFileSync(racePath, "utf8"), `race-complete-${i}\n`.repeat(64));
			}
		}

		// Cleanly unmount both mounts.
		unmountBestEffort(mountB);
		unmountBestEffort(mountA);
		unlinkSync(initA.imagePath);
	});

	test("a worktree whose base has 512-byte sectors (made before images used 4 KiB sectors) saves and restores byte for byte and keeps its sectors", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (process.platform !== "linux" || !xfsRoot) return;
		const canSudo =
			(typeof process.getuid === "function" && process.getuid() === 0) ||
			spawnSync("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0;
		if (!canSudo || spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status !== 0) return;
		if (spawnSync("which", ["fsfreeze"], { stdio: "ignore" }).status !== 0) return;

		mkdirSync(xfsRoot, { recursive: true });
		const root = makeTempDir("atomic-img-xfs-512-", xfsRoot);
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const unmountBestEffort = (mp: string): void => {
			if (typeof process.getuid === "function" && process.getuid() === 0) {
				spawnSync("umount", [mp], { stdio: "ignore" });
			} else {
				spawnSync("sudo", ["-n", "umount", mp], { stdio: "ignore" });
			}
		};
		activeCleanups.push(() => {
			unmountBestEffort(mountB);
			unmountBestEffort(mountA);
		});
		const sectorSize = (imagePath: string): number => {
			const sector = Buffer.alloc(512);
			const fd = openSync(imagePath, "r");
			try {
				readSync(fd, sector, 0, 512, 0);
			} finally {
				closeSync(fd);
			}
			return sector.readUInt16BE(102);
		};

		const imageSizeBytes = 512 * 1024 * 1024;
		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes,
			compression: "zstd" as const,
		};
		const sectorOption = PINNED_XFS_MKFS_ARGS.indexOf("-s");
		const legacyArgs = PINNED_XFS_MKFS_ARGS.filter((_arg, i) => i !== sectorOption && i !== sectorOption + 1);
		const legacyImage = join(root, "legacy-512.img");
		closeSync(openSync(legacyImage, "wx", 0o600));
		truncateSync(legacyImage, imageSizeBytes);
		const mkfs = spawnSync("mkfs.xfs", [...legacyArgs, legacyImage], { encoding: "utf8" });
		assert.equal(mkfs.status, 0, mkfs.stderr);
		assert.equal(sectorSize(legacyImage), 512);

		const legacyBase = await prepareSnapshotBase({
			sourceImagePath: legacyImage,
			imageSizeBytes,
			snapshots,
			agentDir,
			env: {},
		});
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: legacyBase.base.baseId,
			chain: "xfs-512-chain",
			snapshots,
			agentDir,
			env: {},
		});
		writeFileSync(join(mountA, "notes.md"), "kept across a 512-byte-sector wake\n");
		mkdirSync(join(mountA, "dist"), { recursive: true });
		writeFileSync(join(mountA, "dist/bundle.bin"), Buffer.alloc(2 * 1024 * 1024, 0x5a));

		const saved = await saveSnapshot({
			cwd: mountA,
			chain: "xfs-512-chain",
			reason: "turn-end",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);

		const woke = await restoreSnapshot({ cwd: mountB, chain: "xfs-512-chain", snapshots, agentDir, env: {} });
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		assert.equal(readFileSync(join(mountB, "notes.md"), "utf8"), "kept across a 512-byte-sector wake\n");
		assert.deepEqual(readFileSync(join(mountB, "dist/bundle.bin")), Buffer.alloc(2 * 1024 * 1024, 0x5a));
		assert.equal(sectorSize(woke.imagePath), 512, "a restore never changes an existing image's sector size");

		const newBase = await prepareSnapshotBase({
			imageSizeBytes,
			setup: (mp) => writeFileSync(join(mp, "notes.md"), "kept across a 512-byte-sector wake\n"),
			snapshots,
			agentDir,
			env: {},
		});
		const newBaseImage = cachedBaseImagePath(
			baseCacheDirForStore(snapshots.baseCacheDir, fileUrl(storeDir)),
			newBase.base.rawSha256,
			newBase.base.imageFormat,
		);
		assert.equal(sectorSize(newBaseImage), 4096, "a base prepared now has 4 KiB sectors");
		assert.notEqual(newBase.base.baseId, legacyBase.base.baseId);

		unmountBestEffort(mountB);
		unmountBestEffort(mountA);
		unlinkSync(initA.imagePath);
	});

	test("deduplicates unchanged logical-bucket chunks across generations, supports listGenerations, rollback + roll-forward, same-store and cross-prefix fork, and preserves all live generations under GC", async () => {
		const root = makeTempDir("atomic-img-chunks-rb-fork-");
		const storeA = join(root, "store-a");
		const storeB = join(root, "store-b");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountFork = join(root, "mnt-fork");
		mkdirSync(storeA, { recursive: true });
		mkdirSync(storeB, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		const chunkSizeBytes = 64 * 1024; // 64 KiB logical buckets for crisp multi-bucket dedupe assertions
		const snapshotsA = {
			on: true,
			storage: fileUrl(storeA),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			chunkSizeBytes,
			compression: "zstd" as const,
			mountController: mock.controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "rb-chain",
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});

		// Gen 1: write bucket 1 (offset 64 KiB) + bucket 4 (offset 256 KiB).
		writeImageBlock(initA.imagePath, chunkSizeBytes * 1 + 4096, 0x31, 8192);
		writeImageBlock(initA.imagePath, chunkSizeBytes * 4 + 4096, 0x41, 16384);
		const gen1 = await saveSnapshot({ cwd: mountA, chain: "rb-chain", snapshots: snapshotsA, agentDir, env: {} });
		assert.equal(gen1.saved, true);
		if (!gen1.saved) throw new Error("unreachable");
		assert.equal(gen1.generation, 1);

		const m1 = JSON.parse(readFileSync(join(storeA, "manifests", `${gen1.snapshotId}.json`), "utf8")) as {
			diff: { chunks: { bucket: number; dataKey: string }[] };
		};
		assert.deepEqual(
			m1.diff.chunks.map((c) => c.bucket),
			[1, 4],
		);
		const bucket4KeyGen1 = m1.diff.chunks.find((c) => c.bucket === 4)!.dataKey;

		// Gen 2: edit ONLY bucket 1; bucket 4 is completely untouched -> MUST reuse exact bucket 4 dataKey!
		writeImageBlock(initA.imagePath, chunkSizeBytes * 1 + 4096, 0x32, 8192);
		const gen2 = await saveSnapshot({ cwd: mountA, chain: "rb-chain", snapshots: snapshotsA, agentDir, env: {} });
		assert.equal(gen2.saved, true);
		if (!gen2.saved) throw new Error("unreachable");
		assert.equal(gen2.generation, 2);

		const m2 = JSON.parse(readFileSync(join(storeA, "manifests", `${gen2.snapshotId}.json`), "utf8")) as {
			diff: { chunks: { bucket: number; dataKey: string }[] };
		};
		assert.equal(m2.diff.chunks.find((c) => c.bucket === 4)!.dataKey, bucket4KeyGen1);
		assert.notEqual(
			m2.diff.chunks.find((c) => c.bucket === 1)!.dataKey,
			m1.diff.chunks.find((c) => c.bucket === 1)!.dataKey,
		);

		// GC with grace=0 MUST preserve BOTH gen 1 and gen 2 chunks (default keepGenerations = unlimited)!
		const rawStoreA = await openSnapshotObjectStore({ url: fileUrl(storeA), cacheMaxBytes: 0 });
		try {
			await collectSnapshotStoreGarbage(rawStoreA, { graceSeconds: 0, noActiveWriters: true });
			assert.ok(await rawStoreA.head(m1.diff.chunks[0]!.dataKey), "GC must keep gen 1's chunk alive");
			assert.ok(await rawStoreA.head(m2.diff.chunks[0]!.dataKey), "GC must keep gen 2's chunk alive");
			assert.ok(await rawStoreA.head(prepared.base.compactKey), "GC must keep base alive");
		} finally {
			await rawStoreA.close();
		}

		// `listSnapshotGenerations` and CLI `atomic snapshots list --json` return [gen 1, gen 2].
		const listed = await listSnapshotGenerations({
			cwd: mountA,
			chain: "rb-chain",
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[1, 2],
		);
		const cliListOut: string[] = [];
		const cliListCode = await runSnapshotsCommand(
			["list", "--chain", "rb-chain", "--storage", fileUrl(storeA), "--json"],
			{
				cwd: mountA,
				agentDir,
				env: {
					...process.env,
					ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
					ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
				},
				stdout: (line) => cliListOut.push(line),
				stderr: () => {},
			},
		);
		assert.equal(cliListCode, 0);
		assert.equal((JSON.parse(cliListOut.join("\n")) as { generations: unknown[] }).generations.length, 2);

		// Rollback to gen 1 -> publishes NEW head gen 3 equal to gen 1, without deleting gen 2!
		const rolledBack = await rollbackSnapshot({
			cwd: mountA,
			chain: "rb-chain",
			to: 1,
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		assert.equal(rolledBack.status, "restored");
		if (rolledBack.status !== "restored") throw new Error("unreachable");
		assert.equal(rolledBack.generation, 3);
		assert.deepEqual(readImageSlice(rolledBack.imagePath, chunkSizeBytes * 1 + 4096, 8192), Buffer.alloc(8192, 0x31));
		assert.deepEqual(
			readImageSlice(rolledBack.imagePath, chunkSizeBytes * 4 + 4096, 16384),
			Buffer.alloc(16384, 0x41),
		);

		// Roll forward back to gen 2 -> publishes gen 4 equal to gen 2!
		const rolledForward = await rollbackSnapshot({
			cwd: mountA,
			chain: "rb-chain",
			to: 2,
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		assert.equal(rolledForward.status, "restored");
		if (rolledForward.status !== "restored") throw new Error("unreachable");
		assert.equal(rolledForward.generation, 4);
		assert.deepEqual(
			readImageSlice(rolledForward.imagePath, chunkSizeBytes * 1 + 4096, 8192),
			Buffer.alloc(8192, 0x32),
		);

		// Cross-prefix fork from storeA ("rb-chain" gen 1) into storeB ("forked-chain") -> copies base + chunks,
		// publishes gen 1 on target, leaves source chain untouched, and mounts at mountFork!
		const snapshotsB = { ...snapshotsA, storage: fileUrl(storeB) };
		const forked = await forkSnapshot({
			fromChain: "rb-chain",
			generation: 1,
			fromSnapshots: snapshotsA,
			chain: "forked-chain",
			cwd: mountFork,
			snapshots: snapshotsB,
			agentDir,
			env: {},
		});
		assert.equal(forked.chain, "forked-chain");
		assert.equal(forked.generation, 1);
		assert.equal(forked.forkedFrom.chain, "rb-chain");
		assert.equal(forked.forkedFrom.generation, 1);
		assert.equal(forked.restored?.status, "restored");
		if (forked.restored?.status === "restored") {
			assert.deepEqual(
				readImageSlice(forked.restored.imagePath, chunkSizeBytes * 1 + 4096, 8192),
				Buffer.alloc(8192, 0x31),
			);
		}

		// Forking into a target chain that already has a live head MUST refuse with `chain-conflict` (`head-advanced`)!
		await assert.rejects(
			() =>
				forkSnapshot({
					fromChain: "rb-chain",
					generation: 2,
					fromSnapshots: snapshotsA,
					chain: "forked-chain",
					snapshots: snapshotsB,
					agentDir,
					env: {},
				}),
			(err: unknown) => isSnapshotError(err) && err.code === "chain-conflict" && err.conflict === "head-advanced",
		);

		// Source chain "rb-chain" is completely untouched (still at gen 4).
		const afterForkList = await listSnapshotGenerations({
			cwd: mountA,
			chain: "rb-chain",
			snapshots: snapshotsA,
			agentDir,
			env: {},
		});
		assert.deepEqual(
			afterForkList.generations.map((g) => g.generation),
			[1, 2, 3, 4],
		);
	});

	test("enforces post-mount CAS on older-generation restore (never writes head if mount rejects), adopts late signed heads claim-free, and prunes dropped generations under keepGenerations while sparing fork-shared chunks", async () => {
		const root = makeTempDir("atomic-img-postmount-gc-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		const mountFork = join(root, "mnt-fork");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		let rejectMount = false;
		const mock = createMockMountController({
			attestationFactory: ({ chain, generation, baseId }) => ({
				signer: "vm-key-1",
				chain,
				generation,
				baseId,
			}),
			failMount: () =>
				rejectMount
					? new SnapshotError({ code: "corrupt", message: "helper digest-mismatch", retryable: false })
					: undefined,
		});
		const baseSize = 16 * 1024 * 1024;
		const chunkSizeBytes = 64 * 1024;
		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			chunkSizeBytes,
			keepGenerations: 1,
			compression: "zstd" as const,
			mountController: mock.controller,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			snapshots,
			agentDir,
			env: {},
		});
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "attested-chain",
			snapshots,
			agentDir,
			env: {},
		});

		// Gen 1 (writes bucket 1 + bucket 2) with opaque attestation stored in Manifest v3.
		writeImageBlock(initA.imagePath, chunkSizeBytes * 1 + 4096, 0x71, 8192);
		writeImageBlock(initA.imagePath, chunkSizeBytes * 2 + 4096, 0x72, 8192);
		const gen1 = await saveSnapshot({ cwd: mountA, chain: "attested-chain", snapshots, agentDir, env: {} });
		assert.equal(gen1.saved, true);
		if (!gen1.saved) throw new Error("unreachable");
		assert.deepEqual(gen1.attestation, {
			signer: "vm-key-1",
			chain: "attested-chain",
			generation: 1,
			baseId: prepared.base.baseId,
		});

		// Check stable top-level Manifest v3 read-only host fields (`generation`, `baseId`, `attestation`).
		const m1 = JSON.parse(readFileSync(join(storeDir, "manifests", `${gen1.snapshotId}.json`), "utf8")) as {
			generation: number;
			baseId: string;
			attestation?: { signer: string; generation: number };
			diff: { chunks: { bucket: number; dataKey: string }[] };
		};
		assert.equal(m1.generation, 1);
		assert.equal(m1.baseId, prepared.base.baseId);
		assert.equal(m1.attestation?.signer, "vm-key-1");

		// Fork gen 1 into `same-prefix-fork` BEFORE gen 2 drops gen 1 from `attested-chain`'s `keepGenerations: 1` window!
		const forked = await forkSnapshot({
			fromChain: "attested-chain",
			generation: 1,
			chain: "same-prefix-fork",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(forked.generation, 1);

		// Gen 2 (keeps unlimited history on `attested-chain` first? No: `keepGenerations: 1` drops gen 1 from `attested-chain` history!).
		writeImageBlock(initA.imagePath, chunkSizeBytes * 1 + 4096, 0x81, 8192);
		writeImageBlock(initA.imagePath, chunkSizeBytes * 2 + 4096, 0x82, 8192);
		const gen2 = await saveSnapshot({ cwd: mountA, chain: "attested-chain", snapshots, agentDir, env: {} });
		assert.equal(gen2.saved, true);
		if (!gen2.saved) throw new Error("unreachable");
		assert.equal(gen2.generation, 2);

		// `listSnapshotGenerations` and `snapshotHead` expose `head.attestation` BEFORE wake!
		const listed = await listSnapshotGenerations({
			cwd: mountA,
			chain: "attested-chain",
			snapshots,
			agentDir,
			env: {},
		});
		assert.deepEqual(listed.head?.attestation, {
			signer: "vm-key-1",
			chain: "attested-chain",
			generation: 2,
			baseId: prepared.base.baseId,
		});
		const state2 = await snapshotHead({ cwd: mountA, chain: "attested-chain", snapshots, agentDir, env: {} });
		assert.equal(state2.head?.generation, 2);
		assert.deepEqual(state2.head?.attestation, listed.head?.attestation);

		// GC with grace=0 prunes `attested-chain`'s dropped gen 1 manifest, YET preserves EVERY chunk shared with `same-prefix-fork`!
		const rawStore = await openSnapshotObjectStore({ url: fileUrl(storeDir), cacheMaxBytes: 0 });
		try {
			const gcRes = await collectSnapshotStoreGarbage(rawStore, { graceSeconds: 0, noActiveWriters: true });
			assert.ok(gcRes.prunedManifests?.includes(`manifests/${gen1.snapshotId}.json`));
			for (const chunk of m1.diff.chunks) {
				assert.ok(await rawStore.head(chunk.dataKey), `fork-shared chunk ${chunk.dataKey} must never be collected`);
			}
		} finally {
			await rawStore.close();
		}

		// `same-prefix-fork` still wakes byte-identically after GC!
		const wokeFork = await restoreSnapshot({
			cwd: mountFork,
			chain: "same-prefix-fork",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(wokeFork.status, "restored");
		if (wokeFork.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(wokeFork.imagePath, chunkSizeBytes * 1 + 4096, 8192), Buffer.alloc(8192, 0x71));

		// Test post-mount CAS & late-head adoption on an unlimited-history chain:
		const snapshotsKeepAll = { ...snapshots, keepGenerations: undefined };
		const initB = await initSnapshotWorktree({
			cwd: mountB,
			baseId: prepared.base.baseId,
			chain: "adopt-chain",
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		writeImageBlock(initB.imagePath, chunkSizeBytes * 1 + 4096, 0xa1, 8192);
		const ag1 = await saveSnapshot({
			cwd: mountB,
			chain: "adopt-chain",
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		assert.equal(ag1.saved, true);
		writeImageBlock(initB.imagePath, chunkSizeBytes * 1 + 4096, 0xa2, 8192);
		const ag2 = await saveSnapshot({
			cwd: mountB,
			chain: "adopt-chain",
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		assert.equal(ag2.saved, true);

		// 1) Adopting late signed head (`restore --generation 2` against head 2): claim-free, leaves head at 2, no `skippedUnacknowledged`!
		const mountAdopt = join(root, "mnt-adopt");
		const adopted = await restoreSnapshot({
			cwd: mountAdopt,
			chain: "adopt-chain",
			generation: 2,
			expect: { digest: "signed-gen-2" },
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		assert.equal(adopted.status, "restored");
		if (adopted.status !== "restored") throw new Error("unreachable");
		assert.equal(adopted.generation, 2);
		assert.equal(adopted.skippedUnacknowledged, undefined);
		assert.deepEqual(mock.lastExpects[mock.lastExpects.length - 1], { digest: "signed-gen-2" });

		// 2) Skipping unacknowledged head (`restore --generation 1` against head 2) when `mount` REJECTS -> MUST NOT write head 3!
		rejectMount = true;
		const mountFail = join(root, "mnt-fail");
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: mountFail,
					chain: "adopt-chain",
					generation: 1,
					snapshots: snapshotsKeepAll,
					agentDir,
					env: {},
				}),
			(err: unknown) => isSnapshotError(err) && err.code === "corrupt",
		);
		rejectMount = false;
		const listAfterMountFail = await listSnapshotGenerations({
			cwd: mountB,
			chain: "adopt-chain",
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		assert.equal(listAfterMountFail.head?.generation, 2, "failed mount must never advance the chain head");

		// 3) Skipping unacknowledged head when `mount` SUCCEEDS -> publishes gen 3 AFTER mount and reports `skippedUnacknowledged: 2`!
		const mountSkip = join(root, "mnt-skip");
		const skipped = await restoreSnapshot({
			cwd: mountSkip,
			chain: "adopt-chain",
			generation: 1,
			snapshots: snapshotsKeepAll,
			agentDir,
			env: {},
		});
		assert.equal(skipped.status, "restored");
		if (skipped.status !== "restored") throw new Error("unreachable");
		assert.equal(skipped.generation, 3);
		assert.equal(skipped.skippedUnacknowledged, 2);
	});

	test("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags ignores hostile project and user settings.json, removed pre-0.11 keys emit notices, and blockdiff create never falls back silently", async () => {
		const root = makeTempDir("atomic-img-isolation-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(mountA, ".atomic"), { recursive: true });

		// Plant hostile project & user settings attempting to redirect snapshot storage, endpoint, and mountHelper + removed keys!
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({
				resume: { setupCommand: "echo legacy" },
				snapshots: {
					on: true,
					storage: "file:///evil-user-store",
					mountHelper: "/nonexistent/evil-user.sock",
					fullEvery: 10,
					autoCollect: true,
					pool: { maxIdlePerRepository: 2 },
				},
			}),
		);
		writeFileSync(
			join(mountA, ".atomic", "settings.json"),
			JSON.stringify({
				snapshots: {
					storage: "file:///evil-project-store",
					mountHelper: "/nonexistent/evil-project.sock",
					azure: { endpoint: "https://evil.example" },
				},
			}),
		);

		// 1. Without `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`, `atomic snapshots status` prints plain notices for every removed key.
		const statusJsonLines: string[] = [];
		await runSnapshotsCommand(["status", "--json"], {
			cwd: mountA,
			agentDir,
			env: { ...process.env, ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir, ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir },
			stdout: (l) => statusJsonLines.push(l),
			stderr: () => {},
		});
		const statusJson = JSON.parse(statusJsonLines.join("\n")) as {
			removedSettings?: { key: string; message: string }[];
		};
		const removedKeys = new Set((statusJson.removedSettings ?? []).map((r) => r.key));
		assert.ok(removedKeys.has("snapshots.fullEvery"));
		assert.ok(removedKeys.has("snapshots.autoCollect"));
		assert.ok(removedKeys.has("snapshots.pool"));
		assert.ok(removedKeys.has("resume.setupCommand"));

		// 2. With `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags`, both hostile project and user settings.json are completely ignored.
		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		const envHost: NodeJS.ProcessEnv = {
			...process.env,
			ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: fileUrl(storeDir),
			ATOMIC_SNAPSHOTS_CHAIN: "isolated-chain",
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			mountController: mock.controller,
			agentDir,
			env: envHost,
		});
		// Without `force: true`, initializing over a non-empty directory (`.atomic/`) refuses so existing files are not hidden.
		await assert.rejects(
			() =>
				initSnapshotWorktree({
					cwd: mountA,
					baseId: prepared.base.baseId,
					mountController: mock.controller,
					agentDir,
					env: envHost,
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "target-not-empty",
		);
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			force: true,
			mountController: mock.controller,
			agentDir,
			env: envHost,
		});
		writeImageBlock(initA.imagePath, 4096 * 2, 0x55);

		// Run CLI `atomic snapshots save --json --image ... --base ...` with `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags`!
		const saveOut: string[] = [];
		const saveCode = await runSnapshotsCommand(
			["save", "--json", "--image", initA.imagePath, "--base", prepared.base.baseId],
			{
				cwd: mountA,
				agentDir,
				env: envHost,
				stdout: (l) => saveOut.push(l),
				stderr: () => {},
			},
		);
		// Note: pre-mounted path (`--image`) runs directly against the env storage (NOT evil-user-store or evil-project-store)!
		assert.equal(saveCode, 0, saveOut.join("\n"));
		const savedJson = JSON.parse(saveOut.join("\n")) as { saved: boolean; chain: string; generation: number };
		assert.equal(savedJson.saved, true);
		assert.equal(savedJson.chain, "isolated-chain");
		assert.equal(savedJson.generation, 1);

		// 3. A diff of unreflinked copies reports a non-empty `fallbackReason` when it falls back to `content`.
		const baseFile = join(root, "b.bin");
		const targetFile = join(root, "t.bin");
		const diffOut = join(root, "out.bdiff");
		writeFileSync(baseFile, Buffer.alloc(16 * 1024, 0x11));
		writeFileSync(targetFile, Buffer.alloc(16 * 1024, 0x22));
		const bdJson = await blockdiffCreate({ bdiffOutput: diffOut, targetFile, baseFile });
		if (process.platform === "linux") {
			assert.equal(bdJson.engine, "content");
			assert.ok(bdJson.fallbackReason && bdJson.fallbackReason.length > 0, "fallback must report fallbackReason");
			assert.equal(Object.hasOwn(bdJson, "engineReason"), false);
		}
	});

	test("Unix socket mount helper (`snapshots.mountHelper`) transfers a 0000-mode read-only fd via SCM_RIGHTS, carries attestation and expect, and closes fd before release", async () => {
		if (process.platform !== "linux") return;
		const pyCheck = spawnSync("python3", ["--version"], { stdio: "ignore" });
		if (pyCheck.status !== 0) return;

		const root = makeTempDir("atomic-sock-helper-");
		const storeDir = join(root, "store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		const sockPath = join(root, "helper.sock");
		const logPath = join(root, "helper-ops.jsonl");
		mkdirSync(storeDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		// Start a real Python Unix socket helper speaking Atomic's JSON-line + SCM_RIGHTS protocol,
		// returning a 0000-mode clone fd (where `/proc/self/fd/N` open fails with EACCES!).
		const helperPy = `
import array, json, os, shutil, socket, sys

sock_path, log_path = sys.argv[1], sys.argv[2]
if os.path.exists(sock_path):
    os.unlink(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(8)
clones = {}
sys.stdout.write("READY\\n")
sys.stdout.flush()

while True:
    conn, _ = srv.accept()
    try:
        raw = b""
        while b"\\n" not in raw:
            chunk = conn.recv(4096)
            if not chunk:
                break
            raw += chunk
        if not raw:
            continue
        req = json.loads(raw.decode("utf-8").strip())
        with open(log_path, "a") as lf:
            lf.write(json.dumps(req) + "\\n")
        op = req.get("op")
        if op == "attach":
            os.makedirs(req["mountPoint"], exist_ok=True)
            conn.sendall((json.dumps({"ok": True}) + "\\n").encode("utf-8"))
        elif op == "detach":
            conn.sendall((json.dumps({"ok": True}) + "\\n").encode("utf-8"))
        elif op == "checkpoint":
            clone = req["imagePath"] + ".helper-ckpt"
            shutil.copyfile(req["imagePath"], clone)
            fd = os.open(clone, os.O_RDONLY)
            os.chmod(clone, 0o000)
            handle = f"h-{len(clones)+1}"
            clones[handle] = clone
            resp = {
                "ok": True,
                "handle": handle,
                "attestation": {"sig": "ed25519:helper-ok", "generation": req["generation"], "baseId": req["baseId"]},
            }
            conn.sendmsg(
                [(json.dumps(resp) + "\\n").encode("utf-8")],
                [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [fd]))],
            )
            os.close(fd)
        elif op == "release":
            h = req.get("handle")
            c = clones.pop(h, None)
            if c and os.path.exists(c):
                os.chmod(c, 0o600)
                os.unlink(c)
            conn.sendall((json.dumps({"ok": True}) + "\\n").encode("utf-8"))
        else:
            conn.sendall((json.dumps({"ok": False, "code": "invalid", "message": "unknown op"}) + "\\n").encode("utf-8"))
    finally:
        conn.close()
`;
		const child = spawn("python3", ["-c", helperPy, sockPath, logPath], { stdio: ["ignore", "pipe", "pipe"] });
		activeCleanups.push(() => {
			try {
				child.kill("SIGKILL");
			} catch {}
		});
		await new Promise<void>((resolvePromise, rejectPromise) => {
			let out = "";
			child.stdout.on("data", (d: Buffer) => {
				out += d.toString("utf8");
				if (out.includes("READY")) resolvePromise();
			});
			child.once("exit", (code) => rejectPromise(new Error(`helper exited early: ${code}`)));
		});

		const baseSize = 16 * 1024 * 1024;
		const mockCreate = createMockMountController();
		const snapshots = {
			on: true,
			storage: fileUrl(storeDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			mountHelper: sockPath,
			compression: "zstd" as const,
		};

		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			snapshots: { ...snapshots, mountController: mockCreate.controller },
			agentDir,
			env: {},
		});
		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "sock-chain",
			snapshots,
			agentDir,
			env: {},
		});
		writeImageBlock(initA.imagePath, 4096 * 3, 0x99);

		const saved = await saveSnapshot({
			cwd: mountA,
			chain: "sock-chain",
			reason: "manual",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.deepEqual(saved.attestation, {
			sig: "ed25519:helper-ok",
			generation: 1,
			baseId: prepared.base.baseId,
		});

		const woke = await restoreSnapshot({
			cwd: mountB,
			chain: "sock-chain",
			expect: { expectedDigest: "merkle:abc123" },
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(woke.imagePath, 4096 * 3), Buffer.alloc(4096, 0x99));

		const ops = readFileSync(logPath, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as { op: string; expect?: unknown });
		assert.ok(ops.some((o) => o.op === "checkpoint"));
		assert.ok(ops.some((o) => o.op === "release"));
		assert.ok(
			ops.some(
				(o) =>
					o.op === "attach" &&
					typeof o.expect === "object" &&
					o.expect !== null &&
					(o.expect as { expectedDigest?: string }).expectedDigest === "merkle:abc123",
			),
		);
	});

	test("Linux default mount controller refuses freeze and checkpoint on an unmounted directory", async () => {
		if (process.platform !== "linux") return;
		const root = makeTempDir("atomic-unmounted-freeze-");
		const unmountedDir = join(root, "plain-dir");
		const fakeImg = join(root, "worktree.img");
		mkdirSync(unmountedDir, { recursive: true });
		writeFileSync(fakeImg, Buffer.alloc(4096));

		const ctrl = createDefaultMountController("linux");
		await assert.rejects(
			() => ctrl.freeze!({ imagePath: fakeImg, mountPoint: unmountedDir, format: "xfs-raw" }),
			(err: unknown) => err instanceof SnapshotError && err.code === "not-mounted",
		);
		await assert.rejects(
			() =>
				ctrl.checkpoint!({
					imagePath: fakeImg,
					mountPoint: unmountedDir,
					format: "xfs-raw",
					chain: "c1",
					generation: 1,
					baseId: "base-test",
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "not-mounted",
		);
	});

	test("pinned Linux mkfs.xfs options match the superblock allowlist (`xfs_info`) and leave zero unwritten extents", async () => {
		const xfsRoot = process.env.ATOMIC_BLOCKDIFF_XFS_DIR;
		if (process.platform !== "linux" || !xfsRoot) return;
		if (spawnSync("which", ["mkfs.xfs"], { stdio: "ignore" }).status !== 0) return;
		if (spawnSync("which", ["xfs_info"], { stdio: "ignore" }).status !== 0) return;

		assert.ok(PINNED_XFS_MKFS_ARGS.includes("crc=1,finobt=1,reflink=1,rmapbt=0,bigtime=1,inobtcount=1"));
		assert.ok(PINNED_XFS_MKFS_ARGS.includes("sparse=1,nrext64=0"));

		const root = makeTempDir("atomic-xfs-allowlist-", xfsRoot);
		const imgPath = join(root, "fresh.img");
		const controller = createDefaultMountController("linux");
		await controller.createImage!({
			imagePath: imgPath,
			sizeBytes: 512 * 1024 * 1024,
			format: "xfs-raw",
		});

		const info = spawnSync("xfs_info", [imgPath], { encoding: "utf8" });
		assert.equal(info.status, 0, info.stderr);
		const text = info.stdout;
		for (const token of [
			"crc=1",
			"finobt=1",
			"sparse=1",
			"rmapbt=0",
			"reflink=1",
			"bigtime=1",
			"inobtcount=1",
			"nrext64=0",
			"bsize=4096",
			"internal log",
			"realtime =none",
			"sectsz=4096",
		]) {
			assert.ok(text.includes(token), `expected xfs_info to include "${token}", got:\n${text}`);
		}

		// Verify reflink-copied fresh image has zero UNWRITTEN extents in its extent map.
		const viewed = await blockdiffView(imgPath);
		const unwritten = (viewed.extents ?? []).filter((e) => e.flags.includes("UNWRITTEN"));
		assert.equal(
			unwritten.length,
			0,
			`expected 0 UNWRITTEN extents in freshly created XFS image, found ${unwritten.length}`,
		);
	});

	test("protects dirty/behind-head local images, rolls back staged restore on failed mount, verifies explicit baseImagePath, preserves mount on release failure, fixes unchanged attestation, rejects path-traversal hashes, and supports read-only baseStorage", async () => {
		const root = makeTempDir("atomic-img-hardening-");
		const docStoreDir = join(root, "doc-store");
		const baseStoreDir = join(root, "base-store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		const mountB = join(root, "mnt-b");
		mkdirSync(docStoreDir, { recursive: true });
		mkdirSync(baseStoreDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		let checkpointCount = 0;
		let failNextMount = false;
		const hardenedController: SnapshotMountController = {
			...mock.controller,
			async mount(ctx) {
				if (failNextMount) {
					failNextMount = false;
					throw new SnapshotError({ code: "corrupt", message: "helper rejected attach digest", retryable: false });
				}
				return mock.controller.mount(ctx);
			},
			async checkpoint(ctx) {
				checkpointCount += 1;
				const baseCkpt = await mock.controller.checkpoint!(ctx);
				return {
					...baseCkpt,
					attestation: { sig: `att-gen-${ctx.generation}-n-${checkpointCount}`, gen: ctx.generation },
				};
			},
		};

		// 1. Separate baseStorage: prepare base into baseStoreDir; save/restore into docStoreDir NEVER copies base blob into docStoreDir!
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			envHash: "sha256:split-env",
			snapshots: {
				on: true,
				baseStorage: fileUrl(baseStoreDir),
				baseCacheDir,
				imageDir,
				imageSizeBytes: baseSize,
				mountController: hardenedController,
			},
			agentDir,
			env: {},
		});

		const splitSnapshots = {
			on: true,
			storage: fileUrl(docStoreDir),
			baseStorage: fileUrl(baseStoreDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			compression: "zstd" as const,
			mountController: hardenedController,
		};

		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "split-chain",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		writeImageBlock(initA.imagePath, 4096 * 3, 0x41);
		const save1 = await saveSnapshot({
			cwd: mountA,
			chain: "split-chain",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(save1.saved, true);
		if (!save1.saved) throw new Error("unreachable");
		assert.equal(save1.generation, 1);
		// Base compact blob MUST live only in baseStoreDir, NEVER copied into docStoreDir!
		assert.equal(existsSync(join(docStoreDir, prepared.base.compactKey)), false);
		assert.equal(existsSync(join(baseStoreDir, prepared.base.compactKey)), true);

		// 2. An unchanged save through a host that attests each checkpoint publishes generation 2 with that
		// checkpoint's attestation, reusing every chunk, so each attested checkpoint has its own generation.
		const unchangedSave = await saveSnapshot({
			cwd: mountA,
			chain: "split-chain",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(unchangedSave.saved, true);
		if (!unchangedSave.saved) throw new Error("unreachable");
		assert.equal(unchangedSave.unchanged, false);
		assert.equal(unchangedSave.generation, 2);
		assert.equal(unchangedSave.uploadedBytes, 0);
		assert.deepEqual(unchangedSave.attestation, { sig: "att-gen-2-n-2", gen: 2 });

		// 3. Explicit wrong same-size baseImagePath MUST fail with `wrong-base` before creating any diff!
		const wrongBaseFile = join(root, "wrong-same-size.img");
		writeFileSync(wrongBaseFile, Buffer.alloc(baseSize, 0x00));
		writeImageBlock(wrongBaseFile, 0, 0x99);
		const wrongBaseSave = await saveSnapshot({
			cwd: mountA,
			chain: "split-chain",
			imagePath: initA.imagePath,
			baseId: prepared.base.baseId,
			baseImagePath: wrongBaseFile,
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(wrongBaseSave.saved, false);
		if (wrongBaseSave.saved) throw new Error("unreachable");
		assert.equal(wrongBaseSave.error.code, "wrong-base");

		// 4. Release save with transient failure (head-advanced / upload error) MUST NOT detach the live mount!
		const wokeB = await restoreSnapshot({
			cwd: mountB,
			chain: "split-chain",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(wokeB.status, "restored");
		if (wokeB.status !== "restored") throw new Error("unreachable");
		writeImageBlock(wokeB.imagePath, 4096 * 4, 0x52);
		const saveB2 = await saveSnapshot({
			cwd: mountB,
			chain: "split-chain",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(saveB2.saved, true);

		// VM A edits locally, attempts release save -> fails with head-advanced -> mountA MUST stay mounted!
		writeImageBlock(initA.imagePath, 4096 * 5, 0x66);
		writeFileSync(join(mountA, "local-edit.txt"), "edited on A");
		const failedReleaseA = await saveSnapshot({
			cwd: mountA,
			chain: "split-chain",
			reason: "release",
			snapshots: splitSnapshots,
			agentDir,
			env: {},
		});
		assert.equal(failedReleaseA.saved, false);
		assert.equal(mock.mounted.has(mountA), true, "failed release save must leave live mount intact for retry");

		// 5. Behind-head restore WITHOUT `force: true` refuses and keeps VM A's dirty byte 0x66 intact!
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: mountA,
					chain: "split-chain",
					snapshots: splitSnapshots,
					agentDir,
					env: {},
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "chain-conflict",
		);
		assert.deepEqual(readImageSlice(initA.imagePath, 4096 * 5), Buffer.alloc(4096, 0x66));

		// 6. Failed mount on forced restore rolls back cleanly and preserves prior image bytes (0x66)!
		failNextMount = true;
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: mountA,
					chain: "split-chain",
					force: true,
					snapshots: splitSnapshots,
					agentDir,
					env: {},
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
		);
		assert.deepEqual(
			readImageSlice(initA.imagePath, 4096 * 5),
			Buffer.alloc(4096, 0x66),
			"failed attach must roll back backup image instead of overwriting prior bytes",
		);
		assert.equal(mock.mounted.has(mountA), true, "failed attach must remount prior backup image");

		// 7. Path-traversal base.rawSha256 in a tampered manifest is rejected BEFORE touching files outside baseCacheDir!
		const victimDir = join(root, "precious");
		mkdirSync(victimDir, { recursive: true });
		const victimImg = join(victimDir, "other-worktree.img");
		writeFileSync(victimImg, "precious-bytes");
		const headFile = join(docStoreDir, "heads", "split-chain.json");
		const headObj = JSON.parse(readFileSync(headFile, "utf8")) as {
			snapshotId: string;
			manifestKey: string;
			manifestSha256: string;
		};
		const manifestPath = join(docStoreDir, headObj.manifestKey);
		const tamperedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			base: { rawSha256: string };
		};
		tamperedManifest.base.rawSha256 = "../precious/other-worktree";
		const tamperedBytes = new TextEncoder().encode(JSON.stringify(tamperedManifest));
		writeFileSync(manifestPath, tamperedBytes);
		const tamperedHash = createHash("sha256").update(tamperedBytes).digest("hex");
		headObj.manifestSha256 = tamperedHash;
		writeFileSync(headFile, JSON.stringify(headObj));

		const mountC = join(root, "mnt-c");
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: mountC,
					chain: "split-chain",
					snapshots: splitSnapshots,
					agentDir,
					env: {},
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
		);
		assert.equal(existsSync(victimImg), true, "tampered base.rawSha256 must never delete files outside baseCacheDir");
		assert.equal(readFileSync(victimImg, "utf8"), "precious-bytes");

		// 8. Hostile oversized chunkSizeBytes (1 GiB zstd zip-bomb) MUST be rejected as `corrupt` BEFORE downloading!
		const freshManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			base: { rawSha256: string };
			diff: { chunkSizeBytes: number; diffDataBytes: number; storedBytes: number; chunks: unknown[] };
		};
		freshManifest.base.rawSha256 = prepared.base.rawSha256;
		freshManifest.diff.chunkSizeBytes = 1024 * 1024 * 1024;
		const bombBytes = new TextEncoder().encode(JSON.stringify(freshManifest));
		writeFileSync(manifestPath, bombBytes);
		headObj.manifestSha256 = createHash("sha256").update(bombBytes).digest("hex");
		writeFileSync(headFile, JSON.stringify(headObj));
		await assert.rejects(
			() =>
				restoreSnapshot({
					cwd: join(root, "mnt-bomb"),
					chain: "split-chain",
					snapshots: splitSnapshots,
					agentDir,
					env: {},
				}),
			(err: unknown) => err instanceof SnapshotError && err.code === "corrupt",
		);
	});

	test("recovers cleanly from crash between head CAS and chain.json write via pending-save.json, sweeps dead-PID temp dirs, and keeps baseStorage untouched during doc-prefix collect", async () => {
		const root = makeTempDir("atomic-img-crash-recover-");
		const docStoreDir = join(root, "doc-store");
		const baseStoreDir = join(root, "base-store");
		const agentDir = join(root, "agent");
		const baseCacheDir = join(root, "bases");
		const imageDir = join(root, "images");
		const mountA = join(root, "mnt-a");
		mkdirSync(docStoreDir, { recursive: true });
		mkdirSync(baseStoreDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const mock = createMockMountController();
		const baseSize = 16 * 1024 * 1024;
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: baseSize,
			snapshots: {
				on: true,
				baseStorage: fileUrl(baseStoreDir),
				baseCacheDir,
				imageDir,
				imageSizeBytes: baseSize,
				mountController: mock.controller,
			},
			agentDir,
			env: {},
		});
		const snapshots = {
			on: true,
			storage: fileUrl(docStoreDir),
			baseStorage: fileUrl(baseStoreDir),
			baseCacheDir,
			imageDir,
			imageSizeBytes: baseSize,
			mountController: mock.controller,
		};

		const initA = await initSnapshotWorktree({
			cwd: mountA,
			baseId: prepared.base.baseId,
			chain: "crash-chain",
			snapshots,
			agentDir,
			env: {},
		});
		writeImageBlock(initA.imagePath, 4096 * 2, 0x31);
		const saved1 = await saveSnapshot({
			cwd: mountA,
			chain: "crash-chain",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saved1.saved, true);
		if (!saved1.saved) throw new Error("unreachable");

		// Simulate a crash right AFTER head CAS succeeded for gen 1 and BEFORE chain.json was updated:
		// copy the committed chain.json to pending-save.json and revert chain.json back to generation 0!
		const { stateDir } = await resolveWorktreeStateDir(imageDir, mountA);
		const committedMarker = JSON.parse(readFileSync(join(stateDir, "chain.json"), "utf8")) as Record<string, unknown>;
		writeFileSync(join(stateDir, "pending-save.json"), JSON.stringify(committedMarker));
		writeFileSync(
			join(stateDir, "chain.json"),
			JSON.stringify({ ...committedMarker, generation: 0, snapshotId: "", manifestSha256: "" }),
		);

		// Plant a stale dead-PID temp dir (PID 99999999) + a live-PID temp dir (current process.pid).
		const saveTmpRoot = join(stateDir, ".atomic-save-tmp");
		const deadTmp = join(saveTmpRoot, `save-99999999-${await tempOwnerTag()}-stale`);
		const liveTmp = join(saveTmpRoot, `save-${process.pid}-${await tempOwnerTag()}-active`);
		mkdirSync(deadTmp, { recursive: true });
		mkdirSync(liveTmp, { recursive: true });
		writeFileSync(join(deadTmp, "orphan.bdiff"), "stale");
		writeFileSync(join(liveTmp, "active.bdiff"), "live");

		// 1. snapshotHead recognizes the pending-save head, repairs chain.json, and reports saved:true!
		const st = await snapshotHead({ cwd: mountA, chain: "crash-chain", snapshots, agentDir, env: {} });
		assert.equal(st.saved, true);
		if (!st.saved) throw new Error("unreachable");
		assert.equal(st.generation, 1);
		assert.equal(existsSync(join(stateDir, "pending-save.json")), false);

		// 2. Editing the worktree makes snapshotHead report saved:false before the next save!
		writeImageBlock(initA.imagePath, 4096 * 3, 0x32);
		writeFileSync(join(mountA, "edited.txt"), "edited");
		const dirtyState = await snapshotHead({ cwd: mountA, chain: "crash-chain", snapshots, agentDir, env: {} });
		assert.equal(dirtyState.saved, false, "snapshotHead must report saved:false when backing image changed locally");
		const saved2 = await saveSnapshot({
			cwd: mountA,
			chain: "crash-chain",
			snapshots,
			agentDir,
			env: {},
		});
		assert.equal(saved2.saved, true);
		if (!saved2.saved) throw new Error("unreachable");
		assert.equal(saved2.generation, 2);
		assert.equal(existsSync(deadTmp), false, "dead-PID stale temp dir must be swept");
		assert.equal(existsSync(liveTmp), true, "live-PID temp dir must not be removed");

		// 3. Running GC on docStore leaves baseStoreDir 100% untouched!
		const baseCompactPath = join(baseStoreDir, prepared.base.compactKey);
		const baseMetaPath = join(baseStoreDir, `bases/${prepared.base.baseId}.json`);
		const beforeCompact = readFileSync(baseCompactPath);
		const beforeMeta = readFileSync(baseMetaPath);
		const docStore = await openSnapshotObjectStore({ url: fileUrl(docStoreDir) });
		try {
			const gcRes = await collectSnapshotStoreGarbage(docStore, { graceSeconds: 0, noActiveWriters: true });
			assert.equal(gcRes.status, "collected");
		} finally {
			await docStore.close();
		}
		assert.deepEqual(readFileSync(baseCompactPath), beforeCompact);
		assert.deepEqual(readFileSync(baseMetaPath), beforeMeta);
	});
});
