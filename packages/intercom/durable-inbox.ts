import type { ExtensionContext, SessionEntry } from "@bastani/atomic";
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
	for (const entry of entries) addConsumedIntercomMessageId(ids, entry);
	return ids;
}

function addConsumedIntercomMessageId(ids: Set<string>, entry: SessionEntry): void {
	if (entry.type !== "custom_message" || entry.customType !== "intercom_message") return;
	const id = (entry.details as { message?: { id?: string } } | undefined)?.message?.id;
	if (typeof id === "string") ids.add(id);
}

/** What {@link ConsumedIntercomMessages} reads of a session. */
export type ConsumedIntercomMessagesSession = Pick<ExtensionContext["sessionManager"], "getBranch"> &
	Partial<Pick<ExtensionContext["sessionManager"], "getSessionId" | "getLeafId" | "hasFullHistory">>;

/**
 * The session manager's count of changes to its tree, kept under this global symbol and not part of the SDK. It grows
 * with every change, including a history that replaces the session's with the leaf at the same entry id. A manager
 * without it (one an in-place update left running) is followed by its leaf alone.
 */
const sessionChangeVersion = Symbol.for("@bastani/atomic/session-manager/change-version@1");

function changeVersionOf(session: ConsumedIntercomMessagesSession): number | undefined {
	const read = (session as unknown as Record<symbol, unknown>)[sessionChangeVersion];
	return typeof read === "function" ? (read as () => number).call(session) : undefined;
}

/**
 * {@link consumedIntercomMessageIds} of a session's current branch, kept as the branch grows. A busy session asks for
 * every arriving message, and again when it hands queued ones out; a batch of messages saved together read a long
 * branch whole once per message. With the session's whole history loaded, questions while the session's tree has not
 * changed read nothing. Otherwise the branch is read again, and when it still starts with the very entries of the last
 * read, only the entries after them are checked; anything else (the branch moved or reset, a history replaced the
 * session's, or a partly loaded history was loaded further or trimmed) is checked whole. Another session, or the same
 * handle on another session, starts anew.
 */
export class ConsumedIntercomMessages {
	private last:
		| {
				readonly session: ConsumedIntercomMessagesSession;
				readonly sessionId: string | undefined;
				readonly fullHistory: boolean | undefined;
				leafId: string | null | undefined;
				changeVersion: number | undefined;
				branch: readonly SessionEntry[];
				readonly ids: Set<string>;
		  }
		| undefined;

	constructor(private readonly session: () => ConsumedIntercomMessagesSession | undefined) {}

	/** The ids; the set is this object's own and changes with later calls. A session that cannot be read shows none. */
	ids(): ReadonlySet<string> {
		try {
			return this.read();
		} catch {
			this.last = undefined;
			return new Set();
		}
	}

	private read(): ReadonlySet<string> {
		const session = this.session();
		if (session === undefined) {
			this.last = undefined;
			return new Set();
		}
		const sessionId = session.getSessionId?.();
		const fullHistory = session.hasFullHistory?.();
		// A host without a leaf read (one an in-place update left running) reads the branch for every question, as before.
		const leafId = session.getLeafId?.();
		const changeVersion = changeVersionOf(session);
		const last = this.last;
		const same =
			last !== undefined &&
			last.session === session &&
			last.sessionId === sessionId &&
			last.fullHistory === fullHistory;
		// A partly loaded history can load further or be trimmed with the leaf where it was.
		if (
			same &&
			fullHistory === true &&
			leafId !== undefined &&
			last.leafId === leafId &&
			last.changeVersion === changeVersion
		)
			return last.ids;
		const branch = session.getBranch();
		if (same && startsWith(branch, last.branch)) {
			for (let index = last.branch.length; index < branch.length; index++)
				addConsumedIntercomMessageId(last.ids, branch[index]!);
			last.leafId = leafId;
			last.changeVersion = changeVersion;
			last.branch = branch;
			return last.ids;
		}
		const ids = consumedIntercomMessageIds(branch);
		this.last = { session, sessionId, fullHistory, leafId, changeVersion, branch, ids };
		return ids;
	}
}

/** Whether `branch` begins with the very entries of `prefix`, in order. */
function startsWith(branch: readonly SessionEntry[], prefix: readonly SessionEntry[]): boolean {
	if (branch.length < prefix.length) return false;
	for (let index = 0; index < prefix.length; index++) if (branch[index] !== prefix[index]) return false;
	return true;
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
	/**
	 * Ends `connection`, the connection arrivals came on, as a lost one: its broker keeps the messages this session did
	 * not confirm and sends them again, in the order they were sent, once the session registers again.
	 */
	readonly endConnection?: (connection: object) => void;
	/** How long to wait before each new try of a save that failed; there are as many new tries as delays. */
	readonly retryDelaysMs?: readonly number[];
}

/** A save that fails is tried again twice, after 100 ms and after 500 ms more, as a database lock passes. */
const SAVE_RETRY_DELAYS_MS = [100, 500] as const;

/** `fresh`: saved now, show it. `redelivered`: already saved, only confirmed again. `unsaved`: not confirmed. */
export type DurableInboxArrival = "fresh" | "redelivered" | "unsaved";

/**
 * Whether a message this session made itself (one received with no connection) is shown once its save settled as
 * `arrival`. No broker sends such a message again, so it is shown even when it could not be saved; only a restart
 * before its card is written loses it. A copy saved earlier is not shown again.
 */
export function showsOwnArrival(arrival: DurableInboxArrival): boolean {
	return arrival !== "redelivered";
}

interface WaitingArrival {
	readonly from: SessionInfo;
	readonly message: Message;
	readonly channel: "supervisor" | undefined;
	readonly acknowledge: () => void;
	readonly settle: (arrival: DurableInboxArrival) => void;
	/**
	 * The connection it came on, when the broker sends it again on the next one if it is not confirmed on this one.
	 * Undefined for a message this session made itself, which nobody sends again: see {@link showsOwnArrival}.
	 */
	readonly connection: object | undefined;
}

/**
 * #3761: save each arriving Intercom message, then confirm it to the broker, before it is queued to be shown.
 * Arrivals are settled in the order they arrived, so they are shown in that order. The messages that arrive while a save
 * is under way are saved together in the next one, so a recipient that saves slowly (a busy session) keeps up with its
 * senders instead of answering each a save later than the one before.
 *
 * A save that fails is tried again before anything that arrived after it, so a later message is never saved and shown
 * ahead of it. Once its new tries fail too, its connection ends: nothing else that came on that connection is saved,
 * and the broker sends all of it again, in order, on the next one.
 */
export class DurableInbox {
	private readonly saved = new Set<string>();
	private waiting: WaitingArrival[] = [];
	private saving = false;
	/** Connections whose arrivals are no longer saved: the broker sends them again on the next connection. */
	private readonly ended = new WeakSet<object>();

	constructor(private readonly options: DurableInboxOptions) {}

	receive(
		from: SessionInfo,
		message: Message,
		channel: "supervisor" | undefined,
		acknowledge: () => void,
		connection?: object,
	): Promise<DurableInboxArrival> {
		const arrival = Promise.withResolvers<DurableInboxArrival>();
		this.waiting.push({ from, message, channel, acknowledge, settle: arrival.resolve, connection });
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

	/**
	 * Saves what is waiting, one batch at a time; what arrives during a save waits for the next one. What a save could
	 * not write goes back ahead of it.
	 */
	private async saveWaiting(): Promise<void> {
		this.saving = true;
		const delays = this.options.retryDelaysMs ?? SAVE_RETRY_DELAYS_MS;
		let retries = 0;
		try {
			// Arrivals handed over in the same turn join the first batch.
			await Promise.resolve();
			while (this.waiting.length > 0) {
				const batch: WaitingArrival[] = [];
				for (const arrival of this.waiting) {
					if (arrival.connection !== undefined && this.ended.has(arrival.connection)) arrival.settle("unsaved");
					else batch.push(arrival);
				}
				this.waiting = [];
				let unwritten: readonly WaitingArrival[];
				try {
					unwritten = await this.save(batch);
				} catch {
					// Reading the session failed (a context that went stale): nothing of the batch was confirmed.
					unwritten = batch;
				}
				if (unwritten.length === 0) {
					retries = 0;
					continue;
				}
				if (retries < delays.length) {
					await new Promise((resolveDelay) => setTimeout(resolveDelay, delays[retries]));
					retries++;
					this.waiting = [...unwritten, ...this.waiting];
					continue;
				}
				// Given up: nothing of it was confirmed, so the broker sends it again. A later arrival on its connection must
				// not be saved ahead of it, so that connection ends, and the broker sends all of it again, in order, on the
				// next one. The senders' places in line are given up rather than left waiting. An arrival that came on no
				// connection is this session's own: no broker sends it again, so its caller shows it ({@link showsOwnArrival}).
				retries = 0;
				for (const arrival of unwritten) {
					arrival.settle("unsaved");
					const { connection } = arrival;
					if (connection === undefined || this.ended.has(connection)) continue;
					this.ended.add(connection);
					this.options.endConnection?.(connection);
				}
			}
		} finally {
			this.saving = false;
		}
	}

	/** Saves `batch`, settles what it saved or found saved, and answers the arrivals it could not write, in order. */
	private async save(batch: readonly WaitingArrival[]): Promise<readonly WaitingArrival[]> {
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
			return [];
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
		const unwritten: WaitingArrival[] = [];
		for (const arrival of batch) {
			const id = arrival.message.id;
			if (firsts.has(arrival)) {
				if (!written) {
					unwritten.push(arrival);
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
				// A second copy of a message whose save failed in this batch: tried again with it.
				unwritten.push(arrival);
			}
		}
		return unwritten;
	}
}
