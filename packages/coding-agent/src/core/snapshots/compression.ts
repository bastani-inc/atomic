/**
 * Zstd compression and decompression of disk-image `.bdiff` files (Node 24 built-in `node:zlib`,
 * zero external dependencies) plus SHA-256 hashing of files and open descriptors.
 *
 * Compression never runs zstd's own worker threads inside a Node stream: with `ZSTD_c_nbWorkers`
 * set, `ZSTD_compressStream2` can return before it consumes its input, and the `node:zlib` stream
 * then ends early and fails with `ERR_STREAM_PUSH_AFTER_EOF`. Instead the input is cut into
 * fixed segments that are compressed in parallel as independent zstd frames and written in order,
 * as `pzstd` does. A zstd stream may hold any number of frames, and `decompressFileZstd` reads them
 * all.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, read } from "node:fs";
import { type FileHandle, mkdir, open, rename, unlink } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { createZstdDecompress, constants as zlibConstants, zstdCompress } from "node:zlib";
import { SnapshotError } from "./types.js";

export const DEFAULT_ZSTD_LEVEL = 1;

/** Input bytes compressed as one independent zstd frame. */
const ZSTD_SEGMENT_BYTES = 8 * 1024 * 1024;
/** Bytes read per call while hashing. */
const HASH_READ_BYTES = 1024 * 1024;
/** Output buffer size for each frame; one segment usually compresses into a few of these. */
const ZSTD_OUTPUT_CHUNK_BYTES = 1024 * 1024;
/** Compressed bytes read per call while decompressing. */
export const ZSTD_DECOMPRESS_READ_BYTES = 1024 * 1024;
/** Decompressed bytes handed on per piece, so the size limit is checked at least this often. */
export const ZSTD_DECOMPRESS_OUTPUT_BYTES = 256 * 1024;
/**
 * Largest zstd window a decompression accepts: 8 MiB (`2 ** 23`). Atomic writes every frame at level 1, whose window
 * is 512 KiB, so its own frames always fit; a frame that asks for more is refused instead of making the decoder
 * allocate up to 128 MiB.
 */
export const ZSTD_DECOMPRESS_WINDOW_LOG_MAX = 23;

const zstdCompressAsync = promisify(zstdCompress);
const readFd = promisify(read);

/**
 * Up to 4 segments at once, one per core, leaving at least one thread of the libuv pool (4 threads
 * unless `UV_THREADPOOL_SIZE` says otherwise) free for the file system calls the rest of the process makes.
 */
function defaultZstdWorkers(): number {
	const configuredPool = Number.parseInt(process.env.UV_THREADPOOL_SIZE ?? "", 10);
	const pool = Number.isSafeInteger(configuredPool) && configuredPool > 0 ? configuredPool : 4;
	return Math.max(1, Math.min(4, availableParallelism(), pool - 1));
}

function abortReason(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Aborted");
}

export interface StreamHashResult {
	readonly size: number;
	readonly sha256: string;
}

type ReadAt = (buffer: Buffer, length: number, position: number) => Promise<number>;

async function sha256FromReader(readAt: ReadAt, signal?: AbortSignal, limitBytes?: number): Promise<StreamHashResult> {
	const hash = createHash("sha256");
	const buffer = Buffer.allocUnsafe(HASH_READ_BYTES);
	let size = 0;
	for (;;) {
		if (signal?.aborted) {
			throw abortReason(signal);
		}
		const length = limitBytes === undefined ? buffer.byteLength : Math.min(buffer.byteLength, limitBytes + 1 - size);
		const bytesRead = await readAt(buffer, length, size);
		if (bytesRead === 0) {
			return { size, sha256: hash.digest("hex") };
		}
		hash.update(buffer.subarray(0, bytesRead));
		size += bytesRead;
		if (limitBytes !== undefined && size > limitBytes) {
			return { size, sha256: hash.digest("hex") };
		}
	}
}

/**
 * Computes exact byte length and lowercase hex SHA-256 of an already-open read-only `fd` from its
 * first byte, without reopening any path. The descriptor stays open whatever happens: the caller
 * owns it and closes it. With `limitBytes`, it stops after reading one byte past the limit: a `size`
 * over `limitBytes` then means only that the file is longer, and `sha256` covers what was read.
 */
export async function sha256FdStreaming(
	fd: number,
	signal?: AbortSignal,
	options: { readonly limitBytes?: number } = {},
): Promise<StreamHashResult> {
	return sha256FromReader(
		async (buffer, length, position) => (await readFd(fd, buffer, 0, length, position)).bytesRead,
		signal,
		options.limitBytes,
	);
}

/** Computes exact byte length and lowercase hex SHA-256 of `filePath`, reading it in bounded pieces. */
export async function sha256FileStreaming(filePath: string, signal?: AbortSignal): Promise<StreamHashResult> {
	if (signal?.aborted) {
		throw abortReason(signal);
	}
	const file = await open(filePath, "r");
	try {
		return await sha256FromReader(
			async (buffer, length, position) => (await file.read(buffer, 0, length, position)).bytesRead,
			signal,
		);
	} finally {
		await file.close();
	}
}

async function readUpTo(file: FileHandle, buffer: Buffer, position: number): Promise<number> {
	let filled = 0;
	while (filled < buffer.byteLength) {
		const { bytesRead } = await file.read(buffer, filled, buffer.byteLength - filled, position + filled);
		if (bytesRead === 0) {
			break;
		}
		filled += bytesRead;
	}
	return filled;
}

async function writeAll(file: FileHandle, bytes: Buffer): Promise<void> {
	let written = 0;
	while (written < bytes.byteLength) {
		const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written);
		written += bytesWritten;
	}
}

interface PendingFrame {
	readonly segment: Buffer;
	readonly frame: Promise<Buffer>;
}

/**
 * Compresses `srcPath` with zstd (default fast level 1) into a sibling temporary file and renames it
 * to `destPath`, returning the exact compressed byte length and SHA-256 of the bytes written.
 *
 * The input is read in 8 MiB segments. Up to `workers` segments (a positive whole number; default: up
 * to 4, one per core, and one fewer than the libuv thread pool) are compressed at once on the libuv
 * thread pool, each as an independent single-threaded zstd frame, and frames are written in input
 * order. No more than `workers + 1` segments are held in memory, whatever the input size. The output
 * bytes do not depend on `workers`. Empty input produces one empty frame. High levels (19 and up)
 * keep pool threads busy for seconds per segment, which delays other file system calls in the process.
 *
 * With `expectedRawSha256`, the bytes read must hash to it, or the call fails with a `corrupt` error.
 * On any failure, including a `signal` aborted before the output is renamed into place, no output or
 * temporary file is left.
 */
export async function compressFileZstd(
	srcPath: string,
	destPath: string,
	options: {
		readonly level?: number;
		readonly workers?: number;
		readonly signal?: AbortSignal;
		readonly expectedRawSha256?: string;
	} = {},
): Promise<StreamHashResult> {
	const workers = options.workers ?? defaultZstdWorkers();
	if (!Number.isSafeInteger(workers) || workers < 1) {
		throw new RangeError(`zstd workers must be a positive whole number (got ${workers}).`);
	}
	await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
	const tmpPath = join(dirname(destPath), `.atomic-zst-${process.pid}-${randomUUID()}.tmp`);
	const { signal, expectedRawSha256 } = options;
	const zstdOptions = {
		chunkSize: ZSTD_OUTPUT_CHUNK_BYTES,
		params: { [zlibConstants.ZSTD_c_compressionLevel]: options.level ?? DEFAULT_ZSTD_LEVEL },
	};
	const rawHash = expectedRawSha256 === undefined ? undefined : createHash("sha256");
	const hash = createHash("sha256");
	const pending: PendingFrame[] = [];
	const spare: Buffer[] = [];
	let size = 0;
	let source: FileHandle | undefined;
	let output: FileHandle | undefined;
	let ownsTemp = false;

	try {
		if (signal?.aborted) {
			throw abortReason(signal);
		}
		source = await open(srcPath, "r");
		output = await open(tmpPath, "wx", 0o600);
		ownsTemp = true;
		let position = 0;
		let inputEnded = false;
		while (!inputEnded || pending.length > 0) {
			while (!inputEnded && pending.length < workers) {
				if (signal?.aborted) {
					throw abortReason(signal);
				}
				const segment = spare.pop() ?? Buffer.allocUnsafe(ZSTD_SEGMENT_BYTES);
				const filled = await readUpTo(source, segment, position);
				inputEnded = filled < segment.byteLength;
				if (filled === 0 && position > 0) {
					break;
				}
				position += filled;
				const input = segment.subarray(0, filled);
				rawHash?.update(input);
				const frame = zstdCompressAsync(input, zstdOptions);
				frame.catch(() => {});
				pending.push({ segment, frame });
			}
			const next = pending[0];
			if (next === undefined) {
				break;
			}
			const frame = await next.frame;
			pending.shift();
			spare.push(next.segment);
			if (signal?.aborted) {
				throw abortReason(signal);
			}
			await writeAll(output, frame);
			hash.update(frame);
			size += frame.byteLength;
		}

		if (rawHash !== undefined) {
			const rawSha256 = rawHash.digest("hex");
			if (rawSha256 !== expectedRawSha256) {
				throw new SnapshotError({
					code: "corrupt",
					message: `The .bdiff file changed while it was being compressed (expected SHA-256 ${expectedRawSha256}, read ${rawSha256}); nothing was written.`,
					retryable: false,
				});
			}
		}
		await output.close();
		output = undefined;
		if (signal?.aborted) {
			throw abortReason(signal);
		}
		await rename(tmpPath, destPath);
		return { size, sha256: hash.digest("hex") };
	} catch (error) {
		await Promise.allSettled(pending.map((entry) => entry.frame));
		await output?.close().catch(() => {});
		if (ownsTemp) {
			await unlink(tmpPath).catch(() => {});
		}
		throw error;
	} finally {
		await source?.close().catch(() => {});
	}
}

/**
 * Streams a zstd-compressed `.bdiff` at `srcPath` (one frame or several in a row, as
 * `compressFileZstd` writes) to `destPath` (kept on the caller's chosen
 * filesystem so `blockdiffApply` can reflink), enforcing `maxOutputBytes` against decompression
 * bombs and verifying `expectedRawSha256` before atomic rename. An aborted `signal` rejects with its
 * reason and leaves no output or temporary file. Memory stays bounded whatever the input: a 1 MiB read, the
 * decoder's window (frames asking for more than 8 MiB are refused) and 256 KiB pieces of output.
 */
export async function decompressFileZstd(
	srcPath: string,
	destPath: string,
	options: {
		readonly maxOutputBytes: number;
		readonly expectedRawSha256?: string;
		readonly signal?: AbortSignal;
	},
): Promise<StreamHashResult> {
	await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
	const tmpPath = join(dirname(destPath), `.atomic-unzst-${process.pid}-${randomUUID()}.tmp`);
	const hash = createHash("sha256");
	let size = 0;
	let output: FileHandle | undefined;
	let ownsTemp = false;

	try {
		output = await open(tmpPath, "wx", 0o600);
		ownsTemp = true;
		const sink = output;
		await pipeline(
			createReadStream(srcPath, { highWaterMark: ZSTD_DECOMPRESS_READ_BYTES }),
			createZstdDecompress({
				chunkSize: ZSTD_DECOMPRESS_OUTPUT_BYTES,
				params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_DECOMPRESS_WINDOW_LOG_MAX },
			}),
			async (chunks: AsyncIterable<Buffer>) => {
				for await (const chunk of chunks) {
					size += chunk.byteLength;
					if (size > options.maxOutputBytes) {
						throw new SnapshotError({
							code: "corrupt",
							message: `Decompressed .bdiff exceeded maximum allowed size (${options.maxOutputBytes} bytes).`,
							retryable: false,
						});
					}
					hash.update(chunk);
					await writeAll(sink, chunk);
				}
			},
			...(options.signal ? [{ signal: options.signal }] : []),
		);
		await output.close();
		output = undefined;
		if (options.signal?.aborted) {
			throw abortReason(options.signal);
		}
		const sha256 = hash.digest("hex");
		if (options.expectedRawSha256 !== undefined && sha256 !== options.expectedRawSha256) {
			throw new SnapshotError({
				code: "corrupt",
				message: `Decompressed .bdiff SHA-256 mismatch (expected ${options.expectedRawSha256}, got ${sha256}).`,
				retryable: false,
			});
		}
		await rename(tmpPath, destPath);
		return { size, sha256 };
	} catch (error) {
		await output?.close().catch(() => {});
		if (ownsTemp) {
			await unlink(tmpPath).catch(() => {});
		}
		throw options.signal?.aborted ? abortReason(options.signal) : error;
	}
}
