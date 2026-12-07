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
import { loadNativeBlockdiff } from "../../packages/coding-agent/src/core/snapshots/native-blockdiff.js";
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

describe.skipIf(process.platform !== "linux")("saves where the image folder can't clone files", () => {
	test("store each save after the first as a layer against the copy the worktree keeps, and rebuild every generation", async (context) => {
		const sandbox = createSnapshotSandbox("atomic-portable-saves-");
		// A temporary folder that can clone files (XFS reflink=1, btrfs) takes the reflink path, which other tests cover.
		if ((await loadNativeBlockdiff().blockdiffProbe(sandbox.root)).wholeFileClone) {
			context.skip("the temporary folder can clone files; run with TMPDIR on ext4 or tmpfs");
		}
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const { mountController: _, ...builtIn } = snapshotSettings(sandbox, mock.controller);
		const common = { agentDir: sandbox.agentDir, env: {} };
		const cwd = sandbox.mount("a");
		const init = await initSnapshotWorktree({
			cwd,
			baseId: prepared.base.baseId,
			chain: "portable",
			snapshots: snapshotSettings(sandbox, mock.controller),
			...common,
		});
		// The worktree's image, saved with the built-in controller while it isn't mounted.
		await mock.controller.unmount({ imagePath: init.imagePath, mountPoint: cwd, format: "xfs-raw" });
		const save = async () => {
			const report = await saveSnapshot({
				cwd,
				chain: "portable",
				imagePath: init.imagePath,
				snapshots: builtIn,
				...common,
			});
			if (!report.saved) throw report.error;
			return report;
		};
		const { stateDir } = await resolveWorktreeStateDir(builtIn.imageDir, cwd);
		const edits = [
			() => writeImageBlock(init.imagePath, 40 * BLOCK, 0xa1, 3 * BLOCK),
			() => writeImageBlock(init.imagePath, 100 * BLOCK, 0xa2),
			() => {
				const punched = spawnSyncCollect([
					"fallocate",
					"-p",
					"-o",
					String(40 * BLOCK),
					"-l",
					String(BLOCK),
					init.imagePath,
				]);
				if (punched.exitCode !== 0) writeImageBlock(init.imagePath, 40 * BLOCK, 0);
				writeImageBlock(init.imagePath, 2000 * BLOCK, 0xa3);
			},
		];
		const saved: Array<{ snapshotId: string; bytes: Buffer }> = [];
		for (const [i, edit] of edits.entries()) {
			edit();
			const report = await save();
			saved.push({ snapshotId: report.snapshotId, bytes: readFileSync(init.imagePath) });
			// The worktree keeps one copy, of the image it just saved.
			const kept = readdirSync(stateDir).filter((name) => name.startsWith("checkpoint-"));
			assert.equal(kept.length, 1, `after save ${i + 1}`);
			assert.ok(readFileSync(join(stateDir, kept[0]!)).equals(readFileSync(init.imagePath)), `after save ${i + 1}`);
		}

		const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
		stores.push(store);
		for (const [i, generation] of saved.entries()) {
			const rebuilt = await rebuild(
				store,
				generation.snapshotId,
				prepared.localBasePath,
				join(sandbox.root, "rebuilt"),
			);
			assert.equal(rebuilt.layers, i + 1, `generation ${i + 1} is a stack of ${i + 1} layers`);
			assert.ok(rebuilt.bytes.equals(generation.bytes), `generation ${i + 1} rebuilds byte for byte`);
		}
	});
});
