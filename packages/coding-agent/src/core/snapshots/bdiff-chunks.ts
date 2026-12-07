/**
 * Fixed logical-bucket chunking and parallel reassembly of Cognition `BDIFFv1\0` files for Manifest v4 snapshots.
 *
 * Ranges are split only at fixed logical `chunkSizeBytes` boundaries (default 8 MiB, 4 KiB-aligned), so an edit in
 * one region never shifts bucket boundaries in other regions. A bucket is stored as layers: the first holds every
 * range, and a later save adds a layer with only the blocks that changed, so a small edit stores a small object.
 */

import { createHash, randomUUID } from "node:crypto";
import { type FileHandle, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, zstdCompress } from "node:zlib";
import {
	dataObjectKey,
	MAX_SNAPSHOT_CHUNK_SIZE_BYTES,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../snapshot-storage/index.js";
import { streamChunkObject } from "./chunk-download.js";
import { DEFAULT_ZSTD_LEVEL } from "./compression.js";
import {
	type BlockdiffChunkRange,
	type BlockdiffManifestBucket,
	type BlockdiffManifestChunk,
	type BlockdiffManifestLayer,
	MAX_BUCKET_LAYERS,
	type SnapshotCompressionMode,
	SnapshotError,
} from "./types.js";

const zstdCompressAsync = promisify(zstdCompress);

const BDIFF_MAGIC = Buffer.from("BDIFFv1\0", "ascii");
const BLOCK_SIZE = 4096;
const HEADER_FIXED_BYTES = 32;
export const DEFAULT_BDIFF_CHUNK_SIZE_BYTES = 8 * 1024 * 1024;

export interface ParsedBdiffHeader {
	readonly targetSize: number;
	readonly baseSize: number;
	readonly ranges: readonly BlockdiffChunkRange[];
	readonly dataStartOffset: number;
	readonly totalDiffBytes: number;
}

function alignUp4096(n: number): number {
	return Math.ceil(n / BLOCK_SIZE) * BLOCK_SIZE;
}

/**
 * Fills `length` bytes of `buffer` from `offset` with the file's bytes from `position`, reading again after a short
 * read. A file that ends first (it shrank after its size was checked) is `corrupt` with `message`: no byte of the
 * buffer is left as it was before.
 */
async function readFully(
	handle: FileHandle,
	buffer: Buffer,
	offset: number,
	length: number,
	position: number,
	message: string,
): Promise<void> {
	let done = 0;
	while (done < length) {
		const { bytesRead } = await handle.read(buffer, offset + done, length - done, position + done);
		if (bytesRead === 0) throw new SnapshotError({ code: "corrupt", message, retryable: false });
		done += bytesRead;
	}
}

/** The error for a bdiff range that ends before the file does. */
const BDIFF_RANGE_EOF = "Unexpected EOF reading bdiff range.";

/**
 * Runs `fn` over `items` with at most `concurrency` promises in flight, preserving input order. After the first failure,
 * or once `signal` aborts, it starts no new item and rejects with that failure only when the items in flight have
 * settled, so a caller's cleanup (removing a temporary folder, closing a store) never races an item still running. It
 * resolves only when no item failed and `signal` hasn't aborted.
 */
export async function runBounded<T, R>(
	items: readonly T[],
	concurrency: number,
	fn: (item: T, index: number) => Promise<R>,
	signal?: AbortSignal,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	const limit = Math.max(1, Math.min(concurrency, items.length || 1));
	let nextIndex = 0;
	let failure: { readonly error: unknown } | undefined;

	const worker = async (): Promise<void> => {
		while (failure === undefined) {
			const idx = nextIndex++;
			if (idx >= items.length) return;
			try {
				signal?.throwIfAborted();
				results[idx] = await fn(items[idx]!, idx);
			} catch (error) {
				failure ??= { error };
			}
		}
	};

	await Promise.all(Array.from({ length: limit }, () => worker()));
	if (failure !== undefined) throw failure.error;
	// An abort no item saw (before an empty batch, or while the last item finished) still stops the caller.
	signal?.throwIfAborted();
	return results;
}

/** Parses and validates a `BDIFFv1\0` header from an open file handle. */
export async function readBdiffHeader(filePath: string): Promise<ParsedBdiffHeader> {
	const handle = await open(filePath, "r");
	try {
		const st = await handle.stat();
		if (st.size < HEADER_FIXED_BYTES) {
			throw new SnapshotError({ code: "corrupt", message: `bdiff "${filePath}" is truncated.`, retryable: false });
		}
		const prefix = Buffer.alloc(HEADER_FIXED_BYTES);
		await readFully(handle, prefix, 0, HEADER_FIXED_BYTES, 0, `bdiff "${filePath}" is truncated.`);
		if (!prefix.subarray(0, 8).equals(BDIFF_MAGIC)) {
			throw new SnapshotError({
				code: "corrupt",
				message: `bdiff "${filePath}" has invalid magic.`,
				retryable: false,
			});
		}
		const targetSize = Number(prefix.readBigUInt64LE(8));
		const baseSize = Number(prefix.readBigUInt64LE(16));
		const rangeCount = Number(prefix.readBigUInt64LE(24));
		if (!Number.isSafeInteger(targetSize) || !Number.isSafeInteger(baseSize) || !Number.isSafeInteger(rangeCount)) {
			throw new SnapshotError({
				code: "corrupt",
				message: "bdiff header integer exceeds JS safe range.",
				retryable: false,
			});
		}
		const rawHeaderBytes = HEADER_FIXED_BYTES + rangeCount * 16;
		const dataStartOffset = alignUp4096(rawHeaderBytes);
		if (st.size < dataStartOffset) {
			throw new SnapshotError({ code: "corrupt", message: "bdiff header exceeds file size.", retryable: false });
		}
		const ranges: BlockdiffChunkRange[] = [];
		let totalDiffBytes = 0;
		let prevEnd = 0;
		if (rangeCount > 0) {
			const table = Buffer.alloc(rangeCount * 16);
			await readFully(handle, table, 0, table.byteLength, HEADER_FIXED_BYTES, `bdiff "${filePath}" is truncated.`);
			for (let i = 0; i < rangeCount; i += 1) {
				const offset = Number(table.readBigUInt64LE(i * 16));
				const length = Number(table.readBigUInt64LE(i * 16 + 8));
				if (
					!Number.isSafeInteger(offset) ||
					!Number.isSafeInteger(length) ||
					length <= 0 ||
					offset % BLOCK_SIZE !== 0 ||
					offset < prevEnd ||
					offset + length > targetSize ||
					(length % BLOCK_SIZE !== 0 && offset + length !== targetSize)
				) {
					throw new SnapshotError({
						code: "corrupt",
						message: `bdiff "${filePath}" contains invalid range [${offset}, ${offset + length}) for target size ${targetSize}.`,
						retryable: false,
					});
				}
				prevEnd = offset + length;
				ranges.push({ offset, length });
				totalDiffBytes += length;
			}
		}
		if (st.size !== dataStartOffset + totalDiffBytes) {
			throw new SnapshotError({
				code: "corrupt",
				message: `bdiff size mismatch: expected ${dataStartOffset + totalDiffBytes} bytes, got ${st.size}.`,
				retryable: false,
			});
		}
		return { targetSize, baseSize, ranges, dataStartOffset, totalDiffBytes };
	} finally {
		await handle.close();
	}
}

export interface ImageRange {
	readonly offset: number;
	readonly length: number;
}

/** Merges sorted ranges that touch or overlap into the fewest sorted, disjoint ranges. */
export function mergeRanges(ranges: readonly ImageRange[]): ImageRange[] {
	const out: { offset: number; length: number }[] = [];
	for (const r of ranges) {
		if (r.length <= 0) continue;
		const last = out[out.length - 1];
		if (last && r.offset <= last.offset + last.length) {
			last.length = Math.max(last.offset + last.length, r.offset + r.length) - last.offset;
		} else {
			out.push({ offset: r.offset, length: r.length });
		}
	}
	return out;
}

/** The parts of sorted, disjoint `a` that also lie in sorted, disjoint `b`. */
export function intersectRanges(a: readonly ImageRange[], b: readonly ImageRange[]): ImageRange[] {
	const out: ImageRange[] = [];
	let i = 0;
	let j = 0;
	while (i < a.length && j < b.length) {
		const start = Math.max(a[i]!.offset, b[j]!.offset);
		const aEnd = a[i]!.offset + a[i]!.length;
		const bEnd = b[j]!.offset + b[j]!.length;
		const end = Math.min(aEnd, bEnd);
		if (start < end) out.push({ offset: start, length: end - start });
		if (aEnd <= bEnd) i += 1;
		else j += 1;
	}
	return out;
}

/** The parts of sorted, disjoint `a` that lie outside sorted, disjoint `b`. */
export function subtractRanges(a: readonly ImageRange[], b: readonly ImageRange[]): ImageRange[] {
	const out: ImageRange[] = [];
	let j = 0;
	for (const r of a) {
		let cursor = r.offset;
		const end = r.offset + r.length;
		while (j < b.length && b[j]!.offset + b[j]!.length <= cursor) j += 1;
		let k = j;
		while (k < b.length && b[k]!.offset < end) {
			if (b[k]!.offset > cursor) out.push({ offset: cursor, length: b[k]!.offset - cursor });
			cursor = Math.max(cursor, b[k]!.offset + b[k]!.length);
			if (cursor >= end) break;
			k += 1;
		}
		if (cursor < end) out.push({ offset: cursor, length: end - cursor });
	}
	return out;
}

function sameRanges(a: readonly ImageRange[], b: readonly ImageRange[]): boolean {
	return a.length === b.length && a.every((r, i) => r.offset === b[i]!.offset && r.length === b[i]!.length);
}

/** True when every layer range ends inside an image of `imageBytes` bytes, and only a range ending at its end is partial. */
function layersFitImage(layers: readonly BlockdiffManifestLayer[], imageBytes: number): boolean {
	return layers.every((l) =>
		l.ranges.every(
			(r) =>
				r.offset + r.length <= imageBytes && (r.length % BLOCK_SIZE === 0 || r.offset + r.length === imageBytes),
		),
	);
}

/**
 * True when a layer added on top of the bucket's first layer was stored at or before `oldestKeptGeneration`. The
 * bytes such a layer replaced are needed only by generations that are no longer kept, so the bucket is stored whole
 * again and the generations still kept stop naming them.
 */
export function bucketCompactionDue(
	bucket: BlockdiffManifestBucket,
	oldestKeptGeneration: number | undefined,
): boolean {
	return (
		oldestKeptGeneration !== undefined && bucket.layers.slice(1).some((l) => l.generation <= oldestKeptGeneration)
	);
}

/** True when the bucket is one layer holding exactly its ranges: its stored object holds only the bucket's bytes. */
export function isWholeBucket(bucket: BlockdiffManifestBucket): boolean {
	const only = bucket.layers.length === 1 ? bucket.layers[0]! : undefined;
	return only !== undefined && only.rawSha256 === bucket.rawSha256 && sameRanges(only.ranges, bucket.ranges);
}

function rangesOverlapWindow(ranges: readonly ImageRange[], start: number, end: number): boolean {
	let lo = 0;
	let hi = ranges.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (ranges[mid]!.offset + ranges[mid]!.length <= start) lo = mid + 1;
		else hi = mid;
	}
	return lo < ranges.length && ranges[lo]!.offset < end;
}

/**
 * The image ranges whose bytes changed since the chain's head generation was saved: 4 KiB aligned, sorted and
 * disjoint. A save that has it reads and stores only the buckets and blocks it names.
 */
export interface SnapshotDiffDelta {
	readonly changed: readonly ImageRange[];
}

/** A bucket this save keeps in its manifest, with the layers it has to upload. */
export interface PlannedBucket {
	readonly bucket: BlockdiffManifestBucket;
	/** Layers this save adds, each with the file that holds its stored bytes. */
	readonly newLayers: readonly { readonly layer: BlockdiffManifestLayer; readonly filePath: string }[];
}

interface BucketSlice {
	readonly range: BlockdiffChunkRange;
	readonly srcFileOffset: number;
}

function sliceBucketsOf(header: ParsedBdiffHeader, chunkSize: number): Map<number, BucketSlice[]> {
	const buckets = new Map<number, BucketSlice[]>();
	let srcPos = header.dataStartOffset;
	for (const r of header.ranges) {
		let rem = r.length;
		let off = r.offset;
		while (rem > 0) {
			const bucket = Math.floor(off / chunkSize);
			const take = Math.min(rem, (bucket + 1) * chunkSize - off);
			let list = buckets.get(bucket);
			if (!list) {
				list = [];
				buckets.set(bucket, list);
			}
			list.push({ range: { offset: off, length: take }, srcFileOffset: srcPos });
			off += take;
			srcPos += take;
			rem -= take;
		}
	}
	return buckets;
}

async function readSlices(handle: FileHandle, slices: readonly BucketSlice[], rawBytes: number): Promise<Buffer> {
	const rawBuf = Buffer.alloc(rawBytes);
	let dstPos = 0;
	for (const s of slices) {
		await readFully(handle, rawBuf, dstPos, s.range.length, s.srcFileOffset, BDIFF_RANGE_EOF);
		dstPos += s.range.length;
	}
	return rawBuf;
}

async function storeLayer(
	raw: Buffer,
	ranges: readonly ImageRange[],
	options: {
		readonly tempDir: string;
		readonly compression: SnapshotCompressionMode;
		readonly label: string;
		readonly generation: number;
	},
): Promise<{ readonly layer: BlockdiffManifestLayer; readonly filePath: string }> {
	const rawSha256 = createHash("sha256").update(raw).digest("hex");
	const stored =
		options.compression === "zstd"
			? ((await zstdCompressAsync(raw, {
					params: { [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_ZSTD_LEVEL },
				})) as Buffer)
			: raw;
	const dataSha256 = sha256Bytes(stored);
	const filePath = join(options.tempDir, `layer-${options.label}-${dataSha256.slice(0, 16)}-${randomUUID()}.bin`);
	await writeFile(filePath, stored, { mode: 0o600 });
	return {
		layer: {
			ranges,
			dataKey: dataObjectKey(dataSha256),
			dataSha256,
			dataBytes: stored.byteLength,
			encoding: options.compression === "zstd" ? "zstd" : "none",
			rawSha256,
			rawBytes: raw.byteLength,
			generation: options.generation,
		},
		filePath,
	};
}

/** The bytes of `pieces` (sorted, inside the slices' ranges), cut from a bucket's `rawBuf` laid out like `slices`. */
function cutPieces(rawBuf: Buffer, slices: readonly BucketSlice[], pieces: readonly ImageRange[]): Buffer {
	const parts: Buffer[] = [];
	let bufPos = 0;
	let p = 0;
	for (const s of slices) {
		const sEnd = s.range.offset + s.range.length;
		while (p < pieces.length && pieces[p]!.offset < sEnd) {
			const start = Math.max(pieces[p]!.offset, s.range.offset);
			const end = Math.min(pieces[p]!.offset + pieces[p]!.length, sEnd);
			if (start < end) parts.push(rawBuf.subarray(bufPos + start - s.range.offset, bufPos + end - s.range.offset));
			if (pieces[p]!.offset + pieces[p]!.length <= sEnd) p += 1;
			else break;
		}
		bufPos += s.range.length;
	}
	return Buffer.concat(parts);
}

/**
 * Plans the buckets of a save from a raw `BDIFFv1\0` file: every bucket of fixed `chunkSizeBytes` that holds a range.
 *
 * - With a `delta`, a bucket of the head generation that has the same ranges and no changed block is kept as it is,
 *   without reading it. A changed bucket keeps the head's layers and adds one layer with only its changed blocks,
 *   while it stays within {@link MAX_BUCKET_LAYERS} layers and its added layers hold no more than the bucket itself.
 * - Otherwise a bucket is read; one whose bytes and ranges equal the head bucket's is kept, any other is stored as one
 *   layer holding every range.
 * - A head bucket is kept or added to only when its layers' ranges are valid ranges of this image: after the image
 *   grows or shrinks, a bucket whose layers end past the new size, or end in a partial block before it, is stored again.
 * - A head bucket that {@link bucketCompactionDue} names gets no added layer: a changed one is stored as one layer.
 *   So does every bucket when this generation is itself the oldest kept, since its added layer would be due at once.
 */
export async function planBucketLayers(
	rawBdiffPath: string,
	options: {
		readonly tempDir: string;
		readonly chunkSizeBytes: number;
		readonly compression: SnapshotCompressionMode;
		/** The head generation's buckets, when they were cut at the same `chunkSizeBytes`. */
		readonly headBuckets?: readonly BlockdiffManifestBucket[];
		readonly delta?: SnapshotDiffDelta;
		/** The generation this save publishes; new layers record it. */
		readonly generation: number;
		/** The oldest generation still kept once this save is published, when `snapshots.keepGenerations` prunes older ones. */
		readonly oldestKeptGeneration?: number;
		readonly concurrency?: number;
		readonly signal?: AbortSignal;
	},
): Promise<{
	readonly targetSize: number;
	readonly baseSize: number;
	readonly buckets: readonly PlannedBucket[];
	readonly totalRangeCount: number;
	readonly totalDiffDataBytes: number;
	readonly totalStoredBytes: number;
}> {
	const header = await readBdiffHeader(rawBdiffPath);
	const chunkSize = options.chunkSizeBytes;
	if (chunkSize < BLOCK_SIZE || chunkSize % BLOCK_SIZE !== 0) {
		throw new SnapshotError({
			code: "invalid-setting",
			message: `snapshots.chunkSizeBytes (${chunkSize}) must be a positive multiple of 4096.`,
			retryable: false,
		});
	}
	const sortedBuckets = [...sliceBucketsOf(header, chunkSize).entries()].sort((a, b) => a[0] - b[0]);
	const headByBucket = new Map<number, BlockdiffManifestBucket>();
	for (const b of options.headBuckets ?? []) headByBucket.set(b.bucket, b);
	const delta = options.delta;

	await mkdir(options.tempDir, { recursive: true });
	const handle = await open(rawBdiffPath, "r");
	try {
		const planned = await runBounded(
			sortedBuckets,
			options.concurrency ?? 16,
			async ([bucket, slices]): Promise<PlannedBucket> => {
				const ranges = slices.map((s) => s.range);
				const rawBytes = slices.reduce((sum, s) => sum + s.range.length, 0);
				const listed = headByBucket.get(bucket);
				const head = listed && layersFitImage(listed.layers, header.targetSize) ? listed : undefined;
				const bucketStart = bucket * chunkSize;
				if (
					delta &&
					head &&
					head.rawBytes === rawBytes &&
					sameRanges(head.ranges, ranges) &&
					!rangesOverlapWindow(delta.changed, bucketStart, bucketStart + chunkSize)
				) {
					return { bucket: head, newLayers: [] };
				}
				const rawBuf = await readSlices(handle, slices, rawBytes);
				const rawSha256 = createHash("sha256").update(rawBuf).digest("hex");
				if (head && head.rawSha256 === rawSha256 && head.rawBytes === rawBytes && sameRanges(head.ranges, ranges)) {
					return { bucket: head, newLayers: [] };
				}
				if (
					head &&
					delta &&
					head.layers.length < MAX_BUCKET_LAYERS &&
					!bucketCompactionDue(head, options.oldestKeptGeneration) &&
					!(options.oldestKeptGeneration !== undefined && options.generation <= options.oldestKeptGeneration)
				) {
					const merged = mergeRanges(ranges);
					const covered = mergeRanges(
						head.layers
							.flatMap((l) => l.ranges)
							.slice()
							.sort((a, b) => a.offset - b.offset),
					);
					const changedHere = intersectRanges(merged, delta.changed);
					const pieces = mergeRanges(
						[...changedHere, ...subtractRanges(merged, covered)].sort((a, b) => a.offset - b.offset),
					);
					const patchBytes = pieces.reduce((sum, r) => sum + r.length, 0);
					const earlierPatchBytes = head.layers.slice(1).reduce((sum, l) => sum + l.rawBytes, 0);
					if (patchBytes > 0 && earlierPatchBytes + patchBytes <= rawBytes) {
						const patch = await storeLayer(cutPieces(rawBuf, slices, pieces), pieces, {
							tempDir: options.tempDir,
							compression: options.compression,
							label: String(bucket),
							generation: options.generation,
						});
						return {
							bucket: { bucket, ranges, rawSha256, rawBytes, layers: [...head.layers, patch.layer] },
							newLayers: [patch],
						};
					}
				}
				const full = await storeLayer(rawBuf, ranges, {
					tempDir: options.tempDir,
					compression: options.compression,
					label: String(bucket),
					generation: options.generation,
				});
				return {
					bucket: { bucket, ranges, rawSha256, rawBytes, layers: [full.layer] },
					newLayers: [full],
				};
			},
			options.signal,
		);

		let totalRangeCount = 0;
		let totalDiffDataBytes = 0;
		let totalStoredBytes = 0;
		for (const p of planned) {
			totalRangeCount += p.bucket.ranges.length;
			totalDiffDataBytes += p.bucket.rawBytes;
			for (const l of p.bucket.layers) totalStoredBytes += l.dataBytes;
		}
		return {
			targetSize: header.targetSize,
			baseSize: header.baseSize,
			buckets: planned,
			totalRangeCount,
			totalDiffDataBytes,
			totalStoredBytes,
		};
	} finally {
		await handle.close();
	}
}

/**
 * Stores one bucket again as a single layer holding every range, read from `rawBdiffPath`: for a kept bucket whose
 * stored layers are no longer all in storage.
 */
export async function materializeFullBucketLayer(
	rawBdiffPath: string,
	bucket: Pick<BlockdiffManifestBucket, "bucket" | "ranges" | "rawSha256" | "rawBytes">,
	options: {
		readonly chunkSizeBytes: number;
		readonly tempDir: string;
		readonly compression: SnapshotCompressionMode;
		readonly generation: number;
	},
): Promise<{ readonly layer: BlockdiffManifestLayer; readonly filePath: string }> {
	const header = await readBdiffHeader(rawBdiffPath);
	const slices = sliceBucketsOf(header, options.chunkSizeBytes).get(bucket.bucket) ?? [];
	const ranges = slices.map((s) => s.range);
	const rawBytes = slices.reduce((sum, s) => sum + s.range.length, 0);
	if (!sameRanges(ranges, bucket.ranges) || rawBytes !== bucket.rawBytes) {
		throw new SnapshotError({
			code: "changed-during-save",
			message: `Bucket ${bucket.bucket} of the snapshot diff changed while it was saved; nothing was published.`,
			retryable: true,
		});
	}
	const handle = await open(rawBdiffPath, "r");
	let rawBuf: Buffer;
	try {
		rawBuf = await readSlices(handle, slices, rawBytes);
	} finally {
		await handle.close();
	}
	if (createHash("sha256").update(rawBuf).digest("hex") !== bucket.rawSha256) {
		throw new SnapshotError({
			code: "changed-during-save",
			message: `Bucket ${bucket.bucket} of the snapshot diff changed while it was saved; nothing was published.`,
			retryable: true,
		});
	}
	return await storeLayer(rawBuf, ranges, {
		tempDir: options.tempDir,
		compression: options.compression,
		label: `rebuilt-${bucket.bucket}`,
		generation: options.generation,
	});
}

/**
 * Stores whole again, as one layer read from `rawBdiffPath`, every planned bucket kept from the head that
 * {@link bucketCompactionDue} names. A save calls it once it knows it publishes a new generation, so a save that
 * changes nothing reads nothing for it.
 */
export async function compactPlannedBuckets(
	rawBdiffPath: string,
	planned: readonly PlannedBucket[],
	options: {
		readonly chunkSizeBytes: number;
		readonly tempDir: string;
		readonly compression: SnapshotCompressionMode;
		readonly generation: number;
		readonly oldestKeptGeneration: number | undefined;
		readonly concurrency?: number;
		readonly signal?: AbortSignal;
	},
): Promise<PlannedBucket[]> {
	const due = planned.filter((p) => bucketCompactionDue(p.bucket, options.oldestKeptGeneration));
	if (due.length === 0) return [...planned];
	const slicesByBucket = sliceBucketsOf(await readBdiffHeader(rawBdiffPath), options.chunkSizeBytes);
	const compacted = new Map<number, PlannedBucket>();
	const handle = await open(rawBdiffPath, "r");
	try {
		await runBounded(
			due,
			options.concurrency ?? 16,
			async (p): Promise<void> => {
				const slices = slicesByBucket.get(p.bucket.bucket) ?? [];
				const ranges = slices.map((s) => s.range);
				const rawBytes = slices.reduce((sum, s) => sum + s.range.length, 0);
				const rawBuf =
					sameRanges(ranges, p.bucket.ranges) && rawBytes === p.bucket.rawBytes
						? await readSlices(handle, slices, rawBytes)
						: undefined;
				if (!rawBuf || createHash("sha256").update(rawBuf).digest("hex") !== p.bucket.rawSha256) {
					throw new SnapshotError({
						code: "changed-during-save",
						message: `Bucket ${p.bucket.bucket} of the snapshot diff changed while it was saved; nothing was published.`,
						retryable: true,
					});
				}
				const whole = await storeLayer(rawBuf, ranges, {
					tempDir: options.tempDir,
					compression: options.compression,
					label: `compacted-${p.bucket.bucket}`,
					generation: options.generation,
				});
				compacted.set(p.bucket.bucket, {
					bucket: { ...p.bucket, layers: [whole.layer] },
					newLayers: [whole],
				});
			},
			options.signal,
		);
	} finally {
		await handle.close();
	}
	return planned.map((p) => compacted.get(p.bucket.bucket) ?? p);
}

/**
 * Composes one bucket's layers, downloaded from `store`, into the bucket's bytes and stores them as one layer holding
 * exactly the bucket's ranges: an object that holds no byte the bucket's own generation doesn't have.
 */
export async function flattenBucket(
	store: SnapshotObjectStore,
	bucket: BlockdiffManifestBucket,
	options: {
		readonly tempDir: string;
		readonly compression: SnapshotCompressionMode;
		readonly generation: number;
		readonly signal?: AbortSignal;
		readonly missingObjectError?: (key: string) => SnapshotError;
	},
): Promise<{ readonly layer: BlockdiffManifestLayer; readonly filePath: string }> {
	const composedPath = join(options.tempDir, `flatten-${bucket.bucket}-${randomUUID()}.raw`);
	const handle = await open(composedPath, "w+", 0o600);
	const rawBuf = Buffer.alloc(bucket.rawBytes);
	try {
		await writeBucket(handle, 0, bucket, {
			store,
			scratchDir: options.tempDir,
			...(options.signal ? { signal: options.signal } : {}),
			...(options.missingObjectError ? { missingObjectError: options.missingObjectError } : {}),
		});
		let readTotal = 0;
		while (readTotal < bucket.rawBytes) {
			const { bytesRead } = await handle.read(rawBuf, readTotal, bucket.rawBytes - readTotal, readTotal);
			if (bytesRead === 0) {
				throw new SnapshotError({
					code: "corrupt",
					message: `Snapshot bucket ${bucket.bucket} ended after ${readTotal} of its ${bucket.rawBytes} bytes while its layers were being combined.`,
					retryable: false,
				});
			}
			readTotal += bytesRead;
		}
	} finally {
		await handle.close();
		await unlink(composedPath).catch(() => {});
	}
	const flattened = await storeLayer(rawBuf, bucket.ranges, {
		tempDir: options.tempDir,
		compression: options.compression,
		label: `flat-${bucket.bucket}`,
		generation: options.generation,
	});
	if (flattened.layer.rawSha256 !== bucket.rawSha256) {
		await unlink(flattened.filePath).catch(() => {});
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot bucket ${bucket.bucket} SHA-256 mismatch after combining its layers (expected ${bucket.rawSha256}, got ${flattened.layer.rawSha256}).`,
			retryable: false,
		});
	}
	return flattened;
}

/** A Manifest v3 chunk of the manifest of `generation`, read as a bucket with one layer. */
export function bucketFromV3Chunk(chunk: BlockdiffManifestChunk, generation: number): BlockdiffManifestBucket {
	return {
		bucket: chunk.bucket,
		ranges: chunk.ranges,
		rawSha256: chunk.rawSha256,
		rawBytes: chunk.rawBytes,
		layers: [
			{
				ranges: chunk.ranges,
				dataKey: chunk.dataKey,
				dataSha256: chunk.dataSha256,
				dataBytes: chunk.dataBytes,
				encoding: chunk.encoding,
				rawSha256: chunk.rawSha256,
				rawBytes: chunk.rawBytes,
				generation,
			},
		],
	};
}

/**
 * The digest a manifest records for its whole diff: SHA-256 over the chunk size, the image and base sizes, and each
 * bucket's index, size, ranges and `rawSha256`. Two diffs with the same digest hold the same bytes.
 */
export function diffContentSha256(input: {
	readonly chunkSizeBytes: number;
	readonly imageBytes: number;
	readonly baseImageBytes: number;
	readonly buckets: readonly Pick<BlockdiffManifestBucket, "bucket" | "ranges" | "rawSha256" | "rawBytes">[];
}): string {
	const hash = createHash("sha256");
	const u64 = Buffer.alloc(8);
	const put = (n: number): void => {
		u64.writeBigUInt64LE(BigInt(n));
		hash.update(u64);
	};
	hash.update("atomic snapshot diff\0");
	put(input.chunkSizeBytes);
	put(input.imageBytes);
	put(input.baseImageBytes);
	put(input.buckets.length);
	for (const b of input.buckets) {
		put(b.bucket);
		put(b.rawBytes);
		hash.update(Buffer.from(b.rawSha256, "hex"));
		put(b.ranges.length);
		for (const r of b.ranges) {
			put(r.offset);
			put(r.length);
		}
	}
	return hash.digest("hex");
}

/** Every stored object the buckets name, once each: what a restore, fork or collector needs from storage. */
export function bucketDataObjects(
	buckets: readonly BlockdiffManifestBucket[],
): { readonly key: string; readonly sha256: string; readonly size: number }[] {
	const out = new Map<string, { readonly key: string; readonly sha256: string; readonly size: number }>();
	for (const b of buckets) {
		for (const l of b.layers) {
			if (!out.has(l.dataKey)) out.set(l.dataKey, { key: l.dataKey, sha256: l.dataSha256, size: l.dataBytes });
		}
	}
	return [...out.values()];
}

/** Most buckets downloaded at once: from a cloud VM, 16 parallel requests reach about 0.5 GB/s and 64 about 1.4 GB/s. */
export const REASSEMBLE_CONCURRENCY = 32;

/**
 * Bytes the buckets in flight may hold in memory together. A stored object larger than the store's single-request limit
 * is downloaded in ranges held in memory, so each bucket counts as a whole chunk plus the most zstd adds to one.
 */
const MAX_REASSEMBLE_IN_FLIGHT_BYTES = 256 * 1024 * 1024;

function reassembleConcurrency(chunkSizeBytes: number, requested: number | undefined): number {
	const perBucketBytes = chunkSizeBytes + 1024 * 1024;
	const memoryBound = Math.max(1, Math.floor(MAX_REASSEMBLE_IN_FLIGHT_BYTES / perBucketBytes));
	return Math.max(1, Math.min(requested ?? REASSEMBLE_CONCURRENCY, memoryBound));
}

async function writeAllAt(output: FileHandle, bytes: Buffer, position: number): Promise<void> {
	let written = 0;
	while (written < bytes.byteLength) {
		const { bytesWritten } = await output.write(bytes, written, bytes.byteLength - written, position + written);
		written += bytesWritten;
	}
}

/** Bytes read at a time when a bucket's bytes are read back to check them. */
const CHECK_READ_BYTES = 1024 * 1024;

function rangeIndexAt(ranges: readonly BlockdiffChunkRange[], offset: number): number {
	let lo = 0;
	let hi = ranges.length;
	while (lo < hi) {
		const mid = (lo + hi) >>> 1;
		if (ranges[mid]!.offset + ranges[mid]!.length <= offset) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}

function startsOf(ranges: readonly BlockdiffChunkRange[]): number[] {
	const out: number[] = [];
	let pos = 0;
	for (const r of ranges) {
		out.push(pos);
		pos += r.length;
	}
	return out;
}

/**
 * Writes one bucket's bytes at `destOffset` of `output` (the bucket's place in the `.bdiff` data region): downloads its
 * layers in order, each checked against its stored and uncompressed SHA-256, and writes the blocks each holds that lie
 * in the bucket's ranges, later layers over earlier ones. A bucket made of several layers is then read back and checked
 * against its `rawSha256`; a single layer holding exactly the bucket's ranges was already checked on the way in.
 * A layer missing from storage fails with `missingObjectError` when given, or as `corrupt`.
 */
export async function writeBucket(
	output: FileHandle,
	destOffset: number,
	bucket: BlockdiffManifestBucket,
	context: {
		readonly store: SnapshotObjectStore;
		readonly scratchDir: string;
		readonly signal?: AbortSignal;
		readonly missingObjectError?: (key: string) => SnapshotError;
	},
): Promise<void> {
	const bucketStarts = startsOf(bucket.ranges);
	for (const layer of bucket.layers) {
		const layerStarts = startsOf(layer.ranges);
		const rawSpans = layer.ranges.map((r, i) => ({ offset: layerStarts[i]!, length: r.length }));
		const found = await streamChunkObject(
			context.store,
			layer,
			context.scratchDir,
			async (bytes, rawOffset) => {
				// Map this piece of the layer's bytes to image offsets, then to places in the bucket's bytes. Spans that
				// follow each other in both the piece and the bucket's bytes are written together, so a layer holding the
				// bucket's own ranges takes one write per piece however many ranges it has.
				const spans: { from: number; length: number; to: number }[] = [];
				let li = rangeIndexAt(rawSpans, rawOffset);
				let done = 0;
				while (done < bytes.byteLength && li < layer.ranges.length) {
					const lr = layer.ranges[li]!;
					const inRange = rawOffset + done - layerStarts[li]!;
					const take = Math.min(lr.length - inRange, bytes.byteLength - done);
					let imageAt = lr.offset + inRange;
					const imageEnd = imageAt + take;
					let bi = rangeIndexAt(bucket.ranges, imageAt);
					while (imageAt < imageEnd && bi < bucket.ranges.length && bucket.ranges[bi]!.offset < imageEnd) {
						const br = bucket.ranges[bi]!;
						const start = Math.max(imageAt, br.offset);
						const end = Math.min(imageEnd, br.offset + br.length);
						if (start < end) {
							const from = done + (start - (lr.offset + inRange));
							const to = destOffset + bucketStarts[bi]! + (start - br.offset);
							const last = spans[spans.length - 1];
							if (last && last.from + last.length === from && last.to + last.length === to)
								last.length += end - start;
							else spans.push({ from, length: end - start, to });
						}
						imageAt = Math.max(imageAt, end);
						bi += 1;
					}
					done += take;
					li += 1;
				}
				for (const span of spans) {
					await writeAllAt(output, bytes.subarray(span.from, span.from + span.length), span.to);
				}
			},
			context.signal,
		);
		if (!found) {
			throw (
				context.missingObjectError?.(layer.dataKey) ??
				new SnapshotError({
					code: "corrupt",
					message: `Snapshot chunk "${layer.dataKey}" (bucket ${bucket.bucket}) is missing from storage.`,
					retryable: false,
				})
			);
		}
	}
	if (isWholeBucket(bucket)) return;
	const check = createHash("sha256");
	const readBuf = Buffer.allocUnsafe(Math.min(CHECK_READ_BYTES, Math.max(4096, bucket.rawBytes)));
	let checked = 0;
	while (checked < bucket.rawBytes) {
		const want = Math.min(readBuf.length, bucket.rawBytes - checked);
		const { bytesRead } = await output.read(readBuf, 0, want, destOffset + checked);
		if (bytesRead === 0) break;
		check.update(readBuf.subarray(0, bytesRead));
		checked += bytesRead;
	}
	const got = check.digest("hex");
	if (checked !== bucket.rawBytes || got !== bucket.rawSha256) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot bucket ${bucket.bucket} SHA-256 mismatch after applying its layers (expected ${bucket.rawSha256}, got ${got}).`,
			retryable: false,
		});
	}
}

/**
 * Downloads every bucket's layers in parallel, verifies every stored object and every bucket's final bytes, and writes
 * one complete standard `BDIFFv1\0` file at `outBdiffPath` (on the target image's filesystem so `blockdiffApply` can
 * use `copy_file_range` reflinks).
 */
export async function reassembleBdiffFromBuckets(
	store: SnapshotObjectStore,
	options: {
		readonly targetSize: number;
		readonly baseSize: number;
		readonly chunkSizeBytes: number;
		readonly buckets: readonly BlockdiffManifestBucket[];
		readonly outBdiffPath: string;
		readonly maxDiffBytes?: number;
		readonly concurrency?: number;
		readonly onChunkDone?: (bucket: BlockdiffManifestBucket, bytesDone: number, bytesTotal: number) => void;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	if (
		!Number.isSafeInteger(options.chunkSizeBytes) ||
		options.chunkSizeBytes < BLOCK_SIZE ||
		options.chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES ||
		options.chunkSizeBytes % BLOCK_SIZE !== 0
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Manifest declares chunkSizeBytes ${String(options.chunkSizeBytes)} outside allowed range [${BLOCK_SIZE}, ${MAX_SNAPSHOT_CHUNK_SIZE_BYTES}].`,
			retryable: false,
		});
	}

	// 1. Validate bucket ordering, per-bucket size bounds and layer coverage, the total diff limit, and build the header.
	const allRanges: BlockdiffChunkRange[] = [];
	const bucketDestOffsets: number[] = [];
	let prevBucket = -1;
	let totalRawBytes = 0;
	let totalStoredBytes = 0;

	for (const bucket of options.buckets) {
		assertBucketShape(bucket, prevBucket, options.chunkSizeBytes);
		prevBucket = bucket.bucket;
		allRanges.push(...bucket.ranges);
		bucketDestOffsets.push(totalRawBytes);
		totalRawBytes += bucket.rawBytes;
		for (const l of bucket.layers) totalStoredBytes += l.dataBytes;
		if (options.maxDiffBytes !== undefined && totalRawBytes > options.maxDiffBytes) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest total diff size (${totalRawBytes} bytes) exceeds snapshots.maxDiffBytes (${options.maxDiffBytes} bytes).`,
				retryable: false,
			});
		}
	}

	const rawHeaderLen = HEADER_FIXED_BYTES + allRanges.length * 16;
	const paddedHeaderLen = alignUp4096(rawHeaderLen);
	const headerBuf = Buffer.alloc(paddedHeaderLen, 0);
	BDIFF_MAGIC.copy(headerBuf, 0);
	headerBuf.writeBigUInt64LE(BigInt(options.targetSize), 8);
	headerBuf.writeBigUInt64LE(BigInt(options.baseSize), 16);
	headerBuf.writeBigUInt64LE(BigInt(allRanges.length), 24);
	for (let i = 0; i < allRanges.length; i += 1) {
		headerBuf.writeBigUInt64LE(BigInt(allRanges[i]!.offset), HEADER_FIXED_BYTES + i * 16);
		headerBuf.writeBigUInt64LE(BigInt(allRanges[i]!.length), HEADER_FIXED_BYTES + i * 16 + 8);
	}

	const stagingDir = dirname(options.outBdiffPath);
	const handle = await open(options.outBdiffPath, "w+", 0o600);
	let downloadedStoredBytes = 0;
	try {
		await handle.write(headerBuf, 0, headerBuf.byteLength, 0);
		if (totalRawBytes > 0) {
			await handle.truncate(paddedHeaderLen + totalRawBytes);
		}

		// The first failed bucket stops the downloads still running instead of letting them finish for nothing.
		const stop = new AbortController();
		const stopWithCaller = () => stop.abort(options.signal?.reason);
		options.signal?.addEventListener("abort", stopWithCaller, { once: true });
		if (options.signal?.aborted) stopWithCaller();
		try {
			await runBounded(
				options.buckets,
				reassembleConcurrency(options.chunkSizeBytes, options.concurrency),
				async (bucket, idx): Promise<void> => {
					try {
						await writeBucket(handle, paddedHeaderLen + bucketDestOffsets[idx]!, bucket, {
							store,
							scratchDir: stagingDir,
							signal: stop.signal,
						});
					} catch (error) {
						stop.abort(error);
						throw error;
					}
					for (const l of bucket.layers) downloadedStoredBytes += l.dataBytes;
					options.onChunkDone?.(bucket, downloadedStoredBytes, totalStoredBytes);
				},
				stop.signal,
			);
		} finally {
			options.signal?.removeEventListener("abort", stopWithCaller);
		}
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(options.outBdiffPath).catch(() => {});
		throw error;
	}
	await handle.close();
}

function corruptBucket(bucket: number, detail: string): SnapshotError {
	return new SnapshotError({
		code: "corrupt",
		message: `Manifest bucket ${bucket} ${detail}.`,
		retryable: false,
	});
}

function assertSortedRangesInBucket(
	bucket: number,
	ranges: readonly BlockdiffChunkRange[],
	bucketStart: number,
	bucketEnd: number,
	what: string,
): number {
	let sum = 0;
	let prevEnd = -1;
	for (const r of ranges) {
		if (
			!Number.isSafeInteger(r.offset) ||
			!Number.isSafeInteger(r.length) ||
			r.length <= 0 ||
			r.offset < bucketStart ||
			r.offset + r.length > bucketEnd ||
			r.offset < prevEnd
		) {
			throw corruptBucket(bucket, `contains invalid ${what} range [${r.offset}, ${r.offset + r.length})`);
		}
		prevEnd = r.offset + r.length;
		sum += r.length;
	}
	return sum;
}

/**
 * Checks one bucket's shape: strictly after `prevBucket`, ranges inside the bucket, 1 to {@link MAX_BUCKET_LAYERS}
 * layers whose ranges lie inside the bucket and cover every block of its ranges, sizes in bounds.
 */
export function assertBucketShape(bucket: BlockdiffManifestBucket, prevBucket: number, chunkSizeBytes: number): void {
	if (!Number.isSafeInteger(bucket.bucket) || bucket.bucket <= prevBucket) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Manifest buckets are not strictly ordered (${bucket.bucket} after ${prevBucket}).`,
			retryable: false,
		});
	}
	if (!Number.isSafeInteger(bucket.rawBytes) || bucket.rawBytes < 0 || bucket.rawBytes > chunkSizeBytes) {
		throw corruptBucket(
			bucket.bucket,
			`declares ${String(bucket.rawBytes)} bytes, more than chunkSizeBytes (${chunkSizeBytes})`,
		);
	}
	if (!Array.isArray(bucket.layers) || bucket.layers.length < 1 || bucket.layers.length > MAX_BUCKET_LAYERS) {
		throw corruptBucket(bucket.bucket, `must have 1 to ${MAX_BUCKET_LAYERS} layers`);
	}
	const bucketStart = bucket.bucket * chunkSizeBytes;
	const bucketEnd = bucketStart + chunkSizeBytes;
	const sumLen = assertSortedRangesInBucket(bucket.bucket, bucket.ranges, bucketStart, bucketEnd, "bucket");
	if (sumLen !== bucket.rawBytes) {
		throw corruptBucket(bucket.bucket, `rawBytes (${bucket.rawBytes}) does not match its ranges (${sumLen})`);
	}
	let layerRawTotal = 0;
	let previousGeneration = 1;
	for (const l of bucket.layers) {
		if (!Number.isSafeInteger(l.generation) || l.generation < previousGeneration) {
			throw corruptBucket(bucket.bucket, `has layers out of generation order (${String(l.generation)})`);
		}
		previousGeneration = l.generation;
		const layerLen = assertSortedRangesInBucket(bucket.bucket, l.ranges, bucketStart, bucketEnd, "layer");
		if (l.ranges.length === 0 || layerLen !== l.rawBytes) {
			throw corruptBucket(bucket.bucket, `has a layer whose rawBytes (${l.rawBytes}) does not match its ranges`);
		}
		if (
			!Number.isSafeInteger(l.dataBytes) ||
			l.dataBytes < 0 ||
			l.dataBytes > chunkSizeBytes + 1024 * 1024 ||
			(l.encoding !== "zstd" && l.encoding !== "none")
		) {
			throw corruptBucket(
				bucket.bucket,
				`has a layer of ${String(l.dataBytes)} stored bytes or encoding "${String(l.encoding)}"`,
			);
		}
		layerRawTotal += l.rawBytes;
	}
	if (layerRawTotal > 2 * chunkSizeBytes) {
		throw corruptBucket(bucket.bucket, `has layers holding ${layerRawTotal} bytes, more than twice chunkSizeBytes`);
	}
	const covered = mergeRanges(
		bucket.layers
			.flatMap((l) => l.ranges)
			.slice()
			.sort((a, b) => a.offset - b.offset),
	);
	if (subtractRanges(mergeRanges(bucket.ranges), covered).length > 0) {
		throw corruptBucket(bucket.bucket, "has blocks that no layer holds");
	}
}
