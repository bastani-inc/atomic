import type { Writable } from "node:stream";
import { markRpcTransportFailure, rpcTransportError } from "./rpc-transport-error.ts";

interface PendingFrame {
	bytes: Buffer;
	resolve?: () => void;
	reject?: (error: Error) => void;
	onHandedOff?: () => void;
}

/** A one-write-at-a-time stream writer with replaceable updates. */
export class QueuedWriter {
	private readonly critical: PendingFrame[] = [];
	private readonly coalesced = new Map<string, PendingFrame>();
	/**
	 * The frame currently being written. It has already left the queue, so
	 * `close()` would not see it; without this a stream callback failure (EPIPE
	 * on a dying engine) leaves its `write()` promise pending forever and the
	 * caller — a prompt, an abort — never learns the send failed.
	 */
	private active: PendingFrame | undefined;
	/** Frames handed to the stream ahead of the queue ({@link writeUrgent}) whose writes have not completed. */
	private readonly urgent = new Set<PendingFrame>();
	private queuedBytes = 0;
	private pumping = false;
	private closedError: Error | undefined;

	private readonly stream: Writable;

	constructor(stream: Writable) {
		this.stream = stream;
	}

	get pendingBytes(): number {
		return this.queuedBytes;
	}

	async write(text: string, onHandedOff?: () => void): Promise<void> {
		const bytes = Buffer.from(text, "utf8");
		if (this.closedError) throw this.closedError;
		await new Promise<void>((resolve, reject) => {
			this.critical.push({ bytes, resolve, reject, onHandedOff });
			this.queuedBytes += bytes.length;
			this.pump();
		});
	}

	/**
	 * Hand `text` to the stream at once: behind the frame being written, which the stream holds whole, and ahead of
	 * every queued frame. Once it is in the stream, closing this writer no longer holds it back: a stream ended then
	 * still delivers it. For a control frame the reader must see before anything that waits, and that must not wait
	 * itself, such as a quit announced while an earlier write is stuck on a reader that is not reading.
	 */
	async writeUrgent(text: string): Promise<void> {
		const bytes = Buffer.from(text, "utf8");
		if (this.closedError) throw this.closedError;
		await new Promise<void>((resolve, reject) => {
			const frame: PendingFrame = { bytes, resolve, reject };
			this.urgent.add(frame);
			this.stream.write(bytes, (error) => {
				this.urgent.delete(frame);
				if (error) reject(markRpcTransportFailure(error));
				else resolve();
			});
		});
	}

	offerLatest(key: string, text: string): boolean {
		if (this.closedError) return false;
		const bytes = Buffer.from(text, "utf8");
		const previous = this.coalesced.get(key);
		if (previous) this.queuedBytes -= previous.bytes.length;
		this.coalesced.set(key, { bytes });
		this.queuedBytes += bytes.length;
		this.pump();
		return true;
	}

	/** Drops the frame `offerLatest` holds under `key`, if it has not started writing. */
	discardLatest(key: string): void {
		const pending = this.coalesced.get(key);
		if (!pending) return;
		this.coalesced.delete(key);
		this.queuedBytes -= pending.bytes.length;
	}

	/**
	 * Reject the in-flight frame and everything queued behind it.
	 *
	 * The error is classified as a transport failure before it is stored, so the
	 * active frame, the queued frames, and every later `write()` all reject with
	 * the same classified value — a raw stream `EPIPE` included.
	 */
	close(error: Error = rpcTransportError("RPC writer closed")): void {
		if (this.closedError) return;
		this.closedError = markRpcTransportFailure(error);
		const closedError = this.closedError;
		// The in-flight frames first: they are no longer in either queue.
		const active = this.active;
		this.active = undefined;
		active?.reject?.(closedError);
		for (const frame of this.urgent) frame.reject?.(closedError);
		this.urgent.clear();
		for (const frame of this.critical.splice(0)) frame.reject?.(closedError);
		this.coalesced.clear();
		this.queuedBytes = 0;
	}

	private next(): PendingFrame | undefined {
		const critical = this.critical.shift();
		if (critical) return critical;
		const entry = this.coalesced.entries().next().value as [string, PendingFrame] | undefined;
		if (!entry) return undefined;
		this.coalesced.delete(entry[0]);
		return entry[1];
	}

	private pump(): void {
		if (this.pumping) return;
		this.pumping = true;
		void this.runPump();
	}

	private async runPump(): Promise<void> {
		try {
			for (;;) {
				if (this.closedError) break;
				const frame = this.next();
				if (frame === undefined) break;
				this.active = frame;
				this.queuedBytes -= frame.bytes.length;
				frame.onHandedOff?.();
				await new Promise<void>((resolve, reject) => {
					this.stream.write(frame.bytes, (error) => (error ? reject(error) : resolve()));
				});
				this.active = undefined;
				frame.resolve?.();
			}
		} catch (error) {
			// Any callback failure means the frame never reached the child, so it is
			// a transport failure whatever the stream chose to call it. The frame
			// that failed is still `active`, so close() rejects it along with
			// everything still queued. Nothing is left pending.
			this.close(markRpcTransportFailure(error));
		} finally {
			this.pumping = false;
			if (!this.closedError && (this.critical.length > 0 || this.coalesced.size > 0)) this.pump();
		}
	}
}
