import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	type PlannedBucket,
	planBucketLayers,
	reassembleBdiffFromBuckets,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";
import { deltaFromBlockDigests } from "../../packages/coding-agent/src/core/snapshots/block-digests.js";
import {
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

/** The `.bdiff` of an image against its base: every written block, in ranges of touching blocks. */
function bdiffOfImage(blocks: ImageBlocks): Buffer {
	const ranges: { offset: number; length: number }[] = [];
	const data: Buffer[] = [];
	blocks.forEach((seed, i) => {
		if (seed === undefined) return;
		const last = ranges[ranges.length - 1];
		if (last && last.offset + last.length === i * BLOCK) last.length += BLOCK;
		else ranges.push({ offset: i * BLOCK, length: BLOCK });
		data.push(blockBytes(seed));
	});
	const headerBytes = Math.ceil((32 + 16 * ranges.length) / BLOCK) * BLOCK;
	const header = Buffer.alloc(headerBytes);
	header.write("BDIFFv1\0", 0, "latin1");
	header.writeBigUInt64LE(BigInt(blocks.length * BLOCK), 8);
	header.writeBigUInt64LE(BigInt(blocks.length * BLOCK), 16);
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

describe("saving a changing image generation after generation", () => {
	test("every generation reassembles to the image it saved, with small layers for small changes", async () => {
		const failures: string[] = [];
		for (let run = 0; run < RUNS; run += 1) {
			const rng = seededRng(SEED + 7919 * run);
			const dir = mkdtempSync(join(tmpdir(), "snap-layers-"));
			tempDirs.push(dir);
			const blockCount = 8 + int(rng, 120);
			const chunkSizeBytes = BLOCK * [2, 4, 8, 16][int(rng, 4)]!;
			const compression = rng() < 0.5 ? "zstd" : "none";
			const blocks: ImageBlocks = Array.from({ length: blockCount }, () => undefined);
			const storeRoot = join(dir, "store");
			mkdirSync(storeRoot, { recursive: true });
			const store = await openSnapshotObjectStore({ url: pathToFileURL(storeRoot).toString() });
			const generations: { buckets: readonly BlockdiffManifestBucket[]; expected: Buffer }[] = [];
			let head: { buckets: readonly BlockdiffManifestBucket[]; digests: ReturnType<typeof digestsOf> } | undefined;
			let seed = 1;
			try {
				const saves = 2 + int(rng, 12);
				for (let save = 0; save < saves; save += 1) {
					// A few writes, sometimes a block put back to the base's bytes.
					const edits = 1 + int(rng, 6);
					for (let e = 0; e < edits; e += 1) {
						const at = int(rng, blockCount);
						blocks[at] = rng() < 0.15 ? undefined : seed++;
					}
					const bytes = bdiffOfImage(blocks);
					const rawPath = join(dir, `gen-${save}.bdiff`);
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
					const plan = await planBucketLayers(rawPath, {
						tempDir: join(dir, `plan-${save}`),
						chunkSizeBytes,
						compression,
						...(head ? { headBuckets: head.buckets } : {}),
						...(delta ? { delta } : {}),
					});
					for (const p of plan.buckets as PlannedBucket[]) {
						for (const n of p.newLayers) {
							const stored = readFileSync(n.filePath);
							await store.putIfAbsent(n.layer.dataKey, stored, {
								sha256: n.layer.dataSha256,
								size: stored.byteLength,
							});
						}
						const b = p.bucket;
						if (b.layers.length > MAX_BUCKET_LAYERS) failures.push(`run ${run} save ${save}: too many layers`);
						const patches = b.layers.slice(1).reduce((sum, l) => sum + l.rawBytes, 0);
						if (patches > b.rawBytes)
							failures.push(`run ${run} save ${save}: patches outgrow bucket ${b.bucket}`);
						if (delta && p.newLayers.length > 0 && b.layers.length > 1) {
							const patchBlocks = p.newLayers[0]!.layer.rawBytes / BLOCK;
							if (patchBlocks > edits) failures.push(`run ${run} save ${save}: a patch holds unchanged blocks`);
						}
					}
					const buckets = plan.buckets.map((p) => p.bucket);
					generations.push({ buckets, expected: bytes });
					head = { buckets, digests: now };
				}
				for (const [g, gen] of generations.entries()) {
					const outPath = join(dir, `out-${g}.bdiff`);
					await reassembleBdiffFromBuckets(store, {
						targetSize: blockCount * BLOCK,
						baseSize: blockCount * BLOCK,
						chunkSizeBytes,
						buckets: gen.buckets,
						outBdiffPath: outPath,
					});
					const want = describeDiff(gen.expected);
					const got = describeDiff(readFileSync(outPath));
					for (const field of ["ranges", "data"] as const) {
						if (got[field] !== want[field]) failures.push(`run ${run}: generation ${g} ${field} differs`);
					}
				}
			} finally {
				await store.close();
			}
		}
		assert.deepEqual(failures, [], `seed ${SEED}`);
	});
});
