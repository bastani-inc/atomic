/**
 * Streaming checksum, chunking, and crash-safe file-write helpers for snapshot object storage.
 *
 * All multi-megabyte / multi-gigabyte transfers stream directly between disk and the storage
 * client without buffering whole payloads in the JavaScript heap.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { sleepFor } from "@bastani/atomic-timers";
import { createModuleRequire } from "../../utils/module-require.js";
import { loadNativeBlockdiff } from "../snapshots/native-blockdiff.js";
import { SnapshotStoreError } from "./errors.js";
import { assertSha256Hex, type SnapshotByteSource, type SnapshotObjectStore } from "./types.js";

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
/** One segment longer than any file, so the native hasher returns only the whole file's SHA-256. */
const WHOLE_FILE_SEGMENT_BYTES = 2 ** 53 - 64;

/**
 * Returns the SHA-256 and length of the file at `filePath`, hashed on a native thread so that a multi-gigabyte file
 * doesn't hold the main thread. Hashes on the main thread instead when Atomic's native module can't hash the file.
 */
export async function hashFileOffMainThread(
	filePath: string,
	signal?: AbortSignal,
): Promise<{ readonly sha256: string; readonly bytes: number }> {
	// The native hash can't be cancelled once it starts, so an aborted caller must not start it.
	signal?.throwIfAborted();
	let hashed: { readonly sha256: string; readonly bytes: number } | undefined;
	try {
		const result = await loadNativeBlockdiff().blockdiffHashSegments(filePath, WHOLE_FILE_SEGMENT_BYTES);
		hashed = { sha256: result.sha256, bytes: result.size };
	} catch {
		hashed = undefined;
	}
	signal?.throwIfAborted();
	return hashed ?? hashFileStreaming(filePath, signal);
}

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

/** Refuses an expected digest that is not 64 lowercase hex characters before any file is opened or created. */
function assertExpectedSha256(options: {
	readonly expectedSha256?: string;
	readonly storageUrl: string;
	readonly key: string;
}): void {
	if (options.expectedSha256 !== undefined) {
		assertSha256Hex(options.expectedSha256, options.storageUrl, options.key);
	}
}

async function* webStreamToAsyncIterable(stream: ReadableStream<Uint8Array> | null): AsyncIterable<Uint8Array> {
	if (stream === null) return;
	const reader = stream.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value !== undefined && value.byteLength > 0) {
				yield value;
			}
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * Hands `read` a response body's bytes. When `read` fails, whether before it starts reading (such as when it can't
 * create its file) or part way, such as on a refusal, the body is cancelled, so the rest of it is never downloaded.
 */
export async function consumeBody<T>(
	body: ReadableStream<Uint8Array> | null,
	read: (chunks: AsyncIterable<Uint8Array>) => Promise<T>,
): Promise<T> {
	try {
		return await read(webStreamToAsyncIterable(body));
	} catch (error) {
		if (body !== null && !body.locked) void body.cancel().catch(() => {});
		throw error;
	}
}

/**
 * Yields an open file's first `size` bytes, then refuses the file if it holds more, without reading past `size` + 1.
 * A shorter file ends early, for the reader's own size check.
 */
export async function* readOpenFileOfSize(
	handle: FileHandle,
	size: number,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
	let offset = 0;
	while (offset < size) {
		signal?.throwIfAborted();
		const buffer = Buffer.allocUnsafe(Math.min(STREAM_BUFFER_BYTES * 4, size - offset));
		const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, offset);
		if (bytesRead === 0) return;
		offset += bytesRead;
		yield buffer.subarray(0, bytesRead);
	}
	const { bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, size);
	if (bytesRead > 0) throw objectSizeMismatch(storageUrl, key, size, `more than ${size}`);
}

/**
 * Refuses a size to read an object to that is not a whole, non-negative number of bytes JavaScript can count exactly:
 * NaN or infinity would never stop a read.
 */
export function assertObjectSize(sizeBytes: number | undefined, storageUrl: string, key: string): void {
	if (sizeBytes === undefined || (Number.isSafeInteger(sizeBytes) && sizeBytes >= 0)) return;
	throw new SnapshotStoreError({
		code: "corrupt",
		storageUrl,
		key,
		summary: `Snapshot object "${key}" can't be read to a size of ${sizeBytes} bytes, which isn't a whole number of bytes`,
		hint: "The size comes from the manifest that names this object; check storage integrity or re-capture.",
		retryable: false,
	});
}

/**
 * Refuses a size the storage service reported for an object that isn't a whole, non-negative number of bytes
 * JavaScript can count exactly, before anything is planned from it.
 */
export function assertReportedSize(size: number, storageUrl: string, key: string): void {
	if (Number.isSafeInteger(size) && size >= 0) return;
	throw new SnapshotStoreError({
		code: "corrupt",
		storageUrl,
		key,
		summary: Number.isNaN(size)
			? `Snapshot storage didn't report a valid size for "${key}" (a whole number of bytes), so Atomic didn't download it`
			: `Snapshot storage reported a size of ${size} bytes for "${key}", which isn't a whole number of bytes`,
		hint: "Nothing was downloaded. Check the storage service, or a proxy in front of it, for a damaged answer.",
		retryable: false,
	});
}

/**
 * A byte count as a storage service reported it, in a header or as a JSON string of decimal digits (or a JSON whole
 * number). Anything else, or nothing, is NaN, never a number JavaScript would make of it, such as 1 for `true`, 0 for
 * `""` or 4 for `"0x4"`.
 */
export function reportedByteCount(value: unknown): number {
	if (typeof value === "string" && /^\d+$/u.test(value)) return Number(value);
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
	return Number.NaN;
}

/** The refusal of an object whose size isn't the one its manifest records. */
export function objectSizeMismatch(
	storageUrl: string,
	key: string,
	expected: number,
	got: number | string,
): SnapshotStoreError {
	return new SnapshotStoreError({
		code: "corrupt",
		storageUrl,
		key,
		summary: `Size mismatch for snapshot object "${key}": expected ${expected} bytes, got ${got}`,
		hint: "The stored object is truncated or modified; check storage integrity or re-capture.",
		retryable: false,
	});
}

/** Reads exactly `size` bytes from an open file, refusing one that holds more or fewer without ever holding more. */
export async function readExactSize(
	handle: FileHandle,
	size: number,
	storageUrl: string,
	key: string,
): Promise<Buffer> {
	const buffer = Buffer.alloc(size + 1);
	let total = 0;
	while (total < buffer.byteLength) {
		const { bytesRead } = await handle.read(buffer, total, buffer.byteLength - total, total);
		if (bytesRead === 0) break;
		total += bytesRead;
	}
	if (total !== size) throw objectSizeMismatch(storageUrl, key, size, total > size ? `more than ${size}` : total);
	return buffer.subarray(0, size);
}

/**
 * Refuses an answer to a read of a whole object that is only part of one (HTTP 206), or whose `Content-Length` isn't
 * `expectedSize`, cancelling its body before any of it is read. An answer without a `Content-Length` is left to the
 * read, which stops at `expectedSize`.
 */
export function assertResponseSize(
	res: { readonly status: number; readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null },
	expectedSize: number | undefined,
	storageUrl: string,
	key: string,
): void {
	if (res.status === 206) {
		void res.body?.cancel().catch(() => {});
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			summary: `A read of the whole snapshot object "${key}" got only part of it (HTTP 206)`,
			hint: "The response was discarded. A proxy may be adding a Range header.",
			retryable: false,
		});
	}
	if (expectedSize === undefined) return;
	const contentLength = res.headers.get("content-length");
	if (contentLength === null || Number(contentLength) === expectedSize) return;
	void res.body?.cancel().catch(() => {});
	throw objectSizeMismatch(storageUrl, key, expectedSize, contentLength);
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
	assertExpectedSha256(options);
	const actual = await hashFileOffMainThread(filePath, options.signal);
	if (options.expectedSize !== undefined && actual.bytes !== options.expectedSize) {
		throw objectSizeMismatch(options.storageUrl, options.key, options.expectedSize, actual.bytes);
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

/** The native rename that replaces a file other handles have open, loaded on first use; `null` when unavailable. */
let replaceWhileOpen: ((from: string, to: string) => Promise<boolean>) | null | undefined;

/**
 * On Windows, renames `from` to `to` with POSIX semantics, replacing a file at `to` that readers have open: they keep
 * the file they opened. Node's `rename` there is `MoveFileExW`, which refuses while any handle has `to` open, so a busy
 * reader could keep a writer out for good. `false` when the native module is missing or the system refuses it; the
 * caller then uses `rename`, which reports a failure in its own terms. It rejects, and nothing may be renamed, when the
 * destination's folder is a junction or other reparse point.
 */
async function renameWhileOpenOnWindows(from: string, to: string): Promise<boolean> {
	if (replaceWhileOpen === undefined) {
		try {
			const natives = createModuleRequire(import.meta.url)("@bastani/atomic-natives") as {
				renameReplacingAsync?: (from: string, to: string) => Promise<boolean>;
			};
			replaceWhileOpen =
				typeof natives.renameReplacingAsync === "function"
					? (source, target) => natives.renameReplacingAsync!(source, target)
					: null;
		} catch {
			replaceWhileOpen = null;
		}
	}
	return replaceWhileOpen === null ? false : replaceWhileOpen(resolve(from), resolve(to));
}

/** Waits before each retry of a rename Windows refused while another handle had a file open: about 7 seconds in all. */
const WINDOWS_HELD_RENAME_RETRY_DELAYS_MS = [10, 20, 50, 100, 200, 500, 1_000, 2_000, 3_000] as const;

/**
 * Renames `from` to `to`, replacing `to`, and returns whether it did. On Windows each attempt first renames with POSIX
 * semantics, which replaces `to` while readers have it open (such as a chain head another save or status is reading).
 * Where the file system or a holder refuses that (FAT, some network shares, a program that didn't let others delete
 * the file, such as an antivirus scan of the new file), Node's rename fails with EPERM, EACCES or EBUSY while another
 * handle has either file open; such holders let go soon, so the attempt is repeated for about 7 seconds before the
 * error is returned.
 *
 * A retry can come seconds after the caller last looked at `to`. A replace that is right only while `to` is still what
 * the caller saw passes `beforeEachAttempt`, which is asked before every attempt, the first included: when it answers
 * `false`, nothing is renamed and `renameReplacing` returns `false`.
 */
export async function renameReplacing(
	from: string,
	to: string,
	options: { readonly signal?: AbortSignal; readonly beforeEachAttempt?: () => Promise<boolean> } = {},
): Promise<boolean> {
	const { signal, beforeEachAttempt } = options;
	for (let attempt = 0; ; attempt += 1) {
		if (beforeEachAttempt !== undefined && !(await beforeEachAttempt())) return false;
		if (process.platform === "win32") {
			if (await renameWhileOpenOnWindows(from, to)) return true;
			// The refused native rename took time of its own: check again right before Node's rename.
			if (beforeEachAttempt !== undefined && !(await beforeEachAttempt())) return false;
		}
		try {
			await rename(from, to);
			return true;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			const held = process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
			const delay = WINDOWS_HELD_RENAME_RETRY_DELAYS_MS[attempt];
			if (!held || delay === undefined) throw error;
			await sleepFor(delay, signal ? { signal } : undefined);
		}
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
		/** The exact length: reading stops at the first chunk past it, and a shorter stream is refused too. */
		readonly expectedSize?: number;
		readonly storageUrl: string;
		readonly key: string;
		readonly mode?: number;
		/** Flush file and parent directory with fsync before/after rename. Default true; pass false for disposable cache writes. */
		readonly sync?: boolean;
		readonly signal?: AbortSignal;
	},
): Promise<{ readonly bytes: number; readonly sha256: string }> {
	assertExpectedSha256(options);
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
			if (options.expectedSize !== undefined && bytes + chunk.byteLength > options.expectedSize) {
				throw objectSizeMismatch(
					options.storageUrl,
					options.key,
					options.expectedSize,
					`more than ${options.expectedSize}`,
				);
			}
			hash.update(chunk);
			let written = 0;
			while (written < chunk.byteLength) {
				const result = await handle.write(chunk, written, chunk.byteLength - written);
				written += result.bytesWritten;
			}
			bytes += chunk.byteLength;
		}
		if (options.expectedSize !== undefined && bytes !== options.expectedSize) {
			throw objectSizeMismatch(options.storageUrl, options.key, options.expectedSize, bytes);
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
		const shouldSync = options.sync !== false;
		if (shouldSync) {
			await handle.sync();
		}
		await handle.close();
		closed = true;
		// A plain replace: its callers write a fresh temporary name, a caller's own download, the store's probe object, or
		// a chain head under the head lock, which stays held while the rename is retried.
		await renameReplacing(tmpPath, destPath, { signal: options.signal });
		if (shouldSync) {
			await syncDirectoryBestEffort(dir);
		}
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
		/** The exact length: reading stops at the first chunk past it, and a shorter stream is refused too. */
		readonly expectedSize?: number;
		readonly storageUrl: string;
		readonly key: string;
		readonly signal?: AbortSignal;
	},
): Promise<Uint8Array> {
	assertExpectedSha256(options);
	const parts: Uint8Array[] = [];
	const hash = options.expectedSha256 !== undefined ? createHash("sha256") : undefined;
	const limit = options.expectedSize;
	let total = 0;
	for await (const chunk of chunks) {
		options.signal?.throwIfAborted();
		if (chunk.byteLength === 0) continue;
		if (limit !== undefined && total + chunk.byteLength > limit) {
			throw objectSizeMismatch(options.storageUrl, options.key, limit, `more than ${limit}`);
		}
		const view = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
		parts.push(view);
		hash?.update(view);
		total += view.byteLength;
	}
	if (options.expectedSize !== undefined && total !== options.expectedSize) {
		throw objectSizeMismatch(options.storageUrl, options.key, options.expectedSize, total);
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

function assertValidByteRange(
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
): void {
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
}

const MAX_OPEN_IDENTITY_ATTEMPTS = 5;

async function tryOpenRegularFileReadOnlyOnce(
	filePath: string,
	storageUrl: string,
	key: string,
): Promise<
	| { readonly kind: "ok"; readonly handle: Awaited<ReturnType<typeof open>>; readonly size: number }
	| { readonly kind: "changed" }
> {
	const noFollow = process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
	const nonBlock = process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
	const handle = await open(filePath, constants.O_RDONLY | noFollow | nonBlock);
	try {
		const info = await handle.stat({ bigint: true });
		if (!info.isFile()) {
			throw new SnapshotStoreError({
				code: "invalid-key",
				storageUrl,
				key,
				operation: "get",
				summary: `Refusing to read snapshot object "${key}": path is not a regular file`,
				hint: "Snapshot storage objects must be regular files.",
				retryable: false,
			});
		}
		if (process.platform === "win32") {
			const listed = await lstat(filePath, { bigint: true });
			if (listed.isSymbolicLink() || !listed.isFile()) {
				throw new SnapshotStoreError({
					code: "invalid-key",
					storageUrl,
					key,
					operation: "get",
					summary: `Refusing to read snapshot object "${key}": path is a symbolic link or not a regular file`,
					hint: "Snapshot storage objects must be regular files, not links.",
					retryable: false,
				});
			}
			if (listed.dev !== info.dev || listed.ino !== info.ino) {
				await handle.close();
				return { kind: "changed" };
			}
		}
		return { kind: "ok", handle, size: Number(info.size) };
	} catch (error) {
		await handle.close().catch(() => {});
		throw error;
	}
}

async function openRegularFileReadOnly(
	filePath: string,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<{ readonly handle: Awaited<ReturnType<typeof open>>; readonly size: number }> {
	for (let attempt = 0; attempt < MAX_OPEN_IDENTITY_ATTEMPTS; attempt += 1) {
		signal?.throwIfAborted();
		const opened = await tryOpenRegularFileReadOnlyOnce(filePath, storageUrl, key);
		if (opened.kind === "ok") return opened;
	}
	throw new SnapshotStoreError({
		code: "unreachable",
		storageUrl,
		key,
		operation: "get",
		summary: `Snapshot object "${key}" changed repeatedly while it was being opened`,
		hint: "Retry reading the snapshot object.",
		retryable: true,
	});
}

/**
 * Hashes a whole local file in one pass and returns the bytes of `[start, endInclusive]` read during that same
 * pass, so every returned byte is covered by the checked digest. Throws `corrupt` when the file doesn't hash to
 * `expectedSha256`.
 */
export async function readFileRangeVerified(
	filePath: string,
	range: { readonly start: number; readonly endInclusive: number },
	expectedSha256: string,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	assertValidByteRange(range, storageUrl, key);
	assertSha256Hex(expectedSha256, storageUrl, key);
	signal?.throwIfAborted();
	const { handle, size } = await openRegularFileReadOnly(filePath, storageUrl, key, signal);
	try {
		const start = Math.min(range.start, size);
		const end = Math.min(range.endInclusive + 1, size);
		const out = new Uint8Array(Math.max(0, end - start));
		const hash = createHash("sha256");
		const buffer = Buffer.allocUnsafe(STREAM_BUFFER_BYTES);
		let offset = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
			if (bytesRead === 0) break;
			const chunk = buffer.subarray(0, bytesRead);
			hash.update(chunk);
			const from = Math.max(start, offset);
			const to = Math.min(end, offset + bytesRead);
			if (from < to) out.set(chunk.subarray(from - offset, to - offset), from - start);
			offset += bytesRead;
		}
		const actual = hash.digest("hex");
		if (actual !== expectedSha256) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl,
				key,
				summary: `Checksum mismatch reading snapshot object "${key}": expected SHA-256 ${expectedSha256}, got ${actual}`,
				hint: "The local copy failed SHA-256 verification and no bytes were returned.",
				retryable: true,
			});
		}
		return out.subarray(0, Math.max(0, Math.min(end, offset) - start));
	} finally {
		await handle.close();
	}
}

/** Reads a byte range `[start, endInclusive]` from a local file without loading the rest of the file. */
export async function readFileByteRange(
	filePath: string,
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	assertValidByteRange(range, storageUrl, key);
	signal?.throwIfAborted();
	const { handle, size } = await openRegularFileReadOnly(filePath, storageUrl, key, signal);
	try {
		if (size === 0 || range.start >= size) {
			return new Uint8Array(0);
		}
		const clampedEnd = Math.min(range.endInclusive, size - 1);
		const length = clampedEnd - range.start + 1;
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

const MIB = 1024 * 1024;
/** Upper bound on total concurrent part/range buffers held in memory at once (256 MiB). */
export const MAX_PARALLEL_TRANSFER_IN_FLIGHT_BYTES = 256 * MIB;

/**
 * Selects an adaptive part/range size in 8–64 MiB for large uploads and downloads while
 * respecting explicit caller overrides and each backend's min/max part size and max part count.
 */
export function computeAdaptivePartBytes(
	totalSize: number,
	configuredPartBytes: number,
	explicitOverride: boolean,
	limits: {
		readonly minPartBytes: number;
		readonly maxPartBytes: number;
		readonly maxPartCount: number;
		readonly alignBytes?: number;
	},
): number {
	let partBytes: number;
	if (explicitOverride) {
		partBytes = configuredPartBytes;
	} else if (totalSize <= 256 * MIB) {
		partBytes = 8 * MIB;
	} else if (totalSize <= 2048 * MIB) {
		partBytes = 16 * MIB;
	} else if (totalSize <= 8192 * MIB) {
		partBytes = 32 * MIB;
	} else {
		partBytes = 64 * MIB;
	}

	const minForPartCount = totalSize > 0 ? Math.ceil(totalSize / limits.maxPartCount) : limits.minPartBytes;
	partBytes = Math.max(partBytes, limits.minPartBytes, minForPartCount);
	if (limits.alignBytes !== undefined && limits.alignBytes > 1) {
		partBytes = Math.ceil(partBytes / limits.alignBytes) * limits.alignBytes;
	}
	return Math.min(partBytes, limits.maxPartBytes);
}

/** Computes bounded worker concurrency that respects both `requestedConcurrency` and `MAX_PARALLEL_TRANSFER_IN_FLIGHT_BYTES`. */
export function boundedTransferConcurrency(
	requestedConcurrency: number,
	partBytes: number,
	maxInFlightBytes = MAX_PARALLEL_TRANSFER_IN_FLIGHT_BYTES,
): number {
	const memBound = Math.max(1, Math.floor(maxInFlightBytes / Math.max(1, partBytes)));
	return Math.max(1, Math.min(Math.floor(requestedConcurrency), memBound));
}

/**
 * Whether `getToFile` reads an object of `sizeBytes`, as its caller knows it, whole with one GET: when it is no larger
 * than `multipartThresholdBytes`, or when parts aren't fetched in parallel. Then it needs no HEAD first. A size that
 * isn't a whole number of bytes can't hold the GET to anything, so it never skips the HEAD.
 */
export function readsWholeInOneGet(
	sizeBytes: number | undefined,
	multipartThresholdBytes: number,
	concurrency: number,
): boolean {
	return (
		sizeBytes !== undefined &&
		Number.isSafeInteger(sizeBytes) &&
		sizeBytes >= 0 &&
		(sizeBytes <= multipartThresholdBytes || concurrency <= 1)
	);
}

export class RangeDownloadUnsupportedError extends Error {
	constructor() {
		super("Server ignored Range header on parallel ranged download");
		this.name = "RangeDownloadUnsupportedError";
	}
}

/**
 * Downloads a large object using bounded parallel HTTP Range GETs directly into offset-positioned
 * writes on a temporary file, verifies the assembled file end-to-end against `expectedSha256`,
 * optionally fsyncs, and atomically renames into `destPath`.
 */
export async function downloadRangesToFileAtomic(options: {
	readonly destPath: string;
	readonly totalSize: number;
	readonly rangeBytes: number;
	readonly concurrency: number;
	readonly expectedSha256?: string;
	readonly storageUrl: string;
	readonly key: string;
	readonly sync?: boolean;
	readonly signal?: AbortSignal;
	/** Fetches one range, as the pieces its body arrived in: each is written at its place, never joined. */
	readonly fetchRange: (
		start: number,
		endInclusive: number,
		signal: AbortSignal,
	) => Promise<{ readonly pieces: readonly Uint8Array[]; readonly status: number }>;
}): Promise<{ readonly bytes: number }> {
	assertExpectedSha256(options);
	const { destPath, totalSize, rangeBytes, expectedSha256, storageUrl, key, signal, fetchRange } = options;
	assertReportedSize(totalSize, storageUrl, key);
	const abortedError = () =>
		new SnapshotStoreError({
			code: "aborted",
			storageUrl,
			key,
			operation: "getToFile",
			summary: `Snapshot storage getToFile of "${key}" was aborted`,
			hint: "The partial download was discarded. Retry when ready.",
			retryable: false,
			cause: signal?.reason,
		});
	const throwIfCallerAborted = () => {
		if (signal?.aborted) throw abortedError();
	};
	throwIfCallerAborted();
	const dir = dirname(destPath);
	await mkdir(dir, { recursive: true });
	const tmpPath = join(dir, `.atomic-tmp-${randomUUID()}`);

	// Each worker works out its next range from its index, so nothing is held per range of the object.
	const rangeCount = Math.ceil(totalSize / rangeBytes);
	const rangeAt = (index: number) => {
		const start = index * rangeBytes;
		return { start, endInclusive: Math.min(start + rangeBytes - 1, totalSize - 1) };
	};

	const workerCount = Math.min(boundedTransferConcurrency(options.concurrency, rangeBytes), rangeCount);
	const handle = await open(tmpPath, "wx+", 0o600);
	let closed = false;
	const abort = new AbortController();
	const onCallerAbort = () => abort.abort(signal?.reason ?? new Error("Operation aborted"));
	signal?.addEventListener("abort", onCallerAbort, { once: true });
	if (signal?.aborted) onCallerAbort();

	try {
		await handle.truncate(totalSize);
		let nextIndex = 0;
		let firstError: unknown;
		let hasError = false;
		let writtenBytes = 0;

		const worker = async (): Promise<void> => {
			while (!hasError) {
				if (abort.signal.aborted) return;
				const idx = nextIndex++;
				if (idx >= rangeCount) return;
				const range = rangeAt(idx);
				const expectedLen = range.endInclusive - range.start + 1;
				try {
					const { pieces, status } = await fetchRange(range.start, range.endInclusive, abort.signal);
					if (status === 200 && totalSize > expectedLen) {
						throw new RangeDownloadUnsupportedError();
					}
					const received = pieces.reduce((sum, piece) => sum + piece.byteLength, 0);
					if (received !== expectedLen) {
						throw new SnapshotStoreError({
							code: "corrupt",
							storageUrl,
							key,
							operation: "getToFile",
							summary: `Range [${range.start}-${range.endInclusive}] of "${key}" returned ${received} bytes (expected ${expectedLen})`,
							hint: "Retry the download.",
							retryable: true,
						});
					}
					let position = range.start;
					for (const piece of pieces) {
						let offset = 0;
						while (offset < piece.byteLength) {
							const res = await handle.write(piece, offset, piece.byteLength - offset, position + offset);
							offset += res.bytesWritten;
						}
						position += piece.byteLength;
					}
					writtenBytes += received;
				} catch (error) {
					if (!hasError) {
						hasError = true;
						firstError = error;
						abort.abort(error);
					}
					return;
				}
			}
		};

		await Promise.all(Array.from({ length: workerCount }, () => worker()));
		if (hasError) throw firstError;
		throwIfCallerAborted();
		if (writtenBytes !== totalSize) {
			throw new SnapshotStoreError({
				code: "corrupt",
				storageUrl,
				key,
				operation: "getToFile",
				summary: `Ranged download of "${key}" wrote ${writtenBytes} of ${totalSize} bytes`,
				hint: "The partial download was discarded. Retry the download.",
				retryable: true,
			});
		}

		const shouldSync = options.sync !== false;
		if (shouldSync) {
			await handle.sync();
		}
		await handle.close();
		closed = true;

		// End-to-end SHA-256 verification of the assembled file before atomic rename into destPath!
		if (expectedSha256 !== undefined) {
			const verified = await verifyFileIntegrity(tmpPath, {
				expectedSha256,
				storageUrl,
				key,
				signal,
			});
			if (verified.bytes !== totalSize) {
				throw new SnapshotStoreError({
					code: "corrupt",
					storageUrl,
					key,
					operation: "getToFile",
					summary: `Assembled file size mismatch for "${key}": expected ${totalSize} bytes, got ${verified.bytes}`,
					hint: "The downloaded file was discarded.",
					retryable: false,
				});
			}
		}

		throwIfCallerAborted();
		await rename(tmpPath, destPath);
		if (shouldSync) {
			await syncDirectoryBestEffort(dir);
		}
		return { bytes: totalSize };
	} catch (error) {
		const failure = signal?.aborted === true && error === signal.reason ? abortedError() : error;
		if (!closed) {
			await handle.close().catch(() => {});
		}
		await unlink(tmpPath).catch(() => {});
		throw failure;
	} finally {
		signal?.removeEventListener("abort", onCallerAbort);
	}
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/u;

/**
 * Checks the status and `Content-Range` of a ranged GET before its body is read, and returns the body length the
 * range must have. A 206 must name exactly the requested bytes as a valid interval inside the object, its end clamped
 * to the object's last byte. A 200 carries the whole object, so it is accepted only without a `Content-Range`, for a
 * range that starts at byte 0, and with a body no longer than the range (`undefined` is returned when a 200 has no
 * `Content-Length`). Any other answer cancels the body and throws `corrupt`, because it would return bytes from
 * another part of the object.
 */
export function checkRangedResponse(
	res: { readonly status: number; readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null },
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
	/** The object's size: a 206 must name it as the total, not another or `*`. */
	objectSize?: number,
): number | undefined {
	const requested = `bytes ${range.start}-${range.endInclusive}`;
	const refuse = (got: string, hint: string): never => {
		void res.body?.cancel().catch(() => {});
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "get",
			summary: `Ranged read of "${key}" asked for ${requested} but got ${got}`,
			hint,
			retryable: false,
		});
	};
	const contentRange = res.headers.get("content-range");
	if (res.status === 200) {
		const contentLength = res.headers.get("content-length");
		const length = contentLength === null ? undefined : Number(contentLength);
		if (contentRange === null && range.start === 0 && (length === undefined || length <= range.endInclusive + 1)) {
			return length;
		}
		return refuse(
			contentRange === null ? "the whole object (HTTP 200)" : "HTTP 200 with a Content-Range",
			"The storage service or a proxy ignored the Range header. Read the whole object instead, or bypass the proxy.",
		);
	}
	const match = res.status === 206 && contentRange !== null ? CONTENT_RANGE.exec(contentRange) : null;
	if (match !== null) {
		const start = Number(match[1]);
		const end = Number(match[2]);
		const size = match[3] === "*" ? undefined : Number(match[3]);
		const lastByte = size === undefined ? range.endInclusive : Math.min(range.endInclusive, size - 1);
		const sameObject = objectSize === undefined || size === objectSize;
		if (start === range.start && end === lastByte && start <= end && sameObject) return end - start + 1;
	}
	const got =
		res.status !== 206
			? `HTTP ${res.status}`
			: contentRange === null
				? "a partial response without Content-Range"
				: match === null
					? "a partial response with an unreadable Content-Range"
					: objectSize !== undefined && match[3] !== String(objectSize)
						? `a partial response of an object of ${match[3]} bytes, not ${objectSize}`
						: "a partial response for other bytes";
	return refuse(got, "The response was discarded. A proxy may be rewriting Range or Content-Range headers.");
}

/**
 * Reads one part of a download in ranges ({@link downloadRangesToFileAtomic}): exactly the bytes its `Content-Range`
 * names, never more. A 200 carries the whole object, so the service ignored the range: its body is cancelled unread,
 * and the empty answer makes the download read the object in one streamed GET instead.
 */
export async function readRangePart(
	res: { readonly status: number; readonly headers: Headers; readonly body: ReadableStream<Uint8Array> | null },
	range: { readonly start: number; readonly endInclusive: number },
	objectSize: number,
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<{ readonly status: number; readonly pieces: readonly Uint8Array[] }> {
	if (res.status === 200) {
		void res.body?.cancel().catch(() => {});
		return { status: 200, pieces: [] };
	}
	const expected = checkRangedResponse(res, range, storageUrl, key, objectSize);
	const contentLength = res.headers.get("content-length");
	if (contentLength !== null && Number(contentLength) !== expected) {
		void res.body?.cancel().catch(() => {});
		throw new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "get",
			summary: `Ranged read of "${key}" for bytes ${range.start}-${range.endInclusive} announced ${contentLength} bytes (expected ${expected})`,
			hint: "The response was discarded. Retry the read.",
			retryable: true,
		});
	}
	return { status: res.status, pieces: await readRangedPieces(res.body, expected, range, storageUrl, key, signal) };
}

/**
 * Reads the body of a ranged GET that {@link checkRangedResponse} accepted without ever holding more bytes than the
 * range: a body that runs past `expected` (or past the range when `expected` is unknown) is cancelled, and one that
 * ends short fails too, both with `corrupt`.
 */
export async function readRangedBody(
	body: ReadableStream<Uint8Array> | null,
	expected: number | undefined,
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	const parts = await readRangedPieces(body, expected, range, storageUrl, key, signal);
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

/** {@link readRangedBody}'s checks, handing back the body as the pieces it arrived in. */
async function readRangedPieces(
	body: ReadableStream<Uint8Array> | null,
	expected: number | undefined,
	range: { readonly start: number; readonly endInclusive: number },
	storageUrl: string,
	key: string,
	signal?: AbortSignal,
): Promise<Uint8Array[]> {
	const limit = expected ?? range.endInclusive - range.start + 1;
	const parts: Uint8Array[] = [];
	let total = 0;
	const fail = (got: string) =>
		new SnapshotStoreError({
			code: "corrupt",
			storageUrl,
			key,
			operation: "get",
			summary: `Ranged read of "${key}" for bytes ${range.start}-${range.endInclusive} returned ${got} (expected ${expected ?? `at most ${limit}`})`,
			hint: "The response was discarded. Retry the read.",
			retryable: true,
		});
	if (body !== null) {
		const reader = body.getReader();
		try {
			for (;;) {
				signal?.throwIfAborted();
				const { done, value } = await reader.read();
				if (done) break;
				total += value.byteLength;
				if (total > limit) {
					await reader.cancel().catch(() => {});
					throw fail(`more than ${limit} bytes`);
				}
				parts.push(value);
			}
		} finally {
			reader.releaseLock();
		}
	}
	if (expected !== undefined && total !== expected) throw fail(`${total} bytes`);
	return parts;
}

/**
 * Whether `store` holds the object `key`, asked with a GET of its first byte (`Range: bytes=0-0`), which reads one
 * byte and keeps the connection for the next request. An answer that isn't that byte says nothing sure about the
 * object, so then the object's HEAD answers: a refusal of the range (HTTP 416), from an empty object or from something
 * on the way that doesn't take ranges, or an answer that ignored the range or doesn't match it, which the ranged read
 * refuses as `corrupt` before reading more of it.
 */
export async function storedByFirstByte(
	store: Pick<SnapshotObjectStore, "get" | "head">,
	key: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		return (
			(await store.get(key, {
				range: { start: 0, endInclusive: 0 },
				...(signal !== undefined ? { signal } : {}),
			})) !== undefined
		);
	} catch (error) {
		if (error instanceof SnapshotStoreError && (error.statusCode === 416 || error.code === "corrupt")) {
			return (await store.head(key, signal !== undefined ? { signal } : undefined)) !== undefined;
		}
		throw error;
	}
}

/** Whether `store` holds the object `key`: its own `exists` when it has one, else its `head`. */
export async function objectStored(
	store: Pick<SnapshotObjectStore, "exists" | "head">,
	key: string,
	options?: { readonly signal?: AbortSignal },
): Promise<boolean> {
	return store.exists !== undefined
		? await store.exists(key, options)
		: (await store.head(key, options)) !== undefined;
}
