import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { blockdiffCreate } from "@bastani/atomic-natives";
import { afterEach, describe, test } from "vitest";
import {
	manifestObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { splitBdiffIntoAlignedChunks } from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { loadImageManifest, manifestLayers } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { MAX_STACK_LAYERS, MAX_STACK_LAYERS_WRITTEN } from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

type Json = Record<string, unknown>;

const stores: SnapshotObjectStore[] = [];

afterEach(async () => {
	while (stores.length > 0) await stores.pop()!.close();
	removeSnapshotSandboxes();
});

const CHAIN = "deep";
/** The deepest stack every build reads, so a later build may write stacks this deep for any reader: a literal, not the constant. */
const DEEPEST = 16;

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("stacks deeper than a save writes", () => {
	test(`a build reads and restores stacks of ${MAX_STACK_LAYERS_WRITTEN + 1} to ${DEEPEST} layers`, async () => {
		assert.ok(MAX_STACK_LAYERS >= DEEPEST, "the read bound never shrinks");
		const sandbox = createSnapshotSandbox("atomic-deep-stack-");
		const mock = createMockMount();
		const snapshots = snapshotSettings(sandbox, mock.controller);
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const source = sandbox.mount("source");
		const init = await initSnapshotWorktree({
			cwd: source,
			baseId: prepared.base.baseId,
			chain: "source",
			...common,
		});
		// A real save, for the base fields and the shape every manifest of this store has.
		writeImageBlock(init.imagePath, BLOCK, 0x10);
		const saved = await saveSnapshot({ cwd: source, chain: "source", ...common });
		if (!saved.saved) throw saved.error;
		const template = JSON.parse(
			readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
		) as Json;
		const base = template.base as Json;
		const chunkSizeBytes = (template.diff as Json).chunkSizeBytes as number;
		const store = await openSnapshotObjectStore({ url: sandbox.storeUrl, cacheMaxBytes: 0 });
		stores.push(store);

		// Generation k is the base with k layers, each one save's writes against the image before it, as a later build
		// that writes deeper stacks would publish them.
		const images: string[] = [];
		const layers: Json[] = [];
		const history: Json[] = [];
		let previousImage = prepared.localBasePath;
		for (let generation = 1; generation <= DEEPEST; generation += 1) {
			writeImageBlock(init.imagePath, (100 + generation) * BLOCK, generation);
			writeImageBlock(init.imagePath, BLOCK, 0x10 + generation);
			const image = join(sandbox.root, `generation-${generation}.img`);
			copyFileSync(init.imagePath, image);
			images.push(image);
			const bdiffPath = join(sandbox.root, `layer-${generation}.bdiff`);
			const created = await blockdiffCreate({
				bdiffOutput: bdiffPath,
				targetFile: image,
				baseFile: previousImage,
				verify: true,
			});
			previousImage = image;
			const split = await splitBdiffIntoAlignedChunks(bdiffPath, {
				tempDir: sandbox.root,
				chunkSizeBytes,
				compression: "zstd",
			});
			for (const piece of split.chunks) {
				const bytes = readFileSync(piece.filePath!);
				await store.putIfAbsent(piece.chunk.dataKey, bytes, {
					sha256: piece.chunk.dataSha256,
					size: bytes.byteLength,
				});
			}
			const snapshotId = `snap-deep-${generation}`;
			const previous = layers.at(-1);
			const layer = {
				generation,
				snapshotId,
				against: previous ? { generation: previous.generation, snapshotId: previous.snapshotId } : "base",
				chunkSizeBytes,
				chunks: split.chunks.map((piece) => piece.chunk),
				rangeCount: split.totalRangeCount,
				diffDataBytes: split.totalDiffDataBytes,
				storedBytes: split.totalStoredBytes,
				rawBdiffSha256: created.bdiffSha256,
				imageBytes: IMAGE_BYTES,
				targetRawSha256: sha256File(image),
			};
			layers.push(layer);
			const { generation: _g, snapshotId: _s, against: _a, imageBytes: _i, ...ownDiff } = layer;
			const manifest = {
				...template,
				...(layers.length > 1 ? { version: 4, layers: [...layers] } : {}),
				chain: CHAIN,
				snapshotId,
				generation,
				createdAt: new Date(Date.UTC(2026, 0, generation)).toISOString(),
				diff: ownDiff,
				history: [...history],
				blobs: [
					...new Set([
						base.compactKey as string,
						...layers.flatMap((l) => (l.chunks as { dataKey: string }[]).map((chunk) => chunk.dataKey)),
					]),
				].sort(),
			};
			const bytes = new TextEncoder().encode(JSON.stringify(manifest));
			const manifestSha256 = sha256Bytes(bytes);
			await store.putIfAbsent(manifestObjectKey(snapshotId), bytes, {
				sha256: manifestSha256,
				size: bytes.byteLength,
			});
			await store.compareAndSwapHead(
				CHAIN,
				{
					version: 1,
					generation,
					writerId: "deep-stack-test",
					snapshotId,
					manifestKey: manifestObjectKey(snapshotId),
					manifestSha256,
					baseFingerprint: base.rawSha256 as string,
					updatedAt: manifest.createdAt,
				},
				{ expectedHeadGeneration: generation - 1 },
			);
			history.push({
				generation,
				snapshotId,
				manifestKey: manifestObjectKey(snapshotId),
				manifestSha256,
				baseId: base.baseId,
				dataBytes: layer.storedBytes,
				diffDataBytes: layer.diffDataBytes,
				createdAt: manifest.createdAt,
			});
			if (generation > MAX_STACK_LAYERS_WRITTEN) {
				const read = await loadImageManifest(store, snapshotId, manifestSha256);
				assert.equal(manifestLayers(read).length, generation, `a ${generation}-layer manifest reads`);
			}
		}

		const head = await restoreSnapshot({ cwd: sandbox.mount("head"), chain: CHAIN, ...common });
		assert.ok(head.status === "restored", JSON.stringify(head));
		assert.ok(readFileSync(head.imagePath).equals(readFileSync(images[DEEPEST - 1]!)));
		const shallowest = MAX_STACK_LAYERS_WRITTEN + 1;
		const forked = await forkSnapshot({
			fromChain: CHAIN,
			generation: shallowest,
			chain: "deep-fork",
			into: sandbox.mount("fork"),
			...common,
		});
		assert.ok(forked.restored?.status === "restored", JSON.stringify(forked));
		assert.ok(readFileSync(forked.restored.imagePath).equals(readFileSync(images[shallowest - 1]!)));
	});
});
