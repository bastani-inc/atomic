/**
 * Fixed logical-bucket chunking and parallel reassembly of Cognition `BDIFFv1\0` files for
 * Manifest v3 cross-generation deduplication, rollback, and fork.
 *
 * Ranges are split only at fixed logical `chunkSizeBytes` boundaries (default 8 MiB, 4 KiB-aligned),
 * so an edit in one logical region never shifts chunk boundaries in other regions and unchanged
 * 8 MiB buckets produce byte-identical content-addressed chunk objects across generations.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, zstdCompress } from "node:zlib";
import {
	dataObjectKey,
	MAX_SNAPSHOT_CHUNK_SIZE_BYTES,
	type SnapshotObjectStore,
	sha256Bytes,
} from "../snapshot-storage/index.js";
import { DEFAULT_ZSTD_LEVEL, decompressFileZstd } from "./compression.js";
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
const REASSEMBLE_STREAM_COPY_BYTES = 1024 * 1024;
const MAX_REASSEMBLE_IN_FLIGHT_BYTES = 32 * 1024 * 1024;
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
		const prefix = Buffer.allocUnsafe(HEADER_FIXED_BYTES);
		await handle.read(prefix, 0, HEADER_FIXED_BYTES, 0);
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
			const table = Buffer.allocUnsafe(rangeCount * 16);
			await handle.read(table, 0, table.byteLength, HEADER_FIXED_BYTES);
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
		const materialized = await runBounded(
			sortedBuckets,
			options.concurrency ?? 16,
			async ([bucket, slices]): Promise<MaterializedBdiffChunk> => {
				const rawBytes = slices.reduce((sum, s) => sum + s.range.length, 0);
				const rawBuf = Buffer.allocUnsafe(rawBytes);
				let dstPos = 0;
				for (const s of slices) {
					let readTotal = 0;
					while (readTotal < s.range.length) {
						const { bytesRead } = await handle.read(
							rawBuf,
							dstPos + readTotal,
							s.range.length - readTotal,
							s.srcFileOffset + readTotal,
						);
						if (bytesRead === 0) {
							throw new SnapshotError({
								code: "corrupt",
								message: "Unexpected EOF reading bdiff range.",
								retryable: false,
							});
						}
						readTotal += bytesRead;
					}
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
	const rawBuf = Buffer.allocUnsafe(chunk.rawBytes);
	const handle = await open(rawBdiffPath, "r");
	try {
		let dstPos = 0;
		for (const s of slices) {
			let readTotal = 0;
			while (readTotal < s.range.length) {
				const { bytesRead } = await handle.read(
					rawBuf,
					dstPos + readTotal,
					s.range.length - readTotal,
					s.srcFileOffset + readTotal,
				);
				if (bytesRead === 0) break;
				readTotal += bytesRead;
			}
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
}

/**
 * Downloads all manifest chunks in parallel, verifies every chunk's stored SHA-256 and uncompressed
 * `rawSha256`, and writes one complete standard `BDIFFv1\0` file at `outBdiffPath` (on the target
 * image's filesystem so `blockdiffApply` can use `copy_file_range` reflinks).
 */
export async function reassembleBdiffFromChunks(
	store: SnapshotObjectStore,
	options: {
		readonly targetSize: number;
		readonly baseSize: number;
		readonly chunkSizeBytes: number;
		readonly chunks: readonly BlockdiffManifestChunk[];
		readonly outBdiffPath: string;
		readonly maxDiffBytes?: number;
		readonly concurrency?: number;
		readonly onChunkDone?: (chunk: BlockdiffManifestChunk, bytesDone: number, bytesTotal: number) => void;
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

	// 1. Validate chunk ordering, per-chunk size bounds, total diff limit, and build `BDIFFv1\0` header.
	const allRanges: BlockdiffChunkRange[] = [];
	const chunkDestOffsets: number[] = [];
	let prevBucket = -1;
	let totalRawBytes = 0;
	let totalStoredBytes = 0;

	for (const chunk of options.chunks) {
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
			chunk.rawBytes > options.chunkSizeBytes ||
			!Number.isSafeInteger(chunk.dataBytes) ||
			chunk.dataBytes < 0 ||
			chunk.dataBytes > options.chunkSizeBytes + 1024 * 1024
		) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Manifest chunk ${chunk.bucket} declares size (${chunk.rawBytes} raw / ${chunk.dataBytes} stored) exceeding chunkSizeBytes (${options.chunkSizeBytes}).`,
				retryable: false,
			});
		}
		prevBucket = chunk.bucket;
		const bucketStart = chunk.bucket * options.chunkSizeBytes;
		const bucketEnd = bucketStart + options.chunkSizeBytes;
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
	const handle = await open(options.outBdiffPath, "w", 0o600);
	let downloadedStoredBytes = 0;
	const memoryBoundedConcurrency = Math.min(
		options.concurrency ?? 16,
		Math.max(
			1,
			Math.floor(MAX_REASSEMBLE_IN_FLIGHT_BYTES / Math.max(REASSEMBLE_STREAM_COPY_BYTES, options.chunkSizeBytes)),
		),
	);
	try {
		await handle.write(headerBuf, 0, headerBuf.byteLength, 0);
		if (totalRawBytes > 0) {
			await handle.truncate(paddedHeaderLen + totalRawBytes);
		}

		await runBounded(
			options.chunks,
			memoryBoundedConcurrency,
			async (chunk, idx): Promise<void> => {
				// Stream download -> bounded streaming decompression -> fixed 1 MiB copy into output .bdiff
				// so peak RSS stays strictly bounded regardless of chunk size or compression ratio.
				const storedTmp = join(stagingDir, `.chunk-in-${process.pid}-${idx}-${randomUUID()}.tmp`);
				const rawTmp = join(stagingDir, `.chunk-raw-${process.pid}-${idx}-${randomUUID()}.tmp`);
				try {
					// A scratch copy removed below: flushing it to disk would only slow every chunk down.
					const found = await store.getToFile(chunk.dataKey, storedTmp, {
						expectedSha256: chunk.dataSha256,
						sync: false,
						signal: options.signal,
					});
					if (!found) {
						throw new SnapshotError({
							code: "corrupt",
							message: `Snapshot chunk "${chunk.dataKey}" (bucket ${chunk.bucket}) is missing from storage.`,
							retryable: false,
						});
					}

					let rawSourcePath: string;
					if (chunk.encoding === "zstd") {
						let decompressed: { readonly sha256: string; readonly size: number };
						try {
							decompressed = await decompressFileZstd(storedTmp, rawTmp, {
								maxOutputBytes: chunk.rawBytes,
								signal: options.signal,
							});
						} catch (error) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Failed to decompress snapshot chunk "${chunk.dataKey}": ${error instanceof Error ? error.message : String(error)}`,
								retryable: false,
								cause: error,
							});
						}
						if (decompressed.size !== chunk.rawBytes) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Decompressed chunk "${chunk.dataKey}" size mismatch (expected ${chunk.rawBytes}, got ${decompressed.size}).`,
								retryable: false,
							});
						}
						if (decompressed.sha256 !== chunk.rawSha256) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Decompressed chunk "${chunk.dataKey}" SHA-256 mismatch (expected ${chunk.rawSha256}, got ${decompressed.sha256}).`,
								retryable: false,
							});
						}
						rawSourcePath = rawTmp;
					} else {
						if (chunk.dataSha256 !== chunk.rawSha256) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Uncompressed chunk "${chunk.dataKey}" SHA-256 mismatch (expected ${chunk.rawSha256}, got ${chunk.dataSha256}).`,
								retryable: false,
							});
						}
						rawSourcePath = storedTmp;
					}

					const srcHandle = await open(rawSourcePath, "r");
					try {
						const srcStat = await srcHandle.stat();
						if (srcStat.size !== chunk.rawBytes) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Chunk "${chunk.dataKey}" byte length mismatch (expected ${chunk.rawBytes}, got ${srcStat.size}).`,
								retryable: false,
							});
						}
						const copyBuf = Buffer.allocUnsafe(
							Math.min(REASSEMBLE_STREAM_COPY_BYTES, Math.max(4096, chunk.rawBytes)),
						);
						const baseOffset = paddedHeaderLen + chunkDestOffsets[idx]!;
						let copied = 0;
						while (copied < chunk.rawBytes) {
							const want = Math.min(copyBuf.length, chunk.rawBytes - copied);
							const { bytesRead } = await srcHandle.read(copyBuf, 0, want, copied);
							if (bytesRead === 0) break;
							let written = 0;
							while (written < bytesRead) {
								const res = await handle.write(
									copyBuf,
									written,
									bytesRead - written,
									baseOffset + copied + written,
								);
								written += res.bytesWritten;
							}
							copied += bytesRead;
						}
						if (copied !== chunk.rawBytes) {
							throw new SnapshotError({
								code: "corrupt",
								message: `Chunk "${chunk.dataKey}" truncated during reassembly (${copied} vs ${chunk.rawBytes}).`,
								retryable: false,
							});
						}
					} finally {
						await srcHandle.close();
					}
					downloadedStoredBytes += chunk.dataBytes;
					options.onChunkDone?.(chunk, downloadedStoredBytes, totalStoredBytes);
				} finally {
					await unlink(storedTmp).catch(() => {});
					await unlink(rawTmp).catch(() => {});
				}
			},
			options.signal,
		);
	} catch (error) {
		await handle.close().catch(() => {});
		await unlink(options.outBdiffPath).catch(() => {});
		throw error;
	}
	await handle.close();
}
