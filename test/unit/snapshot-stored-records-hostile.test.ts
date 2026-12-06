import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	manifestObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { computeBaseId } from "../../packages/coding-agent/src/core/snapshots/base-image.js";
import { listSnapshotGenerations, loadImageManifest } from "../../packages/coding-agent/src/core/snapshots/capture.js";
import {
	assertConfinedImagePath,
	canonicalWorktreePath,
	resolveWorktreeStateDir,
	worktreeIdForMountPoint,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/**
 * Hostile stored snapshot records: random manifests, chain heads and local markers with wrong types,
 * ids, keys, paths and sizes. Every input must either load and satisfy the rules below, or fail with
 * one `corrupt` SnapshotError that names the snapshot or chain. Nothing outside the given roots may
 * be read, created or removed.
 *
 * Runs are reproducible: set ATOMIC_SNAPSHOT_FUZZ_SEED and ATOMIC_SNAPSHOT_FUZZ_RUNS to replay or widen them.
 */

const SEED = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_SEED ?? 20261205);
const RUNS = Number(process.env.ATOMIC_SNAPSHOT_FUZZ_RUNS ?? 400);
const BLOCK = 4096;
const TIB = 1024 ** 4;
const ENGINES = ["metadata-only", "clone-base", "content"];
const IMAGE_FORMATS = ["xfs-raw", "vhdx-ntfs", "apfs-sparseimage"];

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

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
const pick = <T>(rng: Rng, items: readonly T[]): T => items[int(rng, items.length)]!;
const hex = (rng: Rng, n = 64): string => Array.from({ length: n }, () => "0123456789abcdef"[int(rng, 16)]).join("");
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** Largest size a zstd frame can have for `n` input bytes (the library's ZSTD_COMPRESSBOUND). */
function zstdBound(n: number): number {
	return n + (n >>> 8) + (n < 131072 ? (131072 - n) >>> 11 : 0);
}

type Json = any;

function rangesInBucket(rng: Rng, start: number, end: number): { offset: number; length: number }[] {
	const blocks = Math.ceil((end - start) / BLOCK);
	const wanted = Math.min(2 * (1 + int(rng, 3)), blocks + 1);
	const cuts = new Set<number>();
	while (cuts.size < wanted) cuts.add(int(rng, blocks + 1));
	const sorted = [...cuts].sort((a, b) => a - b);
	if (sorted.length % 2 === 1) sorted.pop();
	const ranges: { offset: number; length: number }[] = [];
	for (let i = 0; i < sorted.length; i += 2) {
		const offset = start + sorted[i]! * BLOCK;
		const rangeEnd = Math.min(start + sorted[i + 1]! * BLOCK, end);
		if (rangeEnd > offset) ranges.push({ offset, length: rangeEnd - offset });
	}
	if (ranges.length === 0) ranges.push({ offset: start, length: Math.min(BLOCK, end - start) });
	return ranges;
}

/** A stored object holding the bytes of `ranges`, with random digests, sized like one save writes. */
function storedObject(rng: Rng, ranges: { offset: number; length: number }[]): Json {
	const rawBytes = ranges.reduce((sum, r) => sum + r.length, 0);
	const encoding = pick(rng, ["zstd", "none"]);
	const dataSha256 = hex(rng);
	return {
		ranges,
		dataKey: dataObjectKey(dataSha256),
		dataSha256,
		dataBytes: encoding === "none" ? rawBytes : 1 + int(rng, zstdBound(rawBytes)),
		encoding,
		rawSha256: hex(rng),
		rawBytes,
	};
}

/**
 * One to three layers that together hold every range of the chunk's bucket, patches holding at most one chunk size,
 * stored by generations in order, none after `generation`.
 */
function layersFor(rng: Rng, chunk: Json, chunkSizeBytes: number, generation: number): Json[] {
	const ranges: { offset: number; length: number }[] = chunk.ranges;
	const left = ranges.length > 1 && rng() < 0.2 ? int(rng, ranges.length) : -1;
	const layers = [
		storedObject(
			rng,
			ranges.filter((_, i) => i !== left),
		),
	];
	let patchBytes = 0;
	const patches = left >= 0 ? 1 + int(rng, 2) : int(rng, 3);
	for (let n = 0; n < patches; n += 1) {
		const subset = ranges.filter((_, i) => i === left || rng() < 0.4);
		const picked = subset.length > 0 ? subset : [ranges[int(rng, ranges.length)]!];
		const bytes = picked.reduce((sum, r) => sum + r.length, 0);
		if (patchBytes + bytes > chunkSizeBytes) break;
		patchBytes += bytes;
		layers.push(storedObject(rng, picked));
	}
	if (left >= 0 && layers.length === 1) layers.push(storedObject(rng, [ranges[left]!]));
	let stored = 1 + int(rng, generation);
	for (const layer of layers) {
		layer.generation = stored;
		stored += int(rng, generation - stored + 1);
	}
	return layers;
}

/** The digest a Manifest v4 records over its diff, computed here from its definition. */
function contentDigest(chunkSizeBytes: number, imageBytes: number, baseImageBytes: number, buckets: Json[]): string {
	const hash = createHash("sha256");
	const u64 = (n: number): Buffer => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(BigInt(n));
		return b;
	};
	hash.update("atomic snapshot diff\0");
	hash.update(u64(chunkSizeBytes));
	hash.update(u64(imageBytes));
	hash.update(u64(baseImageBytes));
	hash.update(u64(buckets.length));
	for (const b of buckets) {
		hash.update(u64(b.bucket));
		hash.update(u64(b.rawBytes));
		hash.update(Buffer.from(b.rawSha256, "hex"));
		hash.update(u64(b.ranges.length));
		for (const r of b.ranges) {
			hash.update(u64(r.offset));
			hash.update(u64(r.length));
		}
	}
	return hash.digest("hex");
}

/** The Manifest v4 a Manifest v3 is read as: each chunk becomes a bucket with one layer. */
function readAsCurrent(m: Json): Json {
	if (m.version !== 3) return m;
	const { chunks, rawBdiffSha256: _digest, ...diff } = m.diff;
	const buckets = chunks.map((c: Json) => ({
		bucket: c.bucket,
		ranges: c.ranges,
		rawSha256: c.rawSha256,
		rawBytes: c.rawBytes,
		layers: [
			{
				ranges: c.ranges,
				dataKey: c.dataKey,
				dataSha256: c.dataSha256,
				dataBytes: c.dataBytes,
				encoding: c.encoding,
				rawSha256: c.rawSha256,
				rawBytes: c.rawBytes,
				generation: m.generation,
			},
		],
	}));
	return {
		...m,
		version: 4,
		diff: {
			...diff,
			buckets,
			contentSha256: contentDigest(m.diff.chunkSizeBytes, m.imageBytes, m.base.imageBytes, buckets),
		},
	};
}

/** Builds a manifest that follows every rule in `manifestProblems`, shaped like the ones `save` writes. */
function validManifest(rng: Rng): Json {
	const version = rng() < 0.3 ? 3 : 4;
	const chunkSizeBytes = BLOCK * pick(rng, [1, 2, 4, 16, 2048]);
	const chunkBlocks = chunkSizeBytes / BLOCK;
	const bucketCount = 1 + int(rng, 10);
	const imageBlocks = Math.max(1, bucketCount * chunkBlocks - int(rng, chunkBlocks));
	const unalignedTail = rng() < 0.25 ? 1 + int(rng, BLOCK - 1) : 0;
	const imageBytes = unalignedTail ? (imageBlocks - 1) * BLOCK + unalignedTail : imageBlocks * BLOCK;
	const chunks: Json[] = [];
	for (let bucket = 0; bucket * chunkSizeBytes < imageBytes; bucket += 1) {
		if (rng() < 0.4) continue;
		const start = bucket * chunkSizeBytes;
		const ranges = rangesInBucket(rng, start, Math.min(start + chunkSizeBytes, imageBytes));
		const rawBytes = ranges.reduce((sum, r) => sum + r.length, 0);
		const encoding = pick(rng, ["zstd", "none"]);
		const dataSha256 = hex(rng);
		chunks.push({
			bucket,
			ranges,
			dataKey: dataObjectKey(dataSha256),
			dataSha256,
			dataBytes: encoding === "none" ? rawBytes : 1 + int(rng, zstdBound(rawBytes)),
			encoding,
			rawSha256: hex(rng),
			rawBytes,
		});
	}
	const rawSha256 = hex(rng);
	const compactSha256 = hex(rng);
	const imageFormat = "xfs-raw";
	const base = {
		baseId: computeBaseId(imageFormat, rawSha256),
		rawSha256,
		imageBytes,
		compactKey: dataObjectKey(compactSha256),
		compactSha256,
		compactBytes: 64 + int(rng, 1 << 20),
		compactEncoding: pick(rng, ["bdiff", "bdiff+zstd"]),
		compactRawSha256: hex(rng),
		compactRawBytes: BLOCK + int(rng, 1 << 20),
		envHash: `sha256:${hex(rng)}`,
	};
	const generation = 1 + int(rng, 5);
	const createdAt = (offsetMs: number): string => new Date(Date.UTC(2026, 11, 1) + offsetMs).toISOString();
	const history = Array.from({ length: generation - 1 }, (_, i) => {
		const snapshotId = `snap-${hex(rng, 32)}`;
		return {
			generation: i + 1,
			snapshotId,
			manifestKey: manifestObjectKey(snapshotId),
			manifestSha256: hex(rng),
			baseId: base.baseId,
			dataBytes: int(rng, 1 << 24),
			diffDataBytes: int(rng, 1 << 24),
			createdAt: createdAt(i * 60_000),
		};
	});
	const lineageRoll = rng();
	const lineage =
		generation === 1 && lineageRoll < 0.3
			? { forkedFrom: { chain: "c0", generation: 1 + int(rng, 9), snapshotId: `snap-${hex(rng, 32)}` }, history: [] }
			: generation > 1 && lineageRoll < 0.3
				? { rolledBackFromGeneration: 1 + int(rng, generation - 1) }
				: rng() < 0.5
					? { attestation: { checkpointOf: `c1@${generation}` } }
					: {};
	const buckets = chunks.map((c) => ({
		bucket: c.bucket,
		ranges: c.ranges,
		rawSha256: c.rawSha256,
		rawBytes: c.rawBytes,
		layers: layersFor(rng, c, chunkSizeBytes, generation),
	}));
	const layerKeys = buckets.flatMap((b) => b.layers.map((l: Json) => l.dataKey));
	return {
		version,
		chain: "c1",
		snapshotId: `snap-${hex(rng, 32)}`,
		generation,
		baseId: base.baseId,
		createdAt: createdAt(generation * 60_000),
		os: process.platform,
		arch: process.arch,
		imageFormat,
		imageBytes,
		base,
		diff: {
			chunkSizeBytes,
			...(version === 3 ? { chunks } : { buckets }),
			rangeCount: chunks.reduce((sum, c) => sum + c.ranges.length, 0),
			diffDataBytes: chunks.reduce((sum, c) => sum + c.rawBytes, 0),
			storedBytes:
				version === 3
					? chunks.reduce((sum, c) => sum + c.dataBytes, 0)
					: buckets.reduce((sum, b) => sum + b.layers.reduce((n: number, l: Json) => n + l.dataBytes, 0), 0),
			...(version === 3
				? { rawBdiffSha256: hex(rng) }
				: { contentSha256: contentDigest(chunkSizeBytes, imageBytes, imageBytes, buckets) }),
			...(rng() < 0.5 ? { targetRawSha256: hex(rng) } : {}),
		},
		engine: pick(rng, ENGINES),
		...(history.length > 0 ? { history } : {}),
		...lineage,
		blobs: [...new Set([base.compactKey, ...(version === 3 ? chunks.map((c) => c.dataKey) : layerKeys)])].sort(),
	};
}

const isObject = (v: unknown): v is Record<string, Json> => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isDigest = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);
const isStoredId = (v: unknown): v is string =>
	typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(v) && !v.includes("..");
const isTime = (v: unknown): boolean => typeof v === "string" && v.length <= 64 && !Number.isNaN(Date.parse(v));

/**
 * The rules a loaded manifest must satisfy, written independently of the loader. Returns every rule
 * the manifest breaks (empty when it is valid). `requestedId` is the snapshot id the caller asked for.
 */
function manifestProblems(m: Json, requestedId: string): string[] {
	const problems: string[] = [];
	const fail = (rule: string): void => {
		problems.push(rule);
	};
	if (!isObject(m)) return ["the manifest is a JSON object"];
	if (m.version !== 3 && m.version !== 4) fail("version is 3 or 4");
	if (m.snapshotId !== requestedId) fail("snapshotId is the requested snapshot");
	if (!isCount(m.generation) || m.generation < 1) fail("generation is a whole number of 1 or more");
	if (m.chain !== undefined && !isStoredId(m.chain)) fail("chain is a valid chain id");
	if (!isTime(m.createdAt)) fail("createdAt is a time");
	if (typeof m.os !== "string" || !/^[a-z0-9]{1,32}$/u.test(m.os)) fail("os is a platform name");
	if (typeof m.arch !== "string" || !/^[a-z0-9_]{1,32}$/u.test(m.arch)) fail("arch is an architecture name");
	if (!IMAGE_FORMATS.includes(m.imageFormat)) fail("imageFormat is a known image format");
	const imageBytesOk = isCount(m.imageBytes) && m.imageBytes >= 1 && m.imageBytes <= TIB;
	if (!imageBytesOk) fail("imageBytes is between 1 byte and 1 TiB");
	if (!ENGINES.includes(m.engine)) fail("engine is a known engine");

	const base = m.base;
	if (!isObject(base)) {
		fail("base is an object");
	} else {
		if (base.baseId !== m.baseId) fail("baseId equals base.baseId");
		if (base.imageBytes !== m.imageBytes) fail("imageBytes equals the base's imageBytes");
		if (!isDigest(base.rawSha256)) fail("base.rawSha256 is a SHA-256 digest");
		else if (base.baseId !== computeBaseId(m.imageFormat, base.rawSha256))
			fail("base.baseId is derived from imageFormat and base.rawSha256");
		if (!isDigest(base.compactSha256)) fail("base.compactSha256 is a SHA-256 digest");
		else if (base.compactKey !== dataObjectKey(base.compactSha256))
			fail("base.compactKey is the data key of base.compactSha256");
		if (!isDigest(base.compactRawSha256)) fail("base.compactRawSha256 is a SHA-256 digest");
		if (!isCount(base.imageBytes) || base.imageBytes < 1 || base.imageBytes > TIB)
			fail("base.imageBytes is between 1 byte and 1 TiB");
		if (!isCount(base.compactBytes) || !isCount(base.compactRawBytes)) fail("base compact sizes are whole numbers");
		if (base.compactEncoding !== "bdiff" && base.compactEncoding !== "bdiff+zstd")
			fail("base.compactEncoding is bdiff or bdiff+zstd");
		if (typeof base.envHash !== "string" || base.envHash.length > 256) fail("base.envHash is a short string");
	}

	const diff = m.diff;
	if (!isObject(diff)) {
		fail("diff is an object");
		return problems;
	}
	const chunkSize = diff.chunkSizeBytes;
	const chunkSizeOk = isCount(chunkSize) && chunkSize >= BLOCK && chunkSize % BLOCK === 0;
	if (!chunkSizeOk) fail("diff.chunkSizeBytes is a positive multiple of 4096");
	const v3 = m.version === 3;
	if (v3 && !isDigest(diff.rawBdiffSha256)) fail("diff.rawBdiffSha256 is a SHA-256 digest");
	if (!v3 && !isDigest(diff.contentSha256)) fail("diff.contentSha256 is a SHA-256 digest");
	if (diff.targetRawSha256 !== undefined && !isDigest(diff.targetRawSha256))
		fail("diff.targetRawSha256 is a SHA-256 digest when present");
	const entries = v3 ? diff.chunks : diff.buckets;
	if (!Array.isArray(entries)) {
		fail(v3 ? "diff.chunks is a list" : "diff.buckets is a list");
		return problems;
	}
	let previousBucket = -1;
	let previousEnd = 0;
	let rangeCount = 0;
	let rawTotal = 0;
	let storedTotal = 0;
	const dataKeys: string[] = [];
	const diffProblemsBefore = problems.length;
	/** Rules of the ranges of a chunk, bucket or layer; returns their total, or NaN. */
	const checkRanges = (o: Json, what: string, bucketStart: number, bucketEnd: number): number => {
		if (!Array.isArray(o.ranges) || o.ranges.length === 0) {
			fail(`each ${what} has at least one range`);
			return Number.NaN;
		}
		let rawSum = 0;
		let end0 = -1;
		for (const range of o.ranges) {
			if (!isObject(range) || !isCount(range.offset) || !isCount(range.length) || range.length < 1) {
				fail("each range has a whole-number offset and a positive length");
				rawSum = Number.NaN;
				continue;
			}
			const end = range.offset + range.length;
			if (range.offset % BLOCK !== 0) fail("range offsets are 4096-aligned");
			if (range.length % BLOCK !== 0 && end !== m.imageBytes)
				fail("range lengths are 4096-aligned unless the range ends the image");
			if (!(range.offset >= bucketStart && end <= bucketEnd)) fail(`each range lies inside its ${what} bucket`);
			if (range.offset < end0) fail(`a ${what}'s ranges are sorted and do not overlap`);
			end0 = Math.max(end0, end);
			rawSum += range.length;
		}
		if (o.rawBytes !== rawSum) fail(`${what}.rawBytes is the sum of its range lengths`);
		if (!isCount(o.rawBytes)) fail(`${what}.rawBytes is a whole number`);
		if (!isDigest(o.rawSha256)) fail(`${what}.rawSha256 is a SHA-256 digest`);
		return rawSum;
	};
	/** Rules of one stored object (a v3 chunk or a v4 layer); returns its ranges' total, or NaN. */
	const checkObject = (o: Json, what: string, bucketStart: number, bucketEnd: number): number => {
		const rawSum = checkRanges(o, what, bucketStart, bucketEnd);
		if (!isDigest(o.dataSha256)) fail(`${what}.dataSha256 is a SHA-256 digest`);
		else if (o.dataKey !== dataObjectKey(o.dataSha256)) fail(`${what}.dataKey is the data key of its dataSha256`);
		if (typeof o.dataKey === "string") dataKeys.push(o.dataKey);
		if (!isCount(o.dataBytes)) {
			fail(`${what}.dataBytes is a whole number`);
		} else {
			storedTotal += o.dataBytes;
			if (o.encoding === "none") {
				if (o.dataBytes !== o.rawBytes) fail(`an uncompressed ${what} stores exactly rawBytes`);
			} else if (o.encoding === "zstd") {
				if (!isCount(o.rawBytes) || o.dataBytes < 1 || o.dataBytes > zstdBound(o.rawBytes))
					fail(`a zstd ${what} stores at most the zstd bound of rawBytes`);
			} else {
				fail(`${what}.encoding is zstd or none`);
			}
		}
		return rawSum;
	};
	for (const entry of entries) {
		if (!isObject(entry)) {
			fail("each bucket is an object");
			continue;
		}
		if (!isCount(entry.bucket) || entry.bucket <= previousBucket) fail("buckets strictly increase from 0");
		else previousBucket = entry.bucket;
		const bucketStart = isCount(entry.bucket) && chunkSizeOk ? entry.bucket * chunkSize : Number.NaN;
		const bucketEnd = imageBytesOk ? Math.min(bucketStart + chunkSize, m.imageBytes) : Number.NaN;
		if (!(bucketStart < bucketEnd)) fail("each bucket lies inside the image");
		if (Array.isArray(entry.ranges)) {
			for (const range of entry.ranges) {
				rangeCount += 1;
				if (isObject(range) && isCount(range.offset) && isCount(range.length)) {
					if (range.offset < previousEnd) fail("ranges are sorted and do not overlap");
					previousEnd = Math.max(previousEnd, range.offset + range.length);
				}
			}
		}
		if (v3) {
			checkObject(entry, "chunk", bucketStart, bucketEnd);
		} else {
			const bucketRaw = checkRanges(entry, "bucket", bucketStart, bucketEnd);
			if (!isCount(entry.rawBytes) || entry.rawBytes > chunkSize) fail("bucket.rawBytes is at most the chunk size");
			if (!Array.isArray(entry.layers) || entry.layers.length < 1 || entry.layers.length > 8) {
				fail("a bucket has 1 to 8 layers");
			} else {
				let layerTotal = 0;
				let layerGeneration = 1;
				const held: [number, number][] = [];
				for (const layer of entry.layers) {
					if (!isObject(layer)) {
						fail("each layer is an object");
						continue;
					}
					layerTotal += checkObject(layer, "layer", bucketStart, bucketEnd);
					if (
						!isCount(layer.generation) ||
						layer.generation < layerGeneration ||
						layer.generation > m.generation
					) {
						fail("layers come from generations in order, none after the manifest's");
					} else {
						layerGeneration = layer.generation;
					}
					if (Array.isArray(layer.ranges)) {
						for (const r of layer.ranges) {
							if (isObject(r) && isCount(r.offset) && isCount(r.length))
								held.push([r.offset, r.offset + r.length]);
						}
					}
				}
				if (!(layerTotal <= 2 * chunkSize)) fail("a bucket's layers hold at most twice the chunk size");
				if (Number.isFinite(bucketRaw) && Array.isArray(entry.ranges)) {
					held.sort((x, y) => x[0] - y[0]);
					const merged: [number, number][] = [];
					for (const [a, b] of held) {
						const last = merged[merged.length - 1];
						if (last && a <= last[1]) last[1] = Math.max(last[1], b);
						else merged.push([a, b]);
					}
					for (const r of entry.ranges) {
						if (!merged.some(([a, b]) => a <= r.offset && r.offset + r.length <= b))
							fail("every block of a bucket is held by a layer");
					}
				}
			}
		}
		if (isCount(entry.rawBytes)) rawTotal += entry.rawBytes;
	}
	if (diff.rangeCount !== rangeCount) fail("diff.rangeCount counts every range");
	if (diff.diffDataBytes !== rawTotal) fail("diff.diffDataBytes is the sum of bucket rawBytes");
	if (diff.storedBytes !== storedTotal) fail("diff.storedBytes is the sum of stored object sizes");
	if (
		!v3 &&
		problems.length === diffProblemsBefore &&
		imageBytesOk &&
		isObject(m.base) &&
		isCount(m.base.imageBytes)
	) {
		if (diff.contentSha256 !== contentDigest(chunkSize, m.imageBytes, m.base.imageBytes, entries))
			fail("diff.contentSha256 is the digest of its buckets");
	}

	if (m.history !== undefined) {
		if (!Array.isArray(m.history)) {
			fail("history is a list");
		} else {
			let previousGeneration = 0;
			for (const record of m.history) {
				if (!isObject(record)) {
					fail("each history record is an object");
					continue;
				}
				if (!isCount(record.generation) || record.generation <= previousGeneration)
					fail("history generations strictly increase from 1");
				else previousGeneration = record.generation;
				if (isCount(record.generation) && isCount(m.generation) && record.generation >= m.generation)
					fail("history only holds generations older than the manifest");
				if (!isStoredId(record.snapshotId)) fail("history snapshotId is a valid snapshot id");
				else if (record.manifestKey !== manifestObjectKey(record.snapshotId))
					fail("history manifestKey is the manifest key of its snapshotId");
				if (!isDigest(record.manifestSha256)) fail("history manifestSha256 is a SHA-256 digest");
				if (!isStoredId(record.baseId)) fail("history baseId is a valid base id");
				if (!isCount(record.dataBytes) || !isCount(record.diffDataBytes)) fail("history sizes are whole numbers");
				if (!isTime(record.createdAt)) fail("history createdAt is a time");
			}
		}
	}
	if (m.rolledBackFromGeneration !== undefined) {
		const g = m.rolledBackFromGeneration;
		if (!isCount(g) || g < 1 || !isCount(m.generation) || g >= m.generation)
			fail("rolledBackFromGeneration is an older generation");
	}
	if (m.forkedFrom !== undefined) {
		const f = m.forkedFrom;
		if (
			!isObject(f) ||
			!isStoredId(f.chain) ||
			!isCount(f.generation) ||
			f.generation < 1 ||
			!isStoredId(f.snapshotId)
		)
			fail("forkedFrom names a chain, generation and snapshot");
		const historyEmpty = m.history === undefined || (Array.isArray(m.history) && m.history.length === 0);
		if (m.generation !== 1 || !historyEmpty || m.rolledBackFromGeneration !== undefined)
			fail("only generation 1 of a forked chain, with no history and no rollback, records forkedFrom");
	}
	if (m.attestation !== undefined && (m.forkedFrom !== undefined || m.rolledBackFromGeneration !== undefined))
		fail("a rollback or fork generation carries no attestation");
	const expectedBlobs = new Set([...(isObject(base) ? [base.compactKey] : []), ...dataKeys]);
	if (
		!Array.isArray(m.blobs) ||
		m.blobs.length !== expectedBlobs.size ||
		!m.blobs.every((key: unknown) => typeof key === "string" && expectedBlobs.has(key))
	)
		fail("blobs lists exactly the base object and the stored objects");
	return [...new Set(problems)];
}

const HOSTILE_VALUES: readonly unknown[] = [
	null,
	true,
	false,
	[],
	{},
	"",
	".",
	"..",
	"../precious/other",
	"/etc/passwd",
	"..\\precious\\other",
	"data/sha256/../../heads/c1.json",
	"heads/c1.json",
	"bases/../manifests/x.json",
	"%2e%2e/precious/other",
	"a".repeat(70_000),
	"\u0000",
	"0".repeat(64),
	"F".repeat(64),
	"g".repeat(64),
	"0".repeat(63),
	` ${"0".repeat(64)}`,
	"__proto__",
	"C:\\Windows\\x",
	"\\\\server\\share\\x",
	"4096",
	-1,
	0,
	1,
	0.5,
	-0.5,
	4095,
	4096,
	4097,
	8388607,
	8392704,
	2 ** 31,
	2 ** 32,
	2 ** 40,
	2 ** 53,
	2 ** 53 + 2,
	2 ** 63,
	1e300,
	-1e300,
];

function allPaths(
	value: Json,
	prefix: (string | number)[] = [],
	out: (string | number)[][] = [],
): (string | number)[][] {
	if (Array.isArray(value)) {
		value.forEach((item, i) => {
			out.push([...prefix, i]);
			allPaths(item, [...prefix, i], out);
		});
	} else if (isObject(value)) {
		for (const key of Object.keys(value)) {
			out.push([...prefix, key]);
			allPaths(value[key], [...prefix, key], out);
		}
	}
	return out;
}
function parentOf(root: Json, path: (string | number)[]): Json {
	let node = root;
	for (const key of path.slice(0, -1)) node = node?.[key];
	return node;
}

/** Applies one random hostile change to `m` and returns a plain description of it. */
function mutateManifest(rng: Rng, m: Json): string {
	const chunks: Json[] = Array.isArray(m?.diff?.chunks)
		? m.diff.chunks
		: Array.isArray(m?.diff?.buckets)
			? m.diff.buckets
			: [];
	const picked = chunks.length > 0 ? pick(rng, chunks) : undefined;
	const chunk = isObject(picked) && Array.isArray(picked.ranges) && isObject(picked.ranges[0]) ? picked : undefined;
	const layers: Json[] | undefined =
		Array.isArray(chunk?.layers) && chunk.layers.length > 0 ? chunk.layers : undefined;
	const object = layers ? pick(rng, layers) : chunk;
	const kind = int(rng, 13);
	if (kind === 12 && layers) {
		const op = pick(rng, ["drop", "nine", "shift", "grow", "reorder", "empty", "generation"]);
		const layer = pick(rng, layers);
		if (op === "drop") layers.splice(layers.indexOf(layer), 1);
		if (op === "nine") while (layers.length < 9) layers.push(JSON.parse(JSON.stringify(layer)));
		if (op === "shift" && isObject(layer) && Array.isArray(layer.ranges) && isObject(layer.ranges[0]))
			layer.ranges[0].offset += pick(rng, [BLOCK, -BLOCK, m.diff.chunkSizeBytes]);
		if (op === "grow" && isObject(layer) && Array.isArray(layer.ranges) && isObject(layer.ranges[0])) {
			layer.ranges[0].length += BLOCK;
			if (rng() < 0.5) layer.rawBytes += BLOCK;
		}
		if (op === "reorder") layers.reverse();
		if (op === "empty" && chunk) chunk.layers = [];
		if (op === "generation" && isObject(layer))
			layer.generation = pick(rng, [
				0,
				-1,
				1.5,
				"1",
				null,
				m.generation + 1,
				layer.generation - 1,
				layer.generation + 1,
			]);
		return `layers ${op}`;
	}
	if (kind <= 3) {
		const paths = allPaths(m);
		const path = pick(rng, paths);
		const parent = parentOf(m, path);
		const current = parent?.[path[path.length - 1]!];
		const value =
			typeof current === "number" && rng() < 0.5
				? pick(rng, [
						current + 1,
						current - 1,
						current + BLOCK,
						current - BLOCK,
						current * 2,
						current + 0.5,
						String(current),
					])
				: pick(rng, HOSTILE_VALUES);
		if (parent !== undefined && parent !== null) parent[path[path.length - 1]!] = value;
		return `set ${JSON.stringify(path)} to ${JSON.stringify(value)?.slice(0, 40)}`;
	}
	if (kind === 4) {
		const path = pick(rng, allPaths(m));
		const parent = parentOf(m, path);
		if (Array.isArray(parent)) parent.splice(Number(path[path.length - 1]), 1);
		else if (parent !== undefined && parent !== null) delete parent[path[path.length - 1]!];
		return `delete ${JSON.stringify(path)}`;
	}
	if (kind === 5 && chunk) {
		const op = pick(rng, ["reverse", "duplicate", "drop", "bucket", "shift", "grow", "overlap", "rawBytes"]);
		switch (op) {
			case "reverse":
				chunks.reverse();
				break;
			case "duplicate":
				chunks.push(JSON.parse(JSON.stringify(chunk)));
				break;
			case "drop":
				chunks.splice(chunks.indexOf(chunk), 1);
				break;
			case "bucket":
				chunk.bucket = pick(rng, [chunk.bucket + 1, chunk.bucket - 1, 0, 1000, 2 ** 40, -1, 0.5]);
				break;
			case "shift":
				chunk.ranges[0].offset += pick(rng, [1, -1, BLOCK, -BLOCK, m.diff.chunkSizeBytes, 8 * 1024 * 1024]);
				break;
			case "grow": {
				const delta = pick(rng, [1, BLOCK, m.diff.chunkSizeBytes, 8 * 1024 * 1024]);
				chunk.ranges[0].length += delta;
				if (rng() < 0.5) chunk.rawBytes += delta;
				break;
			}
			case "overlap":
				chunk.ranges.push({ ...chunk.ranges[chunk.ranges.length - 1] });
				break;
			default:
				chunk.rawBytes = pick(rng, [0, -1, 2 ** 53 + 2, chunk.rawBytes + 1, m.diff.chunkSizeBytes * 2]);
		}
		return `chunk ${op}`;
	}
	if (kind === 6 && isObject(m.diff)) {
		const field = pick(rng, ["rangeCount", "diffDataBytes", "storedBytes"]);
		m.diff[field] += pick(rng, [1, -1, BLOCK, 2 ** 30]);
		return `change diff.${field}`;
	}
	if (kind === 7 && isObject(object)) {
		const field = pick(rng, ["dataBytes", "encoding"]);
		if (field === "dataBytes")
			object.dataBytes = pick(rng, [object.dataBytes + 1, zstdBound(object.rawBytes) + 1, 0]);
		else object.encoding = object.encoding === "zstd" ? "none" : "zstd";
		return `change stored object ${field}`;
	}
	if (kind === 8) {
		const op = pick(rng, ["snapshotId", "generation", "chain", "baseId"]);
		if (op === "snapshotId") m.snapshotId = `snap-${hex(rng, 32)}`;
		if (op === "generation") m.generation += 1;
		if (op === "chain") m.chain = "c2";
		if (op === "baseId" && isObject(m.base)) {
			m.base.baseId = computeBaseId("xfs-raw", hex(rng));
			m.baseId = m.base.baseId;
		}
		return `identity ${op}`;
	}
	if (kind === 9) {
		const op = pick(rng, ["chunk-key", "compact-key", "history-key", "blobs"]);
		if (op === "chunk-key" && isObject(object))
			object.dataKey = pick(rng, [dataObjectKey(hex(rng)), "heads/c1.json", "manifests/x.json"]);
		if (op === "compact-key" && isObject(m.base))
			m.base.compactKey = pick(rng, [dataObjectKey(hex(rng)), "heads/c1.json"]);
		if (op === "history-key" && Array.isArray(m.history) && m.history.length > 0) {
			const record = pick(rng, m.history);
			if (isObject(record)) record.manifestKey = pick(rng, ["manifests/other.json", "heads/c1.json"]);
		}
		if (op === "blobs" && Array.isArray(m.blobs)) m.blobs.push(pick(rng, ["heads/c1.json", dataObjectKey(hex(rng))]));
		return `object family ${op}`;
	}
	if (kind === 10 && Array.isArray(m.history) && m.history.length > 0) {
		const op = pick(rng, ["reverse", "same-as-head", "string"]);
		if (op === "reverse") m.history.reverse();
		const last = m.history[m.history.length - 1];
		if (op === "same-as-head" && isObject(last)) last.generation = m.generation;
		if (op === "string") m.history = "0".repeat(64);
		return `history ${op}`;
	}
	if (kind === 11) {
		const op = pick(rng, ["rolledBack", "forkedFrom"]);
		if (rng() < 0.3) m.attestation = { checkpointOf: "c9@9" };
		if (op === "rolledBack") m.rolledBackFromGeneration = pick(rng, [m.generation, m.generation + 1, 0, "1"]);
		else
			m.forkedFrom = pick(rng, [
				{ chain: "../c", generation: 1, snapshotId: "snap-1" },
				{ chain: "c0" },
				"c0",
				{ chain: "c0", generation: 2, snapshotId: `snap-${hex(rng, 32)}` },
			]);
		return `lineage ${op}`;
	}
	return "unchanged";
}

/** The first words of an error message with long ids and digests shortened, so equal failures group together. */
function shortMessage(error: Error): string {
	return error.message
		.replace(/[0-9a-f]{16,}/gu, "<hex>")
		.replace(/a{40,}/gu, "<long>")
		.slice(0, 90);
}

function describeError(error: unknown): string {
	if (error instanceof SnapshotError) return `SnapshotError ${error.code}: ${error.message.slice(0, 160)}`;
	if (error instanceof Error) return `${error.name}: ${error.message.slice(0, 160)}`;
	return String(error);
}

async function openLocalStore(root: string): Promise<SnapshotObjectStore> {
	mkdirSync(root, { recursive: true });
	return openSnapshotObjectStore({ url: pathToFileURL(root).toString() });
}

function writeStoredManifest(storeRoot: string, snapshotId: string, text: string): string {
	mkdirSync(join(storeRoot, "manifests"), { recursive: true });
	writeFileSync(join(storeRoot, "manifests", `${snapshotId}.json`), text);
	return sha256(text);
}

function summarize(failures: readonly { readonly run: number; readonly detail: string }[]): string {
	const byDetail = new Map<string, number[]>();
	for (const f of failures) byDetail.set(f.detail, [...(byDetail.get(f.detail) ?? []), f.run]);
	return [...byDetail.entries()]
		.sort((a, b) => b[1].length - a[1].length)
		.map(([detail, runs]) => `  ${runs.length}× ${detail} (runs ${runs.slice(0, 5).join(", ")})`)
		.join("\n");
}

describe("stored snapshot manifests from storage", () => {
	test("every valid manifest loads unchanged", async () => {
		const storeRoot = join(makeTempDir("snap-records-"), "store");
		const store = await openLocalStore(storeRoot);
		try {
			for (let run = 0; run < Math.max(50, RUNS / 4); run += 1) {
				const manifest = validManifest(seededRng(SEED + run));
				assert.deepEqual(
					manifestProblems(manifest, manifest.snapshotId),
					[],
					`generator produced an invalid manifest (run ${run})`,
				);
				const text = JSON.stringify(manifest);
				const digest = writeStoredManifest(storeRoot, manifest.snapshotId, text);
				const loaded = await loadImageManifest(store, manifest.snapshotId, digest);
				assert.deepEqual(loaded, readAsCurrent(manifest), `seed ${SEED} run ${run}`);
			}
		} finally {
			await store.close();
		}
	});

	test("a changed manifest either still follows every rule or fails as one corrupt error naming the snapshot", async () => {
		const storeRoot = join(makeTempDir("snap-records-"), "store");
		const store = await openLocalStore(storeRoot);
		const failures: { run: number; detail: string }[] = [];
		try {
			for (let run = 0; run < RUNS; run += 1) {
				const rng = seededRng(SEED * 31 + run);
				const manifest = validManifest(rng);
				const requestedId: string = manifest.snapshotId;
				const changes = Array.from({ length: 1 + int(rng, 3) }, () => mutateManifest(rng, manifest));
				const text = JSON.stringify(manifest);
				const stored = JSON.parse(text);
				const digest = writeStoredManifest(storeRoot, requestedId, text);
				const problems = manifestProblems(stored, requestedId);
				try {
					await loadImageManifest(store, requestedId, digest);
					if (problems.length > 0) {
						for (const problem of problems) failures.push({ run, detail: `loaded although "${problem}" fails` });
					}
				} catch (error) {
					if (!(error instanceof SnapshotError) || error.code !== "corrupt") {
						failures.push({
							run,
							detail: `threw ${describeError(error).split(":")[0]} instead of corrupt (${changes.join("; ")})`,
						});
					} else if (!error.message.includes(requestedId)) {
						failures.push({ run, detail: `corrupt error does not name the snapshot: "${shortMessage(error)}"` });
					} else if (problems.length === 0) {
						failures.push({ run, detail: `refused a valid manifest: ${error.message.slice(0, 120)}` });
					}
				}
			}
		} finally {
			await store.close();
		}
		assert.equal(failures.length, 0, `seed ${SEED}, ${RUNS} runs:\n${summarize(failures)}`);
	});

	test("a requested snapshot id that is not a stored id fails as corrupt without reading a file", async () => {
		const storeRoot = join(makeTempDir("snap-records-"), "store");
		const store = await openLocalStore(storeRoot);
		try {
			for (const id of ["", ".", "..", "../x", "a/b", "a".repeat(70_000), "\u0000", "snap-1/../../heads/c1"]) {
				await assert.rejects(
					() => loadImageManifest(store, id, "0".repeat(64)),
					(error: unknown) => error instanceof SnapshotError && error.code === "corrupt",
					`snapshot id ${JSON.stringify(id.slice(0, 20))}`,
				);
			}
		} finally {
			await store.close();
		}
	});
});

interface ChainFixture {
	readonly root: string;
	readonly storeRoot: string;
	readonly options: {
		readonly cwd: string;
		readonly chain: string;
		readonly agentDir: string;
		readonly env: NodeJS.ProcessEnv;
		readonly snapshots: {
			readonly on: true;
			readonly storage: string;
			readonly imageDir: string;
			readonly baseCacheDir: string;
		};
	};
}

function chainFixture(): ChainFixture {
	const root = makeTempDir("snap-heads-");
	const storeRoot = join(root, "store");
	mkdirSync(join(storeRoot, "heads"), { recursive: true });
	mkdirSync(join(root, "agent"), { recursive: true });
	mkdirSync(join(root, "mnt"), { recursive: true });
	return {
		root,
		storeRoot,
		options: {
			cwd: join(root, "mnt"),
			chain: "c1",
			agentDir: join(root, "agent"),
			env: {},
			snapshots: {
				on: true,
				storage: pathToFileURL(storeRoot).toString(),
				imageDir: join(root, "images"),
				baseCacheDir: join(root, "bases"),
			},
		},
	};
}

function headProblems(head: Json): string[] {
	if (!isObject(head)) return ["the head is a JSON object"];
	const problems: string[] = [];
	if (head.version !== 1) problems.push("head version is 1");
	if (!isCount(head.generation) || head.generation < 1)
		problems.push("head generation is a whole number of 1 or more");
	if (typeof head.writerId !== "string" || head.writerId.length === 0 || head.writerId.length > 256)
		problems.push("head writerId is a short string");
	if (!isStoredId(head.snapshotId)) problems.push("head snapshotId is a valid snapshot id");
	else if (head.manifestKey !== manifestObjectKey(head.snapshotId))
		problems.push("head manifestKey is the manifest key of its snapshotId");
	if (!isDigest(head.manifestSha256)) problems.push("head manifestSha256 is a SHA-256 digest");
	if (
		typeof head.baseFingerprint !== "string" ||
		head.baseFingerprint.length === 0 ||
		head.baseFingerprint.length > 256
	)
		problems.push("head baseFingerprint is a short string");
	if (!isTime(head.updatedAt)) problems.push("head updatedAt is a time");
	return problems;
}

describe("stored chain heads from storage", () => {
	test("a changed head either lists a matching chain or fails as one corrupt error naming the chain", async () => {
		const failures: { run: number; detail: string }[] = [];
		const runs = Math.max(60, Math.floor(RUNS / 3));
		for (let run = 0; run < runs; run += 1) {
			const rng = seededRng(SEED * 7 + run);
			const fixture = chainFixture();
			const manifest = validManifest(rng);
			const manifestText = JSON.stringify(manifest);
			const manifestSha256 = writeStoredManifest(fixture.storeRoot, manifest.snapshotId, manifestText);
			const head: Json = {
				version: 1,
				generation: manifest.generation,
				writerId: "host-1-abcd",
				snapshotId: manifest.snapshotId,
				manifestKey: manifestObjectKey(manifest.snapshotId),
				manifestSha256,
				baseFingerprint: manifest.base.rawSha256,
				updatedAt: manifest.createdAt,
			};
			const changes: string[] = [];
			for (let i = 0; i < 1 + int(rng, 2); i += 1) {
				const field = pick(rng, Object.keys(head));
				const value = pick(rng, [
					...HOSTILE_VALUES,
					head.generation + 1,
					head.generation - 1,
					`snap-${hex(rng, 32)}`,
					hex(rng),
					manifestObjectKey("other"),
					undefined,
				]);
				if (value === undefined) delete head[field];
				else head[field] = value;
				changes.push(`${field}=${JSON.stringify(value)?.slice(0, 30)}`);
			}
			const headText = JSON.stringify(head);
			writeFileSync(join(fixture.storeRoot, "heads", "c1.json"), headText);
			const stored = JSON.parse(headText);
			const problems = headProblems(stored);
			try {
				const listed = await listSnapshotGenerations(fixture.options);
				for (const problem of problems) failures.push({ run, detail: `listed although "${problem}" fails` });
				if (problems.length === 0) {
					const manifestMatches =
						stored.snapshotId === manifest.snapshotId && stored.manifestSha256 === manifestSha256;
					if (manifestMatches && stored.generation !== manifest.generation)
						failures.push({
							run,
							detail: "listed a head whose generation differs from its manifest's generation",
						});
					if (listed.head?.generation !== stored.generation)
						failures.push({ run, detail: "listed head generation differs from the stored head" });
				}
			} catch (error) {
				if (!(error instanceof SnapshotError)) {
					failures.push({ run, detail: `threw ${describeError(error).split(":")[0]} (${changes.join(", ")})` });
				} else if (error.code !== "corrupt") {
					failures.push({ run, detail: `failed as ${error.code} instead of corrupt (${changes.join(", ")})` });
				} else if (
					!error.message.includes("c1") &&
					!error.message.includes(String(stored.snapshotId).slice(0, 128))
				) {
					failures.push({
						run,
						detail: `corrupt error names neither the chain nor the snapshot: "${shortMessage(error)}"`,
					});
				}
			}
		}
		assert.equal(failures.length, 0, `seed ${SEED}, ${runs} runs:\n${summarize(failures)}`);
	});

	test("a head and the manifest it names must agree on chain and generation", async () => {
		const accepted: string[] = [];
		for (const change of ["head generation", "manifest generation", "manifest chain"]) {
			const fixture = chainFixture();
			const manifest = validManifest(seededRng(SEED + 99));
			const headGeneration = manifest.generation;
			if (change === "manifest generation") manifest.generation += 1;
			if (change === "manifest chain") manifest.chain = "c2";
			const manifestSha256 = writeStoredManifest(fixture.storeRoot, manifest.snapshotId, JSON.stringify(manifest));
			const head = {
				version: 1,
				generation: change === "head generation" ? headGeneration + 1 : headGeneration,
				writerId: "host-1-abcd",
				snapshotId: manifest.snapshotId,
				manifestKey: manifestObjectKey(manifest.snapshotId),
				manifestSha256,
				baseFingerprint: manifest.base.rawSha256,
				updatedAt: manifest.createdAt,
			};
			writeFileSync(join(fixture.storeRoot, "heads", "c1.json"), JSON.stringify(head));
			try {
				await listSnapshotGenerations(fixture.options);
				accepted.push(change);
			} catch (error) {
				assert.ok(error instanceof SnapshotError && error.code === "corrupt", `${change}: ${describeError(error)}`);
			}
		}
		assert.deepEqual(accepted, [], "listed a chain whose head and manifest disagree");
	});
});

function listTree(root: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			out.push(relative(root, path));
			const st = lstatSync(path);
			if (st.isDirectory() && !st.isSymbolicLink()) walk(path);
		}
	};
	walk(root);
	return out.sort();
}

describe("local worktree markers", () => {
	test("a mounts index entry never moves a worktree's state outside its own slot", async () => {
		const failures: string[] = [];
		const root = makeTempDir("snap-markers-");
		const imageDir = join(root, "images");
		const mountPoint = join(root, "mnt-a");
		const otherMount = join(root, "mnt-b");
		const expected = join(resolve(imageDir), worktreeIdForMountPoint(await canonicalWorktreePath(mountPoint)));
		const entries: unknown[] = [
			...HOSTILE_VALUES.filter((v) => typeof v !== "number" || Number.isFinite(v)),
			worktreeIdForMountPoint(otherMount),
			"wt-000000000000000000000000",
			`wt-${"a".repeat(24)}/../..`,
			"wt-ABCDEF000000000000000000",
		];
		for (const entry of entries) {
			mkdirSync(imageDir, { recursive: true });
			writeFileSync(
				join(imageDir, "mounts.json"),
				JSON.stringify({ version: 1, byMountPoint: { [resolve(mountPoint)]: entry } }),
			);
			try {
				const { stateDir } = await resolveWorktreeStateDir(imageDir, mountPoint);
				if (stateDir !== expected)
					failures.push(`entry ${JSON.stringify(entry)?.slice(0, 40)} selected ${relative(root, stateDir)}`);
			} catch (error) {
				failures.push(`entry ${JSON.stringify(entry)?.slice(0, 40)} threw ${describeError(error)}`);
			}
		}
		assert.deepEqual(failures, []);
	});

	test("a stored image path is accepted only inside the image folder and never as a link", async () => {
		const root = makeTempDir("snap-paths-");
		const imageDir = join(root, "images");
		const outside = join(root, "precious");
		mkdirSync(join(imageDir, "wt-aaaaaaaaaaaaaaaaaaaaaaaa"), { recursive: true });
		mkdirSync(outside, { recursive: true });
		writeFileSync(join(outside, "other.img"), "user data");
		symlinkSync(join(outside, "other.img"), join(imageDir, "wt-aaaaaaaaaaaaaaaaaaaaaaaa", "linked.img"));
		symlinkSync(outside, join(imageDir, "linked-dir"));
		const before = listTree(root);
		const candidates = [
			join(imageDir, "wt-aaaaaaaaaaaaaaaaaaaaaaaa", "worktree.img"),
			join(imageDir, "wt-aaaaaaaaaaaaaaaaaaaaaaaa", "linked.img"),
			join(imageDir, "linked-dir", "other.img"),
			join(imageDir, "..", "precious", "other.img"),
			join(outside, "other.img"),
			imageDir,
			`${imageDir}-sibling/worktree.img`,
			"worktree.img",
			"../precious/other.img",
		];
		const accepted: string[] = [];
		for (const candidate of candidates) {
			try {
				accepted.push(relative(root, await assertConfinedImagePath(imageDir, candidate)));
			} catch (error) {
				assert.ok(error instanceof SnapshotError && error.code === "corrupt", describeError(error));
			}
		}
		assert.deepEqual(accepted, [join("images", "wt-aaaaaaaaaaaaaaaaaaaaaaaa", "worktree.img")]);
		assert.deepEqual(listTree(root), before, "checking a path changed files");
	});
});
