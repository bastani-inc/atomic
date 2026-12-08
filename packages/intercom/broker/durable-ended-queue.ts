import type net from "node:net";
import { Socket } from "node:net";
import { intercomMessageBytes } from "../message-size.js";
import { isAgentRecipient } from "../recipient-purpose.js";
import {
	HELD_SEND_GRACE_MS,
	RECIPIENT_SAVE_MAX_WAIT_MS,
	SEND_RESPONSE_TIMEOUT_MS,
} from "../retry-policy.js";
import { resolveSessionTarget, resolveSessionTargetByHostSessionId } from "../session-target.js";
import type { BrokerMessage, Message, SessionInfo } from "../types.js";
import {
	type DepartedChildrenJournal,
	departureKey,
	type JournalDeparture,
	type RestoredEndedQueue,
	type WakeSender,
} from "./departed-children.js";
import {
	type EndedChildMessages,
	type EndedChildWakeBudget,
	ENDED_QUEUE_LOCK_WAIT_MS,
	markMaybeDelivered,
	type PersistedWakeChainEvidence,
	type WakeChainEvidence,
	wakeChainOf,
} from "./ended-child-wakes.js";
import { reachesSession } from "./group-membership.js";
import { PRESENCE_REGISTRATION_BOUND_MS } from "./multinode-router.js";
import type { SubagentEndedOutcome } from "./recipient-gone-errors.js";
import type { HeldSend } from "./restoring-recipients.js";
import { type BrokerConnectedSession, detachSend, type SendClientMessage, senderAtReceipt } from "./send-handler.js";
import type {
	EndedChildQueueStore,
	EndedQueueCounted,
	EndedQueueEntry,
	EndedQueueRow,
	EndedWakeBudgetEvent,
} from "./sql-ended-child-queue-store.js";

/**
 * #5999 durable wake queue: how long a session's registration waits, at most, for the broker to know whether its queue
 * of messages for subagents that ended is kept where it outlives the broker. A store that is not open by then is not
 * used by this broker: the queue stays in its memory, as before, and senders are told what a later broker lost. With a
 * shared `storage`, it counts from when multi-node routing has started: the store opens in its database.
 */
export const ENDED_QUEUE_OPEN_WAIT_MS = 2_000;

/**
 * Test-only override of {@link ENDED_QUEUE_OPEN_WAIT_MS} for the decision at the first registration, in milliseconds. A
 * longer wait also lengthens {@link ENDED_QUEUE_TOTAL_WAIT_MS} to it, so it holds while routing starts too.
 */
export const ENDED_QUEUE_OPEN_WAIT_ENV = "ATOMIC_INTERCOM_ENDED_QUEUE_OPEN_WAIT_MS";
/** The longest delay a timer takes as given. */
const MAX_TIMER_MS = 2_147_483_647;

/** The wait a broker gives its store at the first registration: the default, unless a test overrides it. */
export function endedQueueOpenWaitMs(env: NodeJS.ProcessEnv = process.env): number {
	const value = env[ENDED_QUEUE_OPEN_WAIT_ENV];
	const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_MS ? parsed : ENDED_QUEUE_OPEN_WAIT_MS;
}
/**
 * The longest that wait lasts in all, as long as a registration waits for its presence lease in a shared database. It
 * includes what comes before the store can open: with a shared `storage`, multi-node routing's start (on a cold start
 * its storage modules compile, and a remote database takes its time to answer); with the local store, loading the
 * store's code, which on a busy machine can take longer than the open wait itself (#6126).
 */
export const ENDED_QUEUE_TOTAL_WAIT_MS = PRESENCE_REGISTRATION_BOUND_MS;
/** Test-only override of {@link ENDED_QUEUE_TOTAL_WAIT_MS} for slow-start integration tests, in milliseconds. */
export const ENDED_QUEUE_TOTAL_WAIT_ENV = "ATOMIC_INTERCOM_ENDED_QUEUE_TOTAL_WAIT_MS";

/** The total wait a broker gives its store and prerequisites: the default, unless a test overrides it. */
export function endedQueueTotalWaitMs(env: NodeJS.ProcessEnv = process.env): number {
	const value = env[ENDED_QUEUE_TOTAL_WAIT_ENV];
	const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_MS ? parsed : ENDED_QUEUE_TOTAL_WAIT_MS;
}
/** How long a send that may join a restored queue waits for the restored rows, at most. */
export const ENDED_QUEUE_LOAD_WAIT_MS = 5_000;
/** Test-only override of {@link ENDED_QUEUE_LOAD_WAIT_MS} for deterministic restore-barrier tests, in milliseconds. */
export const ENDED_QUEUE_LOAD_WAIT_ENV = "ATOMIC_INTERCOM_ENDED_QUEUE_LOAD_WAIT_MS";

/** The wait a broker gives restoring its kept rows: the default, unless a test overrides it. */
export function endedQueueLoadWaitMs(env: NodeJS.ProcessEnv = process.env): number {
	const value = env[ENDED_QUEUE_LOAD_WAIT_ENV];
	const parsed = value === undefined || value.trim() === "" ? Number.NaN : Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_TIMER_MS ? parsed : ENDED_QUEUE_LOAD_WAIT_MS;
}

/** Ended-child queue wait phases that may extend a capable sender's `PendingSendRegistry` timeout via `send_held`. */
export type EndedQueueHoldPhase = "restore" | "count" | "persist";

/**
 * Default hard ceiling on `send_held` extensions issued while a send waits on the durable ended-child queue. Covers
 * default load (5 s) + count (2 s) + lock (5 s) + downstream send budget (10 s) with headroom while ensuring no client
 * waits forever. Longer test overrides lift the cap only to fit their configured waits, up to
 * {@link RECIPIENT_SAVE_MAX_WAIT_MS}.
 */
export const ENDED_QUEUE_SEND_HOLD_MAX_MS = 30_000;
/**
 * How long a durable `store.add()` waits before emitting a `"persist"` `send_held` frame when the sender still has at
 * least `ENDED_QUEUE_LOCK_WAIT_MS + HELD_SEND_GRACE_MS` left: normal fast writes finish inside this delay with zero
 * extra wire traffic.
 */
export const ENDED_QUEUE_PERSIST_HOLD_DELAY_MS = 4_000;
/** Margin kept ahead of the client's deadline so a delayed persist `send_held` always lands before expiration. */
const ENDED_QUEUE_PERSIST_SAFETY_MARGIN_MS = 2_000;

/** Hard total `send_held` bound from send receipt, honoring configured wait overrides up to {@link RECIPIENT_SAVE_MAX_WAIT_MS}. */
export function endedQueueSendHoldCapMs(
	loadWaitMs = endedQueueLoadWaitMs(),
	openWaitMs = endedQueueOpenWaitMs(),
): number {
	const safeLoad = Number.isFinite(loadWaitMs) && loadWaitMs > 0 ? loadWaitMs : ENDED_QUEUE_LOAD_WAIT_MS;
	const safeOpen = Number.isFinite(openWaitMs) && openWaitMs > 0 ? openWaitMs : ENDED_QUEUE_OPEN_WAIT_MS;
	const needed = safeLoad + safeOpen + ENDED_QUEUE_LOCK_WAIT_MS + SEND_RESPONSE_TIMEOUT_MS;
	return Math.min(RECIPIENT_SAVE_MAX_WAIT_MS, Math.max(ENDED_QUEUE_SEND_HOLD_MAX_MS, needed));
}

interface EndedQueueSendHoldState {
	readonly startedAt: number;
	clientDeadlineAt: number;
	readonly heldPhases: Set<EndedQueueHoldPhase>;
	persistTimer?: ReturnType<typeof setTimeout>;
	settled: boolean;
}

type SendHeldFrame = Extract<BrokerMessage, { type: "send_held" }>;

/**
 * Issues bounded `send_held` keepalive frames while an authorized send waits inside the durable ended-child queue
 * pipeline (`restore`, `count`, `persist`): at most once per phase, only when the broker is actually holding and
 * remaining client budget would otherwise run out, only to clients advertising `awaitRestoringRecipient: true`, and
 * strictly bounded from send receipt by {@link endedQueueSendHoldCapMs} (while the client enforces its own absolute
 * deadline from send start in `PendingSendRegistry`).
 */
export class EndedQueueSendHold {
	private readonly states = new WeakMap<SendClientMessage, EndedQueueSendHoldState>();
	private readonly activeTimers = new Set<ReturnType<typeof setTimeout>>();

	constructor(
		private readonly write: (socket: net.Socket, frame: SendHeldFrame) => void,
		private readonly now: () => number = () => performance.now(),
		private readonly capMs: () => number = () => endedQueueSendHoldCapMs(),
		private readonly persistDelayMs = ENDED_QUEUE_PERSIST_HOLD_DELAY_MS,
	) {}

	/** Record when the broker first received `clientMessage`, so total broker-granted holds are measured from receipt. */
	track(clientMessage: SendClientMessage): void {
		if (this.states.has(clientMessage)) return;
		const receivedAt = this.now();
		this.states.set(clientMessage, {
			startedAt: receivedAt,
			clientDeadlineAt: receivedAt + SEND_RESPONSE_TIMEOUT_MS,
			heldPhases: new Set(),
			settled: false,
		});
	}

	private stateOf(clientMessage: SendClientMessage, now: number): EndedQueueSendHoldState {
		let state = this.states.get(clientMessage);
		if (state === undefined) {
			state = {
				startedAt: now,
				clientDeadlineAt: now + SEND_RESPONSE_TIMEOUT_MS,
				heldPhases: new Set(),
				settled: false,
			};
			this.states.set(clientMessage, state);
		}
		return state;
	}

	/**
	 * Emit at most one `send_held` frame for `phase` when `clientMessage` supports it and extending covers `waitMs`
	 * plus downstream processing within the broker's hard grant cap. Returns `true` iff a `send_held` frame was written.
	 */
	holdPhase(
		socket: net.Socket,
		clientMessage: SendClientMessage,
		messageId: string,
		attemptId: string | undefined,
		phase: EndedQueueHoldPhase,
		waitMs: number,
	): boolean {
		if (clientMessage.awaitRestoringRecipient !== true || messageId.length === 0) return false;
		if (socket.destroyed || socket.writableEnded) return false;
		const boundedWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
		if (boundedWaitMs <= 0) return false;
		const now = this.now();
		const state = this.stateOf(clientMessage, now);
		if (state.settled || state.heldPhases.has(phase)) return false;
		const capAt = state.startedAt + this.capMs();
		const remainingToCap = capAt - now - HELD_SEND_GRACE_MS;
		if (remainingToCap <= 0) return false;
		const downstreamMs = phase === "persist" ? HELD_SEND_GRACE_MS : SEND_RESPONSE_TIMEOUT_MS;
		const desiredDeadline = Math.min(capAt, now + boundedWaitMs + downstreamMs);
		if (desiredDeadline <= state.clientDeadlineAt) return false;
		const timeoutMs = Math.min(
			Math.max(1, Math.ceil(desiredDeadline - now - HELD_SEND_GRACE_MS)),
			Math.floor(remainingToCap),
		);
		if (timeoutMs <= 0) return false;
		state.heldPhases.add(phase);
		state.clientDeadlineAt = Math.max(state.clientDeadlineAt, now + timeoutMs + HELD_SEND_GRACE_MS);
		this.write(socket, {
			type: "send_held",
			messageId,
			...(attemptId === undefined ? {} : { attemptId }),
			timeoutMs,
		});
		return true;
	}

	/**
	 * Guard an in-flight durable `store.add()` (`kept` promise): extends immediately if earlier waits left
	 * `<= persistDelayMs + ENDED_QUEUE_PERSIST_SAFETY_MARGIN_MS` of client budget, otherwise arms one unref'd timer at
	 * {@link persistDelayMs} so fast writes emit zero extra frames while slow disk commits still extend once within the
	 * broker's hard grant cap. Returns a cleanup callback that MUST be called when `kept` settles.
	 */
	beginPersist(
		socket: net.Socket,
		clientMessage: SendClientMessage,
		messageId: string,
		attemptId: string | undefined,
	): () => void {
		if (clientMessage.awaitRestoringRecipient !== true || messageId.length === 0) return () => {};
		if (socket.destroyed || socket.writableEnded) return () => {};
		const now = this.now();
		const state = this.stateOf(clientMessage, now);
		if (state.settled) return () => {};
		const finish = (): void => {
			state.settled = true;
			if (state.persistTimer !== undefined) {
				clearTimeout(state.persistTimer);
				this.activeTimers.delete(state.persistTimer);
				state.persistTimer = undefined;
			}
		};
		if (state.clientDeadlineAt - now <= this.persistDelayMs + ENDED_QUEUE_PERSIST_SAFETY_MARGIN_MS) {
			this.holdPhase(socket, clientMessage, messageId, attemptId, "persist", ENDED_QUEUE_LOCK_WAIT_MS);
			return finish;
		}
		if (state.heldPhases.has("persist") || state.persistTimer !== undefined) return finish;
		if (state.startedAt + this.capMs() - now - HELD_SEND_GRACE_MS <= 0) return finish;
		const timer = setTimeout(() => {
			this.activeTimers.delete(timer);
			if (state.persistTimer === timer) state.persistTimer = undefined;
			this.holdPhase(socket, clientMessage, messageId, attemptId, "persist", ENDED_QUEUE_LOCK_WAIT_MS);
		}, this.persistDelayMs);
		timer.unref?.();
		state.persistTimer = timer;
		this.activeTimers.add(timer);
		return finish;
	}

	/** Clear all pending persist-hold timers on broker shutdown. */
	clear(): void {
		for (const timer of this.activeTimers) clearTimeout(timer);
		this.activeTimers.clear();
	}
}

/** What a queued message's sender is told while its `queued` answer still waits for the message to be kept. */
type EarlyOutcome = { readonly kind: "delivered" } | { readonly kind: "failed"; readonly reason: string };

/** A queued message as the store keeps it: its frame and its sender as JSON, and the bytes they take. */
interface StoredForm {
	readonly requestJson: string;
	readonly senderJson: string;
	readonly bytes: number;
}

/** What an earlier broker kept, taken up again: see `DepartedChildren.restore`. */
export interface RestoredEndedQueues {
	readonly queues: readonly RestoredEndedQueue[];
	/** Messages the delivered-message authority shows reached their subagent. */
	readonly delivered: ReadonlyArray<{ readonly held: HeldSend; readonly sender: BrokerConnectedSession }>;
	/** Messages whose launching session had no host session to come back as. */
	readonly ownerless: ReadonlyArray<{ readonly held: HeldSend; readonly childName: string }>;
	readonly budget: readonly EndedWakeBudgetEvent[];
}

/** A failure kept for a sender that was not connected when its queued message failed. */
export interface KeptFailure {
	readonly messageId: string;
	readonly reason: string;
	/** Who the failure is from: the subagent the message was for, as its sender addressed it. */
	readonly target: string;
	readonly childName: string;
}

/** The sender fields a restarted broker needs to deliver a message as its sender was when the broker took it. */
interface SenderSnapshot {
	readonly info: SessionInfo;
	readonly registrationGroup?: string;
	readonly registrationName?: string;
	readonly registrationReturnAddress?: string;
	readonly supervisorId?: string;
	readonly supervisorReturnAddress?: string;
	readonly acknowledgesReceipt?: true;
	readonly hostedBy?: string;
	readonly reach?: BrokerConnectedSession["reach"];
	/** Broker-derived admission-time wake chain evidence; stripped from the live restored session object. */
	readonly wakeChain?: PersistedWakeChainEvidence;
}

export interface DurableEndedQueueHost {
	/** Opens the store this broker keeps the queue in, or resolves undefined when it keeps it in memory. */
	readonly openStore: () => Promise<EndedChildQueueStore | undefined>;
	/** With a shared `storage`: settles once multi-node routing's first attempt did, after which the store opens. */
	readonly routingStarted: () => Promise<void> | undefined;
	/**
	 * With the local store: settles once the store's code has loaded (or failed to), which it does as the store opens or
	 * earlier, as the broker warms it. The open wait counts from then.
	 */
	readonly storeCodeLoaded?: () => Promise<unknown> | undefined;
	/**
	 * This broker keeps the queue in memory although a store may hold messages: its sessions are told those were lost, so
	 * the next broker that opens the store must drop them rather than deliver them. The marker this writes says so; it is
	 * written off the broker's thread, and the sessions are told without waiting for it, since the next broker also drops
	 * them when the store's last holder is not the broker that served since.
	 */
	readonly retireStore: () => void | Promise<void>;
	readonly budget: EndedChildWakeBudget;
	/**
	 * What the delivered-message authority knows of this message: its recipient confirmed it (`delivered`), or it was
	 * handed over and not confirmed (`uncertain`), or neither.
	 */
	readonly delivered: (held: HeldSend, sender: BrokerConnectedSession) => "delivered" | "uncertain" | "unknown";
	readonly log: (text: string) => void;
}

function snapshotOf(sender: BrokerConnectedSession, wakeChain?: PersistedWakeChainEvidence): SenderSnapshot {
	// Its presence status is free text a session sets and no delivery reads: kept, it would count toward every message.
	const { status: _status, ...info } = sender.info;
	return {
		info,
		...(sender.registrationGroup === undefined ? {} : { registrationGroup: sender.registrationGroup }),
		...(sender.registrationName === undefined ? {} : { registrationName: sender.registrationName }),
		...(sender.registrationReturnAddress === undefined ? {} : { registrationReturnAddress: sender.registrationReturnAddress }),
		...(sender.supervisorId === undefined ? {} : { supervisorId: sender.supervisorId }),
		...(sender.supervisorReturnAddress === undefined ? {} : { supervisorReturnAddress: sender.supervisorReturnAddress }),
		...(sender.acknowledgesReceipt === true ? { acknowledgesReceipt: true as const } : {}),
		...(sender.hostedBy === undefined ? {} : { hostedBy: sender.hostedBy }),
		...(sender.reach === undefined ? {} : { reach: sender.reach }),
		...(wakeChain === undefined ? {} : { wakeChain }),
	};
}

function parsePersistedWakeChain(value: unknown): PersistedWakeChainEvidence | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const raw = value as Record<string, unknown>;
	if (!Object.prototype.hasOwnProperty.call(raw, "depth")) return undefined;
	const depth = raw.depth;
	if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 1) return undefined;
	const hasExpiry = Object.prototype.hasOwnProperty.call(raw, "expiresAtWall") && raw.expiresAtWall !== undefined;
	if (depth === 1) return hasExpiry ? undefined : { depth: 1 };
	if (!hasExpiry || typeof raw.expiresAtWall !== "number" || !Number.isFinite(raw.expiresAtWall)) return undefined;
	return { depth, expiresAtWall: raw.expiresAtWall };
}

/** The socket of a send a restarted broker took up again: its sender's connection is gone; nothing is written to it. */
export function restoredSendSocket(): net.Socket {
	const socket = new Socket();
	socket.destroy();
	return socket;
}

const restoredSockets = new WeakSet<net.Socket>();

/** Whether `held` is a send a restarted broker took up again (its sender's connection is not the one that sent it). */
export function isRestoredSend(held: HeldSend): boolean {
	return restoredSockets.has(held.socket);
}

/**
 * #5999 durable wake queue: the broker's side of keeping messages for subagents that ended where they outlive it.
 *
 * - Which store keeps them is decided once, when the first session registers: the local file by default, the shared
 *   database with multi-node routing on, or memory when neither opens in time. Registrations wait for that decision
 *   (bounded), because `registered.instanceId` names what keeps them: the store's identity, the same across restarts,
 *   or this process's when only memory does, so a client is told a message was lost only when it was.
 * - A queued message's sender is answered `queued` once its row is written; an outcome that comes first (it reached the
 *   subagent, or failed) is its answer instead.
 * - Rows are deleted once the subagent confirmed saving the message, or its sender was told it failed; a failure for a
 *   sender that is not connected is kept until it registers again.
 * - The rows a broker finds are taken up again in the order they were queued: as its departures, see
 *   `DepartedChildren.restore`.
 */
/**
 * Restoration phase of the broker's durable ended-subagent queue:
 * - `idle`: `decide()` has not run yet.
 * - `deciding`: waiting for the store to open (bounded).
 * - `identifying_targets`: the store is open and registrations proceed while `store.targets()` determines which
 *   subagents have kept messages. Sends that may reach a subagent wait here, and are re-evaluated as soon as
 *   `store.targets()` resolves, before `store.load()` reads message bodies.
 * - `loading`: `pending` holds every normalized subagent key/alias with kept messages (plus any target whose wake
 *   send is waiting for the load to finish). Only sends targeting those subagents wait here; unrelated sends proceed.
 * - `ready`: restoration finished (or memory-only / failed). Nothing waits.
 */
export type EndedQueueRestorePhase = "idle" | "deciding" | "identifying_targets" | "loading" | "ready";

type RestoreState =
	| { readonly phase: "idle" }
	| { readonly phase: "deciding"; readonly deferred: Array<() => void> }
	| { readonly phase: "identifying_targets"; readonly deferred: Array<() => void> }
	| { readonly phase: "loading"; readonly pending: ReadonlySet<string>; readonly deferred: Array<() => void> }
	| { readonly phase: "ready" };

function isSessionInRestoredSet(
	queue: Pick<DurableEndedQueue, "holds">,
	session: BrokerConnectedSession,
): boolean {
	if (session.supervisorId === undefined) return false;
	if (session.registrationName !== undefined && queue.holds(session.registrationName)) return true;
	if (session.registrationReturnAddress !== undefined && queue.holds(session.registrationReturnAddress)) return true;
	if (queue.holds(session.info.id)) return true;
	return false;
}

export interface RestoreHoldLookupOptions {
	/** Multi-node alias resolver (`localAliasTarget`), when multi-node routing is active. */
	readonly localAliasTarget?: (target: string) => BrokerConnectedSession | undefined;
	/**
	 * Additional sessions the sender can reach directly across groups (matches `handleBrokerSend`'s `visibleCandidates`:
	 * authorized supervisor target, open ask reply route, or supervisor-channel vertical-bypass reply).
	 */
	readonly extraReachable?: readonly BrokerConnectedSession[];
	/**
	 * Fallback-only cross-group sessions reachable via a return path (matches `handleBrokerSend`'s `returnPathCandidates`:
	 * consulted only when no visible/direct candidate matches, and never by host session ID).
	 */
	readonly returnPathReachable?: readonly BrokerConnectedSession[];
}

/**
 * Whether a send to `target` from `sender` must wait for the durable ended-subagent queue's restoration barrier:
 * - `idle` / `ready`: never waits.
 * - `deciding` / `identifying_targets`: kept targets are not known yet; only sends that resolve to a visible live
 *   local subagent (`supervisorId !== undefined`) wait and are re-evaluated once `store.targets()` resolves. Unknown,
 *   missing, remote, invisible cross-group, and non-subagent peer sends pass immediately.
 * - `loading`: waits only if `target` resolves to a visible live local subagent in the immutable restored set
 *   (matched canonically by `registrationName`, `registrationReturnAddress`, or `info.id`), or if `target` does not
 *   resolve to a live local session and is literally in the restored set.
 */
/**
 * Classification of why a send waits on the durable ended-subagent queue's restoration barrier:
 * - `"none"`: send proceeds immediately.
 * - `"authorized"`: target resolved to a sender-visible live local subagent that passed reachability checks.
 * - `"fallback"`: target did not resolve to a visible live local session and matched only the global persisted
 *   target set during `loading` (defer silently for ordering, never emit `send_held` without separate sender
 *   authorization so hidden cross-group targets are never disclosed).
 */
export type EndedQueueRestoreHoldKind = "none" | "authorized" | "fallback";

export function classifyEndedQueueRestoreHold(
	queue: Pick<DurableEndedQueue, "restorePhase" | "holds" | "hasPendingTargets">,
	target: string,
	sender: BrokerConnectedSession | undefined,
	sessions: ReadonlyMap<string, BrokerConnectedSession>,
	options?: RestoreHoldLookupOptions | ((target: string) => BrokerConnectedSession | undefined),
): EndedQueueRestoreHoldKind {
	const phase = queue.restorePhase;
	if (phase === "idle" || phase === "ready") return "none";
	const trimmed = target.trim();
	if (trimmed.length === 0) return "none";
	const localAliasTarget = typeof options === "function" ? options : options?.localAliasTarget;
	const extraReachable = typeof options === "function" ? undefined : options?.extraReachable;
	const returnPathReachable = typeof options === "function" ? undefined : options?.returnPathReachable;

	const senderCanReach = (session: BrokerConnectedSession): boolean => {
		if (sender === undefined) return false;
		if (reachesSession(sender, session.info)) return true;
		if (extraReachable !== undefined && extraReachable.some((candidate) => candidate.info.id === session.info.id)) {
			return true;
		}
		if (
			returnPathReachable !== undefined &&
			returnPathReachable.some((candidate) => candidate.info.id === session.info.id)
		) {
			return true;
		}
		return false;
	};

	const holdResolved = (session: BrokerConnectedSession): EndedQueueRestoreHoldKind => {
		if (session.supervisorId === undefined || !senderCanReach(session)) return "none";
		if (phase === "deciding" || phase === "identifying_targets") return "authorized";
		return isSessionInRestoredSet(queue, session) ? "authorized" : "none";
	};

	const exact = sessions.get(trimmed);
	if (exact !== undefined) return holdResolved(exact);

	const aliased = localAliasTarget?.(trimmed);
	if (aliased !== undefined) return holdResolved(aliased);

	if (sender !== undefined) {
		const candidateInfos: SessionInfo[] = [];
		const candidateIds = new Set<string>();
		for (const session of sessions.values()) {
			if (!isAgentRecipient(session.info) || !reachesSession(sender, session.info)) continue;
			candidateInfos.push(session.info);
			candidateIds.add(session.info.id);
		}
		if (extraReachable !== undefined) {
			for (const session of extraReachable) {
				if (!isAgentRecipient(session.info) || candidateIds.has(session.info.id)) continue;
				candidateInfos.push(session.info);
				candidateIds.add(session.info.id);
			}
		}
		let resolved = resolveSessionTarget(candidateInfos, trimmed);
		if (resolved.kind === "not_found" && returnPathReachable !== undefined && returnPathReachable.length > 0) {
			const returnPathInfos: SessionInfo[] = [];
			const returnPathIds = new Set<string>();
			for (const session of returnPathReachable) {
				if (
					!isAgentRecipient(session.info) ||
					candidateIds.has(session.info.id) ||
					returnPathIds.has(session.info.id)
				) {
					continue;
				}
				returnPathInfos.push(session.info);
				returnPathIds.add(session.info.id);
			}
			if (returnPathInfos.length > 0) {
				const returnPathRes = resolveSessionTarget(returnPathInfos, trimmed);
				if (returnPathRes.kind !== "not_found") resolved = returnPathRes;
			}
		}
		if (resolved.kind === "not_found") {
			resolved = resolveSessionTargetByHostSessionId(
				candidateInfos,
				trimmed,
				(info) => sessions.get(info.id)?.registrationReturnAddress,
			);
		}
		if (resolved.kind === "resolved") {
			const live = sessions.get(resolved.session.id);
			if (live !== undefined) return holdResolved(live);
		} else if (resolved.kind !== "not_found") {
			return "none";
		}
	}

	if (phase === "deciding" || phase === "identifying_targets") return "none";
	return queue.hasPendingTargets && queue.holds(trimmed) ? "fallback" : "none";
}

export function shouldHoldSendForEndedQueueRestore(
	queue: Pick<DurableEndedQueue, "restorePhase" | "holds" | "hasPendingTargets">,
	target: string,
	sender: BrokerConnectedSession | undefined,
	sessions: ReadonlyMap<string, BrokerConnectedSession>,
	options?: RestoreHoldLookupOptions | ((target: string) => BrokerConnectedSession | undefined),
): boolean {
	return classifyEndedQueueRestoreHold(queue, target, sender, sessions, options) !== "none";
}

export class DurableEndedQueue {
	private store: EndedChildQueueStore | undefined;
	private deciding: Promise<void> | undefined;
	private loading: Promise<void> | undefined;
	private restoreState: RestoreState = { phase: "idle" };
	private restoreTimer: ReturnType<typeof setTimeout> | undefined;
	private restoreDeadlineAt: number | undefined;
	private readonly early = new Map<string, EarlyOutcome | undefined>();
	/** Failures kept for senders that were not connected, by the sender's return address (or session id). */
	private readonly kept = new Map<string, Map<string, KeptFailure>>();

	constructor(private readonly host: DurableEndedQueueHost) {}

	/** The identity of the store that keeps the queue, once it is decided and durable. */
	get storeId(): string | undefined {
		return this.store?.id;
	}

	get durable(): boolean {
		return this.store !== undefined;
	}

	get restorePhase(): EndedQueueRestorePhase {
		return this.restoreState.phase;
	}

	get hasPendingTargets(): boolean {
		return this.restoreState.phase === "loading" && this.restoreState.pending.size > 0;
	}

	get decided(): boolean {
		return this.restoreState.phase !== "idle" && this.restoreState.phase !== "deciding";
	}

	get loaded(): boolean {
		return this.restoreState.phase === "ready";
	}

	/** Remaining bounded wait for the active restore barrier (`identifying_targets`/`loading`), in milliseconds. */
	restoreRemainingMs(now = performance.now()): number {
		if (this.restoreState.phase === "idle" || this.restoreState.phase === "ready") return 0;
		if (this.restoreDeadlineAt === undefined) return endedQueueLoadWaitMs();
		return Math.max(0, this.restoreDeadlineAt - now);
	}

	/**
	 * Decide, once, which store keeps the queue; resolves when decided, within {@link ENDED_QUEUE_OPEN_WAIT_MS} of what
	 * the store needs before it can open (routing's start with a shared `storage`, the store's code with the local one),
	 * and within {@link ENDED_QUEUE_TOTAL_WAIT_MS} in all. `restore`
	 * receives what an earlier broker kept, once the store is open: read a page at a time, the event loop running between
	 * pages. Until `store.targets()` resolves, sends that may target a subagent wait and are re-evaluated before pages
	 * are read; while pages are read, sends to pending subagents wait ({@link holds}), so none overtakes them.
	 */
	decide(restore: (restored: RestoredEndedQueues) => void): Promise<void> {
		if (this.deciding !== undefined) return this.deciding;
		this.restoreState = { phase: "deciding", deferred: [] };
		let resolveDecided: () => void = () => {};
		const decided = new Promise<void>((resolve) => {
			resolveDecided = resolve;
		});
		let finishLoad: () => void = () => {};
		this.loading = new Promise<void>((resolve) => {
			finishLoad = resolve;
		});
		const transitionToReady = (runRestore?: () => void): void => {
			const state = this.restoreState;
			const waiting = state.phase === "idle" || state.phase === "ready" ? [] : state.deferred;
			this.restoreState = { phase: "ready" };
			this.restoreDeadlineAt = undefined;
			try {
				runRestore?.();
			} finally {
				finishLoad();
				for (const deferred of waiting) deferred();
			}
		};
		const timers: ReturnType<typeof setTimeout>[] = [];
		const openWaitMs = endedQueueOpenWaitMs();
		// Set once the store is given up: a store that opens while the marker saying so is written is too late, as one that
		// opens after this broker told its sessions.
		let retiring = false;
		const retire = (): void => {
			retiring = true;
			// The marker is written off the broker's thread, and the decision does not wait for it: it stays within its
			// documented wait. Until the marker is in place, and if it never is, the next broker still drops what the store
			// kept: the store's holder record names an earlier broker than the one that served since (`servedSinceLastHolder`),
			// and a store this broker opens late is closed before it changes that record.
			try {
				void Promise.resolve(this.host.retireStore()).catch(() => {});
			} catch {
				// Logged by the host; the decision stands.
			}
			transitionToReady();
			resolveDecided();
		};
		const wait = (ms: number) => {
			const timer = setTimeout(() => {
				if (this.restoreState.phase !== "deciding" || retiring) return;
				this.host.log(
					`Intercom broker keeps messages for subagents that ended in memory only: their store did not open within ${ms} ms`,
				);
				retire();
			}, ms);
			timer.unref();
			timers.push(timer);
		};
		const waitToOpen = () => {
			if (this.restoreState.phase === "deciding") wait(openWaitMs);
		};
		const before = this.host.routingStarted() ?? this.host.storeCodeLoaded?.();
		if (before === undefined) wait(openWaitMs);
		else {
			wait(Math.max(endedQueueTotalWaitMs(), openWaitMs));
			void before.then(waitToOpen, waitToOpen);
		}
		void (async () => {
			let store: EndedChildQueueStore | undefined;
			try {
				store = await this.host.openStore();
			} catch (error) {
				this.host.log(
					`Intercom broker keeps messages for subagents that ended in memory only: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			if (this.restoreState.phase !== "deciding" || retiring) {
				// Too late: this broker already told its sessions their messages are kept in memory, or is telling them.
				await store?.close().catch(() => {});
				return;
			}
			for (const timer of timers) clearTimeout(timer);
			this.store = store;
			if (store === undefined) {
				retire();
				return;
			}
			this.journalBudget(store);
			this.restoreState = { phase: "identifying_targets", deferred: this.restoreState.deferred };
			// One bound covers both `store.targets()` and `store.load()`: past loadWaitMs, fall back to
			// ready and release every held send so a slow or hung store never causes client send timeouts.
			const loadWaitMs = endedQueueLoadWaitMs();
			this.restoreDeadlineAt = performance.now() + loadWaitMs;
			const restoreTimer = setTimeout(() => {
				if (this.restoreTimer === restoreTimer) this.restoreTimer = undefined;
				if (this.restoreState.phase === "identifying_targets" || this.restoreState.phase === "loading") {
					this.host.log(
						`Intercom broker stopped holding sends for subagents that ended after ${loadWaitMs} ms while reading their store`,
					);
					transitionToReady();
				}
			}, loadWaitMs);
			restoreTimer.unref();
			this.restoreTimer = restoreTimer;
			resolveDecided();
			let snapshot: RestoredEndedQueues | undefined;
			try {
				const targets = await store.targets();
				if (this.restoreState.phase === "identifying_targets") {
					const identifyingDeferred = this.restoreState.deferred;
					this.restoreState = { phase: "loading", pending: new Set(targets), deferred: [] };
					// Re-evaluate sends deferred while targets were unknown: unrelated sends proceed before `store.load()`
					// reads bodies, while sends to pending subagents re-enter the `loading` queue in FIFO order.
					for (const deferred of identifyingDeferred) deferred();
				}
				const restored = this.restoration();
				const { budget } = await store.load((rows) => restored.add(rows));
				snapshot = { ...restored.result(), budget };
			} catch (error) {
				this.host.log(
					`Intercom broker could not read the messages kept for subagents that ended: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
			clearTimeout(restoreTimer);
			if (this.restoreTimer === restoreTimer) this.restoreTimer = undefined;
			transitionToReady(snapshot === undefined ? undefined : () => restore(snapshot));
		})();
		this.deciding = decided;
		return decided;
	}

	/**
	 * Whether a send to `target` waits for what an earlier broker kept for it to be taken up again: one of its senders'
	 * later messages must not reach it first. True while targets are not yet identified (`deciding` /
	 * `identifying_targets`), true for pending targets during `loading`, and false once restored (`ready`).
	 */
	holds(target: string): boolean {
		const state = this.restoreState;
		if (state.phase === "idle" || state.phase === "ready") return false;
		if (state.phase === "deciding" || state.phase === "identifying_targets") return true;
		return state.pending.has(target.trim().toLowerCase());
	}

	/**
	 * Runs `send` once the current restoration barrier passes, in FIFO order:
	 * - in `deciding` / `identifying_targets`, re-runs once `store.targets()` resolves (or restoration finishes);
	 * - in `loading`, runs once `store.load()` and `restore()` finish;
	 * - in `idle` / `ready`, runs immediately.
	 */
	whenRestored(send: () => void): void {
		const state = this.restoreState;
		if (state.phase === "idle" || state.phase === "ready") send();
		else state.deferred.push(send);
	}

	/**
	 * Defers `send` in the unified FIFO restoration queue while restoration is still in progress (`deciding`,
	 * `identifying_targets`, or `loading`), under the shared `ENDED_QUEUE_LOAD_WAIT_MS` bound. Never mutates `pending`,
	 * so live sends to non-pending targets still proceed immediately during `loading`. Returns `false` once restoration
	 * is complete (`idle` / `ready`), without calling `send`.
	 */
	deferForTarget(_target: string, send: () => void): boolean {
		const state = this.restoreState;
		if (state.phase === "idle" || state.phase === "ready") return false;
		state.deferred.push(send);
		return true;
	}

	/** Resolves once what an earlier broker kept is taken up again (or it is known there is none), within a bound. */
	untilLoaded(): Promise<void> {
		if (this.restoreState.phase === "ready" || this.loading === undefined) return Promise.resolve();
		return Promise.race([
			this.loading,
			new Promise<void>((resolve) => setTimeout(resolve, endedQueueLoadWaitMs()).unref()),
		]);
	}

	private journalBudget(store: EndedChildQueueStore): void {
		const write = (promise: Promise<void>) =>
			void promise.catch((error: Error) => this.host.log(`Intercom broker could not record a wake: ${error.message}`));
		this.host.budget.journal = {
			wake: (childKey, at, depth) => write(store.recordBudget({ childKey, kind: "wake", at, depth })),
			awake: (childKey, depth, at) => write(store.recordBudget({ childKey, kind: "awake", at, depth })),
		};
	}

	/** What `DepartedChildren` writes through. */
	readonly journal: DepartedChildrenJournal = {
		queued: (held, departure) => {
			const store = this.store;
			if (store === undefined) return undefined;
			const sender = this.senderOf(held);
			// Never answered `queued` from memory while the store is what this broker says keeps it.
			if (sender === undefined) return Promise.reject(new Error("its sender is not known"));
			this.early.set(held.messageId, undefined);
			return store.add(this.entryOf(held, departure, sender));
		},
		wake: (departure, wake) => {
			this.write(this.store?.setWake(departureKeyOf(departure), wake));
		},
		ownerAway: (departures, since) => {
			this.write(this.store?.setOwnerAway(departures.map(departureKeyOf), since));
		},
		rekeyOwner: (departure, ownerSessionId) => {
			this.write(this.store?.rekeyOwner(departureKeyOf(departure), ownerSessionId));
		},
	};

	/** The sender as the send handler took `held`: a restarted broker delivers it as that sender. */
	private senderOf(held: HeldSend): BrokerConnectedSession | undefined {
		return senderAtReceipt(held.clientMessage as SendClientMessage);
	}

	/**
	 * What the caps count of the store: the rows kept for `departure`'s subagent, and all of them, never less than it
	 * holds (see `EndedChildQueueStore.counted`). Undefined while only memory keeps the queue.
	 */
	storedCounts(departure: JournalDeparture): EndedQueueCounted | undefined {
		return this.store?.counted(departureKeyOf(departure));
	}

	/**
	 * Resolves once the store has counted what it kept before this broker opened it, at once while only memory keeps the
	 * queue, or after {@link ENDED_QUEUE_OPEN_WAIT_MS} at most: a message that may not fit waits no longer than that.
	 */
	untilCounted(): Promise<void> {
		const store = this.store;
		if (store === undefined) return Promise.resolve();
		let timer: ReturnType<typeof setTimeout> | undefined;
		return Promise.race([
			store.whenCounted(),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, endedQueueOpenWaitMs());
				timer.unref();
			}),
		]).finally(() => clearTimeout(timer));
	}

	/**
	 * The bytes `held` takes in the store, as it is written there: its frame and its sender, as JSON. Undefined while only
	 * memory keeps the queue. Serialized once, and written as serialized.
	 */
	storedBytes(held: HeldSend): number | undefined {
		if (this.store === undefined) return undefined;
		return this.storedForm(held)?.bytes;
	}

	private readonly stored = new WeakMap<HeldSend, StoredForm>();

	private persistedWakeChainOf(held: HeldSend): PersistedWakeChainEvidence | undefined {
		const chain = wakeChainOf(held);
		return chain === undefined ? undefined : this.host.budget.persistChain(chain);
	}

	private storedForm(held: HeldSend): StoredForm | undefined {
		const known = this.stored.get(held);
		if (known !== undefined) return known;
		const sender = this.senderOf(held);
		if (sender === undefined) return undefined;
		const requestJson = JSON.stringify(held.clientMessage);
		const senderJson = JSON.stringify(snapshotOf(sender, this.persistedWakeChainOf(held)));
		const form = { requestJson, senderJson, bytes: Buffer.byteLength(requestJson) + Buffer.byteLength(senderJson) };
		this.stored.set(held, form);
		return form;
	}

	private entryOf(held: HeldSend, departure: JournalDeparture, sender: BrokerConnectedSession): EndedQueueEntry {
		const form = this.storedForm(held);
		return {
			messageId: held.messageId,
			ownerSessionId: departure.ownerSessionId,
			...(departure.ownerHost === undefined ? {} : { ownerHost: departure.ownerHost }),
			childKey: departure.childKey,
			child: departure.child,
			sender: snapshotOf(sender, this.persistedWakeChainOf(held)) as unknown as Record<string, unknown>,
			request: held.clientMessage as Record<string, unknown>,
			...(form === undefined ? {} : { requestJson: form.requestJson, senderJson: form.senderJson }),
			bytes: form?.bytes ?? intercomMessageBytes((held.clientMessage.message as Message).content),
			queuedAt: Date.now(),
			...(departure.wake === undefined ? {} : { wake: departure.wake }),
		};
	}

	private write(promise: Promise<void> | undefined): void {
		void promise?.catch((error: Error) =>
			this.host.log(`Intercom broker could not update a message kept for a subagent that ended: ${error.message}`),
		);
	}

	/** Whether `messageId`'s `queued` answer still waits for its row to be written. */
	awaitingAnswer(messageId: string): boolean {
		return this.early.has(messageId);
	}

	/** An outcome of a message whose `queued` answer still waits: it becomes the answer. False when none waits. */
	settleEarly(messageId: string, outcome: EarlyOutcome): boolean {
		if (!this.early.has(messageId)) return false;
		if (this.early.get(messageId) === undefined) this.early.set(messageId, outcome);
		return true;
	}

	/** The row of `messageId` is written (or could not be): the outcome that came first, if any; it answers no more. */
	takeEarly(messageId: string): EarlyOutcome | undefined {
		const outcome = this.early.get(messageId);
		this.early.delete(messageId);
		return outcome;
	}

	/** The message reached its subagent, or its sender was told it failed: its row goes. */
	settled(messageIds: readonly string[]): void {
		this.write(this.store?.remove(messageIds));
	}

	/** The messages were handed to their subagent: a restart before it confirms them does not wake it for them. */
	handedOver(messageIds: readonly string[]): void {
		this.write(this.store?.dispatched(messageIds));
	}

	/**
	 * The message failed while its sender was not connected: kept, with its reason, until a session with the sender's
	 * return address (or id) registers. False when only memory keeps the queue: the failure has nobody to go to.
	 */
	keepFailure(held: HeldSend, failure: KeptFailure): boolean {
		const store = this.store;
		const key = held.senderReturnAddress ?? held.senderId;
		if (store === undefined) return false;
		const forSender = this.kept.get(key) ?? new Map<string, KeptFailure>();
		forSender.set(failure.messageId, failure);
		this.kept.set(key, forSender);
		this.write(store.fail(failure.messageId, failure.reason, Date.now()));
		return true;
	}

	/** The failures kept for a session registering with this return address or id; each is told once, then removed. */
	takeFailures(returnAddress: string | undefined, sessionId: string): KeptFailure[] {
		const failures: KeptFailure[] = [];
		for (const key of returnAddress === undefined ? [sessionId] : [returnAddress, sessionId]) {
			const forSender = this.kept.get(key);
			if (forSender === undefined) continue;
			this.kept.delete(key);
			failures.push(...forSender.values());
		}
		return failures;
	}

	/**
	 * The rows an earlier broker kept, page by page, as `DepartedChildren.restore` takes them, and those it can tell at
	 * once: rows the delivered-message authority shows reached their subagent, rows whose failure waits for its sender,
	 * and rows whose owner can never come back (it had no host session).
	 */
	private restoration(): {
		readonly add: (rows: readonly EndedQueueRow[]) => void;
		readonly result: () => Omit<RestoredEndedQueues, "budget">;
	} {
		const queues = new Map<
			string,
			RestoredEndedQueue & {
				sends: Array<{ held: HeldSend; sender: WakeSender; bytes: number; chain: WakeChainEvidence | "missing" }>;
			}
		>();
		const delivered: Array<{ readonly held: HeldSend; readonly sender: BrokerConnectedSession }> = [];
		const ownerless: Array<{ readonly held: HeldSend; readonly childName: string }> = [];
		const add = (rows: readonly EndedQueueRow[]): void => {
			for (const row of rows) {
				const { session: sender, wakeChain } = restoredSender(row);
				const held = restoredHeld(row, sender);
				if (row.failed !== undefined) {
					this.keepRestoredFailure(held, row);
					continue;
				}
				const known = this.host.delivered(held, sender);
				if (known === "delivered") {
					delivered.push({ held, sender });
					continue;
				}
				if (known === "uncertain" || row.dispatched === true) markMaybeDelivered(held);
				if (row.ownerHost === undefined) {
					ownerless.push({ held, childName: row.child.childName });
					continue;
				}
				const key = JSON.stringify([row.ownerHost, row.childKey]);
				const queue = queues.get(key);
				const sends = queue?.sends ?? [];
				const chain: WakeChainEvidence | "missing" =
					wakeChain === undefined ? "missing" : this.host.budget.restoreChain(wakeChain);
				sends.push({ held, sender: wakeSenderOfSnapshot(sender), bytes: row.bytes, chain });
				// The latest row says how the departure stood last.
				queues.set(key, {
					ownerSessionId: row.ownerSessionId,
					ownerHost: row.ownerHost,
					childName: row.child.childName,
					group: row.child.group,
					aliases: row.child.aliases,
					...(row.child.childId === undefined ? {} : { childId: row.child.childId }),
					outcome: row.child.outcome as SubagentEndedOutcome,
					messages: row.child.messages as EndedChildMessages,
					sends,
					...(row.wake === undefined ? (queue?.wake === undefined ? {} : { wake: queue.wake }) : { wake: row.wake }),
					...((queue?.awaySince ?? row.ownerAwaySince) === undefined
						? {}
						: { awaySince: (queue?.awaySince ?? row.ownerAwaySince) as number }),
				});
			}
		};
		return { add, result: () => ({ queues: [...queues.values()], delivered, ownerless }) };
	}

	private keepRestoredFailure(held: HeldSend, row: EndedQueueRow): void {
		const key = held.senderReturnAddress ?? held.senderId;
		const forSender = this.kept.get(key) ?? new Map<string, KeptFailure>();
		const target = typeof row.request.logicalTarget === "string" ? row.request.logicalTarget : String(row.request.to);
		forSender.set(row.messageId, {
			messageId: row.messageId,
			reason: row.failed?.reason ?? "",
			target: target.trim(),
			childName: row.child.childName,
		});
		this.kept.set(key, forSender);
	}

	/** Every write so far is done, and the store is closed. */
	async close(): Promise<void> {
		if (this.restoreTimer !== undefined) {
			clearTimeout(this.restoreTimer);
			this.restoreTimer = undefined;
		}
		await this.store?.close().catch(() => {});
	}
}

function departureKeyOf(departure: JournalDeparture) {
	return {
		ownerSessionId: departure.ownerSessionId,
		...(departure.ownerHost === undefined ? {} : { ownerHost: departure.ownerHost }),
		childKey: departure.childKey,
	};
}

function restoredSender(row: EndedQueueRow): {
	readonly session: BrokerConnectedSession;
	readonly wakeChain: PersistedWakeChainEvidence | undefined;
} {
	const { wakeChain: rawWakeChain, ...snapshot } = row.sender as unknown as SenderSnapshot;
	const socket = restoredSendSocket();
	restoredSockets.add(socket);
	return {
		session: { ...snapshot, socket, info: { ...snapshot.info } },
		wakeChain: parsePersistedWakeChain(rawWakeChain),
	};
}

function restoredHeld(row: EndedQueueRow, sender: BrokerConnectedSession): HeldSend {
	const clientMessage = { ...row.request } as HeldSend["clientMessage"];
	// Delivered as its sender was when the earlier broker took it: that connection is gone.
	detachSend(clientMessage as unknown as SendClientMessage, sender);
	return {
		socket: sender.socket,
		senderId: sender.info.id,
		messageId: row.messageId,
		clientMessage,
		...(sender.registrationReturnAddress === undefined ? {} : { senderReturnAddress: sender.registrationReturnAddress }),
	};
}

/** As the broker's `wakeSenderOf`, for a sender an earlier broker took. */
function wakeSenderOfSnapshot(sender: BrokerConnectedSession): WakeSender {
	const name = sender.info.name?.trim();
	return {
		id: sender.info.id,
		info: sender.info,
		...(sender.reach === undefined ? {} : { reach: sender.reach }),
		waker: { id: sender.info.id, ...(name ? { name } : {}) },
		...(sender.supervisorId !== undefined && sender.registrationName !== undefined
			? { wakeKey: departureKey(sender.supervisorId, sender.registrationName) }
			: {}),
	};
}
