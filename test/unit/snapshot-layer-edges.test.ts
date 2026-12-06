import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	assertBucketShape,
	compactPlannedBuckets,
	flattenBucket,
	materializeFullBucketLayer,
	planBucketLayers,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { BLOCK_DIGESTS_FILENAME } from "../../packages/coding-agent/src/core/snapshots/block-digests.js";
import { validateImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import type { BlockdiffManifestBucket } from "../../packages/coding-agent/src/core/snapshots/types.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	readImageSlice,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

/** Edges of storing a diff in layers that the round-trip and save tests don't reach. */

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	removeSnapshotSandboxes();
});
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "snap-layer-edges-"));
	dirs.push(dir);
	return dir;
}

/** A `.bdiff` whose ranges are the given blocks, each filled with its seed byte. */
function bdiff(blocks: readonly [number, number][], targetBlocks: number): Buffer {
	const ranges = blocks.map(([b]) => ({ offset: b * BLOCK, length: BLOCK }));
	const headerBytes = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	const header = Buffer.alloc(headerBytes);
	header.write("BDIFFv1\0", 0, "latin1");
	header.writeBigUInt64LE(BigInt(targetBlocks * BLOCK), 8);
	header.writeBigUInt64LE(BigInt(targetBlocks * BLOCK), 16);
	header.writeBigUInt64LE(BigInt(ranges.length), 24);
	ranges.forEach((r, i) => {
		header.writeBigUInt64LE(BigInt(r.offset), 32 + 16 * i);
		header.writeBigUInt64LE(BigInt(r.length), 40 + 16 * i);
	});
	return Buffer.concat([header, ...blocks.map(([, seed]) => Buffer.alloc(BLOCK, seed))]);
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const CHUNK = 4 * BLOCK;

function layer(ranges: { offset: number; length: number }[], generation = 1) {
	const rawBytes = ranges.reduce((n, r) => n + r.length, 0);
	return {
		ranges,
		dataKey: `data/sha256/aa/${"a".repeat(64)}`,
		dataSha256: "a".repeat(64),
		dataBytes: rawBytes,
		encoding: "none" as const,
		rawSha256: "b".repeat(64),
		rawBytes,
		generation,
	};
}

function bucketOf(
	layers: ReturnType<typeof layer>[],
	ranges = [{ offset: 0, length: BLOCK }],
): BlockdiffManifestBucket {
	return { bucket: 0, ranges, rawSha256: "b".repeat(64), rawBytes: ranges.reduce((n, r) => n + r.length, 0), layers };
}

describe("checking a bucket's shape before writing it", () => {
	const refused = (bucket: BlockdiffManifestBucket, message: string) =>
		assert.throws(
			() => assertBucketShape(bucket, -1, CHUNK),
			(error) =>
				isSnapshotError(error) && error.code === "corrupt" && error.message === `Manifest bucket 0 ${message}.`,
		);

	test("refuses no layers and more than 8", () => {
		refused(bucketOf([]), "must have 1 to 8 layers");
		refused(
			bucketOf(Array.from({ length: 9 }, () => layer([{ offset: 0, length: BLOCK }]))),
			"must have 1 to 8 layers",
		);
	});

	test("refuses layers out of generation order, a layer whose size doesn't match its ranges, too many layer bytes, and uncovered blocks", () => {
		refused(
			bucketOf([layer([{ offset: 0, length: BLOCK }], 2), layer([{ offset: 0, length: BLOCK }], 1)]),
			"has layers out of generation order (1)",
		);
		refused(
			bucketOf([{ ...layer([{ offset: 0, length: BLOCK }]), rawBytes: 2 * BLOCK }]),
			"has a layer whose rawBytes (8192) does not match its ranges",
		);
		const whole = layer([{ offset: 0, length: CHUNK }]);
		refused(
			bucketOf([whole, whole, whole], [{ offset: 0, length: CHUNK }]),
			"has layers holding 49152 bytes, more than twice chunkSizeBytes",
		);
		refused(
			bucketOf([layer([{ offset: 0, length: BLOCK }])], [{ offset: 0, length: 2 * BLOCK }]),
			"has blocks that no layer holds",
		);
	});
});

describe("storing a bucket whole again from the diff", () => {
	test("stores exactly the bucket's ranges, and refuses a diff whose ranges, size or bytes changed", async () => {
		const dir = tempDir();
		const path = join(dir, "raw.bdiff");
		writeFileSync(
			path,
			bdiff(
				[
					[0, 1],
					[1, 2],
				],
				8,
			),
		);
		const plan = await planBucketLayers(path, {
			tempDir: join(dir, "t"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			generation: 1,
		});
		const bucket = plan.buckets[0]!.bucket;
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const, generation: 4 };
		const whole = await materializeFullBucketLayer(path, bucket, options);
		assert.deepEqual(whole.layer.ranges, bucket.ranges);
		assert.equal(whole.layer.generation, 4);
		assert.deepEqual(readFileSync(whole.filePath), Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 2)]));

		const changed = (error: unknown) =>
			isSnapshotError(error) &&
			error.code === "changed-during-save" &&
			error.retryable === true &&
			error.message === "Bucket 0 of the snapshot diff changed while it was saved; nothing was published.";
		await assert.rejects(
			materializeFullBucketLayer(path, { ...bucket, ranges: [{ offset: 0, length: BLOCK }] }, options),
			changed,
		);
		await assert.rejects(materializeFullBucketLayer(path, { ...bucket, rawBytes: BLOCK }, options), changed);
		await assert.rejects(
			materializeFullBucketLayer(path, { ...bucket, rawSha256: "c".repeat(64) }, options),
			changed,
		);
	});

	test("compaction reads only the buckets that are due, and refuses one whose bytes changed", async () => {
		const dir = tempDir();
		const path = join(dir, "raw.bdiff");
		writeFileSync(
			path,
			bdiff(
				[
					[0, 1],
					[4, 2],
				],
				8,
			),
		);
		const plan = await planBucketLayers(path, {
			tempDir: join(dir, "t"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			generation: 1,
		});
		const patched = plan.buckets.map((p) => ({
			...p,
			bucket: { ...p.bucket, layers: [...p.bucket.layers, { ...p.bucket.layers[0]!, generation: 2 }] },
		}));
		const options = { chunkSizeBytes: CHUNK, tempDir: join(dir, "t"), compression: "none" as const, generation: 5 };
		const notDue = await compactPlannedBuckets(path, patched, { ...options, oldestKeptGeneration: 2 - 1 });
		assert.deepEqual(notDue, patched);
		const due = await compactPlannedBuckets(path, patched, { ...options, oldestKeptGeneration: 2 });
		assert.deepEqual(
			due.map((p) => p.bucket.layers.map((l) => l.generation)),
			[[5], [5]],
		);
		const wrong = [{ ...patched[0]!, bucket: { ...patched[0]!.bucket, rawSha256: "c".repeat(64) } }];
		await assert.rejects(
			compactPlannedBuckets(path, wrong, { ...options, oldestKeptGeneration: 2 }),
			(error) => isSnapshotError(error) && error.code === "changed-during-save" && error.retryable === true,
		);
	});
});

describe("flattening a bucket for another storage location", () => {
	test("gives exactly the bucket's bytes from several layers, and stops on an aborted signal", async () => {
		const dir = tempDir();
		const storeDir = join(dir, "store");
		const store = await openSnapshotObjectStore({ url: pathToFileURL(storeDir).toString() });
		try {
			const put = async (bytes: Buffer, ranges: { offset: number; length: number }[], generation: number) => {
				await store.putIfAbsent(`data/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`, bytes, {
					sha256: sha(bytes),
					size: bytes.byteLength,
				});
				return {
					ranges,
					dataKey: `data/sha256/${sha(bytes).slice(0, 2)}/${sha(bytes)}`,
					dataSha256: sha(bytes),
					dataBytes: bytes.byteLength,
					encoding: "none" as const,
					rawSha256: sha(bytes),
					rawBytes: bytes.byteLength,
					generation,
				};
			};
			const base = Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 2)]);
			const expected = Buffer.concat([Buffer.alloc(BLOCK, 1), Buffer.alloc(BLOCK, 9)]);
			const bucket: BlockdiffManifestBucket = {
				bucket: 0,
				ranges: [{ offset: 0, length: 2 * BLOCK }],
				rawSha256: sha(expected),
				rawBytes: 2 * BLOCK,
				layers: [
					await put(base, [{ offset: 0, length: 2 * BLOCK }], 1),
					await put(Buffer.alloc(BLOCK, 9), [{ offset: BLOCK, length: BLOCK }], 2),
				],
			};
			const flat = await flattenBucket(store, bucket, { tempDir: dir, compression: "none", generation: 1 });
			assert.deepEqual(readFileSync(flat.filePath), expected);
			assert.deepEqual(flat.layer.ranges, bucket.ranges);
			assert.equal(flat.layer.rawSha256, sha(expected));
			await assert.rejects(
				flattenBucket(store, bucket, {
					tempDir: dir,
					compression: "none",
					generation: 1,
					signal: AbortSignal.abort(),
				}),
			);
		} finally {
			await store.close();
		}
	});
});

const CHAIN = "edges-chain";
async function savedChain() {
	const sandbox = createSnapshotSandbox("atomic-layer-edges-");
	const mock = createMockMount({});
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, common, mountA, imageA: init.imagePath, gen1 };
}
const manifestOf = (env: Awaited<ReturnType<typeof savedChain>>, snapshotId: string) =>
	JSON.parse(readFileSync(join(env.sandbox.storeDir, "manifests", `${snapshotId}.json`), "utf8"));

describe("the stored manifest of a save", () => {
	test("lists its objects sorted, and the strict check names what is wrong", async () => {
		const env = await savedChain();
		const manifest = manifestOf(env, env.gen1.snapshotId);
		assert.deepEqual(manifest.blobs, [...manifest.blobs].sort());
		const corrupt = (patch: (m: typeof manifest) => void, detail: string) => {
			const copy = structuredClone(manifest);
			patch(copy);
			assert.throws(
				() => validateImageManifest(copy, copy.snapshotId),
				(error) => isSnapshotError(error) && error.code === "corrupt" && error.message.includes(detail),
			);
		};
		corrupt((m) => {
			m.diff.targetRawSha256 = 123;
		}, "diff header fields are invalid or out of bounds");
		corrupt((m) => {
			m.diff.buckets[0].layers[0].generation = m.generation + 1;
		}, "a layer's generation is out of order or newer than the manifest");
		corrupt((m) => {
			const { buckets, contentSha256: _c, ...diff } = m.diff;
			m.version = 3;
			m.diff = {
				...diff,
				rawBdiffSha256: "d".repeat(64),
				chunks: buckets.map((b: { layers: { ranges: unknown }[] } & Record<string, unknown>) => ({
					...b.layers[0],
					bucket: b.bucket,
					ranges: [{ offset: 1, length: BLOCK }],
				})),
			};
		}, "chunk range is misaligned, overlapping, or out of bucket/image bounds");
	});
});

describe("saving with block digests and kept layers", () => {
	test("an unchanged save writes the head's block digests back when they are missing", async () => {
		const env = await savedChain();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const digests = join(stateDir, BLOCK_DIGESTS_FILENAME);
		rmSync(digests);
		const unchanged = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(unchanged.saved && unchanged.unchanged, true);
		assert.equal(existsSync(digests), true);
	});

	test("a kept layer gone from storage makes the save store its bucket again, and the wake gets every block", async () => {
		const env = await savedChain();
		writeImageBlock(env.imageA, BLOCK * 5, 0xab);
		const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen2.saved) throw gen2.error;
		const kept = manifestOf(env, gen2.snapshotId).diff.buckets[0].layers[0].dataKey as string;
		rmSync(join(env.sandbox.storeDir, ...kept.split("/")));
		writeImageBlock(env.imageA, BLOCK * 6, 0xac);
		const gen3 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
		if (!gen3.saved) throw gen3.error;
		const bucket = manifestOf(env, gen3.snapshotId).diff.buckets[0];
		assert.equal(bucket.layers.length, 1);
		assert.notEqual(bucket.layers[0].dataKey, kept);
		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("b"), chain: CHAIN, ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 5), Buffer.alloc(BLOCK, 0xab));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 6), Buffer.alloc(BLOCK, 0xac));
	});
});
