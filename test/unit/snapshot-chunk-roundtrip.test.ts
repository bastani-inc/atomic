import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import { dataObjectKey, openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { computeBaseId } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import {
	compactPlannedBuckets,
	diffContentSha256,
	type PlannedBucket,
	planBucketLayers,
	reassembleBdiffFromBuckets,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { deltaFromBlockDigests } from "../../packages/coding-agent/src/core/snapshots/block-digests.js";
import { validateImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	type BlockdiffImageManifest,
	type BlockdiffManifestBucket,
	MAX_BUCKET_LAYERS,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Splitting a `.bdiff` into stored chunks and reassembling it must give back the same changes for any
 * valid diff and chunk size, and every chunk must stay inside its bucket. Diffs are random but
 * reproducible: set ATOMIC_SNAPSHOT_FUZZ_SEED and ATOMIC_SNAPSHOT_FUZZ_RUNS to replay or widen them.
 */

const SEED = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_SEED ?? 20261205);
const RUNS = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_RUNS ?? 30);
const BLOCK = 4096;

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Rng = () => number;
function seededRng(seed: number): Rng {
	let state = seed | 0;
	return () => {
		state = (state + 0x6d2b79f5) | 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const int = (rng: Rng, n: number): number => Math.floor(rng() * n);

/** A valid `.bdiff`: sorted, disjoint, 4096-aligned ranges inside the target, the last one may end the target unaligned. */
function randomBdiff(rng: Rng): { readonly bytes: Buffer; readonly targetSize: number; readonly baseSize: number } {
	const targetBlocks = 1 + int(rng, 600);
	const tail = rng() < 0.3 ? 1 + int(rng, BLOCK - 1) : 0;
	const targetSize = tail ? (targetBlocks - 1) * BLOCK + tail : targetBlocks * BLOCK;
	const ranges: { offset: number; length: number }[] = [];
	let block = int(rng, 4);
	while (block < targetBlocks && ranges.length < 40) {
		const lengthBlocks = 1 + int(rng, 40);
		const offset = block * BLOCK;
		const end = Math.min((block + lengthBlocks) * BLOCK, targetSize);
		if (end > offset) ranges.push({ offset, length: end - offset });
		block += lengthBlocks + (rng() < 0.3 ? 0 : 1 + int(rng, 60));
	}
	const headerBytes = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	const dataBytes = ranges.reduce((sum, r) => sum + r.length, 0);
	const bytes = Buffer.alloc(headerBytes + dataBytes);
	bytes.write("BDIFFv1\0", 0, "latin1");
	const baseSize = rng() < 0.5 ? targetSize : (1 + int(rng, 600)) * BLOCK;
	bytes.writeBigUInt64LE(BigInt(targetSize), 8);
	bytes.writeBigUInt64LE(BigInt(baseSize), 16);
	bytes.writeBigUInt64LE(BigInt(ranges.length), 24);
	ranges.forEach((r, i) => {
		bytes.writeBigUInt64LE(BigInt(r.offset), 32 + 16 * i);
		bytes.writeBigUInt64LE(BigInt(r.length), 40 + 16 * i);
	});
	for (let i = headerBytes; i < bytes.length; i += 1) bytes[i] = rng() < 0.5 ? 0 : int(rng, 256);
	return { bytes, targetSize, baseSize };
}

/**
 * What a diff writes: sizes, the changed byte ranges with touching ranges joined (splitting at a bucket
 * boundary may cut one range in two), and a digest of the changed bytes in order.
 */
function describeDiff(bytes: Buffer): Record<"targetSize" | "baseSize" | "ranges" | "data", string> {
	const count = Number(bytes.readBigUInt64LE(24));
	const joined: [number, number][] = [];
	for (let i = 0; i < count; i += 1) {
		const offset = Number(bytes.readBigUInt64LE(32 + 16 * i));
		const length = Number(bytes.readBigUInt64LE(40 + 16 * i));
		const last = joined[joined.length - 1];
		if (last && last[0] + last[1] === offset) last[1] += length;
		else joined.push([offset, length]);
	}
	const dataStart = Math.ceil((32 + 16 * count) / BLOCK) * BLOCK;
	return {
		targetSize: String(bytes.readBigUInt64LE(8)),
		baseSize: String(bytes.readBigUInt64LE(16)),
		ranges: JSON.stringify(joined),
		data: createHash("sha256").update(bytes.subarray(dataStart)).digest("hex"),
	};
}

describe("splitting and reassembling a diff", () => {
	test("gives back the same changes for any valid diff and chunk size, with every chunk inside its bucket", async () => {
		const failures: string[] = [];
		for (let run = 0; run < RUNS; run += 1) {
			const rng = seededRng(SEED + run);
			const dir = mkdtempSync(join(tmpdir(), "snap-chunks-"));
			tempDirs.push(dir);
			const diff = randomBdiff(rng);
			const chunkSizeBytes = BLOCK * [1, 2, 3, 16, 256][int(rng, 5)]!;
			const compression = rng() < 0.5 ? "zstd" : "none";
			const rawPath = join(dir, "raw.bdiff");
			writeFileSync(rawPath, diff.bytes);
			const plan = await planBucketLayers(rawPath, {
				tempDir: join(dir, "split"),
				chunkSizeBytes,
				compression,
				generation: 1,
			});
			const split = {
				...plan,
				chunks: plan.buckets.map((p) => ({
					chunk: { ...p.bucket.layers[0]!, bucket: p.bucket.bucket },
					filePath: p.newLayers[0]?.filePath,
				})),
			};
			const storeRoot = join(dir, "store");
			mkdirSync(storeRoot, { recursive: true });
			const store = await openSnapshotObjectStore({ url: pathToFileURL(storeRoot).toString() });
			try {
				for (const item of split.chunks) {
					const bucketStart = item.chunk.bucket * chunkSizeBytes;
					for (const range of item.chunk.ranges) {
						if (range.offset < bucketStart || range.offset + range.length > bucketStart + chunkSizeBytes)
							failures.push(`run ${run}: a range leaves bucket ${item.chunk.bucket}`);
					}
					if (item.filePath) {
						const stored = readFileSync(item.filePath);
						await store.putIfAbsent(item.chunk.dataKey, stored, {
							sha256: item.chunk.dataSha256,
							size: stored.byteLength,
						});
					}
				}
				const outPath = join(dir, "out.bdiff");
				await reassembleBdiffFromBuckets(store, {
					targetSize: split.targetSize,
					baseSize: split.baseSize,
					chunkSizeBytes,
					buckets: plan.buckets.map((p) => p.bucket),
					outBdiffPath: outPath,
				});
				const rawBytes = split.chunks.reduce((sum, item) => sum + item.chunk.rawBytes, 0);
				if (split.totalDiffDataBytes !== rawBytes)
					failures.push(`run ${run}: diff size is not the sum of chunk sizes`);
				const original = describeDiff(diff.bytes);
				const reassembled = describeDiff(readFileSync(outPath));
				for (const field of ["targetSize", "baseSize", "ranges", "data"] as const) {
					if (reassembled[field] !== original[field])
						failures.push(`run ${run}: reassembled ${field} differs (chunk ${chunkSizeBytes}, ${compression})`);
				}
			} finally {
				await store.close();
			}
		}
		assert.deepEqual(failures, [], `seed ${SEED}`);
	}, 120_000);
});

/** Blocks of an image: `undefined` keeps the base's bytes, a number is a block written with that seed. */
type ImageBlocks = (number | undefined)[];

function blockBytes(seed: number): Buffer {
	const out = Buffer.alloc(BLOCK);
	let x = seed * 2654435761;
	for (let i = 0; i < BLOCK; i += 4) {
		x = (x ^ (x << 13)) >>> 0;
		x = (x ^ (x >>> 17)) >>> 0;
		x = (x ^ (x << 5)) >>> 0;
		out.writeUInt32LE(x, i);
	}
	return out;
}

/**
 * The `.bdiff` of an image of `imageBytes` bytes (one byte to a whole block more than `blocks.length - 1` blocks)
 * against its base: every written block, cut at the image's end, in ranges of touching blocks.
 */
function bdiffOfImage(blocks: ImageBlocks, imageBytes = blocks.length * BLOCK): Buffer {
	const ranges: { offset: number; length: number }[] = [];
	const data: Buffer[] = [];
	blocks.forEach((seed, i) => {
		if (seed === undefined) return;
		const length = Math.min(BLOCK, imageBytes - i * BLOCK);
		const last = ranges[ranges.length - 1];
		if (last && last.offset + last.length === i * BLOCK) last.length += length;
		else ranges.push({ offset: i * BLOCK, length });
		data.push(blockBytes(seed).subarray(0, length));
	});
	const headerBytes = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	const header = Buffer.alloc(headerBytes);
	header.write("BDIFFv1\0", 0, "latin1");
	header.writeBigUInt64LE(BigInt(imageBytes), 8);
	header.writeBigUInt64LE(BigInt(imageBytes), 16);
	header.writeBigUInt64LE(BigInt(ranges.length), 24);
	ranges.forEach((r, i) => {
		header.writeBigUInt64LE(BigInt(r.offset), 32 + 16 * i);
		header.writeBigUInt64LE(BigInt(r.length), 40 + 16 * i);
	});
	return Buffer.concat([header, ...data]);
}

/** The ranges and the SHA-256 of every 4 KiB data block of a `.bdiff`, as the native block hashing gives them. */
function digestsOf(bytes: Buffer): { ranges: { offset: number; length: number }[]; digests: Buffer } {
	const count = Number(bytes.readBigUInt64LE(24));
	const ranges = Array.from({ length: count }, (_, i) => ({
		offset: Number(bytes.readBigUInt64LE(32 + 16 * i)),
		length: Number(bytes.readBigUInt64LE(40 + 16 * i)),
	}));
	const dataStart = Math.ceil((32 + 16 * count) / BLOCK) * BLOCK;
	const parts: Buffer[] = [];
	for (let at = dataStart; at < bytes.length; at += BLOCK) {
		parts.push(
			createHash("sha256")
				.update(bytes.subarray(at, Math.min(at + BLOCK, bytes.length)))
				.digest(),
		);
	}
	return { ranges, digests: Buffer.concat(parts) };
}

/** The bytes of every block a `.bdiff` holds, by the block's image offset. */
function blocksOf(bytes: Buffer): Map<number, Buffer> {
	const { ranges } = digestsOf(bytes);
	const out = new Map<number, Buffer>();
	let at = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	for (const r of ranges) {
		for (let offset = r.offset; offset < r.offset + r.length; offset += BLOCK) {
			const length = Math.min(BLOCK, r.offset + r.length - offset);
			out.set(offset, bytes.subarray(at, at + length));
			at += length;
		}
	}
	return out;
}

/** A Manifest v4 naming `buckets`, as a save publishes it, for the strict manifest check. */
function manifestOf(
	buckets: readonly BlockdiffManifestBucket[],
	input: { generation: number; imageBytes: number; baseImageBytes: number; chunkSizeBytes: number },
): BlockdiffImageManifest {
	const rawSha256 = "a".repeat(64);
	const compactSha256 = "b".repeat(64);
	const base = {
		baseId: computeBaseId("vhdx-ntfs", rawSha256),
		rawSha256,
		imageBytes: input.baseImageBytes,
		compactKey: dataObjectKey(compactSha256),
		compactSha256,
		compactBytes: 0,
		compactEncoding: "bdiff" as const,
		compactRawSha256: "c".repeat(64),
		compactRawBytes: 0,
		envHash: "",
	};
	return {
		version: 4,
		chain: "c1",
		snapshotId: `snap-${input.generation}`,
		generation: input.generation,
		baseId: base.baseId,
		createdAt: new Date(Date.UTC(2026, 11, 1) + input.generation * 60_000).toISOString(),
		os: process.platform,
		arch: process.arch,
		imageFormat: "vhdx-ntfs",
		imageBytes: input.imageBytes,
		engine: "content",
		base,
		diff: {
			chunkSizeBytes: input.chunkSizeBytes,
			buckets,
			rangeCount: buckets.reduce((sum, b) => sum + b.ranges.length, 0),
			diffDataBytes: buckets.reduce((sum, b) => sum + b.rawBytes, 0),
			storedBytes: buckets.reduce((sum, b) => sum + b.layers.reduce((n, l) => n + l.dataBytes, 0), 0),
			contentSha256: diffContentSha256({
				chunkSizeBytes: input.chunkSizeBytes,
				imageBytes: input.imageBytes,
				baseImageBytes: input.baseImageBytes,
				buckets,
			}),
		},
		blobs: [...new Set([base.compactKey, ...buckets.flatMap((b) => b.layers.map((l) => l.dataKey))])].sort(),
	};
}

describe("saving a changing image generation after generation", () => {
	test("every generation reassembles to the image it saved, with small layers for small changes, and names only bytes of kept generations", async () => {
		const failures: string[] = [];
		for (let run = 0; run < RUNS; run += 1) {
			const rng = seededRng(SEED + 7919 * run);
			const dir = mkdtempSync(join(tmpdir(), "snap-layers-"));
			tempDirs.push(dir);
			const chunkSizeBytes = BLOCK * [2, 4, 8, 16][int(rng, 4)]!;
			const compression = rng() < 0.5 ? "zstd" : "none";
			const keepGenerations = [undefined, 1, 2, 3, 5][int(rng, 5)];
			let blocks: ImageBlocks = Array.from({ length: 8 + int(rng, 120) }, () => undefined);
			let imageBytes = blocks.length * BLOCK;
			const baseImageBytes = imageBytes;
			const storeRoot = join(dir, "store");
			mkdirSync(storeRoot, { recursive: true });
			const store = await openSnapshotObjectStore({ url: pathToFileURL(storeRoot).toString() });
			const layerBytes = new Map<string, Buffer>();
			const generations: { buckets: readonly BlockdiffManifestBucket[]; expected: Buffer }[] = [];
			let head: { buckets: readonly BlockdiffManifestBucket[]; digests: ReturnType<typeof digestsOf> } | undefined;
			let seed = 1;
			try {
				const saves = 2 + int(rng, 12);
				for (let save = 0; save < saves; save += 1) {
					const generation = save + 1;
					// A few writes, sometimes a block put back to the base's bytes, sometimes the image grows or shrinks.
					const resized = save > 0 && rng() < 0.25;
					if (resized) {
						const count = Math.max(1, blocks.length + int(rng, 9) - 4);
						blocks = Array.from({ length: count }, (_, i) => blocks[i]);
						imageBytes = rng() < 0.5 ? count * BLOCK : (count - 1) * BLOCK + 1 + int(rng, BLOCK - 1);
					}
					const edits = 1 + int(rng, 6);
					for (let e = 0; e < edits; e += 1) {
						const at = int(rng, blocks.length);
						blocks[at] = rng() < 0.15 ? undefined : seed++;
					}
					const bytes = bdiffOfImage(blocks, imageBytes);
					const rawPath = join(dir, `gen-${generation}.bdiff`);
					writeFileSync(rawPath, bytes);
					const now = digestsOf(bytes);
					const knowsDelta = head !== undefined && rng() < 0.85;
					const delta = knowsDelta
						? deltaFromBlockDigests(
								now.ranges,
								now.digests,
								head!.buckets.flatMap((b) => b.ranges),
								head!.digests.digests,
							)
						: undefined;
					const oldestKeptGeneration =
						keepGenerations !== undefined ? generation - keepGenerations + 1 : undefined;
					const plan = await planBucketLayers(rawPath, {
						tempDir: join(dir, `plan-${generation}`),
						chunkSizeBytes,
						compression,
						...(head ? { headBuckets: head.buckets } : {}),
						...(delta ? { delta } : {}),
						generation,
						...(oldestKeptGeneration !== undefined ? { oldestKeptGeneration } : {}),
					});
					const planned = await compactPlannedBuckets(rawPath, plan.buckets, {
						chunkSizeBytes,
						tempDir: join(dir, `plan-${generation}`),
						compression,
						generation,
						oldestKeptGeneration,
					});
					plan.buckets.forEach((p, i) => {
						if (p.newLayers.length > 0 && p.bucket.layers.length > 1 && planned[i] !== p)
							failures.push(`run ${run} save ${save}: bucket ${p.bucket.bucket} was patched, then stored whole`);
					});
					for (const p of planned as PlannedBucket[]) {
						for (const n of p.newLayers) {
							const stored = readFileSync(n.filePath);
							await store.putIfAbsent(n.layer.dataKey, stored, {
								sha256: n.layer.dataSha256,
								size: stored.byteLength,
							});
							layerBytes.set(n.layer.dataKey, n.layer.encoding === "zstd" ? zstdDecompressSync(stored) : stored);
						}
						const b = p.bucket;
						if (b.layers.length > MAX_BUCKET_LAYERS) failures.push(`run ${run} save ${save}: too many layers`);
						const patches = b.layers.slice(1).reduce((sum, l) => sum + l.rawBytes, 0);
						if (patches > b.rawBytes)
							failures.push(`run ${run} save ${save}: patches outgrow bucket ${b.bucket}`);
						if (delta && p.newLayers.length > 0 && b.layers.length > 1) {
							const patchBlocks = Math.ceil(p.newLayers[0]!.layer.rawBytes / BLOCK);
							if (patchBlocks > edits + (resized ? 1 : 0))
								failures.push(`run ${run} save ${save}: a patch holds unchanged blocks`);
						}
					}
					const buckets = planned.map((p) => p.bucket);
					try {
						validateImageManifest(
							manifestOf(buckets, { generation, imageBytes, baseImageBytes, chunkSizeBytes }),
							`snap-${generation}`,
						);
					} catch (error) {
						failures.push(`run ${run} save ${save}: ${(error as Error).message}`);
					}
					generations.push({ buckets, expected: bytes });
					head = { buckets, digests: now };
				}
				for (const [g, gen] of generations.entries()) {
					const outPath = join(dir, `out-${g}.bdiff`);
					const targetSize = Number(gen.expected.readBigUInt64LE(8));
					await reassembleBdiffFromBuckets(store, {
						targetSize,
						baseSize: targetSize,
						chunkSizeBytes,
						buckets: gen.buckets,
						outBdiffPath: outPath,
					});
					const want = describeDiff(gen.expected);
					const got = describeDiff(readFileSync(outPath));
					for (const field of ["ranges", "data"] as const) {
						if (got[field] !== want[field]) failures.push(`run ${run}: generation ${g + 1} ${field} differs`);
					}
				}
				// Every byte a generation's layers hold, including bytes a later layer replaces, is that block's content
				// in a generation still kept when it was published.
				if (keepGenerations !== undefined) {
					const contents = generations.map((gen) => blocksOf(gen.expected));
					for (const [g, gen] of generations.entries()) {
						const kept = contents.slice(Math.max(0, g + 1 - keepGenerations), g + 1);
						for (const b of gen.buckets) {
							for (const layer of b.layers) {
								const raw = layerBytes.get(layer.dataKey)!;
								let at = 0;
								for (const r of layer.ranges) {
									for (let offset = r.offset; offset < r.offset + r.length; offset += BLOCK) {
										const length = Math.min(BLOCK, r.offset + r.length - offset);
										const held = raw.subarray(at, at + length);
										at += length;
										if (!kept.some((c) => c.get(offset)?.equals(held))) {
											failures.push(
												`run ${run}: generation ${g + 1} names bytes of block ${offset / BLOCK} that no kept generation has`,
											);
										}
									}
								}
							}
						}
					}
				}
			} finally {
				await store.close();
			}
		}
		assert.deepEqual(failures, [], `seed ${SEED}`);
	}, 120_000);
});

describe("saving after the image grows or shrinks", () => {
	for (const [name, before, after] of [
		["shrinks from two whole blocks to one", { blocks: [1, 2], bytes: 2 * BLOCK }, { blocks: [3], bytes: BLOCK }],
		[
			"grows from a partial second block to a whole one",
			{ blocks: [1, 2], bytes: BLOCK + 1 },
			{ blocks: [1, 2], bytes: 2 * BLOCK },
		],
	] as const) {
		test(`stores the bucket whole again when the image ${name}`, async () => {
			const dir = mkdtempSync(join(tmpdir(), "snap-resize-"));
			tempDirs.push(dir);
			const chunkSizeBytes = 8 * BLOCK;
			const firstPath = join(dir, "gen-1.bdiff");
			const first = bdiffOfImage([...before.blocks], before.bytes);
			writeFileSync(firstPath, first);
			const gen1 = await planBucketLayers(firstPath, {
				tempDir: join(dir, "plan-1"),
				chunkSizeBytes,
				compression: "none",
				generation: 1,
			});
			const secondPath = join(dir, "gen-2.bdiff");
			const second = bdiffOfImage([...after.blocks], after.bytes);
			writeFileSync(secondPath, second);
			const was = digestsOf(first);
			const now = digestsOf(second);
			const headBuckets = gen1.buckets.map((p) => p.bucket);
			const gen2 = await planBucketLayers(secondPath, {
				tempDir: join(dir, "plan-2"),
				chunkSizeBytes,
				compression: "none",
				headBuckets,
				delta: deltaFromBlockDigests(now.ranges, now.digests, was.ranges, was.digests),
				generation: 2,
			});
			const buckets = gen2.buckets.map((p) => p.bucket);
			assert.deepEqual(
				buckets.map((b) => b.layers.length),
				[1],
			);
			const manifest = manifestOf(buckets, {
				generation: 2,
				imageBytes: after.bytes,
				baseImageBytes: before.bytes,
				chunkSizeBytes,
			});
			assert.equal(validateImageManifest(manifest, "snap-2").generation, 2);
		});
	}
});
