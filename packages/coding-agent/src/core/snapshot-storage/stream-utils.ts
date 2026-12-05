/**
 * Streaming checksum, chunking, and crash-safe file-write helpers for snapshot object storage.
 *
 * All multi-megabyte / multi-gigabyte transfers stream directly between disk and the storage
 * client without buffering whole payloads in the JavaScript heap.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SnapshotStoreError } from "./errors.js";
import type { SnapshotByteSource } from "./types.js";

const STREAM_BUFFER_BYTES = 256 * 1024;

export function sha256Bytes(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function md5Base64Bytes(bytes: Uint8Array): string {
	return createHash("md5").update(bytes).digest("base64");
}

export function md5HexBytes(bytes: Uint8Array): string {
	return createHash("md5").update(bytes).digest("hex");
}

export function md5RawBytes(bytes: Uint8Array): Uint8Array {
	return new Uint8Array(createHash("md5").update(bytes).digest());
}

/** Castagnoli CRC32C lookup table (polynomial 0x82f63b78, standard GCS crc32c format). */
const CRC32C_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let crc = i;
		for (let bit = 0; bit < 8; bit++) {
			crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1;
		}
		table[i] = crc >>> 0;
	}
	return table;
})();

/** Incremental Castagnoli CRC32C hasher producing GCS-compatible big-endian base64 digests. */
export class Crc32cHasher {
	private crc = 0xffffffff;

	update(bytes: Uint8Array): this {
		let c = this.crc;
		for (let i = 0; i < bytes.byteLength; i++) {
			c = CRC32C_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
		}
		this.crc = c >>> 0;
		return this;
	}

	digestUint32(): number {
		return (this.crc ^ 0xffffffff) >>> 0;
	}

	digestBase64(): string {
		const value = this.digestUint32();
		const buf = Buffer.allocUnsafe(4);
		buf.writeUInt32BE(value, 0);
		return buf.toString("base64");
	}
}

export function crc32cBase64Bytes(bytes: Uint8Array): string {
	return new Crc32cHasher().update(bytes).digestBase64();
}

export function isReplayableByteSource(source: SnapshotByteSource): boolean {
	return source instanceof Uint8Array || ("filePath" in source && typeof source.filePath === "string");
}

export function stripEtagQuotes(etag: string | undefined): string | undefined {
	if (etag === undefined) return undefined;
	return etag.trim().replace(/^W\//u, "").replace(/^"|"$/gu, "").toLowerCase();
}

/** Parses an HTTP Date header (or Date instance) into a valid Date, or undefined. */
export function parseHttpDate(value: string | Date | undefined): Date | undefined {
	if (value === undefined) return undefined;
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? undefined : new Date(ms);
}

/** Reads a small byte source (typically <= multipartThresholdBytes) into a single Uint8Array. */
export async function readByteSourceToBuffer(
	source: SnapshotByteSource,
	expectedSize: number,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	signal?.throwIfAborted();
	if (source instanceof Uint8Array) {
		if (source.byteLength !== expectedSize) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl,
				key,
				summary: `Byte source size mismatch for "${key}": expected ${expectedSize} bytes, got ${source.byteLength}`,
				hint: "Ensure the reported size matches the payload bytes before uploading.",
				retryable: false,
			});
		}
		return source;
	}
	if ("filePath" in source) {
		const handle = await open(source.filePath, "r");
		try {
			const info = await handle.stat();
			if (info.size !== expectedSize) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl,
					key,
					summary: `File size mismatch for "${key}": expected ${expectedSize} bytes, found ${info.size}`,
					hint: "The source file changed before upload completed; retry the capture.",
					retryable: false,
				});
			}
			const buffer = Buffer.allocUnsafe(expectedSize);
			let offset = 0;
			while (offset < expectedSize) {
				signal?.throwIfAborted();
				const { bytesRead } = await handle.read(buffer, offset, expectedSize - offset, offset);
				if (bytesRead === 0) break;
				offset += bytesRead;
			}
			if (offset !== expectedSize) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl,
					key,
					summary: `Unexpected EOF reading "${source.filePath}" for "${key}": expected ${expectedSize} bytes, read ${offset}`,
					hint: "The source file shrank during upload; retry the capture.",
					retryable: false,
				});
			}
			return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
		} finally {
			await handle.close();
		}
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of source.stream) {
		signal?.throwIfAborted();
		chunks.push(chunk);
		total += chunk.byteLength;
		if (total > expectedSize) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl,
				key,
				summary: `Stream for "${key}" exceeded expected size ${expectedSize} bytes`,
				hint: "Ensure the stream length matches the declared size.",
				retryable: false,
			});
		}
	}
	if (total !== expectedSize) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			summary: `Stream size mismatch for "${key}": expected ${expectedSize} bytes, received ${total}`,
			hint: "Ensure the stream length matches the declared size.",
			retryable: false,
		});
	}
	const out = new Uint8Array(total);
	let pos = 0;
	for (const chunk of chunks) {
		out.set(chunk, pos);
		pos += chunk.byteLength;
	}
	return out;
}

export interface SourceChunk {
	readonly partNumber: number;
	readonly offset: number;
	readonly data: Uint8Array;
	readonly md5Base64: string;
	readonly md5Bytes: Uint8Array;
}

/**
 * Yields fixed-size chunks (with final short chunk) from any SnapshotByteSource without
 * buffering the full object in memory. For `{ filePath, size }`, reads one part at a time.
 */
export async function* iterateSourceChunks(
	source: SnapshotByteSource,
	partBytes: number,
	signal?: AbortSignal,
): AsyncIterable<SourceChunk> {
	const chunkSize = Math.max(1, partBytes);
	let partNumber = 1;
	let offset = 0;

	if (source instanceof Uint8Array) {
		if (source.byteLength === 0) {
			const empty = new Uint8Array(0);
			yield {
				partNumber: 1,
				offset: 0,
				data: empty,
				md5Base64: md5Base64Bytes(empty),
				md5Bytes: md5RawBytes(empty),
			};
			return;
		}
		while (offset < source.byteLength) {
			signal?.throwIfAborted();
			const end = Math.min(offset + chunkSize, source.byteLength);
			const slice = source.subarray(offset, end);
			yield {
				partNumber,
				offset,
				data: slice,
				md5Base64: md5Base64Bytes(slice),
				md5Bytes: md5RawBytes(slice),
			};
			partNumber += 1;
			offset = end;
		}
		return;
	}

	if ("filePath" in source) {
		const handle = await open(source.filePath, "r");
		try {
			if (source.size === 0) {
				const empty = new Uint8Array(0);
				yield {
					partNumber: 1,
					offset: 0,
					data: empty,
					md5Base64: md5Base64Bytes(empty),
					md5Bytes: md5RawBytes(empty),
				};
				return;
			}
			while (offset < source.size) {
				signal?.throwIfAborted();
				const toRead = Math.min(chunkSize, source.size - offset);
				const buf = Buffer.allocUnsafe(toRead);
				let filled = 0;
				while (filled < toRead) {
					signal?.throwIfAborted();
					const { bytesRead } = await handle.read(buf, filled, toRead - filled, offset + filled);
					if (bytesRead === 0) break;
					filled += bytesRead;
				}
				const data = new Uint8Array(buf.buffer, buf.byteOffset, filled);
				yield {
					partNumber,
					offset,
					data,
					md5Base64: md5Base64Bytes(data),
					md5Bytes: md5RawBytes(data),
				};
				partNumber += 1;
				offset += filled;
				if (filled < toRead) break;
			}
		} finally {
			await handle.close();
		}
		return;
	}

	let pendingChunks: Uint8Array[] = [];
	let pendingBytes = 0;
	const flushChunk = (length: number): Uint8Array => {
		const out = new Uint8Array(length);
		let written = 0;
		const nextPending: Uint8Array[] = [];
		let nextPendingBytes = 0;
		for (const chunk of pendingChunks) {
			if (written < length) {
				const take = Math.min(chunk.byteLength, length - written);
				out.set(chunk.subarray(0, take), written);
				written += take;
				if (take < chunk.byteLength) {
					const rest = chunk.subarray(take);
					nextPending.push(rest);
					nextPendingBytes += rest.byteLength;
				}
			} else {
				nextPending.push(chunk);
				nextPendingBytes += chunk.byteLength;
			}
		}
		pendingChunks = nextPending;
		pendingBytes = nextPendingBytes;
		return out;
	};

	for await (const incoming of source.stream) {
		signal?.throwIfAborted();
		if (incoming.byteLength === 0) continue;
		pendingChunks.push(incoming);
		pendingBytes += incoming.byteLength;
		while (pendingBytes >= chunkSize) {
			const data = flushChunk(chunkSize);
			yield {
				partNumber,
				offset,
				data,
				md5Base64: md5Base64Bytes(data),
				md5Bytes: md5RawBytes(data),
			};
			partNumber += 1;
			offset += data.byteLength;
		}
	}
	if (pendingBytes > 0 || partNumber === 1) {
		const data = flushChunk(pendingBytes);
		yield {
			partNumber,
			offset,
			data,
			md5Base64: md5Base64Bytes(data),
			md5Bytes: md5RawBytes(data),
		};
	}
}

/** Computes streaming SHA-256 and byte length of a file on disk without buffering it in memory. */
export async function hashFileStreaming(
	filePath: string,
	signal?: AbortSignal,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
	const handle = await open(filePath, "r");
	try {
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(STREAM_BUFFER_BYTES);
		let total = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buf, 0, buf.length, total);
			if (bytesRead === 0) break;
			hash.update(buf.subarray(0, bytesRead));
			total += bytesRead;
		}
		return { sha256: hash.digest("hex"), bytes: total };
	} finally {
		await handle.close();
	}
}

/** Verifies an on-disk file's size (optional) and SHA-256 without loading it into memory. */
export async function verifyFileIntegrity(
	filePath: string,
	options: {
		readonly expectedSha256?: string;
		readonly expectedSize?: number;
		readonly storageUrl: string;
		readonly key: string;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly sha256: string; readonly bytes: number }> {
	const actual = await hashFileStreaming(filePath, options.signal);
	if (options.expectedSize !== undefined && actual.bytes !== options.expectedSize) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl: options.storageUrl,
			key: options.key,
			summary: `Size mismatch for snapshot object "${options.key}": expected ${options.expectedSize} bytes, got ${actual.bytes}`,
			hint: "The stored object is truncated or modified; check storage integrity or re-capture.",
			retryable: false,
		});
	}
	if (options.expectedSha256 !== undefined && actual.sha256 !== options.expectedSha256) {
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl: options.storageUrl,
			key: options.key,
			summary: `Checksum mismatch for snapshot object "${options.key}": expected SHA-256 ${options.expectedSha256}, got ${actual.sha256}`,
			hint: "The object failed SHA-256 verification and was rejected before use.",
			retryable: false,
		});
	}
	return actual;
}

/** Best-effort directory fsync (POSIX guarantees rename durability; skipped cleanly on Windows). */
export async function syncDirectoryBestEffort(dirPath: string): Promise<void> {
	if (process.platform === "win32") return;
	let handle: Awaited<ReturnType<typeof open>> | undefined;
	try {
		handle = await open(dirPath, "r");
		await handle.sync();
	} catch {
		// Some filesystems do not support fsync on directory handles.
	} finally {
		await handle?.close().catch(() => {});
	}
}

/**
 * Streams an async iterable of byte chunks to a temporary file beside `destPath`, verifies
 * `expectedSha256` before renaming, fsyncs, and atomically renames into place.
 */
export async function writeStreamToFileAtomic(
	chunks: AsyncIterable<Uint8Array>,
	destPath: string,
	options: {
		readonly expectedSha256?: string;
		readonly storageUrl: string;
		readonly key: string;
		readonly mode?: number;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly bytes: number; readonly sha256: string }> {
	const dir = dirname(destPath);
	await mkdir(dir, { recursive: true });
	const tmpPath = join(dir, `.atomic-tmp-${randomUUID()}`);
	const hash = createHash("sha256");
	let bytes = 0;
	const handle = await open(tmpPath, "wx", options.mode ?? 0o600);
	let closed = false;
	try {
		for await (const chunk of chunks) {
			options.signal?.throwIfAborted();
			if (chunk.byteLength === 0) continue;
			hash.update(chunk);
			let written = 0;
			while (written < chunk.byteLength) {
				const result = await handle.write(chunk, written, chunk.byteLength - written);
				written += result.bytesWritten;
			}
			bytes += chunk.byteLength;
		}
		const sha256 = hash.digest("hex");
		if (options.expectedSha256 !== undefined && sha256 !== options.expectedSha256) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: options.storageUrl,
				key: options.key,
				summary: `Checksum mismatch reading snapshot object "${options.key}": expected SHA-256 ${options.expectedSha256}, got ${sha256}`,
				hint: "The downloaded object was discarded without replacing the destination file.",
				retryable: false,
			});
		}
		await handle.sync();
		await handle.close();
		closed = true;
		await rename(tmpPath, destPath);
		await syncDirectoryBestEffort(dir);
		return { bytes, sha256 };
	} catch (error) {
		if (!closed) {
			await handle.close().catch(() => {});
		}
		await unlink(tmpPath).catch(() => {});
		throw error;
	}
}

/** Collects an async iterable of byte chunks into one Uint8Array and verifies SHA-256 if requested. */
export async function collectStreamVerified(
	chunks: AsyncIterable<Uint8Array>,
	options: {
		readonly expectedSha256?: string;
		readonly storageUrl: string;
		readonly key: string;
		readonly signal?: AbortSignal;
	},
): Promise<Uint8Array> {
	const parts: Uint8Array[] = [];
	const hash = options.expectedSha256 !== undefined ? createHash("sha256") : undefined;
	let total = 0;
	for await (const chunk of chunks) {
		options.signal?.throwIfAborted();
		if (chunk.byteLength === 0) continue;
		const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
		parts.push(view);
		hash?.update(view);
		total += view.byteLength;
	}
	if (hash !== undefined && options.expectedSha256 !== undefined) {
		const actual = hash.digest("hex");
		if (actual !== options.expectedSha256) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl: options.storageUrl,
				key: options.key,
				summary: `Checksum mismatch reading snapshot object "${options.key}": expected SHA-256 ${options.expectedSha256}, got ${actual}`,
				hint: "The stored object failed SHA-256 verification and no bytes were returned.",
				retryable: false,
			});
		}
	}
	if (parts.length === 1) {
		const single = parts[0]!;
		return Buffer.isBuffer(single) ? new Uint8Array(single.buffer, single.byteOffset, single.byteLength) : single;
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

/** Reads a byte range `[start, endInclusive]` from a local file without loading the rest of the file. */
export async function readFileByteRange(
	filePath: string,
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	if (
		!Number.isSafeInteger(range.start) ||
		!Number.isSafeInteger(range.endInclusive) ||
		range.start < 0 ||
		range.endInclusive < range.start
	) {
		throw new SnapshotStoreError({
			code: "invalid-key",
			storageUrl,
			key,
			summary: `Invalid byte range [${range.start}, ${range.endInclusive}] for "${key}"`,
			hint: "Range bounds must be non-negative integers with start <= endInclusive.",
			retryable: false,
		});
	}
	const info = await stat(filePath);
	if (info.size === 0 || range.start >= info.size) {
		return new Uint8Array(0);
	}
	const clampedEnd = Math.min(range.endInclusive, info.size - 1);
	const length = clampedEnd - range.start + 1;
	const handle = await open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(length);
		let readTotal = 0;
		while (readTotal < length) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, readTotal, length - readTotal, range.start + readTotal);
			if (bytesRead === 0) break;
			readTotal += bytesRead;
		}
		return new Uint8Array(buffer.buffer, buffer.byteOffset, readTotal);
	} finally {
		await handle.close();
	}
}
