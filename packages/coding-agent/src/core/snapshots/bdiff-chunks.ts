/**
 * Fixed logical-bucket chunking and parallel reassembly of Cognition `BDIFFv1\0` files for
 * Manifest v3 cross-generation deduplication, rollback, and fork.
 *
 * Ranges are split only at fixed logical `chunkSizeBytes` boundaries (default 8 MiB, 4 KiB-aligned),
 * so an edit in one logical region never shifts chunk boundaries in other regions and unchanged
 * 8 MiB buckets produce byte-identical content-addressed chunk objects across generations.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, zstdCompress } from "node:zlib";
import {
	dataObjectKey,
	MAX_SNAPSHOT_CHUNK_SIZE_BYTES,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../snapshot-storage/index.js";
import { type ChunkDecodeLimit, streamChunkObject } from "./chunk-download.js";
import { DEFAULT_ZSTD_LEVEL } from "./compression.js";
import {
	type BlockdiffChunkRange,
	type BlockdiffManifestChunk,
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

/**
 * Parses and validates the `BDIFFv1\0` header of the file at `filePath`, read through `openFile` when given (left open)
 * so the header and the bytes read after it come from one file.
 */
export async function readBdiffHeader(filePath: string, openFile?: FileHandle): Promise<ParsedBdiffHeader> {
	const handle = openFile ?? (await open(filePath, "r"));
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
		if (openFile === undefined) await handle.close();
	}
}

/** What {@link applyBdiffInPlace} wrote. */
export interface InPlaceBdiffApply {
	readonly targetSize: number;
	readonly rangeCount: number;
	readonly diffDataBytes: number;
	/** Full backing identity of the single-link file verified on the opened descriptor after flushing. */
	readonly identity: {
		readonly dev: bigint;
		readonly ino: bigint;
		readonly size: bigint;
		readonly mtimeNs: bigint;
		readonly ctimeNs: bigint;
	};
}

/** Expected backing-file identity verified on the opened handle before writing in place. */
export interface InPlaceBdiffExpectedIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size?: bigint;
	readonly mtimeNs?: bigint;
	readonly ctimeNs?: bigint;
}

/** Most bytes of a range {@link applyBdiffInPlace} holds in memory at once. */
const IN_PLACE_BUFFER_BYTES = 1024 * 1024;

/**
 * Turns the image at `filePath` into the target of the `BDIFFv1\0` at `bdiffPath`, in place, when that file is the image
 * the diff was made against: it sets the file to the target's size, writes each range's bytes over it, and flushes it.
 * The result is byte for byte what the native `blockdiffApply` makes from the same base, as a range of zeros (a hole
 * over base data) reads back as zeros and growth reads as zeros, but only the ranges are written instead of a copy of
 * the whole base.
 *
 * The header is read and checked first, and a file whose size isn't the diff's base size is refused (`corrupt`), both
 * before anything is written. So is a path that is a link or anything but a regular file: on every system, including
 * Windows where opening can't refuse a link, the opened file must be the one the path names itself. It checks no
 * digest: the caller checks the diff before and the image after. A stop (`signal`), checked before each write, or a
 * failure partway leaves the file part-written, so apply only to a file nothing names as an image meanwhile, such as a
 * private staged copy, or a kept copy whose binding was removed first.
 */
export async function applyBdiffInPlace(
	filePath: string,
	bdiffPath: string,
	options: {
		readonly signal?: AbortSignal;
		/**
		 * The file the caller made or inspected at `filePath`: the descriptor this opens must be that very file,
		 * with no other name (and, when supplied, the exact size and timestamps), so a write never lands in a
		 * file someone else modified, linked, or renamed there.
		 */
		readonly expectFile?: InPlaceBdiffExpectedIdentity;
	} = {},
): Promise<InPlaceBdiffApply> {
	options.signal?.throwIfAborted();
	const diff = await open(bdiffPath, "r");
	try {
		// The header and the bytes of its ranges come from this one open file, which it checked is exactly their size.
		const header = await readBdiffHeader(bdiffPath, diff);
		const notRegular = () =>
			new SnapshotError({
				code: "corrupt",
				message: `"${filePath}" is not a regular file; nothing was written.`,
				retryable: false,
			});
		const noFollow = process.platform !== "win32" ? (fsConstants.O_NOFOLLOW ?? 0) : 0;
		const nonBlock = process.platform !== "win32" ? (fsConstants.O_NONBLOCK ?? 0) : 0;
		const target = await open(filePath, fsConstants.O_RDWR | noFollow | nonBlock).catch((error: unknown) => {
			const code = (error as NodeJS.ErrnoException).code;
			throw code === "ELOOP" || code === "ENXIO" ? notRegular() : error;
		});
		let identity: InPlaceBdiffApply["identity"];
		try {
			// Where opening follows a link (Windows), a link at the path shows here: the path must name the opened file itself.
			const [opened, named] = await Promise.all([target.stat({ bigint: true }), lstat(filePath, { bigint: true })]);
			if (!opened.isFile() || !named.isFile() || opened.dev !== named.dev || opened.ino !== named.ino) {
				throw notRegular();
			}
			const expected = options.expectFile;
			if (expected !== undefined) {
				if (opened.dev !== expected.dev || opened.ino !== expected.ino || opened.nlink !== 1n) {
					throw new SnapshotError({
						code: "corrupt",
						message: `"${filePath}" is no longer the file this restore made there, or has another name too; nothing was written.`,
						retryable: false,
					});
				}
				if (
					(expected.size !== undefined && opened.size !== expected.size) ||
					(expected.mtimeNs !== undefined && opened.mtimeNs !== expected.mtimeNs) ||
					(expected.ctimeNs !== undefined && opened.ctimeNs !== expected.ctimeNs)
				) {
					throw new SnapshotError({
						code: "corrupt",
						message: `"${filePath}" changed since it was inspected; nothing was written.`,
						retryable: false,
					});
				}
			} else if (opened.nlink !== 1n) {
				throw new SnapshotError({
					code: "corrupt",
					message: `"${filePath}" has ${opened.nlink} hard links; refusing to write it in place, nothing was written.`,
					retryable: false,
				});
			}
			if (opened.size !== BigInt(header.baseSize)) {
				throw new SnapshotError({
					code: "corrupt",
					message: `bdiff "${bdiffPath}" applies to a ${header.baseSize}-byte image, but "${filePath}" is ${opened.size} bytes; nothing was written.`,
					retryable: false,
				});
			}
			options.signal?.throwIfAborted();
			await target.truncate(header.targetSize);
			const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(IN_PLACE_BUFFER_BYTES, header.totalDiffBytes)));
			let source = header.dataStartOffset;
			for (const range of header.ranges) {
				for (let done = 0; done < range.length; ) {
					const length = Math.min(buffer.byteLength, range.length - done);
					await readFully(diff, buffer, 0, length, source, BDIFF_RANGE_EOF);
					options.signal?.throwIfAborted();
					await writeAllAt(target, buffer.subarray(0, length), range.offset + done);
					done += length;
					source += length;
				}
			}
			await target.datasync();
			// Verify after flushing that the pathname still names this exact single-link file (not swapped or hard-linked mid-write).
			const [afterOpened, afterNamed] = await Promise.all([
				target.stat({ bigint: true }),
				lstat(filePath, { bigint: true }),
			]);
			if (
				!afterOpened.isFile() ||
				!afterNamed.isFile() ||
				afterOpened.dev !== opened.dev ||
				afterOpened.ino !== opened.ino ||
				afterNamed.dev !== opened.dev ||
				afterNamed.ino !== opened.ino ||
				afterOpened.nlink !== 1n
			) {
				throw new SnapshotError({
					code: "corrupt",
					message: `"${filePath}" was replaced or hard-linked while applying "${bdiffPath}".`,
					retryable: false,
				});
			}
			identity = {
				dev: afterOpened.dev,
				ino: afterOpened.ino,
				size: afterOpened.size,
				mtimeNs: afterOpened.mtimeNs,
				ctimeNs: afterOpened.ctimeNs,
			};
		} finally {
			await target.close();
		}
		return {
			targetSize: header.targetSize,
			rangeCount: header.ranges.length,
			diffDataBytes: header.totalDiffBytes,
			identity,
		};
	} finally {
		await diff.close();
	}
}

export interface MaterializedBdiffChunk {
	readonly chunk: BlockdiffManifestChunk;
	/** File on disk containing the exact stored chunk bytes (when newly materialized or needed for upload). */
	readonly filePath?: string;
	/** True when this chunk's `rawSha256` + `encoding` matched an existing head chunk (skipping re-compression). */
	readonly reusedFromHead: boolean;
}

interface BucketSlice {
	readonly range: BlockdiffChunkRange;
	readonly srcFileOffset: number;
}

/**
 * The budget for the buckets a split prepares at once (see `splitBdiffIntoAlignedChunks`), counting one raw and one
 * compressed buffer per bucket: what sixteen 8 MiB buckets of dense data took before layers used 64 MiB buckets. It
 * bounds how many run at once, not the process's memory: the compressor's own workspace and copies come on top.
 */
const MAX_SPLIT_IN_FLIGHT_BYTES = 256 * 1024 * 1024;

/**
 * Waits until `bytes` more fit the MAX_SPLIT_IN_FLIGHT_BYTES budget shared by chunk rebuilds in this process, counting
 * them until the returned release is called. One request larger than the budget runs alone.
 */
const holdRebuildBytes = (() => {
	let held = 0;
	const waiting: Array<() => void> = [];
	const wake = (): void => {
		while (waiting.length > 0) waiting.shift()!();
	};
	return async (bytes: number): Promise<() => void> => {
		while (held > 0 && held + bytes > MAX_SPLIT_IN_FLIGHT_BYTES) {
			await new Promise<void>((resolve) => waiting.push(resolve));
		}
		held += bytes;
		return () => {
			held -= bytes;
			wake();
		};
	};
})();

/**
 * Splits a raw `BDIFFv1\0` file into fixed logical `chunkSizeBytes` bucket chunks, reusing
 * already-stored chunks from `previousChunks` whenever `(rawSha256, encoding)` matches so
 * unchanged regions are neither re-compressed nor re-uploaded across generations.
 */
export async function splitBdiffIntoAlignedChunks(
	rawBdiffPath: string,
	options: {
		readonly tempDir: string;
		readonly chunkSizeBytes: number;
		readonly compression: SnapshotCompressionMode;
		readonly previousChunks?: readonly BlockdiffManifestChunk[];
		readonly concurrency?: number;
		readonly signal?: AbortSignal;
	},
): Promise<{
	readonly targetSize: number;
	readonly baseSize: number;
	readonly chunks: readonly MaterializedBdiffChunk[];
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

	// Partition every range across fixed logical `[bucket * chunkSize, (bucket + 1) * chunkSize)` buckets.
	const buckets = new Map<number, BucketSlice[]>();
	let srcPos = header.dataStartOffset;
	for (const r of header.ranges) {
		let rem = r.length;
		let off = r.offset;
		while (rem > 0) {
			const bucket = Math.floor(off / chunkSize);
			const bucketEnd = (bucket + 1) * chunkSize;
			const take = Math.min(rem, bucketEnd - off);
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

	const sortedBuckets = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
	const prevByRaw = new Map<string, BlockdiffManifestChunk>();
	for (const prev of options.previousChunks ?? []) {
		if (prev.encoding === options.compression) {
			prevByRaw.set(prev.rawSha256, prev);
		}
	}

	await mkdir(options.tempDir, { recursive: true, mode: 0o700 });
	const handle = await open(rawBdiffPath, "r");
	try {
		// Each bucket in flight holds its bytes and their compressed copy: as many at once as that budget allows for the
		// largest bucket (MAX_SPLIT_IN_FLIGHT_BYTES), so large chunks of dense data don't run sixteen at a time.
		const largestBucketBytes = sortedBuckets.reduce(
			(largest, [, slices]) =>
				Math.max(
					largest,
					slices.reduce((sum, s) => sum + s.range.length, 0),
				),
			0,
		);
		const memoryBound = Math.max(1, Math.floor(MAX_SPLIT_IN_FLIGHT_BYTES / (2 * largestBucketBytes + 1024 * 1024)));
		const materialized = await runBounded(
			sortedBuckets,
			Math.min(options.concurrency ?? 16, memoryBound),
			async ([bucket, slices]): Promise<MaterializedBdiffChunk> => {
				const rawBytes = slices.reduce((sum, s) => sum + s.range.length, 0);
				const rawBuf = Buffer.alloc(rawBytes);
				let dstPos = 0;
				for (const s of slices) {
					await readFully(handle, rawBuf, dstPos, s.range.length, s.srcFileOffset, BDIFF_RANGE_EOF);
					dstPos += s.range.length;
				}

				const rawSha256 = createHash("sha256").update(rawBuf).digest("hex");
				const ranges = slices.map((s) => s.range);
				const reused = prevByRaw.get(rawSha256);
				if (reused && reused.rawBytes === rawBytes) {
					return {
						chunk: {
							bucket,
							ranges,
							dataKey: reused.dataKey,
							dataSha256: reused.dataSha256,
							dataBytes: reused.dataBytes,
							encoding: reused.encoding,
							rawSha256,
							rawBytes,
						},
						reusedFromHead: true,
					};
				}

				let storedBuf: Buffer;
				let encoding: SnapshotCompressionMode = options.compression;
				if (options.compression === "zstd") {
					storedBuf = (await zstdCompressAsync(rawBuf, {
						params: { [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_ZSTD_LEVEL },
					})) as Buffer;
				} else {
					storedBuf = rawBuf;
					encoding = "none";
				}
				const dataSha256 = sha256Bytes(storedBuf);
				const dataKey = dataObjectKey(dataSha256);
				const outPath = join(options.tempDir, `chunk-${bucket}-${dataSha256.slice(0, 16)}.bin`);
				await writeFile(outPath, storedBuf, { mode: 0o600 });

				return {
					chunk: {
						bucket,
						ranges,
						dataKey,
						dataSha256,
						dataBytes: storedBuf.byteLength,
						encoding,
						rawSha256,
						rawBytes,
					},
					filePath: outPath,
					reusedFromHead: false,
				};
			},
			options.signal,
		);

		let totalRangeCount = 0;
		let totalDiffDataBytes = 0;
		let totalStoredBytes = 0;
		for (const m of materialized) {
			totalRangeCount += m.chunk.ranges.length;
			totalDiffDataBytes += m.chunk.rawBytes;
			totalStoredBytes += m.chunk.dataBytes;
		}
		return {
			targetSize: header.targetSize,
			baseSize: header.baseSize,
			chunks: materialized,
			totalRangeCount,
			totalDiffDataBytes,
			totalStoredBytes,
		};
	} finally {
		await handle.close();
	}
}

/**
 * Re-materializes a single chunk file from `rawBdiffPath` if a reused chunk's `touch` returned false
 * (recovery if garbage collection removed the chunk after head loss).
 */
export async function materializeSingleChunkFromBdiff(
	rawBdiffPath: string,
	chunk: BlockdiffManifestChunk,
	chunkSizeBytes: number,
	tempDir: string,
): Promise<string> {
	const header = await readBdiffHeader(rawBdiffPath);
	const slices: BucketSlice[] = [];
	let srcPos = header.dataStartOffset;
	for (const r of header.ranges) {
		let rem = r.length;
		let off = r.offset;
		while (rem > 0) {
			const bucket = Math.floor(off / chunkSizeBytes);
			const bucketEnd = (bucket + 1) * chunkSizeBytes;
			const take = Math.min(rem, bucketEnd - off);
			if (bucket === chunk.bucket) {
				slices.push({ range: { offset: off, length: take }, srcFileOffset: srcPos });
			}
			off += take;
			srcPos += take;
			rem -= take;
		}
	}
	// The chunk's bytes and their compressed copy are held until written: as many rebuilds at once as a split runs.
	const release = await holdRebuildBytes(2 * chunk.rawBytes + 1024 * 1024);
	try {
		const rawBuf = Buffer.alloc(chunk.rawBytes);
		const handle = await open(rawBdiffPath, "r");
		try {
			let dstPos = 0;
			for (const s of slices) {
				await readFully(handle, rawBuf, dstPos, s.range.length, s.srcFileOffset, BDIFF_RANGE_EOF);
				dstPos += s.range.length;
			}
		} finally {
			await handle.close();
		}
		const storedBuf =
			chunk.encoding === "zstd"
				? ((await zstdCompressAsync(rawBuf, {
						params: { [zlibConstants.ZSTD_c_compressionLevel]: DEFAULT_ZSTD_LEVEL },
					})) as Buffer)
				: rawBuf;
		const outPath = join(tempDir, `rebuilt-chunk-${chunk.bucket}-${randomUUID()}.bin`);
		await writeFile(outPath, storedBuf, { mode: 0o600 });
		return outPath;
	} finally {
		release();
	}
}

/**
 * Most chunk requests in flight at once when the chunks are small. From a cloud VM, 16 parallel requests reach about
 * 0.5 GB/s and 64 about 1.4 GB/s; a request's time is mostly its round trip, whatever its size, so a stack of layers made
 * of many small chunks is bound by how many requests are in flight.
 */
export const REASSEMBLE_MAX_REQUESTS = 128;

/**
 * Bytes the downloads in flight may hold in memory together. A download holds at most its chunk's stored bytes (the
 * parts of one too large for a single request, each written in place as it arrives), or twice them where the store
 * holds whole objects (client-side encryption holds the envelope and the plaintext), plus
 * {@link REQUEST_OVERHEAD_BYTES} for its connection. A chunk that costs more than all of it, which only the largest a
 * manifest may name (64 MiB and the most zstd adds) can, downloads alone: the pool holds at most the larger of the two.
 */
const MAX_REASSEMBLE_IN_FLIGHT_BYTES = 128 * 1024 * 1024;
const REQUEST_OVERHEAD_BYTES = 256 * 1024;

/**
 * Bytes the chunks being decoded may hold together: each its zstd window and buffers, as {@link chunkDecodeBytes}
 * counts them. Decoding starts only once a chunk is downloaded, under this ceiling of its own rather than the requests'
 * budget; the chunk keeps its place among the requests until it is decoded and checked, so decodes that wait for room
 * hold back new downloads.
 */
const MAX_DECODE_IN_FLIGHT_BYTES = 32 * 1024 * 1024;

/**
 * Admits work whose costs together stay within `maxCost`, in the order it asks; work that costs more than `maxCost` on
 * its own runs alone.
 */
function costLimit(maxCost: number): ChunkDecodeLimit {
	let inUse = 0;
	let running = 0;
	const waiting: { readonly cost: number; readonly start: () => void }[] = [];
	const admit = (): void => {
		while (waiting.length > 0) {
			const next = waiting[0]!;
			if (running > 0 && inUse + next.cost > maxCost) return;
			waiting.shift();
			inUse += next.cost;
			running += 1;
			next.start();
		}
	};
	return async (bytes, run) => {
		const cost = Math.min(Math.max(0, bytes), maxCost);
		await new Promise<void>((start) => {
			waiting.push({ cost, start });
			admit();
		});
		try {
			return await run();
		} finally {
			inUse -= cost;
			running -= 1;
			admit();
		}
	};
}

/**
 * Runs `fn` over `items`, in order, with at most `maxInFlight` running at once and the `cost` of those running at most
 * `maxCost` together; an item that costs more than `maxCost` on its own runs alone. After the first failure, or once
 * `signal` aborts, it starts no new item and rejects with that failure only when the items in flight have settled, as
 * {@link runBounded} does.
 */
export async function runWithinBudget<T>(
	items: readonly T[],
	limits: { readonly maxInFlight: number; readonly maxCost: number; readonly cost: (item: T) => number },
	fn: (item: T, index: number) => Promise<void>,
	signal?: AbortSignal,
): Promise<void> {
	let next = 0;
	let inFlight = 0;
	let inFlightCost = 0;
	let failure: { readonly error: unknown } | undefined;
	await new Promise<void>((settled) => {
		let done = false;
		const pump = (): void => {
			while (failure === undefined && !signal?.aborted && next < items.length) {
				const cost = Math.min(Math.max(0, limits.cost(items[next]!)), limits.maxCost);
				if (inFlight > 0 && (inFlight >= limits.maxInFlight || inFlightCost + cost > limits.maxCost)) break;
				const index = next++;
				inFlight += 1;
				inFlightCost += cost;
				void (async () => {
					try {
						await fn(items[index]!, index);
					} catch (error) {
						failure ??= { error };
					} finally {
						inFlight -= 1;
						inFlightCost -= cost;
						pump();
					}
				})();
			}
			if (!done && inFlight === 0 && (failure !== undefined || signal?.aborted || next >= items.length)) {
				done = true;
				settled();
			}
		};
		pump();
	});
	if (failure !== undefined) throw failure.error;
	// An abort no item saw (before an empty batch, or while the last item finished) still stops the caller.
	signal?.throwIfAborted();
}

async function writeAllAt(output: FileHandle, bytes: Buffer, position: number): Promise<void> {
	let written = 0;
	while (written < bytes.byteLength) {
		const { bytesWritten } = await output.write(bytes, written, bytes.byteLength - written, position + written);
		written += bytesWritten;
	}
}

/**
 * Downloads one bucket's stored object and writes its uncompressed bytes at `destOffset` of `output` (the bucket's place
 * in the `.bdiff` data region), checking the stored and uncompressed SHA-256 on the way.
 */
export async function writeBucket(
	output: FileHandle,
	destOffset: number,
	bucket: BlockdiffManifestChunk,
	context: {
		readonly store: SnapshotObjectStore;
		readonly scratchDir: string;
		readonly signal?: AbortSignal;
		readonly decodeLimit?: ChunkDecodeLimit;
	},
): Promise<void> {
	const found = await streamChunkObject(
		context.store,
		bucket,
		context.scratchDir,
		(bytes, rawOffset) => writeAllAt(output, bytes, destOffset + rawOffset),
		context.signal,
		context.decodeLimit,
	);
	if (!found) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Snapshot chunk "${bucket.dataKey}" (bucket ${bucket.bucket}) is missing from storage.`,
			retryable: false,
		});
	}
}

/** One `.bdiff` to rebuild from stored chunks, at `outBdiffPath` (on the target image's filesystem). */
export interface ReassembledBdiff {
	readonly targetSize: number;
	readonly baseSize: number;
	readonly chunkSizeBytes: number;
	readonly chunks: readonly BlockdiffManifestChunk[];
	readonly outBdiffPath: string;
}

/** Checks a `.bdiff`'s chunks and builds its `BDIFFv1\0` header, with where each chunk's bytes go after it. */
function planReassembly(
	bdiff: ReassembledBdiff,
	maxDiffBytes: number | undefined,
): {
	readonly header: Buffer;
	readonly chunkDestOffsets: readonly number[];
	readonly totalRawBytes: number;
	readonly totalStoredBytes: number;
} {
	if (
		!Number.isSafeInteger(bdiff.chunkSizeBytes) ||
		bdiff.chunkSizeBytes < BLOCK_SIZE ||
		bdiff.chunkSizeBytes > MAX_SNAPSHOT_CHUNK_SIZE_BYTES ||
		bdiff.chunkSizeBytes % BLOCK_SIZE !== 0
	) {
		throw new SnapshotError({
			code: "corrupt",
			message: `Manifest declares chunkSizeBytes ${String(bdiff.chunkSizeBytes)} outside allowed range [${BLOCK_SIZE}, ${MAX_SNAPSHOT_CHUNK_SIZE_BYTES}].`,
			retryable: false,
		});
	}
	const allRanges: BlockdiffChunkRange[] = [];
	const chunkDestOffsets: number[] = [];
	let prevBucket = -1;
	let totalRawBytes = 0;
	let totalStoredBytes = 0;

	for (const chunk of bdiff.chunks) {
		if (!Number.isSafeInteger(chunk.bucket) || chunk.bucket <= prevBucket) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest chunks are not strictly ordered by bucket (${chunk.bucket} after ${prevBucket}).`,
				retryable: false,
			});
		}
		if (
			!Number.isSafeInteger(chunk.rawBytes) ||
			chunk.rawBytes < 0 ||
			chunk.rawBytes > bdiff.chunkSizeBytes ||
			!Number.isSafeInteger(chunk.dataBytes) ||
			chunk.dataBytes < 0 ||
			chunk.dataBytes > bdiff.chunkSizeBytes + 1024 * 1024
		) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest chunk ${chunk.bucket} declares size (${chunk.rawBytes} raw / ${chunk.dataBytes} stored) exceeding chunkSizeBytes (${bdiff.chunkSizeBytes}).`,
				retryable: false,
			});
		}
		prevBucket = chunk.bucket;
		const bucketStart = chunk.bucket * bdiff.chunkSizeBytes;
		const bucketEnd = bucketStart + bdiff.chunkSizeBytes;
		let sumLen = 0;
		let prevEnd = -1;
		for (const r of chunk.ranges) {
			if (
				!Number.isSafeInteger(r.offset) ||
				!Number.isSafeInteger(r.length) ||
				r.length <= 0 ||
				r.offset < bucketStart ||
				r.offset + r.length > bucketEnd ||
				r.offset < prevEnd
			) {
				throw new SnapshotError({
					code: "corrupt",
					message: `Manifest chunk ${chunk.bucket} contains invalid range [${r.offset}, ${r.offset + r.length}).`,
					retryable: false,
				});
			}
			prevEnd = r.offset + r.length;
			sumLen += r.length;
			allRanges.push(r);
		}
		if (sumLen !== chunk.rawBytes) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest chunk ${chunk.bucket} rawBytes mismatch (${sumLen} vs ${chunk.rawBytes}).`,
				retryable: false,
			});
		}
		chunkDestOffsets.push(totalRawBytes);
		totalRawBytes += chunk.rawBytes;
		totalStoredBytes += chunk.dataBytes;
		if (maxDiffBytes !== undefined && totalRawBytes > maxDiffBytes) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest total diff size (${totalRawBytes} bytes) exceeds snapshots.maxDiffBytes (${maxDiffBytes} bytes).`,
				retryable: false,
			});
		}
	}

	const rawHeaderLen = HEADER_FIXED_BYTES + allRanges.length * 16;
	const header = Buffer.alloc(alignUp4096(rawHeaderLen), 0);
	BDIFF_MAGIC.copy(header, 0);
	header.writeBigUInt64LE(BigInt(bdiff.targetSize), 8);
	header.writeBigUInt64LE(BigInt(bdiff.baseSize), 16);
	header.writeBigUInt64LE(BigInt(allRanges.length), 24);
	for (let i = 0; i < allRanges.length; i += 1) {
		header.writeBigUInt64LE(BigInt(allRanges[i]!.offset), HEADER_FIXED_BYTES + i * 16);
		header.writeBigUInt64LE(BigInt(allRanges[i]!.length), HEADER_FIXED_BYTES + i * 16 + 8);
	}
	return { header, chunkDestOffsets, totalRawBytes, totalStoredBytes };
}

/**
 * Downloads all manifest chunks in parallel, verifies every chunk's stored SHA-256 and uncompressed
 * `rawSha256`, and writes one complete standard `BDIFFv1\0` file at `outBdiffPath` (on the target
 * image's filesystem so `blockdiffApply` can use `copy_file_range` reflinks).
 */
export async function reassembleBdiffFromChunks(
	store: SnapshotObjectStore,
	options: ReassembledBdiff & {
		readonly maxDiffBytes?: number;
		readonly concurrency?: number;
		readonly onChunkDone?: (chunk: BlockdiffManifestChunk, bytesDone: number, bytesTotal: number) => void;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	await reassembleBdiffsFromChunks(store, { ...options, bdiffs: [options] });
}

/**
 * Rebuilds several `.bdiff` files (a stack's layers) from their stored chunks in one pool: every chunk of every file is
 * downloaded and checked against its stored and uncompressed SHA-256, with as many requests in flight as the chunks'
 * stored sizes fit in a memory budget (at most {@link REASSEMBLE_MAX_REQUESTS}). The first failure stops the downloads
 * still running and removes every file it was writing.
 */
export async function reassembleBdiffsFromChunks(
	store: SnapshotObjectStore,
	options: {
		readonly bdiffs: readonly ReassembledBdiff[];
		readonly maxDiffBytes?: number;
		readonly concurrency?: number;
		readonly onChunkDone?: (chunk: BlockdiffManifestChunk, bytesDone: number, bytesTotal: number) => void;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	const plans = options.bdiffs.map((bdiff) => planReassembly(bdiff, options.maxDiffBytes));
	const totalStoredBytes = plans.reduce((sum, plan) => sum + plan.totalStoredBytes, 0);
	const handles: FileHandle[] = [];
	let downloadedStoredBytes = 0;
	try {
		for (const [index, bdiff] of options.bdiffs.entries()) {
			const handle = await open(bdiff.outBdiffPath, "w", 0o600);
			handles.push(handle);
			const plan = plans[index]!;
			await handle.write(plan.header, 0, plan.header.byteLength, 0);
			if (plan.totalRawBytes > 0) await handle.truncate(plan.header.byteLength + plan.totalRawBytes);
		}
		const jobs = options.bdiffs.flatMap((bdiff, file) =>
			bdiff.chunks.map((chunk, index) => ({
				file,
				chunk,
				destOffset: plans[file]!.header.byteLength + plans[file]!.chunkDestOffsets[index]!,
			})),
		);

		// The first failed bucket stops the downloads still running instead of letting them finish for nothing.
		const stop = new AbortController();
		const decodeLimit = costLimit(MAX_DECODE_IN_FLIGHT_BYTES);
		const stopWithCaller = () => stop.abort(options.signal?.reason);
		options.signal?.addEventListener("abort", stopWithCaller, { once: true });
		if (options.signal?.aborted) stopWithCaller();
		try {
			await runWithinBudget(
				jobs,
				{
					maxInFlight: options.concurrency ?? REASSEMBLE_MAX_REQUESTS,
					maxCost: MAX_REASSEMBLE_IN_FLIGHT_BYTES,
					cost: (job) => (store.materializesReads === true ? 2 : 1) * job.chunk.dataBytes + REQUEST_OVERHEAD_BYTES,
				},
				async (job): Promise<void> => {
					try {
						await writeBucket(handles[job.file]!, job.destOffset, job.chunk, {
							store,
							scratchDir: dirname(options.bdiffs[job.file]!.outBdiffPath),
							signal: stop.signal,
							decodeLimit,
						});
						downloadedStoredBytes += job.chunk.dataBytes;
						options.onChunkDone?.(job.chunk, downloadedStoredBytes, totalStoredBytes);
					} catch (error) {
						stop.abort(error);
						throw error;
					}
				},
				stop.signal,
			);
		} finally {
			options.signal?.removeEventListener("abort", stopWithCaller);
		}
	} catch (error) {
		await closeAll(handles);
		for (const bdiff of options.bdiffs.slice(0, handles.length)) await unlink(bdiff.outBdiffPath).catch(() => {});
		throw error;
	}
	try {
		await closeAll(handles, true);
	} catch (error) {
		for (const bdiff of options.bdiffs) await unlink(bdiff.outBdiffPath).catch(() => {});
		throw error;
	}
}

/** Closes every handle, even after one fails to close; with `rethrow`, then throws the first failure. */
async function closeAll(handles: readonly FileHandle[], rethrow = false): Promise<void> {
	let failure: { readonly error: unknown } | undefined;
	for (const handle of handles) {
		try {
			await handle.close();
		} catch (error) {
			failure ??= { error };
		}
	}
	if (rethrow && failure !== undefined) throw failure.error;
}
