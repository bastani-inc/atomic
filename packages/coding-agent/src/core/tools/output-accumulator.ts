import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { APP_NAME } from "../../config.js";
import { VtTextNormalizer } from "../../utils/vt-text-normalizer.js";
import { PersistedOutputFile } from "./persisted-output-file.ts";
import { ensureSessionTempDirAsync } from "./session-temp-dir.ts";
import { MAX_PERSISTED_OUTPUT_BYTES } from "./tool-limits.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, type TruncationResult, truncateTail } from "./truncate.ts";

export interface OutputAccumulatorOptions {
	maxLines?: number;
	maxBytes?: number;
	tempFilePrefix?: string;
	/**
	 * Session-scoped directory for the spill file. Defaults to the active
	 * session's temp directory so spill files are reapable per session.
	 */
	tempDir?: string;
	sanitizeTerminalOutput?: boolean;
	normalizeCr?: boolean;
}

export interface OutputSnapshot {
	content: string;
	truncation: TruncationResult;
	fullOutputPath?: string;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf-8");
}

/**
 * Incrementally tracks streaming output with bounded memory.
 *
 * Appends decode chunks with a streaming UTF-8 decoder, keeps only a decoded
 * tail for display snapshots, and opens a temp file when the full output needs
 * to be preserved.
 */
export class OutputAccumulator {
	private readonly maxLines: number;
	private readonly maxBytes: number;
	private readonly maxRollingBytes: number;
	private readonly tempFilePrefix: string;
	private readonly tempDir: string | undefined;
	private readonly decoder = new TextDecoder();
	private readonly vtNormalizer: VtTextNormalizer | undefined;

	private rawChunks: Buffer[] = [];
	private rawChunkBytes = 0;
	private tailText = "";
	private tailBytes = 0;
	private tailStartsAtLineBoundary = true;
	private totalRawBytes = 0;
	private totalDecodedBytes = 0;
	private completedLines = 0;
	private totalLines = 0;
	private currentLineBytes = 0;
	private hasOpenLine = false;
	private finished = false;

	private tempFilePath: string | undefined;
	private tempFile: PersistedOutputFile | undefined;
	private tempFileOpening: Promise<void> | undefined;
	private tempFileUnavailable = false;

	constructor(options: OutputAccumulatorOptions = {}) {
		this.maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
		this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
		this.maxRollingBytes = Math.max(this.maxBytes * 2, 1);
		this.tempFilePrefix = options.tempFilePrefix ?? `${APP_NAME}-output`;
		this.tempDir = options.tempDir;
		this.vtNormalizer = options.sanitizeTerminalOutput
			? new VtTextNormalizer({ normalizeCr: options.normalizeCr === true })
			: undefined;
	}

	append(data: Buffer): void {
		if (this.finished) {
			throw new Error("Cannot append to a finished output accumulator");
		}

		this.totalRawBytes += data.length;
		const decoded = this.decoder.decode(data, { stream: true });
		this.appendDecodedText(this.vtNormalizer ? this.vtNormalizer.write(decoded) : decoded);

		if (this.tempFile || this.shouldUseTempFile()) {
			this.ensureTempFile();
		}
		if (this.tempFile) {
			this.tempFile.write(data);
		} else if (!this.tempFileUnavailable) {
			this.holdRawChunk(data);
		}
	}

	finish(): void {
		if (this.finished) {
			return;
		}
		this.finished = true;
		const decoded = this.decoder.decode();
		this.appendDecodedText(this.vtNormalizer ? this.vtNormalizer.write(decoded) + this.vtNormalizer.end() : decoded);
		if (this.shouldUseTempFile()) {
			this.ensureTempFile();
		}
	}

	snapshot(options: { persistIfTruncated?: boolean } = {}): OutputSnapshot {
		const snapshotText = this.getSnapshotText() || this.tailText;
		const tailTruncation = truncateTail(snapshotText, {
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		});
		const truncated = this.totalLines > this.maxLines || this.totalDecodedBytes > this.maxBytes;
		const truncatedBy = truncated
			? (tailTruncation.truncatedBy ?? (this.totalDecodedBytes > this.maxBytes ? "bytes" : "lines"))
			: null;
		const truncation: TruncationResult = {
			...tailTruncation,
			truncated,
			truncatedBy,
			totalLines: this.totalLines,
			totalBytes: this.totalDecodedBytes,
			maxLines: this.maxLines,
			maxBytes: this.maxBytes,
		};

		if (options.persistIfTruncated && truncation.truncated) {
			this.ensureTempFile();
		}

		return {
			content: truncation.content,
			truncation,
			fullOutputPath: this.tempFilePath,
		};
	}

	async closeTempFile(): Promise<void> {
		await this.tempFileOpening;
		const file = this.tempFile;
		if (!file) {
			return;
		}
		this.tempFile = undefined;
		try {
			await file.close();
		} catch (error) {
			// A spill file that failed to flush must not be advertised: a later
			// snapshot reports no path rather than one pointing at a broken file.
			this.tempFilePath = undefined;
			this.tempFileUnavailable = true;
			throw error;
		}
	}

	async readFullOutput(maxBytes: number): Promise<{ content: string; truncated: boolean }> {
		await this.tempFileOpening;
		if (!this.tempFilePath) {
			if (this.tempFileUnavailable) return { content: this.snapshot().content, truncated: true };
			return { content: new TextDecoder().decode(Buffer.concat(this.rawChunks)), truncated: false };
		}
		const noFollow =
			process.platform !== "win32" && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
		const nonBlock =
			process.platform !== "win32" && typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
		const file = await open(this.tempFilePath, constants.O_RDONLY | noFollow | nonBlock);
		try {
			const stat = await file.stat();
			const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
			if (!stat.isFile() || (typeof currentUid === "number" && stat.uid !== currentUid)) {
				throw new Error(`refusing to read unsafe output file ${this.tempFilePath}`);
			}
			const size = stat.size;
			if (size <= maxBytes) return { content: new TextDecoder().decode(await file.readFile()), truncated: false };
			const headBytes = Math.floor(maxBytes / 2);
			const tailBytes = maxBytes - headBytes;
			const head = Buffer.alloc(headBytes);
			const tail = Buffer.alloc(tailBytes);
			await file.read(head, 0, headBytes, 0);
			await file.read(tail, 0, tailBytes, size - tailBytes);
			const headText = new TextDecoder().decode(head, { stream: true });
			let tailStart = 0;
			while (tailStart < tail.length && (tail[tailStart] & 0xc0) === 0x80) tailStart++;
			const tailText = new TextDecoder().decode(tail.subarray(tailStart));
			return {
				content: `${headText}\n\n[... ${size - headBytes - tailBytes} bytes omitted ...]\n\n${tailText}`,
				truncated: true,
			};
		} finally {
			await file.close();
		}
	}

	getLastLineBytes(): number {
		return this.currentLineBytes;
	}

	private appendDecodedText(text: string): void {
		if (text.length === 0) {
			return;
		}

		const bytes = byteLength(text);
		this.totalDecodedBytes += bytes;
		this.tailText += text;
		this.tailBytes += bytes;
		if (this.tailBytes > this.maxRollingBytes * 2) {
			this.trimTail();
		}

		let newlines = 0;
		let lastNewline = -1;
		for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) {
			newlines++;
			lastNewline = i;
		}
		if (newlines === 0) {
			this.currentLineBytes += bytes;
			this.hasOpenLine = true;
		} else {
			this.completedLines += newlines;
			const tail = text.slice(lastNewline + 1);
			this.currentLineBytes = byteLength(tail);
			this.hasOpenLine = tail.length > 0;
		}
		this.totalLines = this.completedLines + (this.hasOpenLine ? 1 : 0);
	}

	private trimTail(): void {
		const buffer = Buffer.from(this.tailText, "utf-8");
		if (buffer.length <= this.maxRollingBytes) {
			this.tailBytes = buffer.length;
			return;
		}

		let start = buffer.length - this.maxRollingBytes;
		while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) {
			start++;
		}

		this.tailStartsAtLineBoundary = start === 0 ? this.tailStartsAtLineBoundary : buffer[start - 1] === 0x0a;
		this.tailText = buffer.subarray(start).toString("utf-8");
		this.tailBytes = byteLength(this.tailText);
	}

	private getSnapshotText(): string {
		if (this.tailStartsAtLineBoundary) {
			return this.tailText;
		}

		const firstNewline = this.tailText.indexOf("\n");
		return firstNewline === -1 ? this.tailText : this.tailText.slice(firstNewline + 1);
	}

	private shouldUseTempFile(): boolean {
		return (
			this.totalRawBytes > this.maxBytes || this.totalDecodedBytes > this.maxBytes || this.totalLines > this.maxLines
		);
	}

	private holdRawChunk(data: Buffer): void {
		if (data.length === 0 || this.rawChunkBytes > MAX_PERSISTED_OUTPUT_BYTES) {
			return;
		}
		this.rawChunks.push(data);
		this.rawChunkBytes += data.length;
	}

	private ensureTempFile(): void {
		if (this.tempFileOpening || this.tempFileUnavailable) {
			return;
		}
		this.tempFileOpening = this.openTempFile();
	}

	private async openTempFile(): Promise<void> {
		let file: PersistedOutputFile | undefined;
		try {
			const dir = await ensureSessionTempDirAsync(this.tempDir);
			const path = join(dir, `${this.tempFilePrefix}-${randomBytes(8).toString("hex")}.log`);
			file = await PersistedOutputFile.create(path);
			for (const chunk of this.rawChunks) {
				file.write(chunk);
			}
			// Publish the pair only after creation and replay both succeed. Callers
			// must never observe a path for a writer that did not open or could not
			// accept the output buffered before the spill threshold.
			this.tempFile = file;
			this.tempFilePath = path;
		} catch {
			// Persistence is a convenience. Refusal by the directory helper, EMFILE,
			// ENOSPC, EACCES, or a replay failure must leave bounded output available
			// without a dangling path, retained raw chunks, or retries on later appends.
			this.tempFileUnavailable = true;
			this.tempFilePath = undefined;
			this.tempFile = undefined;
			try {
				file?.end();
			} catch {
				// Best effort: there is no path to advertise and no writer to reuse.
			}
		}
		this.rawChunks = [];
		this.rawChunkBytes = 0;
	}
}
