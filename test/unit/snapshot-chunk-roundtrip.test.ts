import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import { openSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	reassembleBdiffFromChunks,
	splitBdiffIntoAlignedChunks,
} from "../../packages/coding-agent/src/core/snapshots/bdiff-chunks.js";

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
			const split = await splitBdiffIntoAlignedChunks(rawPath, {
				tempDir: join(dir, "split"),
				chunkSizeBytes,
				compression,
			});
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
				await reassembleBdiffFromChunks(store, {
					targetSize: split.targetSize,
					baseSize: split.baseSize,
					chunkSizeBytes,
					chunks: split.chunks.map((item) => item.chunk),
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
