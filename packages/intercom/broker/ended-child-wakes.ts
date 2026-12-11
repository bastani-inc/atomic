import { type HeldSend, OWNER_AWAY_MAX_MS, RESTORING_RECIPIENT_HOLD_MS } from "./restoring-recipients.js";

/**
 * #5999: a send or ask to a subagent that finished on its own (it completed or failed) wakes it through the session
 * that launched it. The broker queues the message, answers its sender at once with a `queued` frame naming this
 * target, asks the owner to resume the child, and hands the message to the child, as an ordinary Intercom message,
 * when the resumed child registers again.
 */
export const RESUMING_RECIPIENT_TARGET = "resuming subagent";
/**
 * #5999: a send or ask to a subagent that was stopped on purpose (paused, quit, or interrupted with its parent) does not
 * wake it: the broker queues the message, answers its sender at once with a `queued` frame naming this target, and hands
 * it to the child, after whatever the child is continued with, when its launching session continues it.
 */
export const PAUSED_RECIPIENT_TARGET = "paused subagent";

/**
 * #5999: the `queued` target for a message a live subagent saved while its user had paused its turn: it reaches the
 * subagent's model when the subagent is continued. Unlike {@link PAUSED_RECIPIENT_TARGET}, the subagent keeps it, not the
 * broker.
 */
export const PAUSED_LIVE_RECIPIENT_TARGET = "paused subagent (saved)";

/** #5999: what a subagent's launching session does with a message sent to it once it ended (`EndedChildFrame.messages`). */
export type EndedChildMessages = "wake" | "hold";

/** How long the owner has to say it is resuming the child before the messages queued for it fail. */
export const ENDED_CHILD_WAKE_ANSWER_MS = 20_000;
/** How long, once its owner said it is resuming it, the child has to register before its queued messages fail. */
export const ENDED_CHILD_WAKE_START_MAX_MS = 60 * 60_000;
/**
 * How long a message kept for a paused subagent outlives the connection of the session that launched it: as long as
 * a send to a released subagent waits for that session to come back. A message for a paused subagent otherwise waits,
 * with no time limit, until that session continues it.
 */
export const ENDED_CHILD_OWNER_RETURN_MS = RESTORING_RECIPIENT_HOLD_MS;
/**
 * How long messages queued for subagents wait for the session that launched them to come back once it is away (it
 * disconnected without ending for good, or the broker restarted), counted while it is away without a break: 7 days, the
 * retention of asks kept for an away session (`AWAY_ASK_RETENTION_MS`) and of messages queued for a session on another
 * machine (`KNOWN_SESSION_RETENTION_MS`). Back, its count starts again; while it is connected they wait with no limit.
 */
export const ENDED_CHILD_OWNER_AWAY_MAX_MS = OWNER_AWAY_MAX_MS;
/** How long a durable ended-child queue write waits for another process's write lock before failing. */
export const ENDED_QUEUE_LOCK_WAIT_MS = 5_000;
/** The most bytes of messages queued for one subagent that ended; a message beyond it is refused. */
export const ENDED_CHILD_QUEUE_BYTES_MAX = 32 * 1024 * 1024;
/** The most bytes of messages queued for subagents that ended, across the broker. */
export const ENDED_CHILD_QUEUE_BYTES_TOTAL_MAX = 256 * 1024 * 1024;

/**
 * Durable wake queue: a send's server deadline passed before commit, so its write was rolled back or never started
 * (proven non-committed) and its sender receives the existing retryable failure before the client send timeout.
 */
export class EndedChildQueueDeadlineError extends Error {
	constructor() {
		super("send deadline exceeded");
		this.name = "EndedChildQueueDeadlineError";
	}
}

/**
 * Durable wake queue: a failure occurred strictly before any write for this send started (e.g. lock acquisition
 * failed before `item.write(tx)` ran), proving non-commit so the sender may safely retry.
 */
export class EndedChildQueuePreWriteError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "EndedChildQueuePreWriteError";
	}
}

/**
 * Durable wake queue: a write started (or committed) before a deadline or adapter failure occurred, so the broker
 * cannot prove no row was committed; its sender receives `outcomeUnknown: true` rather than a retryable "not queued".
 */
export class EndedChildQueueCommitUncertainError extends Error {
	constructor(cause?: unknown) {
		super("durable ended-child queue commit outcome unknown", cause === undefined ? undefined : { cause });
		this.name = "EndedChildQueueCommitUncertainError";
	}
}

/**
 * Durable wake queue: the store has no room left for a message (its file reached its page limit, or the disk is full):
 * that write alone is refused, nothing else. `reason`, once set, is what its sender is told.
 */
export class EndedChildQueueFullError extends Error {
	constructor(
		cause: unknown,
		readonly reason?: string,
	) {
		super(reason ?? "the store of messages for subagents that ended is full", { cause });
		this.name = "EndedChildQueueFullError";
	}
}
/** The window the wake bounds count in. */
export const ENDED_CHILD_WAKE_WINDOW_MS = 10 * 60_000;
/** The most times one child is woken by messages within {@link ENDED_CHILD_WAKE_WINDOW_MS}. */
export const ENDED_CHILD_WAKES_PER_WINDOW = 6;
/** The short burst window the wake bounds pace wakes within before coalescing defers. */
const ENDED_CHILD_WAKE_BURST_WINDOW_MS = 60_000;
/** The most immediate wakes per child within {@link ENDED_CHILD_WAKE_BURST_WINDOW_MS} before coalescing defers. */
const ENDED_CHILD_WAKES_PER_BURST_WINDOW = 2;
/**
 * The longest chain of wakes: a child woken by a message from a session that a wake itself started (within the
 * window) is one wake further down the chain. Two agents waking each other in turn reach it after this many wakes.
 */
export const ENDED_CHILD_WAKE_CHAIN_MAX = 4;
/** The most children the wake bounds remember; the oldest is forgotten first. */
const WAKE_BUDGET_KEYS_MAX = 4_096;

/** Who sent the message that wakes a child, as the child's owner is told. */
export interface EndedChildWaker {
	readonly id: string;
	readonly name?: string;
}

/** The broker asks the owner to resume this child for messages now queued for it. */
export interface EndedChildWakeRequest {
	readonly ownerSessionId: string;
	readonly childName: string;
	readonly childId?: string;
	/** Names this wake; the owner's answer must carry it. */
	readonly wakeId: string;
	readonly waker: EndedChildWaker;
	/** The waking message's display text, without attachments. */
	readonly messageText?: string;
	/** How far down a chain of wakes this one is (1: its sender was not itself woken). */
	readonly depth: number;
}

/** A queued message that will not reach its child, and why; told to its sender as a delivery failure. */
export interface EndedChildWakeFailure {
	readonly held: HeldSend;
	readonly childName: string;
	readonly reason: string;
}

const queuedForWake = new WeakSet<HeldSend>();
const heldWhilePaused = new WeakSet<HeldSend>();

const maybeDelivered = new WeakSet<HeldSend>();
const wakeChains = new WeakMap<HeldSend, WakeChainEvidence>();
const missingWakeChain = new WeakSet<HeldSend>();

/**
 * Durable wake queue: a queued message an earlier broker had already handed to its subagent, which did not confirm it
 * before that broker was gone: the subagent may have it. It is handed over again when the subagent registers (a copy it
 * saved is ignored), never wakes it on its own, and a failure of it says it may already have reached the subagent.
 */
export function markMaybeDelivered(held: HeldSend): void {
	maybeDelivered.add(held);
}

export function isMaybeDelivered(held: HeldSend): boolean {
	return maybeDelivered.has(held);
}

/** Attach broker-derived admission-time wake chain evidence to a queued send. */
export function setWakeChain(held: HeldSend, chain: WakeChainEvidence): void {
	missingWakeChain.delete(held);
	wakeChains.set(held, chain);
}

export function wakeChainOf(held: HeldSend): WakeChainEvidence | undefined {
	return wakeChains.get(held);
}

/**
 * Mark a restored queued send that lacks valid broker-derived chain evidence: it stays queued for owner-authorized
 * child registration, never substitutes the sender's current depth, and never originates an automatic wake.
 */
export function markMissingWakeChain(held: HeldSend): void {
	wakeChains.delete(held);
	missingWakeChain.add(held);
}

export function isMissingWakeChain(held: HeldSend): boolean {
	return missingWakeChain.has(held);
}

/** Whether this held send was answered `queued` and waits for its child to be resumed, rather than holding its sender. */
export function isQueuedForWake(held: HeldSend): boolean {
	return queuedForWake.has(held);
}

/** Whether this queued send waits for a paused child to be continued, so it reaches the child after what continues it. */
export function isHeldWhilePaused(held: HeldSend): boolean {
	return heldWhilePaused.has(held);
}

export function markQueuedForWake(held: HeldSend, messages: EndedChildMessages): void {
	queuedForWake.add(held);
	if (messages === "hold") heldWhilePaused.add(held);
	else heldWhilePaused.delete(held);
}

/** Whether a send asks to wake an ended recipient: the sender opted in, and it is not one copy of a pattern send. */
export function sendWakesEndedRecipient(clientMessage: Readonly<Record<string, unknown>>): boolean {
	if (clientMessage.type !== "send" || clientMessage.wakeEndedRecipient !== true) return false;
	const message = clientMessage.message as { readonly broadcastId?: unknown; readonly replyTo?: unknown } | undefined;
	return message?.broadcastId === undefined;
}

export type WakeBudgetVerdict =
	| { readonly ok: true; readonly depth: number; readonly deferMs?: number }
	| { readonly ok: false; readonly why: string };

/** Chain evidence captured when a message is admitted, independent of later runs of the same logical sender. */
export interface WakeChainEvidence {
	readonly depth: number;
	/** Monotonic timestamp (`now()`) when the sender's wake chain window expires; absent for depth 1. */
	readonly expiresAt?: number;
}

/** Broker-derived wake chain evidence persisted alongside a queued message so broker restarts preserve it. */
export interface PersistedWakeChainEvidence {
	readonly depth: number;
	/** Wall-clock milliseconds (`Date.now()`) when the sender's wake chain window expires; absent for depth 1. */
	readonly expiresAtWall?: number;
}

/**
 * Durable wake queue: where the wake bounds write what they count, so a restart does not reset them. Times are wall
 * clock (`Date.now()`); the bounds count in `performance.now()`, which is per process.
 */
export interface EndedChildWakeBudgetJournal {
	wake(childKey: string, at: number, depth: number): void;
	awake(childKey: string, depth: number, at: number): void;
}

/** A wake the bounds counted, or a child back from one, as the journal recorded it. */
export interface EndedChildWakeBudgetEvent {
	readonly childKey: string;
	readonly kind: "wake" | "awake";
	readonly at: number;
	readonly depth: number;
}

/**
 * #5999: the bounds on message wakes, so agents cannot wake each other without end. Each child is woken at most
 * {@link ENDED_CHILD_WAKES_PER_WINDOW} times per {@link ENDED_CHILD_WAKE_WINDOW_MS}, and a chain of wakes, each started
 * by a message from a session the previous wake resumed, is at most {@link ENDED_CHILD_WAKE_CHAIN_MAX} long. A wake
 * whose sender was woken by this very child counts as one more link of that chain. Keys are the broker's
 * `<owner session>\0<child name>` departure keys; everything is in memory, as the departures themselves are.
 */
export class EndedChildWakeBudget {
	private readonly wakes = new Map<string, number[]>();
	private readonly awake = new Map<string, { readonly depth: number; readonly at: number }>();
	/** Durable wake queue: where wakes and chain depths are written, so they outlive the broker. */
	journal: EndedChildWakeBudgetJournal | undefined;

	constructor(
		private readonly now: () => number = () => performance.now(),
		private readonly windowMs = ENDED_CHILD_WAKE_WINDOW_MS,
		private readonly perWindow = ENDED_CHILD_WAKES_PER_WINDOW,
		private readonly chainMax = ENDED_CHILD_WAKE_CHAIN_MAX,
		private readonly wallNow: () => number = Date.now,
		private readonly burstWindowMs = Math.min(ENDED_CHILD_WAKE_BURST_WINDOW_MS, windowMs),
		private readonly perBurstWindow = Math.min(ENDED_CHILD_WAKES_PER_BURST_WINDOW, perWindow),
	) {}

	/**
	 * Durable wake queue: count again what an earlier broker counted. A wall-clock time is placed as far back on this
	 * process's clock as it is in the past, and never in the future: after the wall clock stepped back, a wake counts as
	 * just now and is forgotten one window later, so the bounds are never stricter for longer than a window.
	 */
	restore(events: readonly EndedChildWakeBudgetEvent[]): void {
		const now = this.now();
		const wallNow = this.wallNow();
		for (const event of events) {
			const at = now - Math.max(0, wallNow - event.at);
			if (now - at >= this.windowMs) continue;
			if (event.kind === "wake") {
				const recent = this.wakes.get(event.childKey) ?? [];
				recent.push(at);
				recent.sort((left, right) => left - right);
				this.wakes.set(event.childKey, recent);
				this.trim(this.wakes);
			} else {
				const known = this.awake.get(event.childKey);
				if (known !== undefined && known.at > at) continue;
				this.awake.delete(event.childKey);
				this.awake.set(event.childKey, { depth: event.depth, at });
				this.trim(this.awake);
			}
		}
	}

	/** Capture `senderKey`'s wake chain evidence at admission time so later runs of that logical sender cannot change it. */
	captureChain(senderKey: string | undefined): WakeChainEvidence {
		const now = this.now();
		if (senderKey === undefined) return { depth: 1 };
		const awake = this.awake.get(senderKey);
		if (awake === undefined) return { depth: 1 };
		if (now - awake.at > this.windowMs) {
			this.awake.delete(senderKey);
			return { depth: 1 };
		}
		return { depth: awake.depth + 1, expiresAt: awake.at + this.windowMs };
	}

	/** Convert captured monotonic chain evidence into wall-clock form for durable storage across broker restarts. */
	persistChain(chain: WakeChainEvidence): PersistedWakeChainEvidence {
		if (chain.depth <= 1 || chain.expiresAt === undefined) return { depth: 1 };
		const remaining = Math.max(0, chain.expiresAt - this.now());
		if (remaining === 0) return { depth: 1 };
		return { depth: chain.depth, expiresAtWall: Math.round(this.wallNow() + Math.min(remaining, this.windowMs)) };
	}

	/** How long captured chain evidence still counts: what another broker is told, on no shared clock. */
	remainingMs(chain: WakeChainEvidence): number {
		if (chain.depth <= 1 || chain.expiresAt === undefined) return 0;
		return Math.max(0, Math.round(chain.expiresAt - this.now()));
	}

	/** Chain evidence another broker took from its registered sender: `depth`, counting for `remainingMs` more. */
	chainFrom(depth: number, remainingMs: number): WakeChainEvidence {
		if (!Number.isSafeInteger(depth) || depth <= 1 || !Number.isFinite(remainingMs) || remainingMs <= 0) return { depth: 1 };
		return { depth, expiresAt: this.now() + Math.min(remainingMs, this.windowMs) };
	}

	/**
	 * Translate persisted wall-clock chain evidence safely onto this process's monotonic clock. A backwards wall-clock
	 * step is clamped to at most one wake window so the chain never stays active longer than a window.
	 */
	restoreChain(persisted: PersistedWakeChainEvidence): WakeChainEvidence {
		if (!Number.isSafeInteger(persisted.depth) || persisted.depth <= 1 || persisted.expiresAtWall === undefined)
			return { depth: 1 };
		if (!Number.isFinite(persisted.expiresAtWall)) return { depth: 1 };
		const remaining = persisted.expiresAtWall - this.wallNow();
		if (remaining <= 0) return { depth: 1 };
		return { depth: persisted.depth, expiresAt: this.now() + Math.min(remaining, this.windowMs) };
	}

	/**
	 * Whether `childKey` may be woken now or after coalescing deferral, and how deep.
	 * Accepts either a live `senderKey` or previously captured {@link WakeChainEvidence}.
	 * Anti-loop chain depth fails closed; rolling rate limits coalesce by returning `deferMs` instead of refusing.
	 */
	check(childKey: string, sender: string | WakeChainEvidence | undefined): WakeBudgetVerdict {
		const now = this.now();
		const depth = this.resolveDepth(sender, now);
		if (depth > this.chainMax)
			return {
				ok: false,
				why: `the message came from a chain of ${depth - 1} subagents each woken by the one before, and wakes stop at ${this.chainMax} in a row so agents cannot wake each other without end`,
			};
		const deferMs = this.rateDeferMs(childKey, now);
		return deferMs === undefined ? { ok: true, depth } : { ok: true, depth, deferMs };
	}

	/** Count a wake of `childKey`, `depth` down its chain. */
	commit(childKey: string, depth = 1): void {
		const now = this.now();
		const recent = this.recentWakes(childKey, now);
		recent.push(now);
		this.wakes.delete(childKey);
		this.wakes.set(childKey, recent);
		this.trim(this.wakes);
		this.journal?.wake(childKey, this.wallNow(), depth);
	}

	/** The child registered again from a wake `depth` down its chain: messages it sends wake one further down. */
	awoke(childKey: string, depth: number): void {
		this.awake.delete(childKey);
		this.awake.set(childKey, { depth, at: this.now() });
		this.trim(this.awake);
		this.journal?.awake(childKey, depth, this.wallNow());
	}

	/** The child registered again without a wake (its owner resumed it): it starts no chain. */
	resumedByOwner(childKey: string): void {
		if (!this.awake.delete(childKey)) return;
		this.journal?.awake(childKey, 0, this.wallNow());
	}

	/**
	 * A child's key changed, as when its owner comes back under a new session id: what was counted under `fromKey` now
	 * counts under `toKey`, so the bounds do not start over.
	 */
	moveKey(fromKey: string, toKey: string): void {
		if (fromKey === toKey) return;
		const now = this.now();
		const moved = this.recentWakes(fromKey, now);
		if (moved.length > 0) {
			const merged = [...this.recentWakes(toKey, now), ...moved].sort((left, right) => left - right);
			this.wakes.delete(fromKey);
			this.wakes.set(toKey, merged);
			this.trim(this.wakes);
			for (const at of moved) this.journal?.wake(toKey, this.wallNow() - (now - at), 1);
		}
		const awake = this.awake.get(fromKey);
		if (awake === undefined) return;
		this.awake.delete(fromKey);
		this.awake.set(toKey, awake);
		this.trim(this.awake);
		this.journal?.awake(toKey, awake.depth, this.wallNow() - (now - awake.at));
	}

	sizes(): { readonly wakes: number; readonly awake: number } {
		return { wakes: this.wakes.size, awake: this.awake.size };
	}

	private resolveDepth(sender: string | WakeChainEvidence | undefined, now: number): number {
		if (sender === undefined) return 1;
		if (typeof sender === "string") return this.depthOf(sender, now) + 1;
		if (sender.expiresAt !== undefined && now > sender.expiresAt) return 1;
		return sender.depth;
	}

	private rateDeferMs(childKey: string, now: number): number | undefined {
		const recent = this.recentWakes(childKey, now);
		let deferUntil = 0;
		if (recent.length >= this.perWindow) {
			const blocking = recent[recent.length - this.perWindow]!;
			deferUntil = Math.max(deferUntil, blocking + this.windowMs);
		}
		if (this.burstWindowMs > 0 && this.perBurstWindow > 0) {
			const recentBurst = recent.filter((at) => now - at < this.burstWindowMs);
			if (recentBurst.length >= this.perBurstWindow) {
				const blocking = recentBurst[recentBurst.length - this.perBurstWindow]!;
				deferUntil = Math.max(deferUntil, blocking + this.burstWindowMs);
			}
		}
		return deferUntil > now ? Math.max(1, Math.ceil(deferUntil - now)) : undefined;
	}

	private depthOf(senderKey: string | undefined, now: number): number {
		if (senderKey === undefined) return 0;
		const awake = this.awake.get(senderKey);
		if (awake === undefined) return 0;
		if (now - awake.at > this.windowMs) {
			this.awake.delete(senderKey);
			return 0;
		}
		return awake.depth;
	}

	private recentWakes(childKey: string, now: number): number[] {
		const recent = (this.wakes.get(childKey) ?? []).filter((at) => now - at < this.windowMs);
		if (recent.length === 0) this.wakes.delete(childKey);
		return recent;
	}

	private trim<Value>(map: Map<string, Value>): void {
		while (map.size > WAKE_BUDGET_KEYS_MAX) map.delete(map.keys().next().value as string);
	}
}
