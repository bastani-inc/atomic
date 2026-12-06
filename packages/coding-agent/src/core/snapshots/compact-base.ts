/**
 * Builds a prepared base's disk image straight from its compact object: the `.bdiff` the object holds is decompressed
 * as a stream and each data block is written at its place in a sparse image, so no uncompressed copy of the compact
 * object is written first and nothing copies it into the image afterwards. The caller admits the image only after
 * checking the SHA-256 of every byte of it.
 */

import { createReadStream } from "node:fs";
import { type FileHandle, open, unlink } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress, constants as zlibConstants } from "node:zlib";
import { ZSTD_DECOMPRESS_READ_BYTES, ZSTD_DECOMPRESS_WINDOW_LOG_MAX } from "./compression.js";
import { SnapshotError } from "./types.js";

const BDIFF_MAGIC = Buffer.from("BDIFFv1\0", "ascii");
const BLOCK_SIZE = 4096;
const HEADER_FIXED_BYTES = 32;
const RAW_READ_BYTES = 1024 * 1024;
/** Decompressed bytes handed on per piece: large pieces mean fewer writes for a multi-gigabyte image. */
const DECOMPRESS_OUTPUT_BYTES = 1024 * 1024;
/**
 * Bytes written between flushes. Flushing while decompression goes on keeps the final flush short: left to the kernel,
 * gigabytes stay dirty until the end and the last `fsync` waits for all of them.
 */
const FLUSH_EVERY_BYTES = 512 * 1024 * 1024;

interface ImageRange {
	readonly offset: number;
	readonly length: number;
}

function corrupt(message: string): SnapshotError {
	return new SnapshotError({ code: "corrupt", message, retryable: false });
}

interface BdiffLayout {
	readonly dataStart: number;
	readonly ranges: readonly ImageRange[];
}

/** Reads the fixed header and range table from `header` (at least `dataStart` bytes once the table is known). */
function readLayout(header: Buffer, imageBytes: number, maxRawBytes: number, source: string): BdiffLayout | number {
	if (!header.subarray(0, 8).equals(BDIFF_MAGIC)) {
		throw corrupt(`${source} is not a .bdiff file (wrong magic bytes).`);
	}
	const targetSize = Number(header.readBigUInt64LE(8));
	const baseSize = Number(header.readBigUInt64LE(16));
	const rangeCount = Number(header.readBigUInt64LE(24));
	if (targetSize !== imageBytes || baseSize !== 0) {
		throw corrupt(
			`${source} describes a ${targetSize}-byte image with a ${baseSize}-byte base, but the base is a ` +
				`${imageBytes}-byte image with no base.`,
		);
	}
	if (!Number.isSafeInteger(rangeCount) || rangeCount > Math.ceil(imageBytes / BLOCK_SIZE)) {
		throw corrupt(`${source} names more ranges than a ${imageBytes}-byte image has blocks.`);
	}
	const dataStart = Math.ceil((HEADER_FIXED_BYTES + rangeCount * 16) / BLOCK_SIZE) * BLOCK_SIZE;
	if (dataStart > maxRawBytes) {
		throw corrupt(`${source} has a header larger than the ${maxRawBytes} bytes its record allows.`);
	}
	if (header.byteLength < dataStart) return dataStart;
	const ranges: ImageRange[] = [];
	let previousEnd = 0;
	for (let i = 0; i < rangeCount; i += 1) {
		const offset = Number(header.readBigUInt64LE(HEADER_FIXED_BYTES + i * 16));
		const length = Number(header.readBigUInt64LE(HEADER_FIXED_BYTES + i * 16 + 8));
		if (
			!Number.isSafeInteger(offset) ||
			!Number.isSafeInteger(length) ||
			length <= 0 ||
			offset % BLOCK_SIZE !== 0 ||
			offset < previousEnd ||
			offset + length > imageBytes ||
			(length % BLOCK_SIZE !== 0 && offset + length !== imageBytes)
		) {
			throw corrupt(
				`${source} names the range [${offset}, ${offset + length}), which does not fit a ${imageBytes}-byte image.`,
			);
		}
		previousEnd = offset + length;
		ranges.push({ offset, length });
	}
	return { dataStart, ranges };
}

/**
 * Takes the `.bdiff` byte stream in pieces: first its header and range table, which it checks against `imageBytes`,
 * then its data, which it writes run by run at the ranges' offsets in `image`.
 */
class CompactBaseWriter {
	private readonly openImage: () => Promise<FileHandle>;
	private image: FileHandle | undefined;
	private readonly imageBytes: number;
	private readonly maxRawBytes: number;
	private readonly source: string;
	private headerPieces: Buffer[] = [];
	private headerBytes = 0;
	private headerNeeded = HEADER_FIXED_BYTES;
	private ranges: readonly ImageRange[] | undefined;
	private consumed = 0;
	private rangeIndex = 0;
	private rangeDone = 0;
	private unflushed = 0;
	private flushing: Promise<void> | undefined;

	constructor(openImage: () => Promise<FileHandle>, imageBytes: number, maxRawBytes: number, source: string) {
		this.openImage = openImage;
		this.imageBytes = imageBytes;
		this.maxRawBytes = maxRawBytes;
		this.source = source;
	}

	async write(piece: Buffer): Promise<void> {
		this.consumed += piece.byteLength;
		if (this.consumed > this.maxRawBytes) {
			throw corrupt(`${this.source} holds more than the ${this.maxRawBytes} bytes its record allows.`);
		}
		let rest = piece;
		if (this.ranges === undefined) {
			rest = this.takeHeader(piece);
		}
		const ranges = this.ranges;
		if (ranges === undefined) return;
		const image = await this.imageFile();
		while (rest.byteLength > 0) {
			const range = ranges[this.rangeIndex];
			if (range === undefined) {
				throw corrupt(`${this.source} holds bytes after the data its range table names.`);
			}
			const length = Math.min(rest.byteLength, range.length - this.rangeDone);
			await writeAllAt(image, rest.subarray(0, length), range.offset + this.rangeDone);
			this.unflushed += length;
			if (this.unflushed >= FLUSH_EVERY_BYTES) {
				await this.flushing;
				const flush = image.datasync();
				flush.catch(() => {});
				this.flushing = flush;
				this.unflushed = 0;
			}
			this.rangeDone += length;
			rest = rest.subarray(length);
			if (this.rangeDone === range.length) {
				this.rangeIndex += 1;
				this.rangeDone = 0;
			}
		}
	}

	/** Checks that the stream ended exactly after the last range's data and returns the image file. */
	async finish(): Promise<FileHandle> {
		if (this.ranges === undefined) {
			throw corrupt(`${this.source} ended inside its header.`);
		}
		if (this.rangeIndex !== this.ranges.length) {
			throw corrupt(`${this.source} ended before the data its range table names.`);
		}
		await this.flushing;
		return this.imageFile();
	}

	/** Waits for a flush still running, ignoring its outcome, before the image is closed after a failure. */
	async settle(): Promise<void> {
		await this.flushing?.catch(() => {});
	}

	/** The image, created only once the header has been checked, so a refused object leaves nothing behind. */
	async imageFile(): Promise<FileHandle> {
		this.image ??= await this.openImage();
		return this.image;
	}

	/** The image if it was created. */
	opened(): FileHandle | undefined {
		return this.image;
	}

	/**
	 * Collects header bytes until the range table is complete; returns the data bytes that follow it. Each piece is
	 * copied, because the reader may reuse its buffer for the next piece while the header is still incomplete.
	 */
	private takeHeader(piece: Buffer): Buffer {
		this.headerPieces.push(Buffer.from(piece));
		this.headerBytes += piece.byteLength;
		while (this.ranges === undefined && this.headerBytes >= this.headerNeeded) {
			const header = Buffer.concat(this.headerPieces, this.headerBytes);
			this.headerPieces = [header];
			const layout = readLayout(header, this.imageBytes, this.maxRawBytes, this.source);
			if (typeof layout === "number") {
				this.headerNeeded = layout;
				continue;
			}
			this.ranges = layout.ranges;
			this.headerPieces = [];
			return header.subarray(layout.dataStart);
		}
		return Buffer.alloc(0);
	}
}

async function writeAllAt(file: FileHandle, bytes: Buffer, position: number): Promise<void> {
	let written = 0;
	while (written < bytes.byteLength) {
		const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written, position + written);
		written += bytesWritten;
	}
}

/** Carries an error the image write threw through the decompression pipeline, so it reaches the caller unchanged. */
class WriteFailure extends Error {
	readonly original: unknown;
	constructor(original: unknown) {
		super("The base image could not be written");
		this.original = original;
	}
}

async function streamCompact(
	compactPath: string,
	zstd: boolean,
	write: (piece: Buffer) => Promise<void>,
	signal: AbortSignal | undefined,
): Promise<void> {
	if (zstd) {
		await pipeline(
			createReadStream(compactPath, { highWaterMark: ZSTD_DECOMPRESS_READ_BYTES }),
			createZstdDecompress({
				chunkSize: DECOMPRESS_OUTPUT_BYTES,
				params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_DECOMPRESS_WINDOW_LOG_MAX },
			}),
			async (pieces: AsyncIterable<Buffer>) => {
				for await (const piece of pieces) await write(piece);
			},
			...(signal ? [{ signal }] : []),
		);
		return;
	}
	const file = await open(compactPath, "r");
	try {
		const buffer = Buffer.allocUnsafe(RAW_READ_BYTES);
		let position = 0;
		for (;;) {
			signal?.throwIfAborted();
			const { bytesRead } = await file.read(buffer, 0, buffer.byteLength, position);
			if (bytesRead === 0) return;
			await write(buffer.subarray(0, bytesRead));
			position += bytesRead;
		}
	} finally {
		await file.close();
	}
}

/**
 * Writes the `imageBytes`-byte sparse image the compact base object at `compactPath` describes to `imagePath`, a path
 * that must not exist yet, and flushes it to disk. Holes stay unwritten. The image (and its folder, through `prepare`)
 * is created only after the object's header has been checked. Throws `corrupt` when the object is not a `.bdiff` of a
 * no-base `imageBytes` image, names a range outside it, decompresses to more than `maxRawBytes` or ends early or late;
 * the partly written image is removed on any failure.
 */
export async function writeImageFromCompactBase(
	compactPath: string,
	imagePath: string,
	options: {
		readonly encoding: "bdiff" | "bdiff+zstd";
		readonly imageBytes: number;
		readonly maxRawBytes: number;
		readonly source: string;
		readonly prepare?: () => Promise<void>;
		readonly signal?: AbortSignal;
	},
): Promise<void> {
	const writer = new CompactBaseWriter(
		async () => {
			await options.prepare?.();
			const image = await open(imagePath, "wx", 0o600);
			try {
				await image.truncate(options.imageBytes);
			} catch (error) {
				await image.close().catch(() => {});
				await unlink(imagePath).catch(() => {});
				throw error;
			}
			return image;
		},
		options.imageBytes,
		options.maxRawBytes,
		options.source,
	);
	try {
		try {
			await streamCompact(
				compactPath,
				options.encoding === "bdiff+zstd",
				async (piece) => {
					try {
						await writer.write(piece);
					} catch (error) {
						throw error instanceof SnapshotError ? error : new WriteFailure(error);
					}
				},
				options.signal,
			);
		} catch (error) {
			if (error instanceof WriteFailure) throw error.original;
			if (error instanceof SnapshotError || options.signal?.aborted) throw error;
			throw corrupt(
				`${options.source} could not be decompressed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const image = await writer.finish();
		await image.sync();
		await image.close();
	} catch (error) {
		await writer.settle();
		const image = writer.opened();
		if (image !== undefined) {
			await image.close().catch(() => {});
			await unlink(imagePath).catch(() => {});
		}
		throw error;
	}
}
