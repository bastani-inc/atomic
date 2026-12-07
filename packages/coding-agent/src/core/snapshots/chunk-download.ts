/**
 * Downloads one stored snapshot chunk object and hands its uncompressed bytes, in order, to the caller as they are
 * decompressed, so the bytes land in their final place in one write instead of going through a temporary raw file
 * and a second copy.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress, constants as zlibConstants } from "node:zlib";
import type { SnapshotObjectStore } from "../snapshot-storage/index.js";
import {
	ZSTD_DECOMPRESS_OUTPUT_BYTES,
	ZSTD_DECOMPRESS_READ_BYTES,
	ZSTD_DECOMPRESS_WINDOW_LOG_MAX,
} from "./compression.js";
import { type SnapshotCompressionMode, SnapshotError } from "./types.js";

/** Bytes read per call when an uncompressed chunk object is handed on. */
const RAW_READ_BYTES = 1024 * 1024;

/** What a manifest records about one stored chunk object. */
export interface StoredChunkObject {
	readonly dataKey: string;
	readonly dataSha256: string;
	readonly dataBytes: number;
	readonly encoding: SnapshotCompressionMode;
	readonly rawSha256: string;
	readonly rawBytes: number;
}

/** The window Atomic's own chunk frames ask for, 512 KiB, whatever their size: zstd's at level 1. */
const OWN_FRAME_WINDOW_LOG = 19;

/**
 * The largest zstd window a chunk's frames may ask for: the smallest power of two that holds its uncompressed bytes,
 * but never less than Atomic's own frames ask for, and never more than {@link ZSTD_DECOMPRESS_WINDOW_LOG_MAX}. A frame
 * that asks for more is refused as damaged instead of making the decoder allocate the larger window.
 */
export function chunkZstdWindowLog(rawBytes: number): number {
	const fits = Math.ceil(Math.log2(Math.max(1, rawBytes)));
	return Math.min(ZSTD_DECOMPRESS_WINDOW_LOG_MAX, Math.max(OWN_FRAME_WINDOW_LOG, fits));
}

/** What zstd's decoder holds besides its window: its context and the block it is decoding, rounded up. */
const ZSTD_DECODER_OVERHEAD_BYTES = 512 * 1024;

/**
 * The memory decoding `chunk` is charged against a decoding budget, which schedules decodes by the buffers they hold:
 * its zstd window and the decoder's own state; the 1 MiB read being decoded and the next one read ahead; and three
 * 256 KiB pieces of output (the one being written, the next one queued, and the one being decoded into). Uncompressed,
 * its one 1 MiB read.
 */
export function chunkDecodeBytes(chunk: Pick<StoredChunkObject, "encoding" | "rawBytes">): number {
	return chunk.encoding === "zstd"
		? 2 ** chunkZstdWindowLog(chunk.rawBytes) +
				ZSTD_DECODER_OVERHEAD_BYTES +
				2 * ZSTD_DECOMPRESS_READ_BYTES +
				3 * ZSTD_DECOMPRESS_OUTPUT_BYTES
		: RAW_READ_BYTES;
}

/** Runs one chunk's decoding once the memory it holds, `bytes`, fits the caller's budget. */
export type ChunkDecodeLimit = <T>(bytes: number, decode: () => Promise<T>) => Promise<T>;

/** Receives a piece of a chunk's uncompressed bytes and the piece's offset within them; the next piece waits for it. */
export type ChunkRawBytesSink = (bytes: Buffer, rawOffset: number) => Promise<void>;

/** Carries an error the caller's sink threw through the decompression pipeline, so it reaches the caller unchanged. */
class SinkFailure extends Error {
	readonly original: unknown;
	constructor(original: unknown) {
		super("The chunk's bytes could not be written");
		this.original = original;
	}
}

/** A chunk that decompresses to more bytes than the manifest records for it. */
class OversizeChunk extends Error {}

function corruptChunk(message: string, cause?: unknown): SnapshotError {
	return new SnapshotError({ code: "corrupt", message, retryable: false, ...(cause !== undefined ? { cause } : {}) });
}

async function handOnZstd(
	storedPath: string,
	chunk: StoredChunkObject,
	handOn: (piece: Buffer) => Promise<void>,
	signal: AbortSignal | undefined,
): Promise<void> {
	try {
		await pipeline(
			createReadStream(storedPath, { highWaterMark: ZSTD_DECOMPRESS_READ_BYTES }),
			createZstdDecompress({
				chunkSize: ZSTD_DECOMPRESS_OUTPUT_BYTES,
				params: { [zlibConstants.ZSTD_d_windowLogMax]: chunkZstdWindowLog(chunk.rawBytes) },
			}),
			async (pieces: AsyncIterable<Buffer>) => {
				for await (const piece of pieces) await handOn(piece);
			},
			...(signal ? [{ signal }] : []),
		);
	} catch (error) {
		if (error instanceof SinkFailure) throw error.original;
		if (signal?.aborted) throw error;
		throw corruptChunk(
			`Failed to decompress snapshot chunk "${chunk.dataKey}": ${error instanceof Error ? error.message : String(error)}`,
			error,
		);
	}
}

async function handOnRaw(
	storedPath: string,
	handOn: (piece: Buffer) => Promise<void>,
	signal: AbortSignal | undefined,
): Promise<void> {
	const file = await open(storedPath, "r");
	try {
		const buffer = Buffer.allocUnsafe(RAW_READ_BYTES);
		let position = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, position);
			if (bytesRead === 0) return;
			await handOn(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
	} finally {
		await file.close();
	}
}

/**
 * Downloads `chunk` into `scratchDir` (checked against `dataSha256`), then streams its uncompressed bytes to `onRaw` in
 * order and checks that they are exactly `rawBytes` long with SHA-256 `rawSha256`. Returns `false`, having called
 * `onRaw` never, when storage has no such object. `onRaw` may already have received bytes when a later check fails,
 * so the caller discards what it wrote on any error. The downloaded file is removed whatever happens. Decoding holds
 * at most {@link chunkDecodeBytes}, and starts once `decodeLimit`, when given, admits it.
 */
export async function streamChunkObject(
	store: SnapshotObjectStore,
	chunk: StoredChunkObject,
	scratchDir: string,
	onRaw: ChunkRawBytesSink,
	signal?: AbortSignal,
	decodeLimit?: ChunkDecodeLimit,
): Promise<boolean> {
	if (chunk.encoding !== "zstd" && chunk.dataSha256 !== chunk.rawSha256) {
		throw corruptChunk(
			`Uncompressed chunk "${chunk.dataKey}" SHA-256 mismatch (expected ${chunk.rawSha256}, got ${chunk.dataSha256}).`,
		);
	}
	const storedPath = join(scratchDir, `.chunk-in-${process.pid}-${randomUUID()}.tmp`);
	try {
		// A scratch copy removed below: flushing it to disk would only slow every chunk down.
		const found = await store.getToFile(chunk.dataKey, storedPath, {
			expectedSha256: chunk.dataSha256,
			sizeBytes: chunk.dataBytes,
			sync: false,
			signal,
		});
		if (!found) return false;
		const hash = createHash("sha256");
		let rawOffset = 0;
		const handOn = async (piece: Buffer): Promise<void> => {
			if (rawOffset + piece.byteLength > chunk.rawBytes) {
				throw new OversizeChunk(`Decompressed .bdiff exceeded maximum allowed size (${chunk.rawBytes} bytes).`);
			}
			hash.update(piece);
			try {
				await onRaw(piece, rawOffset);
			} catch (error) {
				throw new SinkFailure(error);
			}
			rawOffset += piece.byteLength;
		};
		const decode = async (): Promise<void> => {
			if (chunk.encoding === "zstd") {
				await handOnZstd(storedPath, chunk, handOn, signal);
				return;
			}
			try {
				await handOnRaw(storedPath, handOn, signal);
			} catch (error) {
				if (error instanceof SinkFailure) throw error.original;
				if (!(error instanceof OversizeChunk)) throw error;
				throw corruptChunk(
					`Chunk "${chunk.dataKey}" byte length mismatch (expected ${chunk.rawBytes}, got more).`,
					error,
				);
			}
		};
		await (decodeLimit === undefined ? decode() : decodeLimit(chunkDecodeBytes(chunk), decode));
		if (rawOffset !== chunk.rawBytes) {
			throw corruptChunk(
				chunk.encoding === "zstd"
					? `Decompressed chunk "${chunk.dataKey}" size mismatch (expected ${chunk.rawBytes}, got ${rawOffset}).`
					: `Chunk "${chunk.dataKey}" byte length mismatch (expected ${chunk.rawBytes}, got ${rawOffset}).`,
			);
		}
		const rawSha256 = hash.digest("hex");
		if (rawSha256 !== chunk.rawSha256) {
			throw corruptChunk(
				`Decompressed chunk "${chunk.dataKey}" SHA-256 mismatch (expected ${chunk.rawSha256}, got ${rawSha256}).`,
			);
		}
		return true;
	} finally {
		await unlink(storedPath).catch(() => {});
	}
}
