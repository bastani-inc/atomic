import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { afterEach, describe, test } from "vitest";
import {
	dataObjectKey,
	openSnapshotObjectStore,
	type SnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	type BlockdiffManifestBucket,
	type BlockdiffManifestChunk,
	bucketFromV3Chunk,
	isSnapshotError,
	materializeFullBucketLayer,
	planBucketLayers,
	readBdiffHeader,
	reassembleBdiffFromBuckets,
	runBounded,
	type SnapshotCompressionMode,
} from "../../packages/coding-agent/src/core/snapshots/index.js";

const tempDirs: string[] = [];
const stores: SnapshotObjectStore[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "atomic-bdiff-chunks-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (stores.length > 0) {
		await stores.pop()!.close();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

const KIB4 = 4096;
const CHUNK = 2 * KIB4;

interface RangeData {
	readonly offset: number;
	readonly data: Buffer;
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function filled(length: number, seed: number): Buffer {
	const buf = Buffer.alloc(length);
	for (let i = 0; i < length; i += 1) buf[i] = (seed + i * 7 + Math.floor(i / 13)) & 0xff;
	return buf;
}

function bdiffBytes(options: {
	readonly targetSize: number;
	readonly baseSize: number;
	readonly ranges: readonly RangeData[];
	readonly rangeCountOverride?: bigint;
	readonly targetSizeOverride?: bigint;
	readonly baseSizeOverride?: bigint;
}): Buffer {
	const headerLen = 32 + options.ranges.length * 16;
	const padded = Math.ceil(headerLen / KIB4) * KIB4;
	const header = Buffer.alloc(padded, 0);
	header.write("BDIFFv1\0", 0, "ascii");
	header.writeBigUInt64LE(options.targetSizeOverride ?? BigInt(options.targetSize), 8);
	header.writeBigUInt64LE(options.baseSizeOverride ?? BigInt(options.baseSize), 16);
	header.writeBigUInt64LE(options.rangeCountOverride ?? BigInt(options.ranges.length), 24);
	options.ranges.forEach((range, i) => {
		header.writeBigUInt64LE(BigInt(range.offset), 32 + i * 16);
		header.writeBigUInt64LE(BigInt(range.data.byteLength), 32 + i * 16 + 8);
	});
	return Buffer.concat([header, ...options.ranges.map((range) => range.data)]);
}

function writeBdiff(dir: string, name: string, bytes: Buffer): string {
	const path = join(dir, name);
	writeFileSync(path, bytes);
	return path;
}

function corruptWith(pattern: RegExp): (error: unknown) => boolean {
	return (error) =>
		isSnapshotError(error) && error.code === "corrupt" && error.retryable === false && pattern.test(error.message);
}

/** A bucket stored as one layer, read back as the single chunk it is. */
function chunkOf(bucket: BlockdiffManifestBucket): BlockdiffManifestChunk {
	assert.equal(bucket.layers.length, 1, `bucket ${bucket.bucket} has one layer`);
	const [layer] = bucket.layers;
	return {
		bucket: bucket.bucket,
		ranges: bucket.ranges,
		dataKey: layer!.dataKey,
		dataSha256: layer!.dataSha256,
		dataBytes: layer!.dataBytes,
		encoding: layer!.encoding,
		rawSha256: bucket.rawSha256,
		rawBytes: bucket.rawBytes,
	};
}

/** Plans a first save of `path` (or one over `previousChunks`) and reads each planned bucket as one chunk. */
async function splitIntoChunks(
	path: string,
	options: {
		readonly tempDir: string;
		readonly chunkSizeBytes: number;
		readonly compression: SnapshotCompressionMode;
		readonly previousChunks?: readonly BlockdiffManifestChunk[];
		readonly concurrency?: number;
	},
) {
	const plan = await planBucketLayers(path, {
		tempDir: options.tempDir,
		chunkSizeBytes: options.chunkSizeBytes,
		compression: options.compression,
		generation: 1,
		...(options.previousChunks ? { headBuckets: options.previousChunks.map((c) => bucketFromV3Chunk(c, 1)) } : {}),
		...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
	});
	return {
		...plan,
		chunks: plan.buckets.map((p) => ({
			chunk: chunkOf(p.bucket),
			filePath: p.newLayers[0]?.filePath,
			reusedFromHead: p.newLayers.length === 0,
		})),
	};
}

/** Stores one whole bucket again from `path`, as a save does for a bucket whose stored object is gone. */
async function rebuildChunk(path: string, chunk: BlockdiffManifestChunk, chunkSizeBytes: number, tempDir: string) {
	return (
		await materializeFullBucketLayer(path, bucketFromV3Chunk(chunk, 1), {
			chunkSizeBytes,
			tempDir,
			compression: chunk.encoding,
			generation: 1,
		})
	).filePath;
}

/** Reassembles chunks stored one per bucket. */
function reassembleChunks(
	store: SnapshotObjectStore,
	options: Omit<Parameters<typeof reassembleBdiffFromBuckets>[1], "buckets" | "onChunkDone"> & {
		readonly chunks: readonly BlockdiffManifestChunk[];
		readonly onChunkDone?: (chunk: BlockdiffManifestChunk, bytesDone: number, bytesTotal: number) => void;
	},
) {
	const { chunks, onChunkDone, ...rest } = options;
	return reassembleBdiffFromBuckets(store, {
		...rest,
		buckets: chunks.map((c) => bucketFromV3Chunk(c, 1)),
		...(onChunkDone ? { onChunkDone: (bucket, done, total) => onChunkDone(chunkOf(bucket), done, total) } : {}),
	});
}

const TARGET = 10 * KIB4 + 100;

const sampleRanges: readonly RangeData[] = [
	{ offset: 0, data: filled(KIB4, 1) },
	{ offset: 3 * KIB4, data: filled(2 * KIB4, 2) },
	{ offset: 10 * KIB4, data: filled(100, 3) },
];

function sampleBdiff(dir: string): string {
	return writeBdiff(dir, "sample.bdiff", bdiffBytes({ targetSize: TARGET, baseSize: TARGET, ranges: sampleRanges }));
}

async function openLocalStore(dir: string): Promise<SnapshotObjectStore> {
	const store = await openSnapshotObjectStore({ url: pathToFileURL(dir).toString(), cacheMaxBytes: 0 });
	stores.push(store);
	return store;
}

async function uploadChunkFile(store: SnapshotObjectStore, chunk: BlockdiffManifestChunk, filePath: string) {
	const bytes = readFileSync(filePath);
	await store.putIfAbsent(chunk.dataKey, bytes, { sha256: chunk.dataSha256, size: bytes.byteLength });
}

async function uploadBytes(store: SnapshotObjectStore, bytes: Buffer): Promise<string> {
	const sha = sha256(bytes);
	await store.putIfAbsent(dataObjectKey(sha), bytes, { sha256: sha, size: bytes.byteLength });
	return sha;
}

describe("bdiff header parsing", () => {
	test("reads sizes, ranges and the 4 KiB aligned data offset", async () => {
		const dir = makeTempDir();
		const header = await readBdiffHeader(sampleBdiff(dir));
		assert.deepEqual(header, {
			targetSize: TARGET,
			baseSize: TARGET,
			ranges: sampleRanges.map((r) => ({ offset: r.offset, length: r.data.byteLength })),
			dataStartOffset: KIB4,
			totalDiffBytes: KIB4 + 2 * KIB4 + 100,
		});

		const empty = writeBdiff(dir, "empty.bdiff", bdiffBytes({ targetSize: 10, baseSize: 0, ranges: [] }));
		assert.deepEqual(await readBdiffHeader(empty), {
			targetSize: 10,
			baseSize: 0,
			ranges: [],
			dataStartOffset: KIB4,
			totalDiffBytes: 0,
		});
	});

	test("places data after a range table that spans more than one block", async () => {
		const dir = makeTempDir();
		const ranges = Array.from({ length: 300 }, (_, i) => ({ offset: i * 2 * KIB4, data: filled(KIB4, i) }));
		const path = writeBdiff(dir, "many.bdiff", bdiffBytes({ targetSize: 600 * KIB4, baseSize: 0, ranges }));
		const header = await readBdiffHeader(path);
		assert.equal(header.dataStartOffset, 2 * KIB4);
		assert.equal(header.ranges.length, 300);
		assert.equal(header.totalDiffBytes, 300 * KIB4);
	});

	test("refuses truncated files, wrong magic, oversized integers and wrong lengths", async () => {
		const dir = makeTempDir();
		const valid = bdiffBytes({ targetSize: 10, baseSize: 10, ranges: [{ offset: 0, data: filled(10, 9) }] });

		const shortPath = writeBdiff(dir, "short.bdiff", valid.subarray(0, 31));
		await assert.rejects(readBdiffHeader(shortPath), corruptWith(/^bdiff ".*short\.bdiff" is truncated\.$/u));

		const headerOnly = writeBdiff(
			dir,
			"header-only.bdiff",
			bdiffBytes({ targetSize: 1, baseSize: 0, ranges: [] }).subarray(0, 32),
		);
		await assert.rejects(readBdiffHeader(headerOnly), corruptWith(/^bdiff header exceeds file size\.$/u));

		const badMagic = Buffer.from(valid);
		badMagic.write("BDIFFv2\0", 0, "ascii");
		await assert.rejects(
			readBdiffHeader(writeBdiff(dir, "magic.bdiff", badMagic)),
			corruptWith(/^bdiff ".*magic\.bdiff" has invalid magic\.$/u),
		);

		const huge = 2n ** 60n;
		for (const [name, overrides] of [
			["target", { targetSizeOverride: huge }],
			["base", { baseSizeOverride: huge }],
			["count", { rangeCountOverride: huge }],
		] as const) {
			const bytes = bdiffBytes({ targetSize: 1, baseSize: 1, ranges: [], ...overrides });
			await assert.rejects(
				readBdiffHeader(writeBdiff(dir, `${name}.bdiff`, bytes)),
				corruptWith(/^bdiff header integer exceeds JS safe range\.$/u),
				name,
			);
		}

		const tableTooLong = bdiffBytes({ targetSize: 1, baseSize: 0, ranges: [], rangeCountOverride: 300n });
		await assert.rejects(
			readBdiffHeader(writeBdiff(dir, "table.bdiff", tableTooLong)),
			corruptWith(/^bdiff header exceeds file size\.$/u),
		);

		const extra = Buffer.concat([valid, Buffer.from([1])]);
		await assert.rejects(
			readBdiffHeader(writeBdiff(dir, "extra.bdiff", extra)),
			corruptWith(new RegExp(`^bdiff size mismatch: expected ${KIB4 + 10} bytes, got ${KIB4 + 11}\\.$`, "u")),
		);
	});

	test("refuses range tables that are unaligned, unordered, overlapping, empty or past the image", async () => {
		const dir = makeTempDir();
		const target = 8 * KIB4 + 10;
		const cases: [string, RangeData[], string][] = [
			["unaligned offset", [{ offset: 100, data: filled(KIB4, 1) }], "[100, 4196)"],
			["short block", [{ offset: 0, data: filled(100, 1) }], "[0, 100)"],
			[
				"out of order",
				[
					{ offset: 2 * KIB4, data: filled(KIB4, 1) },
					{ offset: 0, data: filled(KIB4, 2) },
				],
				"[0, 4096)",
			],
			[
				"overlap",
				[
					{ offset: 0, data: filled(2 * KIB4, 1) },
					{ offset: KIB4, data: filled(KIB4, 2) },
				],
				"[4096, 8192)",
			],
			["past the image", [{ offset: 8 * KIB4, data: filled(KIB4, 1) }], "[32768, 36864)"],
			["empty", [{ offset: 0, data: Buffer.alloc(0) }], "[0, 0)"],
		];
		for (const [label, ranges, range] of cases) {
			const path = writeBdiff(
				dir,
				`${label.replace(/ /gu, "-")}.bdiff`,
				bdiffBytes({ targetSize: target, baseSize: 0, ranges }),
			);
			await assert.rejects(
				readBdiffHeader(path),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message === `bdiff "${path}" contains invalid range ${range} for target size ${target}.`,
				label,
			);
		}
		const tail = writeBdiff(
			dir,
			"tail.bdiff",
			bdiffBytes({
				targetSize: target,
				baseSize: 0,
				ranges: [
					{ offset: 0, data: filled(KIB4, 1) },
					{ offset: KIB4, data: filled(KIB4, 2) },
					{ offset: 8 * KIB4, data: filled(10, 3) },
				],
			}),
		);
		assert.deepEqual((await readBdiffHeader(tail)).ranges, [
			{ offset: 0, length: KIB4 },
			{ offset: KIB4, length: KIB4 },
			{ offset: 8 * KIB4, length: 10 },
		]);
	});

	test.skipIf(process.platform !== "linux")("closes the bdiff after every parse, split and rebuild", async () => {
		const dir = makeTempDir();
		const good = sampleBdiff(dir);
		const bad = writeBdiff(dir, "bad.bdiff", Buffer.alloc(KIB4));
		const first = await splitIntoChunks(good, {
			tempDir: join(dir, "chunks"),
			chunkSizeBytes: CHUNK,
			compression: "none",
		});
		const before = readdirSync("/proc/self/fd").length;
		for (let i = 0; i < 40; i += 1) {
			await readBdiffHeader(good);
			await readBdiffHeader(bad).catch(() => undefined);
			await splitIntoChunks(good, {
				tempDir: join(dir, "chunks"),
				chunkSizeBytes: CHUNK,
				compression: "none",
			});
			await rebuildChunk(good, first.chunks[0]!.chunk, CHUNK, join(dir, "chunks"));
		}
		const after = readdirSync("/proc/self/fd").length;
		assert.ok(after - before < 10, `descriptors grew from ${before} to ${after}`);
	});
});

describe("splitting a bdiff into fixed buckets", () => {
	test("cuts ranges at bucket boundaries and stores each bucket compressed", async () => {
		const dir = makeTempDir();
		const tempDir = join(dir, "work", "chunks");
		const split = await splitIntoChunks(sampleBdiff(dir), {
			tempDir,
			chunkSizeBytes: CHUNK,
			compression: "zstd",
		});

		assert.equal(split.targetSize, TARGET);
		assert.equal(split.baseSize, TARGET);
		assert.deepEqual(
			split.chunks.map((m) => ({ bucket: m.chunk.bucket, ranges: m.chunk.ranges, rawBytes: m.chunk.rawBytes })),
			[
				{ bucket: 0, ranges: [{ offset: 0, length: KIB4 }], rawBytes: KIB4 },
				{ bucket: 1, ranges: [{ offset: 3 * KIB4, length: KIB4 }], rawBytes: KIB4 },
				{ bucket: 2, ranges: [{ offset: 4 * KIB4, length: KIB4 }], rawBytes: KIB4 },
				{ bucket: 5, ranges: [{ offset: 10 * KIB4, length: 100 }], rawBytes: 100 },
			],
		);
		assert.equal(split.totalRangeCount, 4);
		assert.equal(split.totalDiffDataBytes, 3 * KIB4 + 100);
		assert.equal(
			split.totalStoredBytes,
			split.chunks.reduce((sum, m) => sum + m.chunk.dataBytes, 0),
		);

		const expectedRaw = [
			sampleRanges[0]!.data,
			sampleRanges[1]!.data.subarray(0, KIB4),
			sampleRanges[1]!.data.subarray(KIB4),
			sampleRanges[2]!.data,
		];
		split.chunks.forEach((m, i) => {
			assert.equal(m.reusedFromHead, false);
			assert.equal(m.chunk.encoding, "zstd");
			const stored = readFileSync(m.filePath!);
			assert.equal(m.chunk.dataBytes, stored.byteLength);
			assert.equal(m.chunk.dataSha256, sha256(stored));
			assert.equal(m.chunk.dataKey, dataObjectKey(m.chunk.dataSha256));
			assert.deepEqual(zstdDecompressSync(stored), expectedRaw[i]);
			assert.equal(m.chunk.rawSha256, sha256(expectedRaw[i]!));
			if (process.platform !== "win32") assert.equal(statSync(m.filePath!).mode & 0o777, 0o600);
		});
	});

	test("stores raw bytes when compression is off", async () => {
		const dir = makeTempDir();
		const split = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, "chunks"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			concurrency: 1,
		});
		for (const m of split.chunks) {
			assert.equal(m.chunk.encoding, "none");
			assert.equal(m.chunk.dataSha256, m.chunk.rawSha256);
			assert.equal(m.chunk.dataBytes, m.chunk.rawBytes);
			assert.equal(sha256(readFileSync(m.filePath!)), m.chunk.rawSha256);
		}
		assert.equal(split.totalStoredBytes, split.totalDiffDataBytes);
	});

	test("refuses a chunk size that is not a positive multiple of 4096", async () => {
		const dir = makeTempDir();
		const path = sampleBdiff(dir);
		for (const chunkSizeBytes of [0, KIB4 - 1, KIB4 + 2048, 3 * 2048]) {
			await assert.rejects(
				splitIntoChunks(path, { tempDir: join(dir, "chunks"), chunkSizeBytes, compression: "zstd" }),
				(error) =>
					isSnapshotError(error) &&
					error.code === "invalid-setting" &&
					error.retryable === false &&
					error.message === `snapshots.chunkSizeBytes (${chunkSizeBytes}) must be a positive multiple of 4096.`,
				String(chunkSizeBytes),
			);
		}
		const smallest = await splitIntoChunks(path, {
			tempDir: join(dir, "chunks"),
			chunkSizeBytes: KIB4,
			compression: "zstd",
		});
		assert.deepEqual(
			smallest.chunks.map((m) => m.chunk.bucket),
			[0, 3, 4, 10],
		);
	});

	test("reuses unchanged buckets from the previous generation and re-encodes changed ones", async () => {
		const dir = makeTempDir();
		const first = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, "first"),
			chunkSizeBytes: CHUNK,
			compression: "zstd",
		});
		const previous = first.chunks.map((m) => m.chunk);

		const same = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, "same"),
			chunkSizeBytes: CHUNK,
			compression: "zstd",
			previousChunks: previous,
		});
		assert.deepEqual(
			same.chunks.map((m) => m.reusedFromHead),
			[true, true, true, true],
		);
		assert.deepEqual(
			same.chunks.map((m) => m.chunk),
			previous,
		);
		assert.ok(same.chunks.every((m) => m.filePath === undefined));
		assert.equal(same.totalStoredBytes, first.totalStoredBytes);

		const edited = [sampleRanges[0]!, sampleRanges[1]!, { offset: sampleRanges[2]!.offset, data: filled(100, 99) }];
		const editedPath = writeBdiff(
			dir,
			"edited.bdiff",
			bdiffBytes({ targetSize: TARGET, baseSize: 0, ranges: edited }),
		);
		const changed = await splitIntoChunks(editedPath, {
			tempDir: join(dir, "changed"),
			chunkSizeBytes: CHUNK,
			compression: "zstd",
			previousChunks: previous,
		});
		assert.deepEqual(
			changed.chunks.map((m) => m.reusedFromHead),
			[true, true, true, false],
		);
		assert.notEqual(changed.chunks[3]!.chunk.dataKey, previous[3]!.dataKey);
		assert.ok(changed.chunks[3]!.filePath);

		// Bytes already stored stay in use when the compression setting changes: they still hold the same content.
		const otherEncoding = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, "other"),
			chunkSizeBytes: CHUNK,
			compression: "none",
			previousChunks: previous,
		});
		assert.ok(otherEncoding.chunks.every((m) => m.reusedFromHead && m.chunk.encoding === "zstd"));

		const sizeDisagrees = previous.map((chunk) => ({ ...chunk, rawBytes: chunk.rawBytes + 1 }));
		const notReused = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, "size"),
			chunkSizeBytes: CHUNK,
			compression: "zstd",
			previousChunks: sizeDisagrees,
		});
		assert.ok(notReused.chunks.every((m) => !m.reusedFromHead));
	});

	test("rebuilds a single bucket's stored bytes from the bdiff", async () => {
		const dir = makeTempDir();
		const path = sampleBdiff(dir);
		for (const compression of ["zstd", "none"] as const) {
			const split = await splitIntoChunks(path, {
				tempDir: join(dir, compression),
				chunkSizeBytes: CHUNK,
				compression,
			});
			for (const m of split.chunks) {
				const rebuilt = await rebuildChunk(path, m.chunk, CHUNK, join(dir, compression));
				assert.notEqual(rebuilt, m.filePath);
				assert.deepEqual(
					readFileSync(rebuilt),
					readFileSync(m.filePath!),
					`${compression} bucket ${m.chunk.bucket}`,
				);
				if (process.platform !== "win32") assert.equal(statSync(rebuilt).mode & 0o777, 0o600);
			}
		}
	});
});

describe("reassembling a bdiff from stored chunks", () => {
	async function splitAndUpload(dir: string, compression: "zstd" | "none") {
		const store = await openLocalStore(join(dir, "store"));
		const split = await splitIntoChunks(sampleBdiff(dir), {
			tempDir: join(dir, `chunks-${compression}`),
			chunkSizeBytes: CHUNK,
			compression,
		});
		for (const m of split.chunks) await uploadChunkFile(store, m.chunk, m.filePath!);
		return { store, split, chunks: split.chunks.map((m) => m.chunk) };
	}

	const splitRanges: readonly RangeData[] = [
		{ offset: 0, data: sampleRanges[0]!.data },
		{ offset: 3 * KIB4, data: sampleRanges[1]!.data.subarray(0, KIB4) },
		{ offset: 4 * KIB4, data: sampleRanges[1]!.data.subarray(KIB4) },
		{ offset: 10 * KIB4, data: sampleRanges[2]!.data },
	];

	test("writes one bdiff with every chunk in place and reports cumulative progress", async () => {
		for (const compression of ["zstd", "none"] as const) {
			const dir = makeTempDir();
			const { store, split, chunks } = await splitAndUpload(dir, compression);
			const out = join(dir, "out.bdiff");
			const progress: [number, number, number][] = [];

			await reassembleChunks(store, {
				targetSize: split.targetSize,
				baseSize: split.baseSize,
				chunkSizeBytes: CHUNK,
				chunks,
				outBdiffPath: out,
				concurrency: 1,
				onChunkDone: (chunk, done, total) => progress.push([chunk.bucket, done, total]),
			});

			assert.deepEqual(
				readFileSync(out),
				bdiffBytes({ targetSize: TARGET, baseSize: TARGET, ranges: splitRanges }),
				compression,
			);
			assert.deepEqual(
				readdirSync(dir).filter((name) => name.startsWith(".chunk-")),
				[],
			);
			let running = 0;
			const expected = chunks.map((chunk) => {
				running += chunk.dataBytes;
				return [chunk.bucket, running, split.totalStoredBytes] as [number, number, number];
			});
			assert.deepEqual(progress, expected);
			if (process.platform !== "win32") assert.equal(statSync(out).mode & 0o777, 0o600);
		}
	});

	test("round-trips hundreds of ranges with several ranges per bucket", async () => {
		const dir = makeTempDir();
		const store = await openLocalStore(join(dir, "store"));
		const ranges = Array.from({ length: 400 }, (_, i) => i)
			.filter((i) => i % 3 !== 2)
			.map((i) => ({ offset: i * KIB4, data: filled(KIB4, i) }));
		const path = writeBdiff(dir, "many.bdiff", bdiffBytes({ targetSize: 400 * KIB4, baseSize: 400 * KIB4, ranges }));
		const split = await splitIntoChunks(path, {
			tempDir: join(dir, "chunks"),
			chunkSizeBytes: CHUNK,
			compression: "zstd",
		});
		assert.equal(split.chunks.length, 200);
		assert.deepEqual([...new Set(split.chunks.map((m) => m.chunk.ranges.length))].sort(), [1, 2]);
		for (const m of split.chunks) {
			await uploadChunkFile(store, m.chunk, m.filePath!);
			const rebuilt = await rebuildChunk(path, m.chunk, CHUNK, join(dir, "chunks"));
			assert.equal(sha256(readFileSync(rebuilt)), m.chunk.dataSha256, `bucket ${m.chunk.bucket}`);
		}

		const out = join(dir, "out.bdiff");
		await reassembleChunks(store, {
			targetSize: split.targetSize,
			baseSize: split.baseSize,
			chunkSizeBytes: CHUNK,
			chunks: split.chunks.map((m) => m.chunk),
			outBdiffPath: out,
		});
		assert.deepEqual(readFileSync(out), readFileSync(path));
		assert.equal((await readBdiffHeader(out)).dataStartOffset, 2 * KIB4);
	});

	test("refuses a chunk whose stored bytes do not match its recorded digest", async () => {
		const dir = makeTempDir();
		const { store, split, chunks } = await splitAndUpload(dir, "zstd");
		const out = join(dir, "digest.bdiff");
		const wrongDigest = chunks.map((chunk, i) => (i === 1 ? { ...chunk, dataSha256: "f".repeat(64) } : chunk));
		await assert.rejects(
			reassembleChunks(store, {
				targetSize: split.targetSize,
				baseSize: split.baseSize,
				chunkSizeBytes: CHUNK,
				chunks: wrongDigest,
				outBdiffPath: out,
			}),
		);
		assert.equal(existsSync(out), false);
	});

	test("writes a header-only bdiff when there are no chunks", async () => {
		const dir = makeTempDir();
		const store = await openLocalStore(join(dir, "store"));
		const out = join(dir, "empty.bdiff");
		await reassembleChunks(store, {
			targetSize: 5 * KIB4,
			baseSize: 5 * KIB4,
			chunkSizeBytes: CHUNK,
			chunks: [],
			outBdiffPath: out,
		});
		assert.deepEqual(readFileSync(out), bdiffBytes({ targetSize: 5 * KIB4, baseSize: 5 * KIB4, ranges: [] }));
	});

	test("accepts ranges that touch the bucket edges and each other", async () => {
		const dir = makeTempDir();
		const store = await openLocalStore(join(dir, "store"));
		const raw = filled(CHUNK, 42);
		const rawSha = await uploadBytes(store, raw);
		const chunk: BlockdiffManifestChunk = {
			bucket: 1,
			ranges: [
				{ offset: CHUNK, length: KIB4 },
				{ offset: CHUNK + KIB4, length: KIB4 },
			],
			dataKey: dataObjectKey(rawSha),
			dataSha256: rawSha,
			dataBytes: raw.byteLength,
			encoding: "none",
			rawSha256: rawSha,
			rawBytes: raw.byteLength,
		};
		const out = join(dir, "edges.bdiff");
		await reassembleChunks(store, {
			targetSize: 4 * CHUNK,
			baseSize: 4 * CHUNK,
			chunkSizeBytes: CHUNK,
			chunks: [chunk],
			outBdiffPath: out,
		});
		const header = await readBdiffHeader(out);
		assert.deepEqual(header.ranges, chunk.ranges);
		assert.deepEqual(readFileSync(out).subarray(header.dataStartOffset), raw);
	});

	test("refuses a stored chunk longer or shorter than the ranges it is recorded for, though its digest matches its bytes", async () => {
		const dir = makeTempDir();
		const store = await openLocalStore(join(dir, "store"));
		for (const [storedBytes, recordedBytes, got] of [
			[2 * KIB4, KIB4, "more"],
			[KIB4, 2 * KIB4, String(KIB4)],
		] as const) {
			const stored = filled(storedBytes, 7);
			const sha = await uploadBytes(store, stored);
			const chunk: BlockdiffManifestChunk = {
				bucket: 1,
				ranges: [{ offset: CHUNK, length: recordedBytes }],
				dataKey: dataObjectKey(sha),
				dataSha256: sha,
				dataBytes: stored.byteLength,
				encoding: "none",
				rawSha256: sha,
				rawBytes: recordedBytes,
			};
			const out = join(dir, "wrong-length.bdiff");
			await assert.rejects(
				reassembleBdiffFromChunks(store, {
					targetSize: 4 * CHUNK,
					baseSize: 4 * CHUNK,
					chunkSizeBytes: CHUNK,
					chunks: [chunk],
					outBdiffPath: out,
				}),
				corruptWith(
					new RegExp(
						`^Chunk "${dataObjectKey(sha)}" byte length mismatch \\(expected ${recordedBytes}, got ${got}\\)\\.$`,
						"u",
					),
				),
				`${storedBytes} stored, ${recordedBytes} recorded`,
			);
			assert.equal(existsSync(out), false);
		}
	});

	test("refuses chunk lists that are out of order or describe impossible ranges", async () => {
		const dir = makeTempDir();
		const { store, chunks } = await splitAndUpload(dir, "zstd");
		const base = { targetSize: 64 * KIB4, baseSize: 64 * KIB4, chunkSizeBytes: CHUNK };
		const out = join(dir, "bad.bdiff");
		const [c0, c1, c2, c5] = chunks as [
			BlockdiffManifestChunk,
			BlockdiffManifestChunk,
			BlockdiffManifestChunk,
			BlockdiffManifestChunk,
		];

		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [c1, c0], outBdiffPath: out }),
			corruptWith(/^Manifest buckets are not strictly ordered \(0 after 1\)\.$/u),
		);
		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [c2, c2], outBdiffPath: out }),
			corruptWith(/^Manifest buckets are not strictly ordered \(2 after 2\)\.$/u),
		);

		const badRanges: [string, BlockdiffManifestChunk][] = [
			["[41060, 41060)", { ...c5, ranges: [{ offset: 10 * KIB4 + 100, length: 0 }] }],
			["[8191, 12287)", { ...c1, ranges: [{ offset: CHUNK - 1, length: KIB4 }] }],
			["[12289, 16385)", { ...c1, ranges: [{ offset: CHUNK + KIB4 + 1, length: KIB4 }] }],
			[
				"[2999, 4096)",
				{
					...c0,
					ranges: [
						{ offset: 0, length: 3000 },
						{ offset: 2999, length: 1097 },
					],
				},
			],
		];
		for (const [range, chunk] of badRanges) {
			await assert.rejects(
				reassembleChunks(store, { ...base, chunks: [chunk], outBdiffPath: out }),
				(error) =>
					isSnapshotError(error) &&
					error.code === "corrupt" &&
					error.message === `Manifest bucket ${chunk.bucket} contains invalid bucket range ${range}.`,
				range,
			);
		}

		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [{ ...c5, rawBytes: 101 }], outBdiffPath: out }),
			corruptWith(/^Manifest bucket 5 rawBytes \(101\) does not match its ranges \(100\)\.$/u),
		);
		assert.equal(existsSync(out), false);
	});

	test("refuses missing, undecodable or mismatching chunks and removes the partial output", async () => {
		const dir = makeTempDir();
		const { store, chunks } = await splitAndUpload(dir, "zstd");
		const base = { targetSize: 64 * KIB4, baseSize: 64 * KIB4, chunkSizeBytes: CHUNK };
		const out = join(dir, "partial.bdiff");
		const c5 = chunks[3]!;

		const missingSha = sha256(Buffer.from("never uploaded"));
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [chunks[0]!, { ...c5, dataKey: dataObjectKey(missingSha), dataSha256: missingSha }],
				outBdiffPath: out,
			}),
			corruptWith(/^Snapshot chunk "data\/sha256\/.+" \(bucket 5\) is missing from storage\.$/u),
		);
		assert.equal(existsSync(out), false);

		const notZstdSha = await uploadBytes(store, filled(100, 5));
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [{ ...c5, dataKey: dataObjectKey(notZstdSha), dataSha256: notZstdSha }],
				outBdiffPath: out,
			}),
			corruptWith(/^Failed to decompress snapshot chunk "data\/sha256\/.+": /u),
		);
		assert.equal(existsSync(out), false);

		const shortRaw = filled(60, 3);
		const shortSha = await uploadBytes(store, zstdCompressSync(shortRaw));
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [{ ...c5, dataKey: dataObjectKey(shortSha), dataSha256: shortSha }],
				outBdiffPath: out,
			}),
			corruptWith(/^Decompressed chunk "data\/sha256\/.+" size mismatch \(expected 100, got 60\)\.$/u),
		);
		assert.equal(existsSync(out), false);

		const otherRaw = filled(100, 77);
		const otherSha = await uploadBytes(store, zstdCompressSync(otherRaw));
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [{ ...c5, dataKey: dataObjectKey(otherSha), dataSha256: otherSha }],
				outBdiffPath: out,
			}),
			corruptWith(
				new RegExp(
					`^Decompressed chunk "data/sha256/.+" SHA-256 mismatch \\(expected ${c5.rawSha256}, got ${sha256(otherRaw)}\\)\\.$`,
					"u",
				),
			),
		);
		assert.equal(existsSync(out), false);

		const bombSha = await uploadBytes(store, zstdCompressSync(Buffer.alloc(5000)));
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [{ ...c5, dataKey: dataObjectKey(bombSha), dataSha256: bombSha }],
				outBdiffPath: out,
			}),
			corruptWith(
				/^Failed to decompress snapshot chunk "data\/sha256\/.+": Decompressed \.bdiff exceeded maximum allowed size \(100 bytes\)\.$/u,
			),
		);
		assert.equal(existsSync(out), false);

		const rawOther = filled(100, 78);
		const rawOtherSha = await uploadBytes(store, rawOther);
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [
					{
						...c5,
						encoding: "none",
						dataKey: dataObjectKey(rawOtherSha),
						dataSha256: rawOtherSha,
						dataBytes: 100,
					},
				],
				outBdiffPath: out,
			}),
			corruptWith(
				new RegExp(
					`^Uncompressed chunk "data/sha256/.+" SHA-256 mismatch \\(expected ${c5.rawSha256}, got ${rawOtherSha}\\)\\.$`,
					"u",
				),
			),
		);
		assert.equal(existsSync(out), false);
		assert.deepEqual(
			readdirSync(dir).filter((name) => name.startsWith(".chunk-")),
			[],
		);
	});

	test("refuses chunk sizes outside the allowed range and chunks larger than their bucket", async () => {
		const dir = makeTempDir();
		const { store, chunks } = await splitAndUpload(dir, "zstd");
		const out = join(dir, "bounds.bdiff");
		const c5 = chunks[3]!;
		const maxChunk = 64 * 1024 * 1024;
		for (const chunkSizeBytes of [0, KIB4 - 1, KIB4 + 1, maxChunk + KIB4, 1.5]) {
			await assert.rejects(
				reassembleChunks(store, {
					targetSize: TARGET,
					baseSize: TARGET,
					chunkSizeBytes,
					chunks,
					outBdiffPath: out,
				}),
				corruptWith(
					new RegExp(
						`^Manifest declares chunkSizeBytes ${String(chunkSizeBytes).replace(".", "\\.")} outside allowed range \\[4096, ${maxChunk}\\]\\.$`,
						"u",
					),
				),
				String(chunkSizeBytes),
			);
		}
		const base = { targetSize: TARGET, baseSize: TARGET, chunkSizeBytes: CHUNK, outBdiffPath: out };
		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [{ ...c5, rawBytes: CHUNK + 1 }] }),
			corruptWith(
				new RegExp(
					`^Manifest bucket 5 declares ${CHUNK + 1} bytes, more than chunkSizeBytes \\(${CHUNK}\\)\\.$`,
					"u",
				),
			),
		);
		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [{ ...c5, dataBytes: CHUNK + 1024 * 1024 + 1 }] }),
			corruptWith(/^Manifest bucket 5 has a layer of /u),
		);
		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [{ ...c5, dataBytes: -1 }] }),
			corruptWith(/^Manifest bucket 5 has a layer of /u),
		);
		await assert.rejects(
			reassembleChunks(store, { ...base, chunks: [{ ...c5, bucket: 5.5 }] }),
			corruptWith(/^Manifest buckets are not strictly ordered/u),
		);
		await assert.rejects(
			reassembleChunks(store, {
				...base,
				chunks: [{ ...c5, ranges: [{ offset: 10 * KIB4, length: 99.5 }] }],
			}),
			corruptWith(/^Manifest bucket 5 contains invalid bucket range /u),
		);
		assert.equal(existsSync(out), false);
		await reassembleChunks(store, { ...base, chunks: [{ ...c5, dataBytes: CHUNK + 1024 * 1024 }] });
		assert.deepEqual((await readBdiffHeader(out)).ranges, c5.ranges);
	});

	test("refuses a diff larger than the configured limit and accepts one exactly at it", async () => {
		const dir = makeTempDir();
		const { store, split, chunks } = await splitAndUpload(dir, "zstd");
		const out = join(dir, "limit.bdiff");
		const total = split.totalDiffDataBytes;
		await assert.rejects(
			reassembleChunks(store, {
				targetSize: TARGET,
				baseSize: TARGET,
				chunkSizeBytes: CHUNK,
				chunks,
				outBdiffPath: out,
				maxDiffBytes: total - 1,
			}),
			corruptWith(
				new RegExp(
					`^Manifest total diff size \\(${total} bytes\\) exceeds snapshots\\.maxDiffBytes \\(${total - 1} bytes\\)\\.$`,
					"u",
				),
			),
		);
		assert.equal(existsSync(out), false);
		await reassembleChunks(store, {
			targetSize: TARGET,
			baseSize: TARGET,
			chunkSizeBytes: CHUNK,
			chunks,
			outBdiffPath: out,
			maxDiffBytes: total,
		});
		assert.equal((await readBdiffHeader(out)).totalDiffBytes, total);
	});

	test("downloads fewer chunks at once when each chunk is large", async () => {
		const dir = makeTempDir();
		const big = 64 * 1024 * 1024;
		const payload = filled(KIB4, 9);
		const digest = sha256(payload);
		const makeChunks = (chunkSize: number, count: number) =>
			Array.from({ length: count }, (_, bucket) => ({
				bucket,
				ranges: [{ offset: bucket * chunkSize, length: KIB4 }],
				dataKey: dataObjectKey(digest),
				dataSha256: digest,
				dataBytes: KIB4,
				encoding: "none" as const,
				rawSha256: digest,
				rawBytes: KIB4,
			}));
		const peakFor = async (chunkSize: number, count: number, concurrency?: number): Promise<number> => {
			let inFlight = 0;
			let peak = 0;
			const store = {
				getToFile: async (_key: string, dest: string) => {
					inFlight += 1;
					peak = Math.max(peak, inFlight);
					await new Promise((resolve) => setTimeout(resolve, 5));
					writeFileSync(dest, payload);
					inFlight -= 1;
					return true;
				},
			} as unknown as SnapshotObjectStore;
			const out = join(dir, `peak-${chunkSize}-${count}.bdiff`);
			await reassembleChunks(store, {
				targetSize: count * chunkSize,
				baseSize: count * chunkSize,
				chunkSizeBytes: chunkSize,
				chunks: makeChunks(chunkSize, count),
				outBdiffPath: out,
				...(concurrency !== undefined ? { concurrency } : {}),
			});
			return peak;
		};
		// 256 MiB of chunks in flight at most: three 64 MiB chunks (each counted with 1 MiB of compression overhead).
		assert.equal(await peakFor(big, 12, 16), 3);
		assert.equal(await peakFor(CHUNK, 12, 16), 12);
		// Small chunks download 32 at a time unless the caller asks for fewer.
		assert.equal(await peakFor(CHUNK, 40), 32);
	});

	test("a failed chunk download stops the others and starts no more, and nothing is left running", async () => {
		const dir = makeTempDir();
		const payload = filled(KIB4, 4);
		const digest = sha256(payload);
		const chunks = Array.from({ length: 40 }, (_, bucket) => ({
			bucket,
			ranges: [{ offset: bucket * CHUNK, length: KIB4 }],
			dataKey: dataObjectKey(digest),
			dataSha256: digest,
			dataBytes: KIB4,
			encoding: "none" as const,
			rawSha256: digest,
			rawBytes: KIB4,
		}));
		let started = 0;
		let running = 0;
		const store = {
			getToFile: async (_key: string, _dest: string, options?: { signal?: AbortSignal }) => {
				started += 1;
				running += 1;
				try {
					if (started === 1) {
						await new Promise((resolve) => setTimeout(resolve, 5));
						throw new Error("storage went away");
					}
					await new Promise<void>((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true });
					});
					return true;
				} finally {
					running -= 1;
				}
			},
		} as unknown as SnapshotObjectStore;
		const out = join(dir, "stopped.bdiff");
		await assert.rejects(
			reassembleChunks(store, {
				targetSize: 40 * CHUNK,
				baseSize: 40 * CHUNK,
				chunkSizeBytes: CHUNK,
				chunks,
				outBdiffPath: out,
			}),
			/^Error: storage went away$/u,
		);
		assert.equal(started, 32);
		assert.equal(running, 0);
		assert.equal(existsSync(out), false);
	});

	test("refuses a stored chunk whose bytes no longer match its digest", async () => {
		const dir = makeTempDir();
		const { store, split, chunks } = await splitAndUpload(dir, "none");
		const tampered = chunks[0]!;
		const storedPath = join(dir, "store", ...tampered.dataKey.split("/"));
		assert.ok(existsSync(storedPath), storedPath);
		const bytes = readFileSync(storedPath);
		bytes[0] = bytes[0]! ^ 0xff;
		rmSync(storedPath, { force: true });
		writeFileSync(storedPath, bytes);
		const out = join(dir, "tampered.bdiff");

		await assert.rejects(
			reassembleChunks(store, {
				targetSize: split.targetSize,
				baseSize: split.baseSize,
				chunkSizeBytes: CHUNK,
				chunks,
				outBdiffPath: out,
			}),
		);
		assert.equal(existsSync(out), false);
	});
});

describe("bounded parallel map", () => {
	test("keeps input order and never runs more than the limit at once", async () => {
		let inFlight = 0;
		let peak = 0;
		const items = Array.from({ length: 12 }, (_, i) => i);
		const results = await runBounded(items, 3, async (item, index) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, (12 - item) % 4));
			inFlight -= 1;
			return `${item}:${index}`;
		});
		assert.deepEqual(
			results,
			items.map((i) => `${i}:${i}`),
		);
		assert.equal(peak, 3);
	});

	test("runs one at a time for a limit below one and handles an empty list", async () => {
		let inFlight = 0;
		let peak = 0;
		const results = await runBounded([1, 2, 3], 0, async (item) => {
			inFlight += 1;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 1));
			inFlight -= 1;
			return item * 2;
		});
		assert.deepEqual(results, [2, 4, 6]);
		assert.equal(peak, 1);
		assert.deepEqual(await runBounded([], 4, async () => 1), []);
	});

	test("after a failure, starts no new item and rejects only once the items in flight have settled", async () => {
		const started: number[] = [];
		const settled: number[] = [];
		const run = runBounded([0, 1, 2, 3, 4, 5], 3, async (item) => {
			started.push(item);
			if (item === 0) throw new Error("item 0 failed");
			// Items 1 and 2 are still running, as a download into a temporary folder would be.
			await new Promise((resolve) => setTimeout(resolve, 30));
			settled.push(item);
			return item;
		});
		await assert.rejects(run, /item 0 failed/u);
		assert.deepEqual(started, [0, 1, 2]);
		assert.deepEqual(settled.sort(), [1, 2], "the caller's cleanup can't race an item still running");
	});

	test("stops taking new items once the signal aborts", async () => {
		const controller = new AbortController();
		const started: number[] = [];
		await assert.rejects(
			runBounded(
				[0, 1, 2, 3, 4, 5],
				1,
				async (item) => {
					started.push(item);
					if (item === 1) controller.abort(new Error("stop"));
					return item;
				},
				controller.signal,
			),
			/stop/u,
		);
		assert.deepEqual(started, [0, 1]);
	});

	test("rejects when the signal aborted before an empty batch or while its last item finished", async () => {
		const aborted = new AbortController();
		aborted.abort(new Error("stopped before"));
		await assert.rejects(
			runBounded([], 4, async () => 1, aborted.signal),
			/stopped before/u,
		);

		const controller = new AbortController();
		await assert.rejects(
			runBounded(
				[0, 1],
				2,
				async (item) => {
					if (item === 1) controller.abort(new Error("stopped during the last item"));
					return item;
				},
				controller.signal,
			),
			/stopped during the last item/u,
		);
	});
});
