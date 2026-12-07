import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { initSnapshotWorktree, prepareSnapshotBase, restoreSnapshot, saveSnapshot } from "@bastani/atomic";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { reassembleBdiffFromChunks } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { loadImageManifest, manifestLayers } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import { probeQuickImageCopy } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { resolveWorktreeStateDir } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";

/**
 * Windows attaches worktree images only for an administrator. The folder is on ReFS or a Dev Drive when
 * `ATOMIC_BLOCKDIFF_REFS_DIR` names one there, where the volume supports block cloning and the worktree keeps one
 * block-cloned copy so saves after the first stack as layers; elsewhere on the system drive (NTFS), where no copy is
 * kept and every save stores a full `.bdiff` against the base.
 */
const elevatedWindows = process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
const folderRoot = process.env.ATOMIC_BLOCKDIFF_REFS_DIR ?? tmpdir();

const IMAGE_BYTES = 256 * 1024 * 1024;
const cleanups: (() => Promise<void>)[] = [];
const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
});

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function setUp(prefix: string) {
	const root = realpathSync.native(mkdtempSync(join(folderRoot, prefix)));
	const storeDir = join(root, "store");
	const agentDir = join(root, "agent");
	mkdirSync(storeDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).href,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: IMAGE_BYTES,
	};
	const common = { snapshots, agentDir, env: {} };
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		setup: (mp) => writeFileSync(join(mp, "README.md"), "base\n"),
		...common,
	});
	const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).href, cacheMaxBytes: 0 });
	stores.push(store);
	const wt = join(root, "wt");
	await initSnapshotWorktree({ cwd: wt, baseId: prepared.base.baseId, chain: "stack", ...common });
	// A release leaves the worktree detached, so the folder can be removed.
	cleanups.push(async () => {
		await saveSnapshot({ cwd: wt, chain: "stack", reason: "release", ...common }).catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
	});
	const saveAt = async (cwd: string, reason: "turn-end" | "release") => {
		const saved = await saveSnapshot({ cwd, chain: "stack", reason, verifyTarget: true, ...common });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		return saved;
	};
	const save = (reason: "turn-end" | "release") => saveAt(wt, reason);
	const keptCopiesAt = async (cwd: string): Promise<string[]> =>
		readdirSync((await resolveWorktreeStateDir(snapshots.imageDir, cwd)).stateDir).filter((name) =>
			/^checkpoint-.*\.img$/u.test(name),
		);
	const keptCopies = () => keptCopiesAt(wt);
	const wakeAt = (cwd: string) => restoreSnapshot({ cwd, chain: "stack", ...common });
	const wake = () => wakeAt(wt);
	return { root, wt, store, prepared, snapshots, common, save, saveAt, keptCopies, keptCopiesAt, wake, wakeAt };
}

/**
 * Rebuilds a generation's image independently of the save path: each layer's `.bdiff` reassembled from storage and
 * applied in order onto the base, as a restore applies them.
 */
async function rebuildGeneration(store: SnapshotObjectStore, snapshotId: string, basePath: string, dir: string) {
	const manifest = await loadImageManifest(store, snapshotId);
	mkdirSync(dir, { recursive: true });
	let current = basePath;
	let baseSize = manifest.base.imageBytes;
	for (const [index, layer] of manifestLayers(manifest).entries()) {
		const bdiff = join(dir, `${snapshotId}-${index}.bdiff`);
		await reassembleBdiffFromChunks(store, {
			targetSize: layer.imageBytes,
			baseSize,
			chunkSizeBytes: layer.chunkSizeBytes,
			chunks: layer.chunks,
			outBdiffPath: bdiff,
		});
		const out = join(dir, `${snapshotId}-${index}.img`);
		await loadNativeBlockdiff().blockdiffApply({ bdiffInput: bdiff, targetFile: out, baseFile: current });
		if (current !== basePath) unlinkSync(current);
		unlinkSync(bdiff);
		current = out;
		baseSize = layer.imageBytes;
	}
	return current;
}

async function assertGenerationsRebuild(
	store: SnapshotObjectStore,
	snapshotIds: readonly string[],
	basePath: string,
	dir: string,
): Promise<void> {
	for (const snapshotId of snapshotIds) {
		const manifest = await loadImageManifest(store, snapshotId);
		const captured = manifest.diff.targetRawSha256;
		assert.ok(captured, `generation ${manifest.generation} recorded the SHA-256 of the image it captured`);
		const rebuilt = await rebuildGeneration(store, snapshotId, basePath, dir);
		assert.equal(sha256File(rebuilt), captured, `generation ${manifest.generation} rebuilds byte for byte`);
		unlinkSync(rebuilt);
	}
}

describe.runIf(elevatedWindows)("Windows saves that store only what changed since the last one", () => {
	test("stacks layers and keeps one copy on block-cloning volumes (ReFS/Dev Drive), skips copy on unstacked turn-end, keeps none on NTFS, and rebuilds byte for byte", async () => {
		const t = await setUp("atomic-stack-win-");
		const canClone = (await probeQuickImageCopy(t.snapshots.imageDir)).supported;
		writeFileSync(join(t.wt, "keep.bin"), Buffer.alloc(8 * 1024 * 1024, 0x30));
		// A turn-end (VSS) save before any release or wake has no kept parent yet: skip building a copy from the base.
		const unstackedTurnEnd = await t.save("turn-end");
		const ids = [unstackedTurnEnd.snapshotId];
		assert.equal(
			(await loadImageManifest(t.store, unstackedTurnEnd.snapshotId)).version,
			3,
			"a turn-end save without a prior copy writes one diff",
		);
		assert.equal((await t.keptCopies()).length, 0, "an unstacked Windows turn-end save keeps no copy");

		// A release save block-clones the detached image on ReFS/Dev Drive so subsequent saves stack on it.
		writeFileSync(join(t.wt, "one.txt"), "released baseline\n");
		const first = await t.save("release");
		ids.push(first.snapshotId);
		assert.equal((await loadImageManifest(t.store, first.snapshotId)).version, 3, "the first release is one diff");
		assert.equal(
			(await t.keptCopies()).length,
			canClone ? 1 : 0,
			canClone ? "the release on a cloning volume kept its block-cloned copy" : "NTFS keeps no copy",
		);
		const firstBytes = (await loadImageManifest(t.store, first.snapshotId)).diff.diffDataBytes;
		await t.wake();

		const steps: readonly { readonly reason: "turn-end" | "release"; readonly write: () => void }[] = [
			{ reason: "turn-end", write: () => writeFileSync(join(t.wt, "two.txt"), "second generation\n") },
			{ reason: "turn-end", write: () => writeFileSync(join(t.wt, "three.bin"), Buffer.alloc(64 * 1024, 0x31)) },
			{ reason: "release", write: () => writeFileSync(join(t.wt, "four.txt"), "released\n") },
		];
		for (const [index, step] of steps.entries()) {
			step.write();
			const saved = await t.save(step.reason);
			assert.equal(saved.unchanged, false);
			ids.push(saved.snapshotId);
			const manifest = await loadImageManifest(t.store, saved.snapshotId);
			const layers = manifestLayers(manifest);
			if (canClone) {
				assert.equal(manifest.version, 4, `save ${index + 2} (${step.reason}) stacks on the head`);
				assert.equal(layers.length, index + 2);
				assert.ok(
					layers.at(-1)!.diffDataBytes < firstBytes,
					`layer ${index + 2} holds only what changed (${layers.at(-1)!.diffDataBytes} bytes)`,
				);
				assert.equal((await t.keptCopies()).length, 1, `after save ${index + 2} the worktree keeps one copy`);
			} else {
				assert.equal(manifest.version, 3, `save ${index + 2} (${step.reason}) on NTFS writes a full diff`);
				assert.equal(layers.length, 1);
				assert.equal((await t.keptCopies()).length, 0, `after save ${index + 2} NTFS keeps no copy`);
			}
		}

		await assertGenerationsRebuild(t.store, ids, t.prepared.localBasePath, join(t.root, "rebuilt"));
	}, 600_000);

	test("a wake of the saved image and the save after it add one more layer on cloning volumes and stay full on NTFS", async () => {
		const t = await setUp("atomic-stack-win-wake-");
		const canClone = (await probeQuickImageCopy(t.snapshots.imageDir)).supported;
		writeFileSync(join(t.wt, "keep.bin"), Buffer.alloc(4 * 1024 * 1024, 0x30));
		writeFileSync(join(t.wt, "a.txt"), "a\n");
		const released = await t.save("release");
		await t.wake();
		writeFileSync(join(t.wt, "b.txt"), "b\n");
		const saved = await t.save("release");

		assert.equal(saved.generation, released.generation + 1);
		const manifest = await loadImageManifest(t.store, saved.snapshotId);
		assert.equal(
			manifestLayers(manifest).length,
			canClone ? 2 : 1,
			canClone
				? "the save after the wake on a cloning volume stacks on the released image"
				: "the save after the wake on NTFS writes a full diff",
		);
		assert.equal((await t.keptCopies()).length, canClone ? 1 : 0);
		await assertGenerationsRebuild(
			t.store,
			[released.snapshotId, saved.snapshotId],
			t.prepared.localBasePath,
			join(t.root, "rebuilt"),
		);
	}, 600_000);

	test("a fresh wake into a new folder keeps a pre-mount clone where the volume clones, keeps none on NTFS, and every save rebuilds", async () => {
		const t = await setUp("atomic-stack-win-fresh-");
		const wt2 = join(t.root, "wt2");
		cleanups.push(async () => {
			await saveSnapshot({ cwd: wt2, chain: "stack", reason: "release", ...t.common }).catch(() => undefined);
		});
		writeFileSync(join(t.wt, "keep.bin"), Buffer.alloc(4 * 1024 * 1024, 0x32));
		const gen1 = await t.save("release");

		const canClone = (await probeQuickImageCopy(t.snapshots.imageDir)).supported;
		await t.wakeAt(wt2);
		assert.equal(
			(await t.keptCopiesAt(wt2)).length,
			canClone ? 1 : 0,
			canClone
				? "a fresh wake on a cloning volume keeps a pre-mount parent copy"
				: "a fresh wake on NTFS keeps no copy",
		);

		writeFileSync(join(wt2, "b.txt"), "after fresh wake\n");
		const gen2 = await t.saveAt(wt2, "turn-end");
		const m2 = await loadImageManifest(t.store, gen2.snapshotId);
		assert.equal(
			manifestLayers(m2).length,
			canClone ? 2 : 1,
			canClone
				? "the first save after a fresh wake on a cloning volume stacks on the pre-mount copy"
				: "the first save after a fresh wake on NTFS writes a full diff",
		);
		assert.equal((await t.keptCopiesAt(wt2)).length, canClone ? 1 : 0);

		writeFileSync(join(wt2, "c.txt"), "second save in wt2\n");
		const gen3 = await t.saveAt(wt2, "release");
		const m3 = await loadImageManifest(t.store, gen3.snapshotId);
		assert.equal(manifestLayers(m3).length, canClone ? 3 : 1);
		assert.equal((await t.keptCopiesAt(wt2)).length, canClone ? 1 : 0);

		await assertGenerationsRebuild(
			t.store,
			[gen1.snapshotId, gen2.snapshotId, gen3.snapshotId],
			t.prepared.localBasePath,
			join(t.root, "rebuilt"),
		);
	}, 600_000);
});
