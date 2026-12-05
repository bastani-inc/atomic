/**
 * Streaming multi-threaded zstd compression & decompression (Node 24 built-in `node:zlib`,
 * zero external dependencies) plus streaming SHA-256 hashing for disk-image `.bdiff` objects.
 */

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, rename, unlink } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress, constants as zlibConstants } from "node:zlib";
import { SnapshotError } from "./types.js";

export const DEFAULT_ZSTD_LEVEL = 1;

function defaultZstdWorkers(): number {
	const cores = typeof availableParallelism === "function" ? availableParallelism() : 4;
	return Math.max(1, Math.min(4, cores));
}

export interface StreamHashResult {
	readonly size: number;
	readonly sha256: string;
}

/** Computes exact byte length and lowercase hex SHA-256 of an already-open read-only `fd` without reopening any path. */
export async function sha256FdStreaming(fd: number, signal?: AbortSignal): Promise<StreamHashResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal?.aborted) {
			rejectPromise(signal.reason ?? new Error("Aborted"));
			return;
		}
		const hash = createHash("sha256");
		let size = 0;
		const stream = createReadStream("", { fd, autoClose: false, start: 0 });
		const onAbort = (): void => {
			stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		stream.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			size += buf.byteLength;
			hash.update(buf);
		});
		stream.once("error", (err) => {
			signal?.removeEventListener("abort", onAbort);
			rejectPromise(err);
		});
		stream.once("end", () => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise({ size, sha256: hash.digest("hex") });
		});
	});
}

/** Computes exact byte length and lowercase hex SHA-256 of `filePath` via streaming I/O. */
export async function sha256FileStreaming(filePath: string, signal?: AbortSignal): Promise<StreamHashResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal?.aborted) {
			rejectPromise(signal.reason ?? new Error("Aborted"));
			return;
		}
		const hash = createHash("sha256");
		let size = 0;
		const stream = createReadStream(filePath);
		const onAbort = (): void => {
			stream.destroy(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		stream.on("data", (chunk: Buffer | string) => {
			const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			size += buf.byteLength;
			hash.update(buf);
		});
		stream.once("error", (err) => {
			signal?.removeEventListener("abort", onAbort);
			rejectPromise(err);
		});
		stream.once("end", () => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise({ size, sha256: hash.digest("hex") });
		});
	});
}

/**
 * Streams `srcPath` through multi-threaded zstd (default fast level 1) into a sibling temporary
 * file and atomically renames to `destPath`, returning the exact compressed byte length and SHA-256.
 */
export async function compressFileZstd(
	srcPath: string,
	destPath: string,
	options: {
		readonly level?: number;
		readonly workers?: number;
		readonly signal?: AbortSignal;
	} = {},
): Promise<StreamHashResult> {
	await mkdir(dirname(destPath), { recursive: true });
	const tmpPath = join(dirname(destPath), `.atomic-zst-${process.pid}-${randomUUID()}.tmp`);
	const level = options.level ?? DEFAULT_ZSTD_LEVEL;
	const workers = options.workers ?? defaultZstdWorkers();
	const hash = createHash("sha256");
	let size = 0;

	const compressor = createZstdCompress({
		params: {
			[zlibConstants.ZSTD_c_compressionLevel]: level,
			[zlibConstants.ZSTD_c_nbWorkers]: workers,
		},
	});
	const meter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			size += chunk.byteLength;
			hash.update(chunk);
			callback(null, chunk);
		},
	});

	try {
		await pipeline(
			createReadStream(srcPath),
			compressor,
			meter,
			createWriteStream(tmpPath, { flags: "wx", mode: 0o600 }),
			...(options.signal ? [{ signal: options.signal }] : []),
		);
		await rename(tmpPath, destPath);
		return { size, sha256: hash.digest("hex") };
	} catch (error) {
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

/**
 * Streams a zstd-compressed `.bdiff` at `srcPath` to `destPath` (kept on the caller's chosen
 * filesystem so `blockdiffApply` can reflink), enforcing `maxOutputBytes` against decompression
 * bombs and verifying `expectedRawSha256` before atomic rename.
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
	await mkdir(dirname(destPath), { recursive: true });
	const tmpPath = join(dirname(destPath), `.atomic-unzst-${process.pid}-${randomUUID()}.tmp`);
	const hash = createHash("sha256");
	let size = 0;

	const limiter = new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			size += chunk.byteLength;
			if (size > options.maxOutputBytes) {
				callback(
					new SnapshotError({
						code: "corrupt",
						message: `Decompressed .bdiff exceeded maximum allowed size (${options.maxOutputBytes} bytes).`,
						retryable: false,
					}),
				);
				return;
			}
			hash.update(chunk);
			callback(null, chunk);
		},
	});

	try {
		await pipeline(
			createReadStream(srcPath),
			createZstdDecompress(),
			limiter,
			createWriteStream(tmpPath, { flags: "wx", mode: 0o600 }),
			...(options.signal ? [{ signal: options.signal }] : []),
		);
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
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}
