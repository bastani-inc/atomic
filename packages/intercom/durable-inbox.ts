import type { SessionEntry } from "@bastani/atomic";
import { isMessage, isSessionInfo } from "./broker/client-message-validation.js";
import type { RestoredIntercomPeer } from "./session-recovery.js";
import type { Message, SessionInfo } from "./types.js";

/** #3761: custom session entry saving an Intercom message when it arrives, before the broker reports it delivered. */
export const INTERCOM_INBOX_ENTRY = "intercom_inbox";

/**
 * #3761: custom session entry recording that a saved message was handled without an `intercom_message` card
 * (refused while busy), so resume does not show it.
 */
export const INTERCOM_INBOX_HANDLED_ENTRY = "intercom_inbox_handled";

/**
 * #3761: the lightweight extension asks the loaded runtime to replay a resumed session's unshown saved messages.
 * They pass the same sender-liveness decision as #3760's interrupted Intercom cards, so the request carries what
 * that decision needs; `completion` resolves the notices for the one session recovery notice.
 */
export const INTERCOM_INBOX_REPLAY_EVENT = "intercom:inbox-replay";

export interface IntercomInboxReplayRequest {
	/** The peers connected after the restart; undefined when Intercom could not be reached. */
	readonly peers: readonly SessionInfo[] | undefined;
	/** Children relaunched in this recovery that have not registered with Intercom yet. */
	readonly restored: readonly RestoredIntercomPeer[];
	completion?: Promise<readonly string[]>;
}

export interface IntercomInboxRecord {
	readonly message: Message;
	readonly from: SessionInfo;
	readonly receivedAt: number;
	readonly channel?: "supervisor";
}

function inboxRecord(entry: SessionEntry): IntercomInboxRecord | undefined {
	if (entry.type !== "custom" || entry.customType !== INTERCOM_INBOX_ENTRY) return undefined;
	const data = entry.data as Partial<IntercomInboxRecord> | undefined;
	if (!isMessage(data?.message) || !isSessionInfo(data.from) || typeof data.receivedAt !== "number") return undefined;
	return {
		message: data.message,
		from: data.from,
		receivedAt: data.receivedAt,
		...(data.channel === "supervisor" ? { channel: "supervisor" as const } : {}),
	};
}

/** Ids of the Intercom messages already written to the session as `intercom_message` cards: the one consume rule. */
export function consumedIntercomMessageIds(entries: Iterable<SessionEntry>): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== "intercom_message") continue;
		const id = (entry.details as { message?: { id?: string } } | undefined)?.message?.id;
		if (typeof id === "string") ids.add(id);
	}
	return ids;
}

/** Ids of saved messages handled without a card: a reply recorded by its waiting ask, or an explicit handled record. */
function handledIntercomMessageIds(entries: Iterable<SessionEntry>): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		if (entry.customType !== "intercom_received" && entry.customType !== INTERCOM_INBOX_HANDLED_ENTRY) continue;
		const id = (entry.data as { messageId?: unknown } | undefined)?.messageId;
		if (typeof id === "string") ids.add(id);
	}
	return ids;
}

export function savedIntercomMessageIds(entries: Iterable<SessionEntry>): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		const record = inboxRecord(entry);
		if (record !== undefined) ids.add(record.message.id);
	}
	return ids;
}

/**
 * Saved messages that never became an `intercom_message` card and were not otherwise handled, once each, in the
 * order they arrived. That is the order they were saved: a session saves its arrivals in order. Their saved times
 * come from the machine's clock, which can be set back, so they do not decide it. `taken` names the messages the
 * session took in entries a resumed window left out (#6168): the window can keep a reply's saved arrival without the
 * entry that took it.
 */
export function unconsumedIntercomInbox(
	entries: Iterable<SessionEntry>,
	taken: Iterable<string> = [],
): IntercomInboxRecord[] {
	const branch = [...entries];
	const consumed = consumedIntercomMessageIds(branch);
	for (const id of handledIntercomMessageIds(branch)) consumed.add(id);
	for (const id of taken) consumed.add(id);
	const records = new Map<string, IntercomInboxRecord>();
	for (const entry of branch) {
		const record = inboxRecord(entry);
		if (record === undefined || consumed.has(record.message.id) || records.has(record.message.id)) continue;
		records.set(record.message.id, record);
	}
	return [...records.values()];
}

export interface DurableInboxOptions {
	/** False for a session that is not saved (`--no-session`): messages are confirmed without saving them. */
	readonly durable: () => boolean;
	readonly entries: () => Iterable<SessionEntry>;
	/** Saves `records` in the session, in order, in one write: all of them or none. */
	readonly append: (records: readonly IntercomInboxRecord[]) => Promise<void>;
	readonly appendHandled: (messageId: string) => Promise<void>;
	readonly now?: () => number;
}

/** `fresh`: saved now, show it. `redelivered`: already saved, only confirmed again. `unsaved`: not confirmed. */
export type DurableInboxArrival = "fresh" | "redelivered" | "unsaved";

interface WaitingArrival {
	readonly from: SessionInfo;
	readonly message: Message;
	readonly channel: "supervisor" | undefined;
	readonly acknowledge: () => void;
	readonly settle: (arrival: DurableInboxArrival) => void;
}

/**
 * #3761: save each arriving Intercom message, then confirm it to the broker, before it is queued to be shown.
 * Arrivals are settled in the order they arrived, so they are shown in that order. The messages that arrive while a save
 * is under way are saved together in the next one, so a recipient that saves slowly (a busy session) keeps up with its
 * senders instead of answering each a save later than the one before.
 */
export class DurableInbox {
	private readonly saved = new Set<string>();
	private waiting: WaitingArrival[] = [];
	private saving = false;

	constructor(private readonly options: DurableInboxOptions) {}

	receive(
		from: SessionInfo,
		message: Message,
		channel: "supervisor" | undefined,
		acknowledge: () => void,
	): Promise<DurableInboxArrival> {
		const arrival = Promise.withResolvers<DurableInboxArrival>();
		this.waiting.push({ from, message, channel, acknowledge, settle: arrival.resolve });
		if (!this.saving) void this.saveWaiting();
		return arrival.promise;
	}

	/** Record that a saved message was handled without a card, so resume does not show it. */
	async handledWithoutCard(messageId: string): Promise<void> {
		if (!this.options.durable()) return;
		if (!this.saved.has(messageId) && !savedIntercomMessageIds(this.options.entries()).has(messageId)) return;
		try {
			await this.options.appendHandled(messageId);
		} catch {
			// Unrecorded, the message is shown again on resume rather than lost.
		}
	}

	/** Saves what is waiting, one batch at a time; what arrives during a save waits for the next one. */
	private async saveWaiting(): Promise<void> {
		this.saving = true;
		try {
			// Arrivals handed over in the same turn join the first batch.
			await Promise.resolve();
			while (this.waiting.length > 0) {
				const batch = this.waiting;
				this.waiting = [];
				try {
					await this.save(batch);
				} catch {
					// Reading the session failed (a context that went stale): nothing of the batch was confirmed, so the broker
					// sends it again, and its senders' places in line are given up rather than left waiting.
					for (const arrival of batch) arrival.settle("unsaved");
				}
			}
		} finally {
			this.saving = false;
		}
	}

	private async save(batch: readonly WaitingArrival[]): Promise<void> {
		const confirm = (arrival: WaitingArrival): void => {
			try {
				arrival.acknowledge();
			} catch {
				// The broker sends the saved message again after a reconnect; that copy is confirmed instead.
			}
		};
		if (!this.options.durable()) {
			for (const arrival of batch) {
				confirm(arrival);
				arrival.settle("fresh");
			}
			return;
		}
		const savedBefore = savedIntercomMessageIds(this.options.entries());
		const fresh: WaitingArrival[] = [];
		const freshIds = new Set<string>();
		for (const arrival of batch) {
			const id = arrival.message.id;
			if (this.saved.has(id) || savedBefore.has(id) || freshIds.has(id)) continue;
			freshIds.add(id);
			fresh.push(arrival);
		}
		let written = fresh.length === 0;
		if (!written) {
			const receivedAt = this.options.now?.() ?? Date.now();
			try {
				await this.options.append(
					fresh.map(({ message, from, channel }) => ({
						message,
						from,
						receivedAt,
						...(channel === undefined ? {} : { channel }),
					})),
				);
				written = true;
			} catch {
				// None of them is saved; unconfirmed, the broker sends them again.
			}
		}
		const firsts = new Set(fresh);
		for (const arrival of batch) {
			const id = arrival.message.id;
			if (firsts.has(arrival)) {
				if (!written) {
					arrival.settle("unsaved");
					continue;
				}
				this.saved.add(id);
				confirm(arrival);
				arrival.settle("fresh");
			} else if (this.saved.has(id) || savedBefore.has(id)) {
				this.saved.add(id);
				confirm(arrival);
				arrival.settle("redelivered");
			} else {
				// A second copy of a message whose save failed in this batch.
				arrival.settle("unsaved");
			}
		}
	}
}
