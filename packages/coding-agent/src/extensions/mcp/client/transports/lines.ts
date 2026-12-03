import { type JsonRpcMessage, parseJsonRpcMessage } from "../protocol/jsonrpc.js";
import { DEFAULT_MAX_MESSAGE_BYTES } from "./transport.js";

const DEFAULT_MAX_STDERR_BYTES = 64 * 1024;

/** What the stderr tail shows in place of a line longer than the tail, of which only a part would fit. */
export function omittedStderrLine(maxStderrBytes: number): string {
	const size = maxStderrBytes % 1024 === 0 ? `${maxStderrBytes / 1024} KiB` : `${maxStderrBytes} bytes`;
	return `[stderr line longer than ${size} omitted]`;
}

export interface JsonRpcLineReaderOptions {
	maxMessageBytes?: number;
	maxStderrBytes?: number;
	/** Every stderr chunk, decoded as UTF-8. */
	onStderr?: (chunk: string) => void;
	onMessage(message: JsonRpcMessage): void;
	onError(error: unknown): void;
}

/**
 * Reads a program's output as MCP's stdio framing: newline-delimited JSON-RPC messages on stdout, and a bounded
 * tail of stderr for diagnostics.
 */
export class JsonRpcLineReader {
	private readonly options: JsonRpcLineReaderOptions;
	/** The bytes of the incomplete message received so far. */
	private stdoutChunks: Buffer[] = [];
	private stdoutPendingBytes = 0;
	private stderrBuffer = Buffer.alloc(0);
	/** Bytes of stderr received so far. */
	private stderrBytes = 0;
	/** Whether the start of the line stderr is in was cut from the tail, so the rest of that line is left out too. */
	private stderrLineCut = false;
	/** Where the last line longer than the tail ended: the index, in all of stderr, of its line break. */
	private stderrLongLineEnd = -1;

	constructor(options: JsonRpcLineReaderOptions) {
		this.options = options;
	}

	/**
	 * The last `maxStderrBytes` of stderr, from the first line that starts in them: a cut never keeps part of a line, so
	 * it cannot keep part of a secret that redaction would then not recognize. A line longer than the tail that they
	 * start in is shown as {@link omittedStderrLine} in its place.
	 */
	get stderr(): string {
		const maxStderrBytes = this.options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
		const tail = this.stderrBuffer.toString("utf8");
		if (this.stderrLineCut) return omittedStderrLine(maxStderrBytes);
		return this.stderrLongLineEnd >= 0 && this.stderrBytes - maxStderrBytes <= this.stderrLongLineEnd
			? `${omittedStderrLine(maxStderrBytes)}\n${tail}`
			: tail;
	}

	/**
	 * Takes the next stdout bytes and reports every complete message, or the error parsing it. Bytes of an
	 * incomplete message are kept as chunks and joined once when its newline arrives, so a large message that
	 * arrives in many chunks is copied and scanned only once.
	 */
	readStdout(chunk: Uint8Array): void {
		const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const maxMessageBytes = this.options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
		let start = 0;
		while (true) {
			const newline = data.indexOf(0x0a, start);
			if (newline < 0) {
				if (start < data.length) {
					// Copied, since the caller may reuse the chunk's memory.
					this.stdoutChunks.push(Buffer.from(data.subarray(start)));
					this.stdoutPendingBytes += data.length - start;
				}
				if (this.stdoutPendingBytes > maxMessageBytes) {
					this.stdoutChunks = [];
					this.stdoutPendingBytes = 0;
					this.options.onError(new Error(`MCP stdio message exceeds ${maxMessageBytes} bytes`));
				}
				return;
			}
			let line = data.subarray(start, newline);
			if (this.stdoutChunks.length > 0) {
				this.stdoutChunks.push(line);
				line = Buffer.concat(this.stdoutChunks, this.stdoutPendingBytes + line.length);
				this.stdoutChunks = [];
				this.stdoutPendingBytes = 0;
			}
			start = newline + 1;
			if (line.length > maxMessageBytes) {
				this.options.onError(new Error(`MCP stdio message exceeds ${maxMessageBytes} bytes`));
				continue;
			}
			const text = line.toString("utf8").replace(/\r$/, "");
			if (!text.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(text);
			} catch {
				this.options.onError(new Error("Invalid MCP stdio JSON message"));
				continue;
			}
			try {
				this.options.onMessage(parseJsonRpcMessage(parsed));
			} catch (error) {
				this.options.onError(error);
			}
		}
	}

	/** Takes the next stderr bytes into the tail and passes them to `onStderr`. */
	readStderr(chunk: Uint8Array): void {
		const maxStderrBytes = this.options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
		const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
		const before = this.stderrBytes;
		this.stderrBytes += bytes.length;
		let data = bytes;
		if (this.stderrLineCut) {
			const newline = data.indexOf(0x0a);
			this.stderrLineCut = newline === -1;
			if (newline !== -1) this.stderrLongLineEnd = before + newline;
			data = data.subarray(newline === -1 ? data.length : newline + 1);
		}
		this.stderrBuffer = Buffer.concat([this.stderrBuffer, data]);
		const cut = this.stderrBuffer.length - maxStderrBytes;
		if (cut > 0 && this.stderrBuffer[cut - 1] === 0x0a) {
			this.stderrBuffer = this.stderrBuffer.subarray(cut);
		} else if (cut > 0) {
			const lineStart = this.stderrBuffer.lastIndexOf(0x0a, cut - 1) + 1;
			const lineEnd = this.stderrBuffer.indexOf(0x0a, cut);
			this.stderrLineCut = lineEnd === -1;
			if (lineEnd - lineStart > maxStderrBytes) {
				this.stderrLongLineEnd = this.stderrBytes - this.stderrBuffer.length + lineEnd;
			}
			this.stderrBuffer = this.stderrBuffer.subarray(lineEnd === -1 ? this.stderrBuffer.length : lineEnd + 1);
		}
		this.options.onStderr?.(bytes.toString("utf8"));
	}

	/** Ends stdout: a message without its newline is reported as an error and dropped. */
	end(): void {
		if (Buffer.concat(this.stdoutChunks).toString("utf8").trim()) {
			this.options.onError(new Error("MCP stdio server closed with an incomplete JSON-RPC message"));
		}
		this.stdoutChunks = [];
		this.stdoutPendingBytes = 0;
	}
}
