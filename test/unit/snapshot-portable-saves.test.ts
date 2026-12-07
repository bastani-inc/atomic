import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { reassembleBdiffFromChunks } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { loadImageManifest, manifestLayers } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	initSnapshotWorktree,
	resolveWorktreeStateDir,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { CHECKPOINT_BINDING_FILENAME } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";
import { MAX_STACK_LAYERS_WRITTEN } from "../../packages/coding-agent/src/core/snapshots/types.js";
import { spawnSyncCollect } from "../helpers/runtime.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

/** Rebuilds a generation from storage alone: each layer's .bdiff reassembled and applied in order onto the base. */
async function rebuild(store: SnapshotObjectStore, snapshotId: string, basePath: string, dir: string) {
	const manifest = await loadImageManifest(store, snapshotId);
	const layers = manifestLayers(manifest);
	mkdirSync(dir, { recursive: true });
	let current = basePath;
	let baseSize = manifest.base.imageBytes;
	for (const [index, layer] of layers.entries()) {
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
	return { bytes: readFileSync(current), layers: layers.length };
}

/**
 * Saves a worktree image with the built-in controller while it isn't mounted, once after each of `edits`, on a folder
 * that can't clone files. Checks that the worktree keeps one copy, equal to the image, after each save, and that each
 * generation rebuilds from the store byte for byte; returns how many layers each generation stacks.
 */
async function saveEachEdit(
	context: { skip: (note: string) => void },
	edits: ReadonlyArray<(imagePath: string) => void>,
	settings: { readonly maxDiffBytes?: number } = {},
): Promise<number[]> {
	const sandbox = createSnapshotSandbox("atomic-portable-saves-");
	// A temporary folder that can clone files (XFS reflink=1, btrfs) takes the reflink path, which other tests cover.
	if ((await loadNativeBlockdiff().blockdiffProbe(sandbox.root)).wholeFileClone) {
		context.skip("the temporary folder can clone files; run with TMPDIR on ext4 or tmpfs");
	}
	const mock = createMockMount();
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const { mountController: _, ...builtIn } = snapshotSettings(sandbox, mock.controller, settings);
	const common = { agentDir: sandbox.agentDir, env: {} };
	const cwd = sandbox.mount("a");
	const init = await initSnapshotWorktree({
		cwd,
		baseId: prepared.base.baseId,
		chain: "portable",
		snapshots: snapshotSettings(sandbox, mock.controller),
		...common,
	});
	await mock.controller.unmount({ imagePath: init.imagePath, mountPoint: cwd, format: "xfs-raw" });
	const { stateDir } = await resolveWorktreeStateDir(builtIn.imageDir, cwd);
	const saved: Array<{ snapshotId: string; bytes: Buffer }> = [];
	for (const [i, edit] of edits.entries()) {
		edit(init.imagePath);
		const report = await saveSnapshot({
			cwd,
			chain: "portable",
			imagePath: init.imagePath,
			snapshots: builtIn,
			...common,
		});
		if (!report.saved) throw report.error;
		saved.push({ snapshotId: report.snapshotId, bytes: readFileSync(init.imagePath) });
		const kept = readdirSync(stateDir).filter((name) => name.startsWith("checkpoint-"));
		assert.equal(kept.length, 1, `after save ${i + 1}`);
		// The copy's binding keeps when the layers under the head were last found, so the next save checks them only
		// once that is past the collection grace period.
		const binding = JSON.parse(readFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), "utf8")) as {
			readonly lowerLayersCheckedAt?: string;
		};
		assert.ok(Number.isFinite(Date.parse(binding.lowerLayersCheckedAt ?? "")), `after save ${i + 1}`);
		assert.ok(readFileSync(join(stateDir, kept[0]!)).equals(readFileSync(init.imagePath)), `after save ${i + 1}`);
	}
	const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
	stores.push(store);
	const layers: number[] = [];
	for (const [i, generation] of saved.entries()) {
		const rebuilt = await rebuild(
			store,
			generation.snapshotId,
			prepared.localBasePath,
			join(sandbox.root, "rebuilt"),
		);
		assert.ok(rebuilt.bytes.equals(generation.bytes), `generation ${i + 1} rebuilds byte for byte`);
		layers.push(rebuilt.layers);
	}
	return layers;
}

const punchOrZero = (imagePath: string, offset: number) => {
	const punched = spawnSyncCollect(["fallocate", "-p", "-o", String(offset), "-l", String(BLOCK), imagePath]);
	if (punched.exitCode !== 0) writeImageBlock(imagePath, offset, 0);
};

// H-640: stacked saves are off in 0.11.0 (MAX_STACK_LAYERS_WRITTEN = 1); skip tests that assert stack depth > 1.
const STACKING_DISABLED_H640 = MAX_STACK_LAYERS_WRITTEN < 2;

describe.skipIf(process.platform !== "linux")("saves where the image folder can't clone files", () => {
	test.skipIf(STACKING_DISABLED_H640)(
		"store each save after the first as a layer against the copy the worktree keeps, and rebuild every generation",
		async (context) => {
			const layers = await saveEachEdit(context, [
				(image) => writeImageBlock(image, 40 * BLOCK, 0xa1, 3 * BLOCK),
				(image) => writeImageBlock(image, 100 * BLOCK, 0xa2),
				(image) => {
					punchOrZero(image, 40 * BLOCK);
					writeImageBlock(image, 2000 * BLOCK, 0xa3);
				},
				// Rewriting what the stack already holds grows it past twice its first layer: the save starts a new stack.
				(image) => writeImageBlock(image, 100 * BLOCK, 0xa4),
			]);
			assert.deepEqual(layers, [1, 2, 3, 1]);
		},
	);

	test.skipIf(STACKING_DISABLED_H640)(
		"start a new stack when the stack would no longer fit in snapshots.maxDiffBytes",
		async (context) => {
			// Each save rewrites a block the first one wrote: a full diff stays at three blocks, the stack grows by one each time.
			const layers = await saveEachEdit(
				context,
				[
					(image) => writeImageBlock(image, 40 * BLOCK, 0xb1, 3 * BLOCK),
					(image) => writeImageBlock(image, 40 * BLOCK, 0xb2),
					(image) => writeImageBlock(image, 41 * BLOCK, 0xb3),
				],
				{ maxDiffBytes: 4.5 * BLOCK },
			);
			assert.deepEqual(layers, [1, 2, 1]);
		},
	);

	test.skipIf(!STACKING_DISABLED_H640)(
		"store each save, including a second save, as one full diff against the base and rebuild every generation",
		async (context) => {
			const layers = await saveEachEdit(context, [
				(image) => writeImageBlock(image, 40 * BLOCK, 0xc1, 3 * BLOCK),
				(image) => writeImageBlock(image, 100 * BLOCK, 0xc2),
				(image) => writeImageBlock(image, 200 * BLOCK, 0xc3),
			]);
			assert.deepEqual(layers, [1, 1, 1]);
		},
	);
});
