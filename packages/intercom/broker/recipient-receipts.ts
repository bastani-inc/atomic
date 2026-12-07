import type net from "node:net";
import {
	DELIVERED_MESSAGE_TTL_MS,
	RECIPIENT_RECEIPT_TIMEOUT_MS,
	RECIPIENT_SAVE_MAX_WAIT_MS,
} from "../retry-policy.js";
import type { BrokerMessage } from "../types.js";

/** #3761: the sender is told this when the recipient did not confirm a save within the sender's wait. */
export const UNCERTAIN_RECEIPT_REASON =
	"The recipient did not confirm that it saved the message in time, so whether it arrived is uncertain: it may still save and show it. Check with the recipient before sending it again, because a new send is a new message.";

/** The sender is told this when the recipient left, to come back or for good, before it confirmed a save. */
export const RECIPIENT_LEFT_RECEIPT_REASON =
	"The recipient left before it confirmed that it saved the message, so whether it arrived is uncertain. Check with the recipient before sending it again, because a new send is a new message.";

/** The sender is told this when the recipient's session is quitting and hadn't confirmed a save. */
export const RECIPIENT_LEAVING_RECEIPT_REASON =
	"The recipient is shutting down and didn't confirm that it saved the message, so whether it arrived is uncertain. Check with the recipient before sending it again, because a new send is a new message.";

/** One hold {@link RecipientReceipts.await} made; each call does nothing once it was settled, dropped or replaced. */
export interface ReceiptWait {
	/** Ends its sender's wait now with `reason`, as {@link RecipientReceipts.endSenderWaitsFor} does. */
	endSenderWait(reason: string): void;
	/** Forgets the hold; returns whether it was still held. */
	drop(): boolean;
}

export interface ReceiptSender {
	readonly socket: net.Socket;
	readonly attemptId?: string;
}

export interface AwaitedReceipt<Recipient> {
	readonly messageId: string;
	/** Stable recipient authority, so a reconnected recipient can confirm or receive the message again. */
	readonly targetIdentity: string;
	/** The frame written to the recipient, written again when it registers again before confirming. */
	readonly frame: BrokerMessage;
	/**
	 * Runs once, on the recipient's confirmation. `sender` is absent once the sender's wait has ended. `paused` (#5999):
	 * the recipient keeps the message until its paused turn is continued.
	 */
	readonly complete: (recipient: Recipient, sender: ReceiptSender | undefined, paused?: true) => void;
	/** Runs when the sender's wait ends before the recipient confirms; `reason` says why, when it is not the timeout. */
	readonly expire: (sender: ReceiptSender, reason?: string) => void;
	/**
	 * Runs when a recipient still saving the message extends the sender's wait: tells the sender to keep waiting
	 * for up to `timeoutMs` more (a `send_held` frame).
	 */
	readonly hold?: (sender: ReceiptSender, timeoutMs: number) => void;
	/** #5095: runs when the message is forgotten unconfirmed, after the delivered-message retention. */
	readonly lapse?: () => void;
}

interface PendingReceipt<Recipient> extends AwaitedReceipt<Recipient> {
	sender: ReceiptSender | undefined;
	senderTimer: ReturnType<typeof setTimeout> | undefined;
	retentionTimer: ReturnType<typeof setTimeout>;
	/** When, by `performance.now()`, the sender started waiting; a save that keeps reporting progress still ends its wait after the cap. */
	readonly waitingSince: number;
}

/**
 * #3761: messages written to a recipient that confirms saves, held until that recipient says it saved them.
 * A message stays held after the sender's wait ends, so a late confirmation still settles it and a
 * re-registered recipient is sent it again; it is forgotten after the delivered-message retention.
 */
export class RecipientReceipts<Recipient> {
	private readonly pending = new Map<string, PendingReceipt<Recipient>>();

	constructor(
		private readonly senderTimeoutMs = RECIPIENT_RECEIPT_TIMEOUT_MS,
		private readonly retentionMs = DELIVERED_MESSAGE_TTL_MS,
	) {}

	/** Holds `receipt` until its recipient confirms it; a retry of the same message replaces the hold. */
	await(receipt: AwaitedReceipt<Recipient>, sender: ReceiptSender): ReceiptWait {
		this.drop(receipt.messageId);
		const entry: PendingReceipt<Recipient> = {
			...receipt,
			sender,
			senderTimer: undefined,
			retentionTimer: setTimeout(() => {
				if (this.pending.get(receipt.messageId) !== entry) return;
				this.drop(receipt.messageId);
				entry.lapse?.();
			}, this.retentionMs),
			waitingSince: performance.now(),
		};
		entry.retentionTimer.unref?.();
		this.armSenderWait(entry, this.senderTimeoutMs);
		this.pending.set(receipt.messageId, entry);
		const held = (): boolean => this.pending.get(entry.messageId) === entry;
		return {
			endSenderWait: (reason) => {
				if (held()) this.endSenderWaitOn(entry, reason);
			},
			drop: () => {
				if (!held()) return false;
				this.drop(entry.messageId);
				return true;
			},
		};
	}

	private armSenderWait(entry: PendingReceipt<Recipient>, timeoutMs: number): void {
		if (entry.senderTimer !== undefined) clearTimeout(entry.senderTimer);
		entry.senderTimer = setTimeout(() => {
			entry.senderTimer = undefined;
			const waiting = entry.sender;
			entry.sender = undefined;
			if (waiting !== undefined && this.pending.get(entry.messageId) === entry) entry.expire(waiting);
		}, timeoutMs);
	}

	/**
	 * The recipient this message was written to reports it is still saving it (for example a journal commit that waits
	 * behind other writers): the sender keeps waiting another full receipt wait instead of
	 * hearing the outcome is uncertain. A recipient that dies stops reporting, so its wait still ends; and no save
	 * holds a sender past `RECIPIENT_SAVE_MAX_WAIT_MS` (#3983).
	 */
	extend(messageId: string, targetIdentity: string): boolean {
		const entry = this.pending.get(messageId);
		if (entry === undefined || entry.targetIdentity !== targetIdentity || entry.sender === undefined) return false;
		const remaining = entry.waitingSince + RECIPIENT_SAVE_MAX_WAIT_MS - performance.now();
		if (remaining <= 0) return false;
		const timeoutMs = Math.min(this.senderTimeoutMs, remaining);
		this.armSenderWait(entry, timeoutMs);
		entry.hold?.(entry.sender, timeoutMs);
		return true;
	}

	/**
	 * The recipient `targetIdentity` names left before it confirmed these messages: each sender still waiting hears now
	 * that the outcome is uncertain, instead of at the end of its wait. The messages stay held, so a recipient that comes
	 * back under the same identity still gets them and can confirm them.
	 */
	endSenderWaitsFor(targetIdentity: string, reason: string): void {
		for (const entry of this.pending.values()) {
			if (entry.targetIdentity === targetIdentity) this.endSenderWaitOn(entry, reason);
		}
	}

	private endSenderWaitOn(entry: PendingReceipt<Recipient>, reason: string): void {
		if (entry.sender === undefined) return;
		if (entry.senderTimer !== undefined) clearTimeout(entry.senderTimer);
		entry.senderTimer = undefined;
		const waiting = entry.sender;
		entry.sender = undefined;
		entry.expire(waiting, reason);
	}

	/** Settle a held message when the confirming recipient is the one it was written to. */
	settle(messageId: string, targetIdentity: string, recipient: Recipient, paused?: true): boolean {
		const entry = this.pending.get(messageId);
		if (entry === undefined || entry.targetIdentity !== targetIdentity) return false;
		const sender = entry.sender;
		this.drop(messageId);
		if (paused === true) entry.complete(recipient, sender, true);
		else entry.complete(recipient, sender);
		return true;
	}

	/** Frames still waiting for this recipient, in the order they were first written. */
	framesFor(targetIdentity: string): BrokerMessage[] {
		return [...this.pending.values()]
			.filter((entry) => entry.targetIdentity === targetIdentity)
			.map((entry) => entry.frame);
	}

	drop(messageId: string): void {
		const entry = this.pending.get(messageId);
		if (entry === undefined) return;
		this.pending.delete(messageId);
		if (entry.senderTimer !== undefined) clearTimeout(entry.senderTimer);
		clearTimeout(entry.retentionTimer);
	}

	clear(): void {
		for (const messageId of [...this.pending.keys()]) this.drop(messageId);
	}
}
