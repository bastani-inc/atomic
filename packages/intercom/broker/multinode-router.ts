import { OFFLINE_SESSION_TARGET } from "./held-reply-targets.js";
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { normalizeGroup } from "../group.js";
import { isAgentRecipient, NON_AGENT_RECIPIENT_REFUSAL, terminalChildAskRefusal } from "../recipient-purpose.js";
import {
	DELIVERED_MESSAGE_TTL_MS,
	HELD_SEND_GRACE_MS,
	RECIPIENT_RECEIPT_TIMEOUT_MS,
	RECIPIENT_SAVE_MAX_WAIT_MS,
	RECIPIENT_SAVING_REPORT_INTERVAL_MS,
	SEND_RESPONSE_TIMEOUT_MS,
} from "../retry-policy.js";
import {
	resolveSessionTarget,
	resolveSessionTargetByHostSessionId,
	type SessionTargetResolution,
	sessionTargetFailureReason,
} from "../session-target.js";
import type { DeliveryFailureReasonCode, Message, SessionInfo } from "../types.js";
import { ASK_FAILURE_QUEUED, crashPoint } from "./crash-points.js";
import { afterDurable, DELIVERY_NOT_CONFIRMED_REASON, type DeliveredMessageCache } from "./delivered-message-cache.js";
import { isVerticalBypass, sameGroup } from "./group-isolation.js";
import {
	reachesGroups,
	reachesSession,
	type ReservationSender,
	reservationSender,
	sessionGroups,
} from "./group-membership.js";
import { outsideReachReason, reachesAnyGroup } from "../reach-policy.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	BROKER_LEASE_STALE_AFTER_MS,
	type HeldSendRequest,
	type IntercomBrokerStateStore,
	type IntercomDeliveryFrame,
	holdsSessionId,
	KNOWN_SESSION_RETENTION_MS,
	type KnownSession,
	type KnownSessionBindResult,
	type KnownSessionOwner,
	type KnownSessionOwnership,
	type KnownSessionState,
	type Lease,
	type LeaseRenewalRequest,
	type LeaseRenewResult,
	type LeaseState,
	LOST_SWEEP_MAINTENANCE,
	LOST_SWEEP_STALE_AFTER_MS,
	MAINTENANCE_INTERVAL_MS,
	MAINTENANCE_STALE_AFTER_MS,
	type MaintenanceSubject,
	OUTBOX_BACKUP_POLL_INTERVAL_MS,
	OUTBOX_CLAIM_STALE_AFTER_MS,
	type OutboxClaim,
	type OutboxReleaseClaimResult,
	type OutboxRenewClaimResult,
	type OutboxEnqueueRequest,
	type OutboxEnqueueResult,
	type OutboxRow,
	type PendingAsk,
	type PendingAskMatchResult,
	type BrokerMembershipSubject,
	type RecipientPresenceSubject,
	type ReleasedAskerReplyFrame,
	type ReleasedAskRecord,
	type RestoringReservation,
	type RestoringReservationLease,
	type RestoringReservationReadResult,
	type RestoringReservationRenewResult,
	type RestoringReservationWakeChain,
	type RestoringReservationWakeEpoch,
	type RestoringReservationWakeRequest,
	type ReplyRoute,
	type ReplyRouteClaimRequest,
	reservationKeyFor,
	returnAddressOf,
	type SentMessageReservation,
	type SessionIdReclaimResult,
} from "./multinode-state-store.js";
import {
	BROKER_CONNECT_TIMEOUT_MS,
	PRESENCE_REGISTRATION_BOUND_MS,
	REGISTRATION_IPC_MARGIN_MS,
	SESSION_ID_CLAIM_BOUND_MS,
	SESSION_ID_CLAIM_PROGRESS_CAP_MS,
} from "./registration-bounds.js";
import type { PendingQuestion, PendingQuestionIndex } from "./pending-question-index.js";
import {
	REPLY_ROUTE_CLAIM_LOST_REASON,
	ROUTE_UNAVAILABLE_REASON,
	UNAUTHORIZED_REPLY_REASON,
} from "./delivery-failure-reason.js";
import { UNCERTAIN_RECEIPT_REASON } from "./recipient-receipts.js";
import {
	decideReleasedAskerReply,
	isReleasedReplyCandidate,
	keepReleasedAsks,
	ownerOfAsker,
	ownerOfReleasedReplyRow,
	type ReleasedRegistration,
	type ReleasedReplyDelivery,
	type ReleasedTarget,
	rebindParkedAsks,
	releasedAskAnswered,
	releasedReplyAckOutcome,
	releasedReplyHandoffRefusal,
	settleAsksToDeparted,
} from "./released-asker-remote-replies.js";
import { isReleasedReservationKey, releasedReservationKey } from "./released-children.js";
import { ENDED_CHILD_OWNER_AWAY_MAX_MS } from "./ended-child-wakes.js";
import { notHeldAgainReason, ownerAwayReason } from "./released-queue.js";
import { type IntercomReleasedReplyError, serializeIntercomReleasedReplyError } from "./released-reply-errors.js";
import {
	type HeldSend,
	notWokenReason,
	type ReleasedWakeBudget,
	RESTORING_RECIPIENT_HOLD_MS,
	restoringRecipientRetryReason,
	unrestoredReasonCode,
} from "./restoring-recipients.js";
import {
	SendOrderGate,
	type SendOrderTicket,
	type TargetMatchInfo,
	type WaitForEarlierOptions,
} from "./send-order-gate.js";
import {
	answerAs,
	type BrokerConnectedSession,
	deliveryTargetIdentity,
	messageFrameFor,
	type RemoteSendRequest,
	mayUseReturnPath,
	type ReturnPathAuthority,
	returnPathParty,
	type SendClientMessage,
	senderGroupIdentity,
} from "./send-handler.js";
import {
	RETURN_PATH_MAX_ENTRIES,
	RETURN_PATH_OPENING_WAIT_MS,
	type ReturnPathOpeningWaitOutcome,
	type ReturnPathParty,
	returnPathClosedReason,
} from "./return-paths.js";
import { brokerHostIdentity, isProcessAlive, processStartedAt } from "./broker-instance.js";
import { type LostRecipientBounds, lostRecipientBounds, lostRecipientReason } from "./lost-recipients.js";
import type { BrokerOutboundFrame } from "./socket-writes.js";
import type { SupervisorChannelCache } from "./supervisor-channel.js";
import type { WakeUpBus, WakeUpEvent, WakeUpSubscription } from "./wake-up-bus.js";

export { readSharedStorageSetting } from "./shared-storage-setting.js";

/**
 * Multi-node S5 (specs/2026-10-19-intercom-multi-node.md §4–§8, §14): routes sends to sessions hosted by other
 * brokers through the shared state, and delivers the shared outbox to this broker's own sessions. Local delivery
 * never comes here. Brokers coordinate only through the shared store and the wake-up bus; hints are only hints, so
 * catch-up scans run on every resync, presence acquisition and backup poll.
 */

/**
 * How often the origin re-reads the outcome of sends it is waiting on and of sends it holds for a restoring
 * recipient. Shorter than the 20 s hold, so a lost `outcome` hint for a held send is noticed before it times out.
 */
export const MULTI_NODE_OUTCOME_POLL_INTERVAL_MS = 5_000;
export { OFFLINE_SESSION_TARGET };
/** A send for another node while the shared database cannot be reached (spec §8, "Database unavailable"). */
/** #4997: a broker that renewed its membership within this long, and has missed its renewals since, is down. */
const ROUTE_HOLDER_DOWN_WINDOW_MS = 10 * 60_000;
/** #4997: a broker that has not renewed its membership within this long has missed a renewal. */
const BROKER_UNRESPONSIVE_AFTER_MS = (3 * BROKER_LEASE_RENEW_INTERVAL_MS) / 2;
export const SHARED_STORAGE_UNAVAILABLE_REASON =
	"Session not found on this node, and Intercom could not reach the shared storage database to look for it on other nodes. Try again once the database is available.";

/**
 * Why a send fails when the shared storage database stops answering after the broker may have saved the send for
 * delivery (a held send or an outbox row): that row may still deliver it, so its outcome is unknown, not "not sent".
 */
export const SAVED_SEND_STORAGE_UNAVAILABLE_REASON =
	"Intercom could not reach the shared storage database after it may have saved this message for delivery, so whether it arrives is uncertain: it may still arrive. Check with the recipient before sending it again, because a new send is a new message.";
/** #6637: a send that would overtake its sender's earlier messages to the session, still undelivered at the save cap. */
export const EARLIER_SENDS_UNDELIVERED_REASON =
	"Your earlier messages to this session are still waiting in the shared storage database, and this one may not overtake them. Try again once the database is available.";
const MAX_HELD_SENDS = 256;
/**
 * #3983: how long the decision to keep a sender waiting may take before the sender is told to keep waiting while it
 * finishes. Well inside the sender's own wait past the receipt wait (`SEND_RESPONSE_TIMEOUT_MS` minus
 * `RECIPIENT_RECEIPT_TIMEOUT_MS`).
 */
const HOLD_CHECK_GRACE_MS = 500;
/**
 * Minimum client-deadline margin past a receipt wait so `expireWaiter` and its provisional hold still land strictly
 * before the sender's client times out (`SEND_RESPONSE_TIMEOUT_MS`).
 */
const MIN_WAIT_CLIENT_MARGIN_MS = 2 * HOLD_CHECK_GRACE_MS;
/** A session that moved here may find its presence lease still held by the broker it just left. */
const PRESENCE_HANDOVER_ATTEMPTS = 4;
const PRESENCE_HANDOVER_RETRY_MS = 50;
/**
 * #5138: how many times a session's store steps (ending its reservations, rebinding its parked asks, failing a terminal
 * session's asks) are tried, once when due and then at each renewal, before a failure that keeps recurring is given up.
 */
export const REGISTRATION_STEP_ATTEMPTS = 30;
export {
	PRESENCE_REGISTRATION_BOUND_MS,
	SESSION_ID_CLAIM_BOUND_MS,
	SESSION_ID_CLAIM_PROGRESS_CAP_MS,
};

/**
 * What a claim reports to its registration: how much longer than `SESSION_ID_CLAIM_BOUND_MS` it gave itself to take the
 * id from a broker of this host that has exited (0 when it did not), and how long the claim actually took overall.
 */
export interface SessionIdClaimProgress {
	extendedMs: number;
	elapsedMs?: number;
}

/**
 * The presence wait (`PRESENCE_REGISTRATION_BOUND_MS`) of a registration whose id claim gave itself `extendedMs` past its
 * own bound. Only that time is taken off: a claim that ran late for any other reason (a stalled broker) leaves the
 * presence wait as it was.
 */
export function presenceBoundAfterClaim(extendedMs: number): number {
	const most = SESSION_ID_CLAIM_PROGRESS_CAP_MS - SESSION_ID_CLAIM_BOUND_MS;
	return PRESENCE_REGISTRATION_BOUND_MS - Math.min(most, Math.max(0, extendedMs));
}

/**
 * How long a registration waits for its binding write, known-session record, and presence lease after its id claim
 * finishes, derived from the client's real remaining deadline.
 * - Never exceeds `presenceBoundAfterClaim(progress.extendedMs)`, preserving exact healthy (5 s) and exited-broker
 *   takeover bounds.
 * - Reserves `min(REGISTRATION_IPC_MARGIN_MS, floor(remainingMs / 2))` below the client's remaining deadline so the
 *   broker answers before the client times out without collapsing to 0 while time remains on the client's clock
 *   (whether default 10 s or a custom `connectTimeoutMs`).
 */
export function registrationBoundAfterClaim(progress: SessionIdClaimProgress, clientRemainingMs?: number): number {
	const base = presenceBoundAfterClaim(progress.extendedMs);
	const remainingMs =
		clientRemainingMs !== undefined && Number.isFinite(clientRemainingMs)
			? Math.max(0, clientRemainingMs)
			: progress.elapsedMs !== undefined && Number.isFinite(progress.elapsedMs)
				? Math.max(0, BROKER_CONNECT_TIMEOUT_MS - Math.max(0, progress.elapsedMs))
				: undefined;
	if (remainingMs === undefined) return base;
	const margin = Math.min(REGISTRATION_IPC_MARGIN_MS, Math.floor(remainingMs / 2));
	return Math.min(base, remainingMs - margin);
}
/**
 * #5607: waits between a returning registration's attempts at an id that another registration of the same session
 * still owns, as when its broker is still releasing it after that session moved here. Tried while within the claim's
 * bound; still owned after that, the session gets a fresh id.
 */
const SESSION_ID_OWNER_RETRY_MS = [50, 100, 200, 400, 800] as const;
/**
 * #5607: how long an id taken back for a session that awaited it is held for that session to register again under it,
 * with the hand-over it was given: no longer than the client's own wait for a registration. Its client reconnects
 * within a second or two; past this the id is given back unused, for any registration to claim as usual.
 */
export const RESERVED_ID_HOLD_MS = 10_000;
/**
 * #5607: how long a hand-over presented after its hold lapsed still takes back the id the session had meanwhile, as an
 * alias, when no other registration took that id: as long as the id's binding to the session is kept, so a client or a
 * host paused or stalled past the hold keeps the id its asks were sent to. Only a session that never comes back loses it.
 */
const LAPSED_HANDOFF_KEEP_MS = KNOWN_SESSION_RETENTION_MS;
/**
 * #5607: how long after the last write that confirmed it (counted from just before that write was sent) a registration's
 * id is taken as still its own without asking the shared database again. Another registration may take an id only once
 * its owner went unrenewed for `BROKER_LEASE_STALE_AFTER_MS`, so this leaves a third of that as margin; it spans two
 * renewals, so a broker that renews on time never asks. Past it (the broker was paused, or its renewals failed), one
 * conditional renewal is made before a send to or from the session, a list or a delivery is handled for it.
 */
export const SESSION_ID_OWNER_SAFE_MS = 2 * BROKER_LEASE_RENEW_INTERVAL_MS;
/**
 * The longest a send to a local recipient waits for the shared outbox to say whether it is a retry of a cross-node
 * send. Local delivery does not depend on the shared database (spec §8): past this bound the send is delivered
 * locally, with the local accepted-delivery cache as its duplicate protection.
 */
export const LOCAL_RETRY_LOOKUP_BOUND_MS = 300;
/**
 * The longest a reservation's acknowledgement waits for the shared database to record it, so a sender on another broker
 * that learns of the child after the acknowledgement finds it held. The client's reserve request gives up after 5 s; past
 * this bound the reservation is still written when the database answers.
 */
export const RESERVATION_PUBLISH_BOUND_MS = 2_500;
/** The longest `list` waits for other nodes' sessions; the client's list request gives up after 5 s. */
const REMOTE_SESSIONS_BOUND_MS = 2_000;
const MAX_SUPERSEDED_HOPS = 8;
/**
 * How often renewal refreshes a live session's known-session record. Far below `KNOWN_SESSION_RETENTION_MS`, so a
 * session that stays connected for longer than the retention is still known (queued for) after its broker crashes.
 */
export const KNOWN_SESSION_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const TARGET_GROUP_REFUSAL = "Target session is in a different intercom group";

/** How a registration's claim of its preferred id ended (`MultiNodeRouter.claimSessionId`). */
export type SessionIdClaim =
	| { readonly status: "granted"; readonly grant: SessionIdGrant }
	| { readonly status: "refused" }
	/**
	 * #5607: another registration of the same session owned the id throughout the claim's bound (it may be live, or its
	 * broker crashed or paused and its ownership has not gone stale yet). The session gets a fresh id, and takes this one
	 * as an alias once its owner gives it up or goes stale (`sessionRegistered`'s `awaits`).
	 */
	| {
			readonly status: "held";
			/**
			 * #5607: the claim presented a hand-over whose hold lapsed: the session awaits the id with it, and the next move
			 * back carries the alias that hand-over kept (`sessionRegistered`'s `recovery`).
			 */
			readonly recovery?: string;
	  }
	/** #5607: the shared database did not answer in time; see `SessionIdReclaimRequest`. */
	| { readonly status: "unanswered"; readonly unanswered: UnansweredSessionIdClaim };

/**
 * #5607: a moment read from both clocks. The monotonic clock does not advance while some hosts sleep; the wall clock can
 * be set back. Time since it is the larger of the two, so neither hides a pause.
 */
export interface ClockMark {
	readonly monotonic: number;
	readonly wall: number;
}

export function clockMark(): ClockMark {
	return { monotonic: performance.now(), wall: Date.now() };
}

export function elapsedSince(mark: ClockMark): number {
	return Math.max(performance.now() - mark.monotonic, Date.now() - mark.wall);
}

/**
 * #5607: how a claim took its id: the owner token its registration holds it with, and the moment just before the write
 * that granted it was sent.
 */
export interface SessionIdGrant {
	readonly token: string;
	readonly confirmed: ClockMark;
	/**
	 * The id granted: the one asked for, or one held here for this session since it awaited it, when it asked for the id
	 * it had meanwhile.
	 */
	readonly sessionId: string;
	/** The id it had meanwhile, which stays an alias of it: plain sends to it reach the session. */
	readonly alias?: string;
	/** The token that kept owning `alias` through the move. */
	readonly aliasToken?: string;
	/** #5607: `alias` is the one a lapsed hand-over kept, given for that hand-over, which the claim presented. */
	readonly recovery?: string;
}

/**
 * #5607: a claim the shared database did not answer in time: the id it asked for, the value it wrote with it, and the
 * owner token its writes carry.
 */
export interface UnansweredSessionIdClaim {
	readonly sessionId: string;
	readonly claim: string;
	readonly token: string;
	/**
	 * #5607: with a hand-over it presented, the id it had meanwhile, still owned by `aliasToken`: kept as its alias when
	 * its binding write keeps `sessionId`, and given back otherwise.
	 */
	readonly alias?: string;
	readonly aliasToken?: string;
	/** #5607: as `SessionIdGrant.recovery`. */
	readonly recovery?: string;
}

/**
 * #5607: given to `sessionRegistered` for a session whose claim went unanswered. The session is not registered on this
 * broker yet: `settle` registers it, once, under the claimed id (`keep`) or the fresh one its registration started
 * with, and reports whether it kept the claimed id. It cannot keep it once its registration has been answered or a
 * session here holds that id, and does nothing after the first call.
 */
export interface SessionIdReclaimRequest extends UnansweredSessionIdClaim {
	readonly settle: (keep: boolean) => boolean;
	/** Whether `settle` is still to be called: false once the registration settled without it, as when it was answered. */
	readonly unsettled: () => boolean;
}

/** What the broker uses of `open-broker-state.ts`, which it loads lazily (replaceable in tests). */
export interface BrokerStateOpener<Source> {
	resolveBrokerStateSource(
		setting: Record<string, unknown>,
		agentDir: string,
	): Promise<{ readonly status: "off"; readonly reason: string } | { readonly status: "shared"; readonly source: Source }>;
	openIntercomBrokerState(source: Source): Promise<{ readonly state: IntercomBrokerStateStore; readonly bus: WakeUpBus }>;
}

export type MultiNodeStartup<Source> =
	| { readonly status: "off"; readonly reason: string; readonly error?: Error }
	| { readonly status: "shared"; readonly opener: BrokerStateOpener<Source>; readonly source: Source };

/**
 * Decide whether a top-level `storage` value gives this broker a shared database. Multi-node routing is off, and
 * Intercom behaves exactly as a single-node broker, unless it does: also when the host storage module or the adapter
 * cannot be loaded, or the selection cannot be resolved to a database. Only a selection that resolved to a database
 * whose connection then fails makes cross-node sends fail explicitly.
 */
export async function resolveMultiNodeStartup<Source>(
	setting: Record<string, unknown>,
	agentDir: string,
	load: () => Promise<BrokerStateOpener<Source>>,
): Promise<MultiNodeStartup<Source>> {
	try {
		const opener = await load();
		const resolved = await opener.resolveBrokerStateSource(setting, agentDir);
		return resolved.status === "off"
			? { status: "off", reason: resolved.reason }
			: { status: "shared", opener, source: resolved.source };
	} catch (cause) {
		const error = cause instanceof Error ? cause : new Error(String(cause));
		return { status: "off", reason: error.message, error };
	}
}

/** The unkeyed SHA-256 of the canonical send, the digest of every cross-node row (decision 2). */
export function crossNodeDigest(signature: string): string {
	return createHash("sha256").update(signature, "utf8").digest("hex");
}

const normalizeTarget = (target: string): string => target.trim().toLowerCase();

export interface MultiNodeHost {
	readonly sessions: ReadonlyMap<string, BrokerConnectedSession>;
	/** Write a frame unless the socket is closed; false when nothing was written. */
	write(socket: BrokerConnectedSession["socket"], frame: BrokerOutboundFrame): boolean;
	/** Write a frame and report the socket write callback's outcome. */
	writeConfirmed(
		socket: BrokerConnectedSession["socket"],
		frame: BrokerOutboundFrame,
		onSettled: (written: boolean) => void,
	): void;
	readonly supervisorCache: SupervisorChannelCache;
	/** This broker's return paths: a session here may answer a sender outside its groups whose message reached it here. */
	readonly returnPaths?: ReturnPathAuthority;
	/** This broker's own ask routes: an ask whose asker and recipient are both here is answered on the local path. */
	readonly pendingQuestions: PendingQuestionIndex;
	/**
	 * This broker's local accepted deliveries: a retry whose recipient moved to another broker is answered from them, once
	 * the records it is answered from are durable (`durable`, when the cache has one).
	 */
	readonly deliveredMessages: Pick<DeliveredMessageCache, "lookupForTarget" | "lookupQuestionTarget"> &
		Partial<Pick<DeliveredMessageCache, "durable" | "settled">>;
	/** Route a held send again as its sender, exactly like a new send (local delivery or the outbox). */
	dispatch(socket: BrokerConnectedSession["socket"], clientMessage: SendClientMessage, senderId: string): void;
	revokeReleasedReservation(reservationKey: string, ownerSessionId: string): void;
	/**
	 * #5352: whether this broker still holds the reservation the owner made under `capability` (its capability or
	 * released-child key): false once it was released, taken by its child, or replaced by a newer reservation of the child.
	 */
	holdsReservation(capability: string, ownerSessionId: string): boolean;
	/**
	 * #5607: another live registration of the same session owns this session's id: disconnect it here, leaving what is
	 * shared under the id alone, so it reconnects and gets a fresh id.
	 */
	fence(
		session: BrokerConnectedSession,
		reason?: "lost" | "reclaimed",
		handoff?: { readonly sessionId: string; readonly handoff: string },
	): void;
	/**
	 * The wake bounds of this broker's owners' children: a wake that sends from other brokers ask for goes out within
	 * them, as a wake for a send held here does.
	 */
	readonly releasedWakeBudget?: ReleasedWakeBudget;
	/**
	 * A send held here for a released child its owner is waking: answer its sender `queued` now. `timeoutMs`: how long it
	 * is held, while the wake is deferred; absent once the wake went out to the owner, after which the send waits for the
	 * child with no deadline. From then on it is a message queued for a wake, routed with `dispatchHeld` and failed with
	 * `failHeld`, which tell its sender even after it reconnected. `pin`: what to keep of it to hold it again after a
	 * restart (`holdKept`). A host that cannot keep it refuses it with `dropAnsweredHold`.
	 */
	answerDeferred?(held: HeldSend, timeoutMs: number | undefined, pin: HeldSendPin): void;
	/**
	 * A wake of a released child that this broker's owner reserved went out `depth` down its chain: recorded on the
	 * owner's reservation of the child, so the child counts as woken that far when it registers.
	 */
	releasedWakeSent?(ownerSessionId: string, childName: string, depth: number): void;
	/** `recipient`: the only session id a kept send may reach (see `HeldSendPin.recipients`). */
	dispatchHeld?(held: HeldSend, recipient?: string): void;
	failHeld?(held: HeldSend, childName: string, reason: string): void;
}

export interface MultiNodeRouterOptions {
	readonly state: IntercomBrokerStateStore;
	readonly bus: WakeUpBus;
	readonly host: MultiNodeHost;
	readonly brokerId?: string;
	readonly nodeId?: string;
	/** #4997: this broker's durable state on its host (`BrokerMembershipSubject.home`). */
	readonly home?: string;
	/**
	 * #5038: what stays the same when this broker restarts (its socket path); with the node and host identity it
	 * names the earlier instances, whose leases and claims this one retires as it starts once their process exited.
	 */
	readonly instanceKey?: string;
	/**
	 * #5038: tells this host from another with the same name (`brokerHostIdentity`); `null` when there is no reliable
	 * one, so no earlier instance is retired early.
	 */
	readonly hostIdentity?: string | null;
	/** #5038: this broker's process id; `process.pid` by default. */
	readonly pid?: number;
	/** #5038: whether a process of this host still runs (`isProcessAlive`). */
	readonly isProcessAlive?: (pid: number) => boolean;
	/**
	 * #5252: when a process of this host started, in ms since the epoch; `undefined` when that cannot be read, `null` where
	 * this host does not read it (`processStartedAt`).
	 */
	readonly processStartedAt?: (pid: number) => number | null | undefined | Promise<number | null | undefined>;
	/** #5154: how long a recipient whose end was lost stays gone before its asks fail; `lostRecipientBounds()`. */
	readonly lostRecipientBounds?: LostRecipientBounds;
	/**
	 * #4997: shared-route withdrawals/settlements whose store write failed, optionally owned by the host broker so
	 * startup retries keep rolling back any route published just before a local restoration or answer.
	 */
	readonly pendingRouteSettlements?: Map<string, PendingRouteSettlement>;
	/**
	 * #5607: where this broker keeps the hand-overs it gave (held or lapsed) beyond its own run, so the next broker of its
	 * directory still honours one a session presents after a restart; `undefined` while it has none open. Without it they
	 * live in memory only.
	 */
	readonly handoffs?: () => SavedHandoffStore | undefined;
}

/** #4997: a shared ask route awaiting withdrawal (`release`) or settlement (`clear`) after local restoration/answer. */
export interface PendingRouteSettlement {
	readonly question: PendingQuestion;
	readonly mode: "release" | "clear";
	/** #4997: exact shared `"order"` generation captured at the ownership decision for fenced `"release"` calls. */
	readonly expectedOrder?: number;
	/** #4997: local per-ask ownership epoch; a newer `publishAwayRoutes` supersedes stale `"release"` entries. */
	readonly epoch?: number;
}

/**
 * #5607: a hand-over as a broker keeps it beyond its run: for the session of delivery identity `identity`, the one-use
 * value its next registration presents, the id it was moved back to, the id it had meanwhile with the token that still
 * owns it, the value only a registration that presented the hand-over carries, and when the hold began or lapsed
 * (`Date.now()`).
 */
export interface SavedHandoff {
	readonly identity: string;
	readonly handoff: string;
	readonly id: string;
	readonly alias: string;
	readonly aliasToken?: string;
	readonly recovery: string;
	readonly at: number;
}

/**
 * #5607: where the hand-overs of {@link SavedHandoff} are kept, one per identity. `take` hands them to a broker: from
 * then on only its writes change them, so a broker it replaced writes nothing over them. A failing write leaves them
 * in memory.
 */
export interface SavedHandoffStore {
	/** The hand-overs kept, those older than `keepMs` dropped, now held by `holder`. */
	take(holder: string, keepMs: number): readonly SavedHandoff[];
	/** Keep each identity's hand-over, or drop it (`undefined`), while `holder` still holds them. */
	put(holder: string, changes: ReadonlyArray<readonly [string, SavedHandoff | undefined]>): void;
}

/** A map that reports each key whose entry changed. */
class ReportingMap<K, V> extends Map<K, V> {
	changed: (key: K) => void = () => {};

	override set(key: K, value: V): this {
		super.set(key, value);
		this.changed(key);
		return this;
	}

	override delete(key: K): boolean {
		const deleted = super.delete(key);
		if (deleted) this.changed(key);
		return deleted;
	}
}

interface Inflight {
	readonly claim: OutboxClaim;
	readonly row: OutboxRow;
	readonly session: BrokerConnectedSession;
	readonly identity: string;
	/** #4386: a released asker's reply; only the owner's answer to this handoff settles the row. */
	readonly released?: ReleasedReplyHandoff;
	/** When the frame was handed to the recipient: its answers from then on count toward the return path it opens. */
	readonly handedOverAt?: number;
	/** Revocation mark taken at hand-over so a permanently ended responder or sender gets no late path. */
	readonly handedOverMark?: number;
	/** Ends the pending return-path opening hold when this delivery settles or is abandoned. */
	readonly finishOpening?: () => void;
	/** The route the reply's claim holds, which its delivery settles. */
	readonly claimedRoute?: ReplyRoute;
}

interface ReleasedReplyHandoff {
	readonly handoffId: string;
	readonly frame: ReleasedAskerReplyFrame;
}

interface Waiter {
	readonly messageId: string;
	readonly digest: string;
	readonly socket: BrokerConnectedSession["socket"];
	readonly attemptId?: string;
	readonly senderSessionId: string;
	/** Canonical sender identity for per-(sender, target) outbox-before-local ordering. */
	readonly senderKey: string;
	/** The sender's groups: the released child's reservation it may read when its send is queued (#4512). */
	readonly sender: ReservationSender;
	readonly expectsReply: boolean;
	readonly resolveReplyTarget: boolean;
	readonly targetSessionId: string;
	readonly targetIdentity: string;
	/** Told `queued` already: `delivered` follows only while the sender is connected, and it never expires. */
	readonly queued: boolean;
	timer: ReturnType<typeof setTimeout> | undefined;
	/** When, by `performance.now()`, the sender started waiting; a recipient's save reports never keep it waiting past the save cap (#3983). */
	readonly waitingSince: number;
	/** Monotonic time when the sender's client would time out unless extended with `send_held`. */
	clientDeadlineAt: number;
	/** Ends the wait as uncertain at the save cap, whatever the store does (#3983). */
	capTimer?: ReturnType<typeof setTimeout>;
	/** The hold check whose outbox read is in flight; a wait that ends meanwhile reuses it (#3983). */
	holdCheck?: Promise<void>;
	/**
	 * The last hold check found the recipient still holding the message with no saving report within the receipt
	 * wait. One such wait is forgiven, since a recipient stalled under load reports late; a second in a row ends the
	 * wait as uncertain (#4443).
	 */
	missedSavingReport?: boolean;
	/**
	 * #6637: its send was answered and its routing is over, so a later local send to its recipient goes after it
	 * (`waitForEarlierOutboxSends`); one still routing is ordered by the send-order gate, within its bounds.
	 */
	routed?: true;
}

interface SendProgress {
	readonly startedAt: number;
	clientDeadlineAt: number;
	hadProgress: boolean;
	lastProgressAt: number;
	reportingEnabled: boolean;
	readonly socket: BrokerConnectedSession["socket"];
	readonly messageId: string;
	readonly attemptId?: string;
	readonly ticket?: SendOrderTicket;
	readonly requirePendingReplyLocal?: true;
	waitingOnReplyKey?: string;
	scheduledFireAt?: number;
	stopReporting?: () => void;
}

/** What a check of the holds does with the sends held for one reservation. */
/**
 * What the broker holding a send for another broker's reservation keeps of it once it answered it `queued`, to hold it
 * again after it restarts (`MultiNodeRouter.holdKept`).
 */
export interface HeldSendPin {
	readonly childName: string;
	/** The reservation that held it. */
	readonly reservationKey: string;
	/** The owner whose reservation held it: it is held again only while the same owner holds the child. */
	readonly ownerSessionId: string;
	/**
	 * The ids the owner reserved the child with (its session and Intercom ids), normalized: held again, it reaches only a
	 * session registered with one of them, and only while the owner's reservation still names one.
	 */
	readonly recipients: readonly string[];
	/** The wake chain stamped on its held row from its sender. Absent when not known: it then asks for no wake itself. */
	readonly chain?: RestoringReservationWakeChain;
}

type HoldDecision =
	| {
			readonly kind: "keep";
			readonly wakeDueInMs?: number;
			readonly wakeDeferred?: true;
			readonly reservation?: RestoringReservation;
	  }
	| { readonly kind: "refuse"; readonly reason: string }
	/**
	 * `consumedBy`: the session that registered and ended the reservation, with the name it registered with and the owner
	 * whose capability it presented, if known.
	 */
	| {
			readonly kind: "dispatch";
			readonly consumedBy?: {
				readonly sessionId: string;
				readonly childTarget: string;
				readonly authorizedBy?: string;
			};
	  };

interface TrackedHold {
	readonly messageId: string;
	readonly reservationKey: string;
	readonly childName: string;
	/** The target the sender named, normalized: a later send it names the same way waits behind this one. */
	readonly target: string;
	/** When the held send arrived, as its first routing's send-order ticket: only sends that arrived later wait for it. */
	readonly arrival: number;
	readonly socket: BrokerConnectedSession["socket"];
	readonly senderId: string;
	readonly attemptId?: string;
	readonly clientMessage: SendClientMessage;
	readonly reasonCode: DeliveryFailureReasonCode;
	/** Ends the hold unless a check of the holds hands the send on first; none once the child's wake went out. */
	timer?: ReturnType<typeof setTimeout>;
	/** When, by `performance.now()`, the hold ends unless a check of the holds hands the send on first. */
	expiresAt: number;
	/** Counts the hold's timers: an expiry of an earlier one is stale once the hold was extended. */
	arm: number;
	readonly senderReturnAddress?: string;
	/** Its sender was answered `queued` because the child's wake was deferred: it no longer waits for the send. */
	answered?: HeldSend;
	/** Held for the usual hold again once the deferred wake it waited for went out, so the child has that long to come. */
	heldPastWake?: true;
	/** The wake chain stamped on its held row. */
	readonly chain?: RestoringReservationWakeChain;
	/** What is kept of it once it is answered `queued`, to hold it again after a restart. */
	pin?: HeldSendPin;
	/** Held again after this broker restarted: it reaches only the session that registers as the child `pin` names. */
	readonly heldAgain?: true;
}

/** The ids a reservation names its child by besides its name: the child's session and Intercom ids. */
const reservedIds = (reservation: RestoringReservation): string[] =>
	reservation.targets.filter((target) => target !== reservation.childTarget);

/**
 * The one session a kept hold may reach once its reservation ended: the one that ended it by registering, under the
 * authority of the owner the hold was kept for, as the child it was kept for (an id that owner reserved it by), and with
 * the name the send was sent to. Undefined otherwise: the reservation ended some other way, for another session, or
 * under another owner (as after another owner took its key over).
 */
function keptRecipient(hold: TrackedHold, decision: HoldDecision): string | undefined {
	if (hold.pin === undefined || decision.kind !== "dispatch" || decision.consumedBy === undefined) return undefined;
	const { sessionId, childTarget, authorizedBy } = decision.consumedBy;
	if (authorizedBy !== hold.pin.ownerSessionId) return undefined;
	if (!hold.pin.recipients.includes(normalizeTarget(sessionId))) return undefined;
	return hold.target === childTarget || hold.target === normalizeTarget(sessionId) ? sessionId : undefined;
}

/**
 * Whether `hold` is a send from `senderId` to `target`, named as the child or as the sender named it (normalized), that
 * arrived before `arrivedBefore`.
 */
const holdFrom = (hold: TrackedHold, senderId: string, target: string, arrivedBefore: number): boolean =>
	hold.arrival < arrivedBefore &&
	hold.senderId === senderId &&
	(hold.target === target || normalizeTarget(hold.childName) === target);

/**
 * The send order gate's target for a send on its way to be held for a released child, whichever of its reservations
 * holds it: a later send from the same sender that finds the child back waits for it (#4326).
 */
const heldForChild = (childName: string): string => `held-for:${normalizeTarget(childName)}`;

/**
 * Whether a send being handed on still has to be waited for by the send routed under `ticket`: until its new routing has
 * a ticket before `ticket`, after which the send-order gate keeps the two in order.
 */
const stillHandingOn = (handOff: HandOff, ticket: SendOrderTicket): boolean =>
	handOff.ticket === undefined || handOff.ticket.seq > ticket.seq;

/** A held send a check of the holds is handing on: its row is being removed, or it is being routed again. */
interface HandOff {
	readonly hold: TrackedHold;
	/** Its new routing's ticket, once dispatching it started that routing. */
	ticket?: SendOrderTicket;
}

interface PresenceEntry {
	/** Monotonic registration epoch on this broker; used to skip unrelated earlier remote sends in O(1). */
	readonly registeredSeq: number;
	lease?: Lease;
	/** `Date.now()` when this broker last wrote the session's known-session record. */
	knownAt?: number;
	/** The session's asks were failed once it turned terminal. */
	terminal?: boolean;
	/** #4386: a released subagent that registered before the broker it left gave up its presence rebinds once it has it. */
	rebind?: ReleasedRegistration;
	/** #5138: the session's store steps not yet done, recorded before they run so a failed one is retried. */
	unfinished?: UnfinishedRegistration;
	/**
	 * Its Intercom id is bound to another session's return address: it is never known, present or routed to under that
	 * id across nodes, and its departure leaves that session's shared state alone.
	 */
	unbound?: true;
	/** #5607: the id this registration owns in the shared store, renewed while it is live and released as it leaves. */
	owner?: OwnedSessionId;
	/**
	 * #5607: a session registered while routing was still opening, until it has taken its id: the owner token it takes
	 * the id with, and the write doing so, while in flight. Nothing confirms its id is its own before then.
	 */
	adoption?: Adoption;
	/**
	 * #5607: another live registration owns its id: it was disconnected here to reconnect for a fresh id, and its
	 * departure leaves what is shared under the id to that registration.
	 */
	fenced?: true;
	/**
	 * #5607: it asked for this id and got a fresh one only because another registration of the same session owned it
	 * (live, or on a broker that crashed or paused before its ownership went stale): it takes the id as an alias once
	 * the owner gives it up or goes stale. Its known-session record names this id meanwhile.
	 */
	awaits?: { readonly id: string; readonly token: string; inFlight?: number[]; readonly recovery?: string };
	/** #5607: an id it holds as an alias: plain sends to it reach this session. */
	alias?: OwnedSessionId;
	/**
	 * #5607: the alias its grant carried, when its registration's binding write failed: taken once that registration's
	 * id is taken at a later check (`adopt`).
	 */
	pendingAlias?: { readonly alias: string; readonly aliasToken?: string; readonly recovery?: string; taking?: boolean };
	/** #5607: it is being moved back to the id it awaited: its own id stays owned, by the same token, for its next registration. */
	handsOver?: true;
	/**
	 * #5607: the value a lapsed hand-over gave the claim this registration presented, kept from the moment it registers:
	 * it may take that hand-over's alias back once its writes answer, however long they take.
	 */
	presented?: string;
	/**
	 * #4386: a released subagent registering again, from the moment it registers: the asks parked for it are moved to this
	 * registration once its store steps run, however long they take.
	 */
	releasedChild?: true;
}

/**
 * #5607: a session registered while routing was opening (or whose first binding write failed), until it has taken its
 * id: the owner token it takes the id with, the write doing so while in flight, and the decision any of its writes
 * reaches, whichever write that is.
 */
interface Adoption {
	readonly token: string;
	readonly decided: PromiseWithResolvers<OwnerVerdict>;
	checking?: OwnerCheck;
	attempts?: number;
	inFlight?: number[];
}

function adoption(token: string): Adoption {
	return { token, decided: Promise.withResolvers<OwnerVerdict>() };
}

/** #5607: an id taken back for a session that awaited it, held here until that session registers again under it. */
interface ReservedId {
	readonly id: string;
	readonly token: string;
	/** The one-use value given to the session only, which its next registration presents to take the id. */
	readonly handoff: string;
	/** The id the session had meanwhile, which stays an alias of it, and the token that keeps owning it meanwhile. */
	readonly alias: string;
	readonly aliasToken?: string;
	confirmed: ClockMark;
	/** When the hand-over was given (both clocks, so a sleep counts): past `RESERVED_ID_HOLD_MS` the id is given back. */
	handedAt: ClockMark;
	/** It was handed over again, once, after a registration presenting it could not take it. */
	handedAgain?: true;
	/**
	 * Given only to a registration that presented `handoff` and could not take the id: what alone has the id handed over
	 * to it again, and carries the alias over once the hold lapsed. A registration of the same identity without it never
	 * does.
	 */
	readonly recovery: string;
}

/**
 * #5607: a hand-over whose hold lapsed before its session registered again: the hand-over, the id it was for (given
 * back), the id the session had meanwhile with the token it is still written with (no longer renewed, so another
 * registration may take it once it goes stale), and when the hold lapsed.
 */
interface LapsedHandoff {
	readonly handoff: string;
	readonly id: string;
	readonly alias: string;
	readonly aliasToken?: string;
	readonly lapsedAt: ClockMark;
	/**
	 * Given only to a claim that presents `handoff`, and carried by the registration it starts: what alone takes the alias
	 * back. A registration that owns the id without it never does.
	 */
	readonly recovery: string;
}

/** #5607: what a check of a registration's id found: still its own, another registration's, or no answer. */
type OwnerVerdict = "own" | "lost" | "unknown";

/** #5607: the checks of a send's sender and local recipient, and what they found. */
interface SendOwnerChecks {
	readonly sender?: OwnerCheck;
	readonly target?: OwnerCheck;
	/** #5607: the alias a local send reached its recipient through. */
	readonly alias?: OwnerCheck;
}
interface SendOwnerVerdicts {
	readonly sender: OwnerVerdict;
	readonly target: OwnerVerdict;
	readonly alias: OwnerVerdict;
}

/** #5607: the id a registration owns in the shared store. */
interface OwnedSessionId extends KnownSessionOwnership {
	/** Just before the last write that found the id this registration's was sent. */
	confirmed: ClockMark;
	/** The one conditional renewal of this id alone that routing for it waits for, while it is in flight. */
	checking?: OwnerCheck;
	/** When `checking` was sent. */
	checkingSince?: ClockMark;
	/** When the checks of this id still in flight were sent. */
	inFlight?: number[];
}

/**
 * #5607: a check of a registration's id: the write in flight, and its verdict once the store answers it. Whoever routes
 * waits with a bound of its own and is let go at that bound, so a write the store never answers holds on to nobody.
 */
class OwnerCheck {
	private verdict: OwnerVerdict | undefined;
	private readonly waiters = new Set<(verdict: OwnerVerdict) => void>();

	constructor(written: Promise<OwnerVerdict>) {
		void written.then(
			(verdict) => this.settle(verdict),
			() => this.settle("unknown"),
		);
	}

	static settled(verdict: OwnerVerdict): OwnerCheck {
		return new OwnerCheck(Promise.resolve(verdict));
	}

	private settle(verdict: OwnerVerdict): void {
		this.verdict = verdict;
		for (const waiter of this.waiters) waiter(verdict);
		this.waiters.clear();
	}

	/** The verdict, or `fallback` once `boundMs` passed first. */
	within<F>(boundMs: number, fallback: F): Promise<OwnerVerdict | F> {
		const { verdict } = this;
		if (verdict !== undefined) return Promise.resolve(verdict);
		return new Promise((resolve) => {
			const waiter = (answered: OwnerVerdict): void => {
				clearTimeout(bound);
				resolve(answered);
			};
			const bound = setTimeout(() => {
				this.waiters.delete(waiter);
				resolve(fallback);
			}, boundMs);
			bound.unref?.();
			this.waiters.add(waiter);
		});
	}

	/** The verdict, whenever the store answers. */
	answered(): Promise<OwnerVerdict> {
		const { verdict } = this;
		if (verdict !== undefined) return Promise.resolve(verdict);
		return new Promise((resolve) => this.waiters.add(resolve));
	}
}

/**
 * #5607: a send that only names its recipient: no reply, no expected recipient, no supervisor route. Only such a send
 * reaches a session through an id it holds as an alias.
 */
export function isPlainSend(request: {
	readonly message: { readonly replyTo?: string };
	readonly requirePendingReply?: boolean;
	readonly expectedRecipientId?: string;
	readonly supervisorSend?: boolean;
}): boolean {
	return (
		request.message.replyTo === undefined &&
		request.requirePendingReply !== true &&
		request.expectedRecipientId === undefined &&
		request.supervisorSend !== true
	);
}

/**
 * #5607: a reply only an ask to its sender's alias authorizes, while that alias is not confirmed its sender's now (its
 * renewals went unanswered): refused as retryable, as a reply whose route may be unreachable is, never for good.
 */
const UNCERTAIN_ALIAS = "uncertain-alias";
const UNCERTAIN_ROUTE = "uncertain-route";
const ENDED_ROUTE = "ended-route";

/**
 * A reply to a session on this broker that only its ask's shared route authorizes. It claims that route and goes
 * through the outbox like any reply the shared state authorizes, and this broker hands it over from there.
 */
interface SharedRouteReply {
	readonly shared: RemoteSendRequest;
}

/** The shared route a queued reply claimed, from its frame; undefined for any other row. */
function claimedRouteOf(frame: OutboxRow["frame"]): ReplyRoute | undefined {
	if (frame.type !== "message" || frame.replyClaim === undefined || frame.message.replyTo === undefined) return undefined;
	return {
		replySenderSessionId: frame.from.id,
		replyTargetSessionId: frame.replyClaim.askerSessionId,
		replyTo: frame.message.replyTo,
	};
}

/** Whether a lookup found the ask's route recorded (open, held by a reply, or ended awaiting failure delivery). */
function recorded(match: PendingAskMatchResult): boolean {
	return match.status === "match" || match.status === "claimed" || match.status === "ended";
}

/** #5607: an id a session holds as an alias, by the token it owns it with, and whether it is confirmed its own now. */
interface HeldAlias {
	readonly id: string;
	readonly token: string;
	readonly confirmed: boolean;
}

/**
 * #5607: what a presence lease publishes of the owner token an alias is held with: its digest, which tells the
 * registration holding the id apart from any other, on any broker, without copying the token itself.
 */
function ownerWitness(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

/** #5607: whether `lease`, a session's presence, publishes `alias` as held by `owner`, the store's owner of that id now. */
function publishesOwnedAlias(
	lease: LeaseState,
	alias: string,
	owner: { readonly token: string; readonly brokerId: string },
): boolean {
	if (lease.subject.kind !== "presence" || lease.holderId !== owner.brokerId) return false;
	const witness = ownerWitness(owner.token);
	return lease.subject.aliases?.some((held) => held.id === alias && held.owner === witness) === true;
}

/** #5607: the later of two marks. Both are this process's, so the monotonic clock orders them. */
function laterMark(earlier: ClockMark | undefined, later: ClockMark): ClockMark {
	return earlier !== undefined && earlier.monotonic > later.monotonic ? earlier : later;
}

function ownershipKey({ intercomSessionId, token }: KnownSessionOwnership): string {
	return JSON.stringify([intercomSessionId, token]);
}

interface UnfinishedRegistration {
	consume?: ConsumedReservation;
	/** The reservations' insertion mark read as the registration began, until `consume` takes it. */
	mark?: Promise<number> | undefined;
	rebind?: ReleasedRegistration | undefined;
	/** The session turned terminal: the asks delivered to it fail. */
	failTerminal?: true;
	attempts: number;
}

interface ConsumedReservation {
	readonly capability?: string;
	readonly childName?: string;
	readonly groups: ReadonlySet<string>;
	readonly authorizedBy?: string;
	/** The reservations' insertion mark when the registration began: later ones never end by the child's name (#4488). */
	readonly insertedBy?: number;
}

/** A wake the wake bounds deferred on the owner's broker, for the wake generation its request was taken for. */
interface DeferredWake {
	readonly timer: ReturnType<typeof setTimeout>;
	readonly epoch: RestoringReservationWakeEpoch;
}

/**
 * What became of a wake request on the owner's broker: written to its owner; deferred (now, or already); not written
 * (its owner is gone, or its socket closed); refused for its chain; or taken for an earlier reservation.
 */
type WakeDelivery = "sent" | "deferred" | "unsent" | "refused" | "stale";

/** How long a deferred wake that could not be written to its owner, still connected, waits before it is tried again. */
const DEFERRED_WAKE_RETRY_MS = 1_000;

/** Whether `a` and `b` name the same reservation and wake generation. */
const sameEpoch = (a: RestoringReservationWakeEpoch, b: RestoringReservationWakeEpoch): boolean =>
	a.fencingToken === b.fencingToken && a.wakeGeneration === b.wakeGeneration;

interface MirroredReservation {
	lease: RestoringReservationLease;
	readonly capability?: string;
	wake: boolean;
	/** The session ids the owner reserved for the child besides its name: the sessions it registered as. */
	readonly aliases: readonly string[];
	/** The group the owner reserved the child in: the one it registered in. */
	readonly group: string;
	/** This broker told the owner to wake the child while this reservation stands (#4401). */
	woken?: true;
	/**
	 * The reservations this one took over, and those they took over: sends held for them wait for this one, and are
	 * handed on when the child consumes it (#4488).
	 */
	readonly superseded?: readonly string[];
	/** #5352: what was written, to write it again if a stale retry of an older reservation of the child ends it. */
	readonly publication?: UnpublishedReservation;
}

/**
 * A reservation made here that the shared database does not hold yet: its write failed, or has not answered. It is
 * written again at each renewal until it lands, or until it is released, consumed or made again (#5352).
 */
interface UnpublishedReservation {
	readonly capability: string;
	readonly ownerSessionId: string;
	/** The owner's connection when it reserved: a reservation it no longer holds is not written. */
	readonly owner: BrokerConnectedSession | undefined;
	readonly childName: string;
	readonly group: string;
	readonly aliases: readonly string[];
	readonly dormant: boolean;
	readonly options: ReservationOptions;
}

/** How a mirrored reservation differs from a plain restoring one. */
export interface ReservationOptions {
	readonly wake?: boolean;
	readonly replaceAliases?: boolean;
}

interface RemoteTarget {
	readonly identity: string;
	readonly sessionId: string;
	readonly groups: ReadonlySet<string>;
	/**
	 * The recipient attributes that gate delivery, from its live presence or its known-session record: every route
	 * to a session, live or offline, refuses non-agent recipients and asks to terminal ones alike.
	 */
	readonly gates: Pick<SessionInfo, "recipientPurpose" | "replyCapability" | "name">;
	/** The broker hosting it now; absent for an offline session. */
	readonly hostBrokerId?: string;
}

/** #4896: why a send was refused because its recipient's undelivered outbox rows reached their cap. */
function outboxFullReason(full: { readonly limit: number; readonly byteLimit: number }): string {
	return `The recipient already has the most queued Intercom messages it accepts (${full.limit} messages or ${
		full.byteLimit / (1024 * 1024)
	} MiB); this message was not queued. Messages already queued for it are kept. Try again after it returns and receives them.`;
}

/**
 * #5607: what an enqueue for a recipient the sender found offline (`hostBrokerId` absent) also does: wake the broker
 * holding the recipient's live presence as the row is written, should it have registered meanwhile.
 */
function offlineHost(hostBrokerId: string | undefined): Pick<OutboxEnqueueRequest, "wakeHostWithinMs"> {
	return hostBrokerId === undefined ? { wakeHostWithinMs: BROKER_LEASE_STALE_AFTER_MS } : {};
}

/**
 * Whether a failed outbox enqueue shows that it wrote no row: the database refused it before it applied anything, or it
 * never got the write lock. Any other failure, such as a connection lost while the commit was on its way, may have
 * written the row. The broker loads no package, so it knows the storage errors by name, as the storage module's own
 * guards know a copy of them from another module instance.
 */
function enqueueWroteNothing(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const { outcome, code } = error as { readonly outcome?: unknown; readonly code?: unknown };
	return (
		(error.name === "StorageTransientError" && outcome === "not-applied") ||
		(error.name === "StorageWriteLockTimeoutError" && code === "write-lock-timeout")
	);
}

function queuedFrame(messageId: string, attemptId: string | undefined, position: number): BrokerOutboundFrame {
	return {
		type: "queued",
		messageId,
		...(attemptId === undefined ? {} : { attemptId }),
		target: OFFLINE_SESSION_TARGET,
		position,
	};
}

/**
 * The delivery identities a session that registered with `id` in `group` has, as `deliveryTargetIdentity` forms them:
 * `id` as its return address, or as its Intercom session id when it gave none (#4401).
 */
function forgottenSessionIdentities(id: string, group: string): readonly string[] {
	return [JSON.stringify(["return", id, normalizeGroup(group)]), JSON.stringify(["session", id])];
}

/** #4997: one ask's route, as a set key. */
function askKey(question: PendingQuestion): string {
	return JSON.stringify([question.senderSessionId, question.targetSessionId, question.messageId]);
}

export class MultiNodeRouter {
	readonly brokerId: string;
	private readonly home: string | undefined;

	/**
	 * #5999 durable wake queue: what this broker's rows in the shared database are kept under, the same across its
	 * restarts on this host and never another host's: its instance key (node, host identity and socket path), or, on a
	 * host with no reliable identity, its home.
	 */
	get durableHome(): string {
		return this.instanceKey.startsWith(`${this.nodeId}:${this.brokerId}`) ? (this.home ?? this.instanceKey) : this.instanceKey;
	}

	/**
	 * #4997: whether a broker that may keep ask routes no other broker has is down: it renewed its membership within
	 * `ROUTE_HOLDER_DOWN_WINDOW_MS` but has missed its renewals since, and no broker is back under its home.
	 */
	private async routeHolderDown(): Promise<boolean> {
		if (this.hasUnpublishedAwayRoutes()) return true;
		const [recent, responsive] = await Promise.all([
			this.state.leases.listLive("broker", ROUTE_HOLDER_DOWN_WINDOW_MS),
			this.state.leases.listLive("broker", BROKER_UNRESPONSIVE_AFTER_MS),
		]);
		// #4997: a live peer broker still publishing or retrying local away routes may keep this ask's route.
		if (
			responsive.some(
				(lease) =>
					lease.holderId !== this.brokerId &&
					lease.subject.kind === "broker" &&
					lease.subject.unpublishedAwayRoutes === true,
			)
		)
			return true;
		const homeOf = (lease: LeaseState) => (lease.subject.kind === "broker" ? lease.subject.home : undefined);
		const answering = new Set(responsive.map((lease) => lease.holderId));
		const homesBack = new Set(responsive.map(homeOf));
		return recent.some((lease) => {
			const home = homeOf(lease);
			return home !== undefined && !answering.has(lease.holderId) && !homesBack.has(home);
		});
	}

	/**
	 * A reply no ask route authorizes: refused, as retryable while a broker that may keep its route is down (#4997).
	 */
	/**
	 * #4997: whether the ask's route may be kept by a broker this one cannot reach: not answered or failed already, and
	 * either both the asker and the replier were last present on one other broker (a route between them lives there
	 * even before that broker is noticed down), or a broker that may keep routes is down (`routeHolderDown`).
	 */
	private async routeMayBeElsewhere(
		request: RemoteSendRequest,
		askerSessionId: string,
		askerIdentity: string,
	): Promise<boolean> {
		const replyTo = request.message.replyTo;
		if (replyTo === undefined) return false;
		const route = { replySenderSessionId: request.from.info.id, replyTargetSessionId: askerSessionId, replyTo };
		if (await this.state.pendingAsks.isSettled(route)) return false;
		if (await this.askedOfAliasItCannotTake(request, askerSessionId, replyTo)) return false;
		const holderOf = async (targetIdentity: string) => {
			const read = await this.state.leases.read({ kind: "presence", targetIdentity });
			return read.status === "found" ? read.lease.holderId : undefined;
		};
		const [askerHolder, replierHolder] = await Promise.all([
			holderOf(askerIdentity),
			holderOf(deliveryTargetIdentity(request.from)),
		]);
		if (askerHolder !== undefined && askerHolder !== this.brokerId && askerHolder === replierHolder) return true;
		if (await this.routeHolderDown()) return true;
		// #4997: a peer may have finished publishing this route and cleared its lease flag between the initial miss
		// and the lease check above. Recheck every eligible reply identity (current ID and held alias) before any
		// permanent refusal; a live or in-flight match keeps the refusal retryable (`route_unavailable`) without authorizing.
		const recheck = await this.state.pendingAsks.matchesReply(route);
		if (recheck.status === "match" || recheck.status === "claimed") return true;
		const alias = this.replyAlias(request);
		if (alias !== undefined) {
			const aliased = await this.state.pendingAsks.matchesReply({ ...route, replySenderSessionId: alias.id });
			if (aliased.status === "match" || aliased.status === "claimed") return true;
		}
		return false;
	}

	/**
	 * #5607: whether the ask `replyTo` went to the id that its replier's session had before it moved back to its own, which
	 * only the registration presenting that move's lapsed hand-over takes back (`lapsedHandoffs`), and this registration
	 * cannot: it holds no such alias, has none pending, does not await its id with that hand-over, presented no hand-over
	 * as it registered, and is not a released subagent whose parked asks are moved to it (writes that may still be on
	 * their way). The ask's route
	 * is to that id, so no route a stopped broker may keep authorizes this registration's reply either.
	 */
	private async askedOfAliasItCannotTake(
		request: RemoteSendRequest,
		askerSessionId: string,
		replyTo: string,
	): Promise<boolean> {
		const session = this.host.sessions.get(request.from.info.id);
		if (session === undefined) return false;
		const identity = deliveryTargetIdentity(session);
		const lapsed = this.lapsedHandoffs.get(identity);
		const alias = lapsed?.alias;
		if (lapsed === undefined || alias === undefined || alias === session.info.id) return false;
		const entry = this.presence.get(session);
		if (
			entry?.alias?.intercomSessionId === alias ||
			entry?.pendingAlias?.alias === alias ||
			entry?.awaits?.recovery === lapsed.recovery ||
			entry?.presented !== undefined ||
			entry?.releasedChild === true ||
			entry?.handsOver === true ||
			this.reservedIds.has(identity)
		)
			return false;
		if (this.host.pendingQuestions.matchesReply(alias, askerSessionId, replyTo)) return true;
		const asked = await this.state.pendingAsks.matchesReply({
			replySenderSessionId: alias,
			replyTargetSessionId: askerSessionId,
			replyTo,
		});
		return recorded(asked);
	}

	private async refuseUnauthorizedReply(
		request: RemoteSendRequest,
		asker: { readonly sessionId: string; readonly identity: string },
	): Promise<void> {
		const progress = this.sendProgress.get(request.clientMessage);
		const clientRemainingMs =
			progress === undefined
				? PRESENCE_REGISTRATION_BOUND_MS
				: Math.max(0, progress.clientDeadlineAt - MIN_WAIT_CLIENT_MARGIN_MS - performance.now());
		const boundMs = Math.min(PRESENCE_REGISTRATION_BOUND_MS, clientRemainingMs);
		const elsewhere = this.routeMayBeElsewhere(request, asker.sessionId, asker.identity).catch((error: Error) => {
			this.report(error);
			return true;
		});
		let bound: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<"expired">((resolve) => {
			bound = setTimeout(() => resolve("expired"), boundMs);
			bound.unref?.();
		});
		try {
			const decided = await Promise.race([elsewhere, expired]);
			if (decided === false) {
				this.fail(request, UNAUTHORIZED_REPLY_REASON);
				return;
			}
		} finally {
			clearTimeout(bound);
		}
		this.refuseRouteUnavailable(request);
	}

	/** #4997: refuse a reply as retryable (`route_unavailable`): a route that would authorize it may be unreachable. */
	private refuseRouteUnavailable(request: RemoteSendRequest): void {
		this.host.write(request.socket, {
			type: "delivery_failed",
			messageId: request.message.id,
			attemptId: request.attemptId,
			reason: ROUTE_UNAVAILABLE_REASON,
			routeUnavailable: true,
		});
	}
	private readonly state: IntercomBrokerStateStore;
	private readonly bus: WakeUpBus;
	private readonly host: MultiNodeHost;
	private readonly nodeId: string;
	private readonly instanceKey: string;
	private readonly pid: number;
	private readonly isProcessAlive: (pid: number) => boolean;
	private readonly processStartedAt: (pid: number) => number | null | undefined | Promise<number | null | undefined>;
	private readonly lostBounds: LostRecipientBounds;
	private membership: Lease | undefined;
	/** The maintenance lease while this broker is the swarm's maintainer (`maintain`). */
	private maintenance: Lease | undefined;
	private lostSweep: Lease | undefined;
	private lostSweepRunning: Promise<void> | undefined;
	private subscription: WakeUpSubscription | undefined;
	private readonly presence = new Map<BrokerConnectedSession, PresenceEntry>();
	private readonly inflight = new Map<string, Inflight>();
	private readonly waiters = new Map<string, Waiter>();
	/** Sends whose delivering row (a held send or an outbox row) the broker has started to write: they may be delivered. */
	private readonly mayHaveSaved = new WeakSet<object>();
	/** Monotonic start, store-progress, and client-deadline state for each in-flight send routed through this router. */
	private readonly sendProgress = new WeakMap<SendClientMessage, SendProgress>();
	/** Associates each `SendOrderTicket` with its `SendProgress` so queued sends can track their blocker's progress. */
	private readonly ticketProgress = new WeakMap<SendOrderTicket, SendProgress>();
	/** Active and most-recent reply progress per sender reply lane (`serial("reply:...")`). */
	private readonly replyLanes = new Map<
		string,
		{ active?: SendOrderTicket; lastProgress?: SendProgress; queued: number }
	>();
	/** Sends currently waiting on an earlier send in `SendOrderGate` or `serial("reply:...")`, by `senderKey`. */
	private readonly queuedProgress = new Map<string, Set<SendProgress>>();
	/** Active progress-reporting timer disposers, cancelled in `close()`. */
	private readonly progressStops = new Set<() => void>();
	private readonly holds = new Map<string, TrackedHold>();
	/** Held sends a check of the holds hands on: routed again, they do not wait behind the holds that follow them. */
	private readonly handedOn = new WeakSet<SendClientMessage>();
	/**
	 * The routing tickets of held sends a check of the holds handed on, with when each send first arrived: routed again,
	 * a send waits only behind sends that arrived before it, and one held again keeps its first arrival.
	 */
	private readonly handedOnTickets = new WeakMap<SendOrderTicket, number>();
	/**
	 * Held sends a check of the holds is handing on, by message id, from that decision until their new routing ends: a
	 * later send from the same sender to the same target waits behind them as behind a held send (#4326).
	 */
	private readonly handOffs = new Map<string, HandOff>();
	private readonly mirrored = new Map<string, MirroredReservation>();
	/** Deferrals whose end could not be written yet, by reservation key: tried again at each outcome poll. */
	private readonly deferralsToEnd = new Map<string, RestoringReservationWakeEpoch>();
	/** Wakes the wake bounds deferred, by reservation key. */
	private readonly deferredWakes = new Map<string, DeferredWake>();
	/** Reservations with a backup-poll wake check queued or running: one each while the store stalls, not a backlog. */
	private readonly pendingWakeChecks = new Set<string>();
	/** #5352: reservations made here whose shared write has not landed, by reservation key. */
	private readonly unpublished = new Map<string, UnpublishedReservation>();
	private readonly pendingPublishRetries = new Set<string>();
	private readonly heldIdentities = new Set<string>();
	private readonly scanning = new Map<string, { rescan: boolean; done: Promise<void> }>();
	private readonly initialScans = new Map<string, { readonly promise: Promise<void>; readonly resolve: () => void }>();
	/** Refcount of unsettled outbox waiters per `(senderKey, targetIdentity)` pair, maintained by `setWaiter`/`dropWaiter`. */
	private readonly unsettledOutboxPairs = new Map<string, number>();
	/** #6637: local sends waiting for their sender's earlier outbox sends to their recipient (`waitForEarlierOutboxSends`). */
	private readonly outboxSendWatchers = new Set<() => void>();
	private readonly sendOrder = new SendOrderGate();
	private activeLocalCommit:
		| { readonly clientMessage: SendClientMessage; reentrant?: RemoteSendRequest }
		| undefined;
	private registrationSeq = 0;
	private checkingHolds: { again: boolean } | undefined;
	private readonly serials = new Map<string, Promise<void>>();
	private readonly settling = new Set<Promise<void>>();
	/** #4997: away routes whose shared write failed transiently, retried with bounded backoff until published. */
	private readonly unpublishedAwayRoutes = new Map<string, PendingQuestion>();
	/** #4997: local dormant asks the shared store refused as invalid, so periodic retries do not spin on them. */
	private readonly invalidAwayRoutes = new Set<string>();
	/** #4997: shared routes awaiting withdrawal (`release`) or settlement (`clear`) after local restoration or answer. */
	private readonly pendingRouteSettlements: Map<string, PendingRouteSettlement>;
	/** #4997: per-ask monotonic local ownership epoch fencing stale queued `"release"` withdrawals; pruned once settled. */
	private readonly routeEpochs = new Map<string, number>();
	private nextRouteEpoch = 0;
	/** #4997: exact shared `"order"` generations published by this broker, captured at publish time for fenced withdrawals. */
	private readonly publishedOrders = new Map<string, number>();
	private retryingAwayRoutes = false;
	private publishingAwayRoutes = 0;
	private leaseAdvertisesUnpublishedAwayRoutes = false;
	private awayRouteRetryTimer: ReturnType<typeof setTimeout> | undefined;
	private awayRouteRetryAttempt = 0;
	/** Every active pending return-path opening owned by this router (`inflight` and `settleDelivered`), by release handle. */
	private readonly activeOpenings = new Map<() => void, BrokerConnectedSession>();
	/**
	 * When rows whose settle failed were first handed over, by message id: the recipient may have read such a row, and
	 * answered, before it is handed over again, so the path it opens counts answers from its first hand-over on.
	 */
	private readonly firstHandedOverAt = new Map<string, number>();
	/** #5607: sessions registered before routing turned on, until `sessionRegistered` takes them up. */
	private readonly adopting = new WeakSet<BrokerConnectedSession>();
	/** #5607: when the renewals of owned ids still in flight were sent. */
	private readonly ownerRenewals: number[] = [];
	/** #5607: the local sessions holding an id as an alias, by that id. */
	private readonly aliases = new Map<string, BrokerConnectedSession>();
	/** #5607: ids taken back for sessions that awaited them, by the session's delivery identity. */
	private readonly reservedIds = new ReportingMap<string, ReservedId>();
	/**
	 * #5607: by delivery identity, hand-overs whose hold lapsed before the session registered again: the hand-over, the id
	 * it was for (given back), the id the session had meanwhile with the token it is still written with (no longer
	 * renewed, so another registration may take it once it goes stale), and when the hold lapsed.
	 */
	private readonly lapsedHandoffs = new ReportingMap<string, LapsedHandoff>();
	/** #5607: where the hand-overs this broker gave are kept beyond its run (`MultiNodeRouterOptions.handoffs`). */
	private readonly handoffStoreOf: () => SavedHandoffStore | undefined;
	/** #5607: the store this broker took the hand-overs of, once it had one (`takeSavedHandoffs`). */
	private handoffStore: SavedHandoffStore | undefined;
	/** #5607: by delivery identity, held ids a registration presenting their hand-over is taking, until its claim decides. */
	private readonly claimingHandoffs = new ReportingMap<string, ReservedId>();
	/** #5607: the identities whose kept hand-over is to be written at the end of this turn (`saveHandoffsSoon`). */
	private readonly unsavedHandoffs = new Set<string>();
	/**
	 * #5607: tokens of held ids that a registration coming back is taking, until it is registered here, by claim: two
	 * registrations of a session can take the same hold, and each stops taking it on its own.
	 */
	private readonly consumingClaims = new Map<string, string>();
	/** #5607: tokens of unanswered claims whose registration's binding write has not decided yet, by claim. */
	private readonly decidingClaims = new Map<string, string>();
	/**
	 * #5607: the unanswered claims whose binding write may still bind their id, by claim, each told whether its
	 * registration uses that id (`claimLanding`).
	 */
	private readonly unansweredClaims = new Map<string, PromiseWithResolvers<"kept" | "unused">>();
	/** #5607: when the shared store last answered one of this broker's statements. */
	private storeAnsweredAt = Number.NEGATIVE_INFINITY;
	/** #5607: what the instance key of every broker on this host starts with, when this host can be told apart. */
	private readonly hostKey: string | undefined;
	private readonly timers: ReturnType<typeof setInterval>[] = [];
	private checkingOutcomes: { again: boolean } | undefined;
	private closed = false;
	private lastError: string | undefined;

	private constructor(options: MultiNodeRouterOptions, hostIdentity: string | null | undefined) {
		this.state = options.state;
		this.bus = options.bus;
		this.host = options.host;
		this.brokerId = options.brokerId ?? randomUUID();
		this.nodeId = options.nodeId ?? hostname();
		this.home = options.home;
		this.host.pendingQuestions.onAnswered((question) => this.answeredHere(question));
		// Without a key of its own, no earlier broker can be this one.
		this.instanceKey =
			hostIdentity == null || options.instanceKey === undefined
				? `${this.nodeId}:${this.brokerId}`
				: `${this.nodeId}:${hostIdentity}:${options.instanceKey}`;
		this.hostKey = hostIdentity == null ? undefined : `${this.nodeId}:${hostIdentity}:`;
		this.pid = options.pid ?? process.pid;
		this.isProcessAlive = options.isProcessAlive ?? isProcessAlive;
		this.processStartedAt = options.processStartedAt ?? ((pid) => processStartedAt(pid));
		this.lostBounds = options.lostRecipientBounds ?? lostRecipientBounds();
		this.handoffStoreOf = options.handoffs ?? (() => undefined);
		this.pendingRouteSettlements = options.pendingRouteSettlements ?? new Map();
		for (const map of [this.reservedIds, this.lapsedHandoffs, this.claimingHandoffs])
			map.changed = (identity) => this.saveHandoffsSoon(identity);
	}

	/**
	 * #5607: the hand-overs an earlier broker of this directory gave and kept, taken over by this one once it has a store,
	 * as lapsed: a hold that was still running ended with that broker. One this broker gave meanwhile is the newer. A time
	 * ahead of this host's clock counts from now, and is kept so, so that it ages across restarts.
	 */
	private takeSavedHandoffs(): void {
		if (this.handoffStore !== undefined) return;
		const store = this.handoffStoreOf();
		if (store === undefined) return;
		let saved: readonly SavedHandoff[];
		try {
			saved = store.take(this.brokerId, LAPSED_HANDOFF_KEEP_MS);
		} catch (error) {
			this.report(error);
			return;
		}
		this.handoffStore = store;
		const now = Date.now();
		for (const handoff of saved) {
			const at = Math.min(handoff.at, now);
			if (now - at >= LAPSED_HANDOFF_KEEP_MS || handoff.alias === handoff.id) continue;
			if (this.keptHandoff(handoff.identity) !== undefined) continue;
			this.lapsedHandoffs.set(handoff.identity, {
				handoff: handoff.handoff,
				id: handoff.id,
				alias: handoff.alias,
				...(handoff.aliasToken === undefined ? {} : { aliasToken: handoff.aliasToken }),
				lapsedAt: { monotonic: performance.now() - (now - at), wall: at },
				recovery: handoff.recovery,
			});
		}
		// What this broker gave before it had a store, and the times it moved, are written now.
		for (const handoff of saved) this.unsavedHandoffs.add(handoff.identity);
		for (const identity of [...this.reservedIds.keys(), ...this.claimingHandoffs.keys(), ...this.lapsedHandoffs.keys()])
			this.unsavedHandoffs.add(identity);
		this.saveHandoffs();
	}

	/**
	 * #5607: the hand-over kept for `identity`: the one a registration presenting it is taking or the one held, which its
	 * session holds now, else the lapsed one.
	 */
	private keptHandoff(identity: string): SavedHandoff | undefined {
		const held = this.claimingHandoffs.get(identity) ?? this.reservedIds.get(identity);
		if (held !== undefined && held.alias !== held.id)
			return {
				identity,
				handoff: held.handoff,
				id: held.id,
				alias: held.alias,
				...(held.aliasToken === undefined ? {} : { aliasToken: held.aliasToken }),
				recovery: held.recovery,
				at: held.handedAt.wall,
			};
		const lapsed = this.lapsedHandoffs.get(identity);
		return lapsed === undefined
			? undefined
			: {
					identity,
					handoff: lapsed.handoff,
					id: lapsed.id,
					alias: lapsed.alias,
					...(lapsed.aliasToken === undefined ? {} : { aliasToken: lapsed.aliasToken }),
					recovery: lapsed.recovery,
					at: lapsed.lapsedAt.wall,
				};
	}

	/**
	 * #5607: write `identity`'s kept hand-over once what this turn changes is done: a hold that lapses is never written
	 * without it, and many changes in one turn are written together.
	 */
	private saveHandoffsSoon(identity: string): void {
		const due = this.unsavedHandoffs.size === 0;
		this.unsavedHandoffs.add(identity);
		if (due) queueMicrotask(() => this.saveHandoffs());
	}

	/** #5607: write the kept hand-overs of the identities changed since the last write (`saveHandoffsSoon`), at once. */
	private saveHandoffs(): void {
		if (this.unsavedHandoffs.size === 0) return;
		this.takeSavedHandoffs();
		const store = this.handoffStore;
		if (store === undefined || this.unsavedHandoffs.size === 0) return;
		const changes = [...this.unsavedHandoffs].map((identity) => [identity, this.keptHandoff(identity)] as const);
		this.unsavedHandoffs.clear();
		try {
			store.put(this.brokerId, changes);
		} catch (error) {
			// Written with the next change.
			for (const [identity] of changes) this.unsavedHandoffs.add(identity);
			this.report(error);
		}
	}

	/** Take the membership lease, subscribe to wake-ups and adopt the sessions already connected. */
	static async start(options: MultiNodeRouterOptions): Promise<MultiNodeRouter> {
		const router = new MultiNodeRouter(
			options,
			options.hostIdentity === undefined ? await brokerHostIdentity() : options.hostIdentity,
		);
		// #4997: publish locally kept movable dormant asks before retiring the previous instance's lease or acquiring
		// this broker's membership lease, so peer brokers keep returning retryable `route_unavailable` until every
		// kept route is readable in the shared store.
		await router.publishStartupAwayRoutes();
		await router.retirePreviousInstances();
		const acquired = await router.state.leases.acquire(
			router.membershipSubject(),
			router.brokerId,
			BROKER_LEASE_STALE_AFTER_MS,
		);
		if (acquired.status === "acquired") router.membership = acquired.lease;
		const subscribed = await router.bus.subscribe(router.brokerId, (event) => router.onWakeUp(event));
		if (subscribed.status === "subscribed") router.subscription = subscribed.subscription;
		router.every(BROKER_LEASE_RENEW_INTERVAL_MS, () => router.renew());
		router.every(OUTBOX_BACKUP_POLL_INTERVAL_MS, () => router.backupPoll());
		router.every(MAINTENANCE_INTERVAL_MS, () => router.maintain());
		// #4992: what a broker that stopped mid-departure left is finished now, and at every backup poll.
		// #5154: and the asks to recipients lost long enough.
		void router
			.sweepEndedAsks()
			.then(() => router.sweepLostRecipients())
			.catch((error: Error) => router.report(error));
		router.every(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS, () => router.outcomePoll());
		// #5607: renewed apart from the leases, so neither waits for the other's statements, and each renewal on its own:
		// one the store never answers does not hold up the next.
		const ownerRenewals = setInterval(() => {
			if (router.closed) return;
			router.retryAdoptions();
			router.claimAwaitedIds();
			if (router.mayWrite(router.ownerRenewals))
				void router.tracked(router.ownerRenewals, () => router.renewOwners()).catch((error: Error) => router.report(error));
		}, BROKER_LEASE_RENEW_INTERVAL_MS);
		ownerRenewals.unref?.();
		router.timers.push(ownerRenewals);
		for (const session of options.host.sessions.values()) {
			router.adopting.add(session);
			void router.sessionRegistered(session);
		}
		return router;
	}

	// ---------------------------------------------------------------------------------------------------------
	// Session lifecycle

	/**
	 * Whether a registration with `returnAddress` may take the Intercom id `asked`, binding the id to it when free.
	 * In multi-node mode an id carries authority (shared ask routes and known sessions name sessions by id), so only the
	 * session that registered it gets it back, and (#5607) only while no other live registration of that session owns
	 * it: an owned id is tried again while within the claim's bound, then refused. `unanswered` when the shared store
	 * does not answer in time: the session registers under a fresh id, and its registration's binding write tries once
	 * more to keep this one (#5607).
	 */
	async claimSessionId(
		asked: string,
		returnAddress: string,
		identity?: string,
		handoff?: string,
		progress?: SessionIdClaimProgress,
	): Promise<SessionIdClaim> {
		if (this.closed) return { status: "refused" };
		// #5607: written with the binding, so a later write can tell whether the binding is still this claim's.
		const claim = randomUUID();
		// #5607: a hand-over an earlier broker of this directory gave is found among those it kept.
		if (handoff !== undefined) this.takeSavedHandoffs();
		// #5607: an id held here for this session since it awaited it is taken with the token that holds it, by the
		// registration that presents the hand-over the session was given, of the same delivery identity, only.
		const reserved =
			identity === undefined || handoff === undefined ? undefined : this.takeReservedId(asked, identity, handoff);
		// #5607: one presented after its hold lapsed takes the id as any registration does, and with it the alias the
		// hand-over kept, as its own. One that cannot take the id leaves the session awaiting it, as one presented in time
		// does, and the move back carries that alias.
		const lapsed =
			reserved !== undefined || identity === undefined || handoff === undefined
				? undefined
				: this.lapsedHandoffFor(asked, identity, handoff);
		const sessionId = reserved?.id ?? asked;
		const handedAlias: { readonly alias?: string; readonly aliasToken?: string; readonly recovery?: string } =
			reserved !== undefined
				? reserved.alias === sessionId
					? {}
					: {
							alias: reserved.alias,
							...(reserved.aliasToken === undefined ? {} : { aliasToken: reserved.aliasToken }),
							recovery: reserved.recovery,
						}
				: lapsed === undefined
					? {}
					: {
							alias: lapsed.alias,
							...(lapsed.aliasToken === undefined ? {} : { aliasToken: lapsed.aliasToken }),
							recovery: lapsed.recovery,
						};
		const owner = this.newOwner(reserved?.token);
		if (reserved !== undefined) {
			this.consumingClaims.set(claim, reserved.token);
			// Saved as held until the claim decides: a broker that stops meanwhile leaves it for the next one.
			if (identity !== undefined) this.claimingHandoffs.set(identity, reserved);
		}
		// Past `deadline` (ms after the claim started) the claim decides nothing more. A claim that found the id owned by a
		// broker of this host that has exited moves it on with each step that gives that broker's ids up and binds the id
		// again, within SESSION_ID_CLAIM_PROGRESS_CAP_MS in all (`progress.extendedMs` says by how much). Waiting for a live
		// owner never moves it, and takes it back to the claim's own bound. Time is read on both clocks (`elapsedSince`),
		// and the cap has a timer of its own, so the claim keeps to it whichever clock its timers follow.
		let expired = false;
		const started = clockMark();
		const elapsed = () => elapsedSince(started);
		const retryDeadline = SESSION_ID_CLAIM_BOUND_MS;
		let deadline = retryDeadline;
		let extended = false;
		let bound: ReturnType<typeof setTimeout> | undefined;
		let cap: ReturnType<typeof setTimeout> | undefined;
		let giveUp: (() => void) | undefined;
		// When the claim gave up, ms after it started, by the timer that ended it: the clocks a timer follows may not be
		// the ones `elapsed` reads.
		let gaveUpAt: number | undefined;
		const arm = (ms: number) => {
			clearTimeout(bound);
			const at = deadline;
			bound = setTimeout(() => {
				gaveUpAt ??= at;
				giveUp?.();
			}, ms);
			bound.unref?.();
		};
		const progressed = () => {
			const now = elapsed();
			// A broker that stalled past the claim's bound before its timer could fire moves it on no more.
			if (expired || now >= deadline) return;
			deadline = Math.min(SESSION_ID_CLAIM_PROGRESS_CAP_MS, Math.max(deadline, now + SESSION_ID_CLAIM_BOUND_MS));
			extended = true;
			// Armed again even when the clocks read no time passed: the timers may follow other clocks than they do.
			arm(Math.max(0, deadline - now));
		};
		const attempts = (async (): Promise<SessionIdClaim> => {
			let retired = false;
			for (let attempt = 0; ; attempt++) {
				const confirmed = clockMark();
				const result = await this.state.knownSessions.bind(
					sessionId,
					returnAddress,
					KNOWN_SESSION_RETENTION_MS,
					claim,
					owner,
				);
				if (result.status === "bound")
					return {
						status: "granted",
						grant: { token: owner.token, confirmed, sessionId, ...handedAlias },
					};
				if (result.status !== "held") return { status: "refused" };
				// An owner whose broker on this host is known to have exited is no live registration: at once, not after the
				// stale age.
				if (!retired && !expired && (await this.retireIfExitedHere(result.ownerBroker, progressed))) {
					retired = true;
					// A broker that stalled through the check does not try again past the claim's bound.
					if (expired || elapsed() >= deadline) return { status: "held" };
					progressed();
					continue;
				}
				// A live owner (or one that took the id once the exited broker's ids were given up) is waited for within the
				// claim's own bound only.
				const wait = SESSION_ID_OWNER_RETRY_MS[Math.min(attempt, SESSION_ID_OWNER_RETRY_MS.length - 1)]!;
				const now = elapsed();
				if (expired || now + wait >= retryDeadline) return { status: "held" };
				if (deadline > retryDeadline) {
					deadline = retryDeadline;
					arm(Math.max(0, retryDeadline - now));
				}
				await new Promise<void>((resolve) => setTimeout(resolve, wait).unref());
				// A broker that stalled through the wait does not try again past the claim's bound.
				if (expired || elapsed() >= retryDeadline) return { status: "held" };
			}
		})();
		try {
			const claimed = await Promise.race<SessionIdClaim>([
				attempts,
				new Promise<SessionIdClaim>((resolve) => {
					giveUp = () => {
						expired = true;
						resolve({
							status: "unanswered",
							unanswered: { sessionId, claim, token: owner.token, ...handedAlias },
						});
					};
					arm(SESSION_ID_CLAIM_BOUND_MS);
					cap = setTimeout(() => {
						gaveUpAt ??= SESSION_ID_CLAIM_PROGRESS_CAP_MS;
						giveUp?.();
					}, SESSION_ID_CLAIM_PROGRESS_CAP_MS);
					cap.unref?.();
				}),
			]);
			// An attempt in flight decides nothing more: the registration's binding write does (`reclaimOrBind`).
			if (claimed.status === "unanswered") {
				expired = true;
				attempts.catch(() => {});
				// #5607: an id the attempt binds after this is given back once the registration does not use it (`claimLanding`).
				this.claimLanding({ intercomSessionId: sessionId, token: owner.token }, claim, attempts);
				// #5607: held for the session until that write decides: kept, it is the registration's; not kept, the session
				// awaits it with the hand-over's recovery, and is handed it again (`claimAwaitedIds`).
				if (reserved !== undefined) this.holdAgain(identity, reserved);
			}
			// #5607: a hand-over that did not take the id leaves it held for the session, which awaits it still and is
			// handed it again: the registration gets a fresh id meanwhile.
			if (reserved !== undefined && (claimed.status === "held" || claimed.status === "refused")) {
				this.holdAgain(identity, reserved);
				return { status: "held", recovery: reserved.recovery };
			}
			if (lapsed !== undefined && (claimed.status === "held" || claimed.status === "refused"))
				return { status: "held", recovery: lapsed.recovery };
			return claimed;
		} catch (error) {
			this.report(error);
			if (reserved !== undefined) {
				this.holdAgain(identity, reserved);
				return { status: "held", recovery: reserved.recovery };
			}
			return lapsed === undefined ? { status: "refused" } : { status: "held", recovery: lapsed.recovery };
		} finally {
			clearTimeout(bound);
			clearTimeout(cap);
			if (progress !== undefined) {
				progress.elapsedMs = Math.max(0, performance.now() - started.monotonic);
				// What the claim took past its own bound because it gave an exited broker's ids up, and only that: a claim answered
				// within its bound, or late for any other reason (a stalled broker), takes nothing off `extendedMs`.
				if (extended)
					progress.extendedMs = Math.max(0, (gaveUpAt ?? Math.min(deadline, elapsed())) - retryDeadline);
			}
			// A held token stays in use until the registration that took it is registered here, which its broker does as
			// it reads this answer.
			if (reserved !== undefined) setImmediate(() => this.consumingClaims.delete(claim));
			if (identity !== undefined && this.claimingHandoffs.get(identity) === reserved)
				this.claimingHandoffs.delete(identity);
		}
	}

	/**
	 * #5607: whether the broker `brokerId`, which owns an id, ran on this host (same node, boot and process namespace) and
	 * no process has its pid any more: its ids are then given up at once, as its own restart would. A broker elsewhere,
	 * or one whose pid names a process (itself, or a later one the host gave the pid to), keeps them until they go stale.
	 * `exitedFound` runs once the broker is known to have exited, before its ids are given up.
	 */
	private async retireIfExitedHere(brokerId: string | undefined, exitedFound?: () => void): Promise<boolean> {
		const owners = this.state.knownSessions.owners;
		if (brokerId === undefined || brokerId === this.brokerId || this.hostKey === undefined || owners === undefined)
			return false;
		const membership = await this.state.leases.read({ kind: "broker", brokerId });
		if (membership.status !== "found") return false;
		const { instanceKey, pid } = membership.lease.subject as Partial<BrokerMembershipSubject>;
		if (instanceKey === undefined || !instanceKey.startsWith(this.hostKey) || pid === undefined) return false;
		if (this.isProcessAlive(pid)) return false;
		exitedFound?.();
		await owners.retireBroker(brokerId);
		return true;
	}

	/** #5607: a registration's owner token, unique to it, on this broker. */
	private newOwner(token: string = randomUUID()): KnownSessionOwner {
		return { token, brokerId: this.brokerId, staleAfterMs: BROKER_LEASE_STALE_AFTER_MS };
	}

	/**
	 * #5607: give an owned id back; a store without owners has nothing to give back. A failure is reported: the id is free
	 * again once its owner is no longer renewed.
	 */
	async releaseOwner(ownership: KnownSessionOwnership, claim?: string): Promise<void> {
		// #5607: given back by the registration of the unanswered `claim` that took it (`claimLanding`).
		if (claim !== undefined) this.claimDecided(claim, "unused");
		await this.state.knownSessions.owners?.release(ownership).catch((error: Error) => this.report(error));
	}

	/**
	 * #5607: the binding write of a claim that gave up before it answered may still bind the id with the claim's token, in
	 * the database, after the registration decided it does not use that id: a pooled database may run it after the
	 * registration's own writes. Once both the write has bound the id and the registration has decided so
	 * (`claimDecided`), whichever comes first, the id is given back, unless something here still holds it with that token:
	 * a hand-over's claim writes with its hold's token, which another registration of the session may be taking the id
	 * with, and that hold gives the id back as it ends (`lapse`).
	 */
	private claimLanding(ownership: KnownSessionOwnership, claim: string, attempts: Promise<SessionIdClaim>): void {
		const use = Promise.withResolvers<"kept" | "unused">();
		this.unansweredClaims.set(claim, use);
		void attempts
			.then(
				async (landed) => {
					if (landed.status !== "granted" || (await use.promise) !== "unused") return;
					const { token } = ownership;
					if (this.tokenClaimedOrDeciding(token) || this.holdsPair(ownership)) return;
					await this.state.knownSessions.owners?.release(ownership).catch((error: Error) => this.report(error));
				},
				() => {},
			)
			.finally(() => {
				if (this.unansweredClaims.get(claim) === use) this.unansweredClaims.delete(claim);
			});
	}

	/** #5607: the registration of the unanswered `claim` uses its id, or does not (`claimLanding`). */
	private claimDecided(claim: string, use: "kept" | "unused"): void {
		const pending = this.unansweredClaims.get(claim);
		if (pending === undefined) return;
		this.unansweredClaims.delete(claim);
		pending.resolve(use);
	}

	/**
	 * #5607: the binding write of a registration and what it decides for the session: false when it takes nothing more
	 * (its id is another session's across nodes, or another live registration of it owns it).
	 */
	private async bindRegistration(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		owner: KnownSessionOwner,
		reclaim: SessionIdReclaimRequest | undefined,
		grant: SessionIdGrant | undefined,
	): Promise<boolean> {
		// An id bound to another session's return address is not this session's across nodes (see `claimSessionId`).
		const confirmed = clockMark();
		let binding: KnownSessionBindResult;
		if (reclaim !== undefined) this.decidingClaims.set(reclaim.claim, reclaim.token);
		try {
			binding =
				reclaim === undefined
					? await this.state.knownSessions.bind(
							session.info.id,
							session.registrationReturnAddress ?? "",
							KNOWN_SESSION_RETENTION_MS,
							undefined,
							owner,
						)
					: await this.reclaimOrBind(session, reclaim, owner);
		} catch (error) {
			// #5607: the id this session was given (and answered under) is not confirmed its own: it takes it at the
			// next check, as a session registered while routing was opening does.
			if (this.state.knownSessions.owners !== undefined && this.presence.get(session) === entry) {
				entry.adoption = adoption(owner.token);
				if (grant?.alias !== undefined)
					entry.pendingAlias = {
						alias: grant.alias,
						...(grant.aliasToken === undefined ? {} : { aliasToken: grant.aliasToken }),
						...(grant.recovery === undefined ? {} : { recovery: grant.recovery }),
					};
				// A lapsed hand-over whose id its binding write did not keep leaves it awaiting that id all the same.
				if (reclaim?.recovery !== undefined && session.info.id !== reclaim.sessionId)
					entry.awaits = { id: reclaim.sessionId, token: randomUUID(), recovery: reclaim.recovery };
			}
			throw error;
		} finally {
			if (reclaim !== undefined) this.decidingClaims.delete(reclaim.claim);
		}
		if (binding.status === "refused") {
			entry.unbound = true;
			this.lostSessionId(session, entry);
			return false;
		}
		// #5607: another live registration of the same session owns the id (it took it once this registration's
		// went unrenewed): that registration keeps it, and this one reconnects for a fresh id.
		if (binding.status === "held") {
			this.lostSessionId(session, entry);
			return false;
		}
		if (binding.status === "bound" && this.state.knownSessions.owners !== undefined) {
			entry.owner = {
				intercomSessionId: session.info.id,
				token: owner.token,
				confirmed: laterMark(entry.owner?.confirmed, confirmed),
			};
			// #5607: the id it had while it awaited this one stays an alias of it, owned the same way.
			const alias = grant?.alias ?? reclaim?.alias;
			const aliasToken = grant?.alias === undefined ? reclaim?.aliasToken : grant.aliasToken;
			if (alias !== undefined && (reclaim === undefined || session.info.id === reclaim.sessionId)) {
				const recovery = grant?.alias === undefined ? reclaim?.recovery : grant.recovery;
				entry.pendingAlias = {
					alias,
					...(aliasToken === undefined ? {} : { aliasToken }),
					...(recovery === undefined ? {} : { recovery }),
				};
				await this.takePendingAlias(session, entry);
			}
		}
		// #5607: a hand-over whose id its binding write did not keep gives its alias back too, unless a lapsed
		// hand-over still keeps it: the session then awaits the id with it, as one whose claim was held does.
		if (reclaim !== undefined && session.info.id !== reclaim.sessionId) {
			if (reclaim.recovery !== undefined && this.state.knownSessions.owners !== undefined)
				entry.awaits = { id: reclaim.sessionId, token: randomUUID(), recovery: reclaim.recovery };
			else if (reclaim.alias !== undefined && reclaim.aliasToken !== undefined)
				await this.releaseOwner({ intercomSessionId: reclaim.alias, token: reclaim.aliasToken });
		}
		return true;
	}

	/**
	 * #5607: the binding write of a registration whose claim of its preferred id went unanswered, in the slot today's
	 * fresh-id binding takes. One write keeps the preferred id when the binding is still the one that claim wrote, no
	 * other broker presents a session of its return address, in any group, and no other live registration owns it;
	 * otherwise it binds the fresh id. The session is then registered here under the id the write chose, or under the
	 * fresh id when the claimed one can no longer be given (its registration was answered meanwhile, or a session here
	 * holds it), which is then bound as today.
	 */
	private async reclaimOrBind(
		session: BrokerConnectedSession,
		reclaim: SessionIdReclaimRequest,
		owner: KnownSessionOwner,
	): Promise<KnownSessionBindResult> {
		const { knownSessions } = this.state;
		const returnAddress = session.registrationReturnAddress ?? "";
		const freshId = session.info.id;
		// #5607: the claim's id is not this registration's: its token is no longer deciding it (`claimLanding`).
		const unused = () => {
			this.decidingClaims.delete(reclaim.claim);
			this.claimDecided(reclaim.claim, "unused");
		};
		const bindFresh = async () => {
			reclaim.settle(false);
			unused();
			// A grant its claim's own write made, which this registration does not use, is given back. A hand-over's hold
			// that loses its id this way lapses at the next renewal, keeping its alias (`renewOwners`).
			await this.releaseOwner({ intercomSessionId: reclaim.sessionId, token: owner.token });
			return knownSessions.bind(freshId, returnAddress, KNOWN_SESSION_RETENTION_MS, undefined, owner);
		};
		if (knownSessions.reclaim === undefined || !reclaim.unsettled()) return bindFresh();
		let reclaimed: SessionIdReclaimResult;
		try {
			reclaimed = await knownSessions.reclaim({
				intercomSessionId: reclaim.sessionId,
				returnAddress,
				claim: reclaim.claim,
				retentionMs: KNOWN_SESSION_RETENTION_MS,
				brokerId: this.brokerId,
				presenceStaleAfterMs: BROKER_LEASE_STALE_AFTER_MS,
				freshId,
				owner,
			});
		} catch (error) {
			reclaim.settle(false);
			unused();
			throw error;
		}
		if (reclaimed.status === "fresh") {
			reclaim.settle(false);
			unused();
			return reclaimed.binding;
		}
		if (reclaimed.status === "kept" && reclaim.settle(true)) {
			this.claimDecided(reclaim.claim, "kept");
			return { status: "bound" };
		}
		return bindFresh();
	}

	/**
	 * #5607: whether routing for `session` as the owner of its id must wait for the shared store: undefined when it need
	 * not (its id was confirmed within `SESSION_ID_OWNER_SAFE_MS`, or the store keeps no owners), so a broker that renews
	 * on time waits for nothing. Otherwise the verdict of the one conditional renewal of its id alone, in flight until the
	 * store answers it (or the first binding write of a session registered while routing was opening). On `lost` the
	 * session has been disconnected here.
	 */
	private ownerCheck(session: BrokerConnectedSession): OwnerCheck | undefined {
		const entry = this.presence.get(session);
		if (entry === undefined) return undefined;
		if (entry.fenced === true) return OwnerCheck.settled("lost");
		if (entry.adoption !== undefined) return this.adoptionCheck(session, entry);
		const owned = entry.owner;
		return owned === undefined ? undefined : this.recheck(owned, () => this.checkOwner(session, entry, owned));
	}

	/**
	 * #5607: as `ownerCheck`, for the id `session` holds as an alias: a lost alias is revoked alone, and the session keeps
	 * its own id. Undefined when it holds none, or confirmed it within `SESSION_ID_OWNER_SAFE_MS`.
	 */
	private aliasCheck(session: BrokerConnectedSession): OwnerCheck | undefined {
		const entry = this.presence.get(session);
		const alias = entry?.alias;
		if (entry === undefined || alias === undefined) return undefined;
		if (entry.fenced === true) return OwnerCheck.settled("lost");
		return this.recheck(alias, () => this.checkAlias(session, entry, alias));
	}

	/**
	 * #5607: the check routing for `owned` waits for: undefined while it was confirmed within `SESSION_ID_OWNER_SAFE_MS`,
	 * otherwise the one `check` in flight (a new one once the last went unanswered for a renewal interval), or `unknown`
	 * while two the store has not answered are in flight.
	 */
	private recheck(owned: OwnedSessionId, check: () => Promise<OwnerVerdict>): OwnerCheck | undefined {
		if (elapsedSince(owned.confirmed) < SESSION_ID_OWNER_SAFE_MS) return undefined;
		// A check still unanswered after a renewal interval is followed by a new one, should the store answer anything else
		// meanwhile; either may act on a lost id.
		const inFlight = (owned.inFlight ??= []);
		const followed =
			owned.checking !== undefined &&
			elapsedSince(owned.checkingSince ?? owned.confirmed) >= BROKER_LEASE_RENEW_INTERVAL_MS &&
			this.mayWrite(inFlight);
		if ((owned.checking === undefined && inFlight.length < 2) || followed) {
			owned.checkingSince = clockMark();
			const written = this.tracked(inFlight, check);
			const checking = new OwnerCheck(written);
			owned.checking = checking;
			void written.finally(() => {
				if (owned.checking === checking) delete owned.checking;
			});
		}
		// Two checks in flight that the store has not answered: nothing is known until it does.
		return owned.checking ?? OwnerCheck.settled("unknown");
	}

	/** #5607: renew the alias `session` holds, conditionally on its token; `lost` once the store says it is not its own. */
	private async checkAlias(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		alias: OwnedSessionId,
	): Promise<OwnerVerdict> {
		const owners = this.state.knownSessions.owners;
		if (owners === undefined) return "unknown";
		const confirmed = clockMark();
		let renewed: KnownSessionOwnership[];
		try {
			renewed = await owners.renew([{ intercomSessionId: alias.intercomSessionId, token: alias.token }]);
			this.storeAnswered();
		} catch (error) {
			this.report(error);
			return "unknown";
		}
		if (this.presence.get(session) !== entry || entry.alias !== alias) return "unknown";
		const key = ownershipKey(alias);
		const still = renewed.some((ownership) => ownershipKey(ownership) === key);
		this.settleAlias(session, entry, alias, still, confirmed);
		return still ? "own" : "lost";
	}

	/**
	 * #5607: renew the id `session` owns, conditionally on its own token: never a write that would take the id again. A
	 * check that does not answer keeps running; whenever it answers, a lost id is acted on then.
	 */
	private async checkOwner(session: BrokerConnectedSession, entry: PresenceEntry, owned: OwnedSessionId): Promise<OwnerVerdict> {
		const owners = this.state.knownSessions.owners;
		if (owners === undefined) return "unknown";
		const confirmed = clockMark();
		let renewed: KnownSessionOwnership[];
		try {
			renewed = await owners.renew([{ intercomSessionId: owned.intercomSessionId, token: owned.token }]);
			this.storeAnswered();
		} catch (error) {
			this.report(error);
			return "unknown";
		}
		const key = ownershipKey(owned);
		return this.settleOwned(session, entry, owned, renewed.some((ownership) => ownershipKey(ownership) === key), confirmed);
	}

	/**
	 * #5607: the store answered a renewal of `owned` sent at `confirmed`: still this registration's, or another's (or
	 * none's) now, which is final: this registration never takes an id again. An answer for a registration that left, or
	 * whose owned id changed meanwhile, decides nothing.
	 */
	private settleOwned(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		owned: OwnedSessionId,
		still: boolean,
		confirmed: ClockMark,
	): OwnerVerdict {
		if (entry.fenced === true) return "lost";
		if (this.presence.get(session) !== entry || entry.owner !== owned) return "unknown";
		if (still) {
			owned.confirmed = laterMark(owned.confirmed, confirmed);
			return "own";
		}
		this.lostSessionId(session, entry);
		return "lost";
	}

	/**
	 * #5607: a session registered while routing was opening takes its id, in one conditional write that names its own
	 * token: it owns the id from then on, or the id is another registration's (or bound to another session), and it is
	 * disconnected to reconnect for a fresh id. A write that fails leaves the adoption to the next check.
	 */
	private adoptionCheck(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		again = false,
	): OwnerCheck {
		const adoption = entry.adoption;
		if (adoption === undefined) return OwnerCheck.settled(entry.fenced === true ? "lost" : "own");
		// `again` (at a renewal): a write still unanswered is followed by a new one, should the store answer anything else
		// meanwhile; the earlier one's answer, should it come, decides nothing.
		const inFlight = (adoption.inFlight ??= []);
		if (
			(adoption.checking === undefined && inFlight.length < 2) ||
			(again && adoption.checking !== undefined && this.mayWrite(inFlight))
		) {
			const attempt = (adoption.attempts ?? 0) + 1;
			adoption.attempts = attempt;
			const written = this.tracked(inFlight, () => this.adopt(session, entry, adoption, attempt));
			const checking = new OwnerCheck(written);
			adoption.checking = checking;
			void written.finally(() => {
				if (adoption.checking === checking) delete adoption.checking;
			});
		}
		// Two writes in flight that the store has not answered: nothing is known until it does.
		return adoption.checking ?? OwnerCheck.settled("unknown");
	}

	private async adopt(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		adoption: NonNullable<PresenceEntry["adoption"]>,
		attempt: number,
		retryIfRetired = true,
	): Promise<OwnerVerdict> {
		const confirmed = clockMark();
		let binding: KnownSessionBindResult;
		try {
			binding = await this.state.knownSessions.bind(
				session.info.id,
				session.registrationReturnAddress ?? "",
				KNOWN_SESSION_RETENTION_MS,
				undefined,
				this.newOwner(adoption.token),
			);
			this.storeAnswered();
		} catch (error) {
			this.report(error);
			return "unknown";
		}
		// The session left, or was disconnected, while the write was on its way: an id the write took is given back.
		if (entry.fenced === true || this.presence.get(session) !== entry) {
			if (binding.status === "bound")
				await this.releaseOwner({ intercomSessionId: session.info.id, token: adoption.token });
			return entry.fenced === true ? "lost" : "unknown";
		}
		if (entry.adoption !== adoption) return "unknown";
		// Superseded by a later write: that one's answer is the verdict.
		if (adoption.attempts !== attempt) return adoption.checking?.answered() ?? "unknown";
		if (binding.status === "bound") {
			delete entry.adoption;
			entry.owner = { intercomSessionId: session.info.id, token: adoption.token, confirmed };
			adoption.decided.resolve("own");
			// #5607: the alias its grant carried is taken now.
			void this.takePendingAlias(session, entry);
			return "own";
		}
		if (
			binding.status === "held" &&
			retryIfRetired &&
			(await this.retireIfExitedHere(binding.ownerBroker)) &&
			this.presence.get(session) === entry &&
			entry.adoption === adoption &&
			adoption.attempts === attempt
		)
			return this.adopt(session, entry, adoption, attempt, false);
		if (binding.status === "held" || binding.status === "refused") {
			this.lostSessionId(session, entry);
			adoption.decided.resolve("lost");
			return "lost";
		}
		return "unknown";
	}

	/** #5607: every owned id renewed in one write per batch; one the store no longer names for its registration is lost. */
	private async renewOwners(): Promise<void> {
		const owners = this.state.knownSessions.owners;
		if (owners === undefined) return;
		this.releaseExpiredReservations();
		const reserved = [...this.reservedIds.entries()];
		const held = [...this.presence].flatMap(([session, entry]) =>
			entry.fenced === true
				? []
				: [
						...(entry.owner === undefined ? [] : [{ session, entry, owned: entry.owner, alias: false }]),
						...(entry.alias === undefined ? [] : [{ session, entry, owned: entry.alias, alias: true }]),
					],
		);
		if (held.length === 0 && reserved.length === 0) return;
		const confirmed = clockMark();
		const renewed = await owners.renew([
			...held.map(({ owned }) => ({ intercomSessionId: owned.intercomSessionId, token: owned.token })),
			...reserved.flatMap(([, { id, token, alias, aliasToken }]) => [
				{ intercomSessionId: id, token },
				...(aliasToken === undefined ? [] : [{ intercomSessionId: alias, token: aliasToken }]),
			]),
		]);
		this.storeAnswered();
		const still = new Set(renewed.map(ownershipKey));
		for (const [identity, held] of reserved) {
			if (this.reservedIds.get(identity) !== held) continue;
			if (still.has(ownershipKey({ intercomSessionId: held.id, token: held.token })))
				held.confirmed = laterMark(held.confirmed, confirmed);
			else {
				// The id is no longer held with its token (an unanswered claim's write gave it back, or it went stale and
				// another registration took it): the hold ends as a lapsed one, keeping the alias for its hand-over.
				this.reservedIds.delete(identity);
				this.lapse(identity, held);
			}
		}
		for (const { session, entry, owned, alias } of held) {
			if (alias) this.settleAlias(session, entry, owned, still.has(ownershipKey(owned)), confirmed);
			else this.settleOwned(session, entry, owned, still.has(ownershipKey(owned)), confirmed);
		}
	}

	/**
	 * #5607: a session registered while routing was opening whose id is still to be taken tries again at each renewal,
	 * with a new write even when an earlier one never answered (should the store answer anything else meanwhile).
	 */
	private retryAdoptions(): void {
		if (this.state.knownSessions.owners === undefined) return;
		for (const [session, entry] of this.presence) {
			if (entry.fenced === true) continue;
			if (entry.adoption !== undefined) void this.adoptionCheck(session, entry, true);
			// #5607: an alias whose write failed is tried again, once its own id is taken.
			else if (entry.pendingAlias !== undefined && entry.owner !== undefined) void this.takePendingAlias(session, entry);
		}
	}

	/**
	 * #5607: `entry`'s pending alias (one its grant, or its binding write, gave it) taken, in one conditional write; kept
	 * pending, to try again at the next renewal, while that write fails.
	 */
	private async takePendingAlias(session: BrokerConnectedSession, entry: PresenceEntry): Promise<void> {
		const pending = entry.pendingAlias;
		if (pending === undefined || pending.taking === true) return;
		pending.taking = true;
		try {
			await this.takeAlias(session, entry, pending.alias, this.newOwner(pending.aliasToken ?? entry.owner?.token));
			if (entry.pendingAlias === pending) delete entry.pendingAlias;
			this.consumeLapsed(session, pending.recovery);
		} catch (error) {
			this.report(error);
		} finally {
			pending.taking = false;
		}
	}

	/** #5607: the shared store answered a statement of this broker's. */
	private storeAnswered(): void {
		this.storeAnsweredAt = performance.now();
	}

	/**
	 * #5607: whether another owner write may be sent for a purpose whose writes `inFlight` were sent at: always when none
	 * is in flight; otherwise at most two in flight, and the second only once the store answered something after the
	 * first was sent. A store that answers nothing never piles up writes, and one that lost a write while it answers
	 * others still gets a new one.
	 */
	private mayWrite(inFlight: readonly number[]): boolean {
		if (inFlight.length === 0) return true;
		return inFlight.length < 2 && this.storeAnsweredAt > Math.min(...inFlight);
	}

	/** #5607: `write`, counted in `inFlight` until it settles. */
	private tracked<T>(inFlight: number[], write: () => Promise<T>): Promise<T> {
		const sentAt = performance.now();
		inFlight.push(sentAt);
		return write().finally(() => {
			const at = inFlight.indexOf(sentAt);
			if (at !== -1) inFlight.splice(at, 1);
		});
	}

	/**
	 * #5607: each session that awaits the id it asked for tries once per renewal to take it, in one conditional write:
	 * only once no other registration owns it, or its owner went stale. The id is then held here for that session, which
	 * is disconnected to register again under it; the id it has now stays an alias of it.
	 */
	private claimAwaitedIds(): void {
		if (this.state.knownSessions.owners === undefined) return;
		for (const [session, entry] of this.presence) {
			const { awaits } = entry;
			if (awaits === undefined || entry.fenced === true) continue;
			// What is queued for the id it awaits is queued for its identity, but woken on the broker still holding the id.
			const identity = deliveryTargetIdentity(session);
			this.scanIdentity(identity);
			// Already held for it, by a hand-over its last registration presented but could not use: it is handed over once
			// more, with a new hold of its own. Another registration of the same identity awaiting the id is not.
			const held = this.reservedIds.get(identity);
			if (
				held !== undefined &&
				held.id === awaits.id &&
				held.handedAgain !== true &&
				awaits.recovery === held.recovery
			) {
				delete entry.awaits;
				held.handedAgain = true;
				held.handedAt = clockMark();
				// Kept before the session is told: a broker that stops after it still has it.
				this.saveHandoffsSoon(identity);
				this.saveHandoffs();
				this.host.fence(session, "reclaimed", { sessionId: held.id, handoff: held.handoff });
				continue;
			}
			const inFlight = (awaits.inFlight ??= []);
			if (!this.mayWrite(inFlight)) continue;
			void this.tracked(inFlight, () => this.reclaimAwaited(session, entry, awaits)).catch((error: Error) =>
				this.report(error),
			);
		}
	}

	private async reclaimAwaited(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		awaits: NonNullable<PresenceEntry["awaits"]>,
	): Promise<void> {
		// One token for every attempt of this registration at this id: a grant whose answer was lost is its own next time.
		const owner = this.newOwner(awaits.token);
		const confirmed = clockMark();
		const returnAddress = session.registrationReturnAddress ?? "";
		const binding = await this.state.knownSessions.bind(
			awaits.id,
			returnAddress,
			KNOWN_SESSION_RETENTION_MS,
			undefined,
			owner,
		);
		this.storeAnswered();
		const current =
			this.presence.get(session) === entry &&
			entry.fenced !== true &&
			entry.awaits === awaits &&
			this.host.sessions.get(session.info.id) === session;
		if (binding.status === "bound") {
			// A session that left, or no longer awaits the id, while the write was on its way gives the id back, unless an
			// earlier attempt of the same registration already holds it for that session.
			if (!current) {
				if (!this.tokenInUse(owner.token)) await this.releaseOwner({ intercomSessionId: awaits.id, token: owner.token });
				return;
			}
			delete entry.awaits;
			const identity = deliveryTargetIdentity(session);
			const earlier = this.reservedIds.get(identity);
			// An alias a lapsed hand-over kept for this id, which this registration presented, is the one carried over: the
			// asks it got went there. The id the session had since then is given back once it moved.
			const lapsed = this.lapsedHandoffs.get(identity);
			const kept =
				lapsed !== undefined && lapsed.id === awaits.id && awaits.recovery === lapsed.recovery ? lapsed : undefined;
			if (kept !== undefined) this.lapsedHandoffs.delete(identity);
			// Otherwise its own id stays owned through the move, for the registration that comes back to keep as an alias.
			entry.handsOver = true;
			const handoff = randomUUID();
			const alias =
				kept === undefined
					? { alias: session.info.id, ...(entry.owner === undefined ? {} : { aliasToken: entry.owner.token }) }
					: { alias: kept.alias, ...(kept.aliasToken === undefined ? {} : { aliasToken: kept.aliasToken }) };
			this.reservedIds.set(identity, {
				id: awaits.id,
				token: owner.token,
				handoff,
				...alias,
				confirmed,
				handedAt: clockMark(),
				recovery: randomUUID(),
			});
			// Kept before the session is told: a broker that stops after it still has it.
			this.saveHandoffs();
			this.host.fence(session, "reclaimed", { sessionId: awaits.id, handoff });
			if (kept !== undefined && entry.owner !== undefined && !this.tokenInUse(entry.owner.token))
				await this.releaseOwner({ intercomSessionId: session.info.id, token: entry.owner.token });
			if (earlier !== undefined) await this.releaseOwner({ intercomSessionId: earlier.id, token: earlier.token });
			return;
		}
		// Bound to another session: it is not this one's to await.
		if (binding.status === "refused" && current) {
			delete entry.awaits;
			this.serial(deliveryTargetIdentity(session), () => this.recordKnown(session, entry));
		}
	}

	/**
	 * #5607: the id held here for the session of delivery identity `identity` that registers again asking for it with the
	 * hand-over it was given: taken once, and only before the hold ends.
	 */
	private takeReservedId(sessionId: string, identity: string, handoff: string): ReservedId | undefined {
		const reserved = this.reservedIds.get(identity);
		if (reserved === undefined || reserved.handoff !== handoff || sessionId !== reserved.id) return undefined;
		this.reservedIds.delete(identity);
		// A hand-over presented too late takes no held id: the ids are given back, for any registration to claim as usual.
		if (elapsedSince(reserved.handedAt) >= RESERVED_ID_HOLD_MS) {
			this.lapse(identity, reserved);
			return undefined;
		}
		return reserved;
	}

	/**
	 * #5607: `reserved`'s hold lapsed: its id is given back (unless a registration here took its token meanwhile), and its
	 * hand-over is kept with the alias's token, no longer renewed: presented later, it takes the alias back with that
	 * token unless another registration took the alias once it went stale (`claimSessionId` gives it to the registration
	 * that presents the hand-over, and the move back of a session that awaits the id with its `recovery` carries it).
	 */
	private lapse(identity: string, reserved: ReservedId): void {
		// The id only: the token may own the fresh id of a registration that did not keep this one.
		const held = { intercomSessionId: reserved.id, token: reserved.token };
		if (!this.tokenClaimedOrDeciding(held.token) && !this.holdsPair(held))
			void this.releaseOwner(held);
		const earlier = this.lapsedHandoffs.get(identity);
		if (reserved.alias === reserved.id) {
			if (reserved.aliasToken !== undefined && !this.tokenInUse(reserved.aliasToken))
				void this.releaseOwner({ intercomSessionId: reserved.alias, token: reserved.aliasToken });
		} else
			this.lapsedHandoffs.set(identity, {
				handoff: reserved.handoff,
				id: reserved.id,
				alias: reserved.alias,
				...(reserved.aliasToken === undefined ? {} : { aliasToken: reserved.aliasToken }),
				lapsedAt: clockMark(),
				recovery: reserved.recovery,
			});
		if (earlier !== undefined) this.giveBackLapsed(earlier);
	}

	/** #5607: a lapsed hand-over nobody presented: the alias's token, written but no longer renewed, is given back. */
	private giveBackLapsed(lapsed: { readonly alias: string; readonly aliasToken?: string }): void {
		if (lapsed.aliasToken !== undefined && !this.tokenInUse(lapsed.aliasToken))
			void this.releaseOwner({ intercomSessionId: lapsed.alias, token: lapsed.aliasToken });
	}

	/** #5607: the hand-over of identity `identity` whose hold lapsed, when `handoff` is it and was for `sessionId`. */
	private lapsedHandoffFor(sessionId: string, identity: string, handoff: string): LapsedHandoff | undefined {
		const lapsed = this.lapsedHandoffs.get(identity);
		return lapsed !== undefined && lapsed.handoff === handoff && lapsed.id === sessionId ? lapsed : undefined;
	}

	/**
	 * #5607: the lapsed hand-over of `session`'s identity that `recovery` was given for, taken: its alias went to the
	 * registration that presented it (or to another registration that took it once it went unrenewed).
	 */
	private consumeLapsed(session: BrokerConnectedSession, recovery: string | undefined): void {
		const identity = deliveryTargetIdentity(session);
		if (recovery === undefined) return;
		if (this.lapsedHandoffs.get(identity)?.recovery === recovery) this.lapsedHandoffs.delete(identity);
		// A hold kept through an unanswered claim that its registration's binding write then kept is that registration's.
		if (this.reservedIds.get(identity)?.recovery === recovery) this.reservedIds.delete(identity);
	}

	/** #5607: `reserved` is held for the session of `identity` again, unless another hold took its place meanwhile. */
	private holdAgain(identity: string | undefined, reserved: ReservedId): void {
		if (identity !== undefined && !this.reservedIds.has(identity)) this.reservedIds.set(identity, reserved);
	}

	/**
	 * #5607: ids held for sessions that did not register again in time are given back. They stop being held at once; their
	 * release runs on its own, so a release the store is slow to answer holds up no renewal.
	 */
	private releaseExpiredReservations(): void {
		for (const [identity, reserved] of [...this.reservedIds]) {
			if (elapsedSince(reserved.handedAt) < RESERVED_ID_HOLD_MS) continue;
			this.reservedIds.delete(identity);
			this.lapse(identity, reserved);
		}
		for (const [identity, lapsed] of [...this.lapsedHandoffs]) {
			if (elapsedSince(lapsed.lapsedAt) < LAPSED_HANDOFF_KEEP_MS) continue;
			this.lapsedHandoffs.delete(identity);
			this.giveBackLapsed(lapsed);
		}
	}

	/** #5607: whether a claim here is taking a hold with `token`, or a registration's binding write deciding with it. */
	private tokenClaimedOrDeciding(token: string): boolean {
		for (const claimed of this.consumingClaims.values()) if (claimed === token) return true;
		for (const deciding of this.decidingClaims.values()) if (deciding === token) return true;
		return false;
	}

	/**
	 * #5607: whether an owner token still serves a registration here: one held for a session that awaited its id, one a
	 * registration that comes back is taking, or one a live registration owns its id or an alias with. A late answer of an
	 * earlier write never gives such a token's id back.
	 */
	private tokenInUse(token: string): boolean {
		if (this.tokenClaimedOrDeciding(token)) return true;
		for (const reserved of this.reservedIds.values())
			if (reserved.token === token || reserved.aliasToken === token) return true;
		for (const lapsed of this.lapsedHandoffs.values()) if (lapsed.aliasToken === token) return true;
		for (const entry of this.presence.values())
			if (
				entry.owner?.token === token ||
				entry.alias?.token === token ||
				entry.awaits?.token === token ||
				entry.pendingAlias?.aliasToken === token
			)
				return true;
		return false;
	}

	/**
	 * #5607: whether something here holds `intercomSessionId` with `token`: a hold or a claim taking one, a lapsed
	 * hand-over's alias, or a registration that owns it, holds it as an alias, is taking it as one or awaits it. Unlike
	 * `tokenInUse`, the token holding another id does not count.
	 */
	private holdsPair({ intercomSessionId, token }: KnownSessionOwnership): boolean {
		const same = (id: string | undefined, held: string | undefined) => id === intercomSessionId && held === token;
		for (const reserved of [...this.reservedIds.values(), ...this.claimingHandoffs.values()])
			if (same(reserved.id, reserved.token) || same(reserved.alias, reserved.aliasToken)) return true;
		for (const lapsed of this.lapsedHandoffs.values()) if (same(lapsed.alias, lapsed.aliasToken)) return true;
		for (const entry of this.presence.values())
			if (
				same(entry.owner?.intercomSessionId, entry.owner?.token) ||
				same(entry.alias?.intercomSessionId, entry.alias?.token) ||
				same(entry.awaits?.id, entry.awaits?.token) ||
				same(entry.pendingAlias?.alias, entry.pendingAlias?.aliasToken ?? entry.owner?.token)
			)
				return true;
		return false;
	}

	/** #5607: `session` takes `alias` too, in one conditional write; an alias it cannot take is left alone. */
	private async takeAlias(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		alias: string,
		owner: KnownSessionOwner,
	): Promise<void> {
		const confirmed = clockMark();
		const binding = await this.state.knownSessions.bind(
			alias,
			session.registrationReturnAddress ?? "",
			KNOWN_SESSION_RETENTION_MS,
			undefined,
			owner,
		);
		this.storeAnswered();
		if (binding.status !== "bound") return;
		if (this.presence.get(session) !== entry || entry.fenced === true) {
			await this.releaseOwner({ intercomSessionId: alias, token: owner.token });
			return;
		}
		entry.alias = { intercomSessionId: alias, token: owner.token, confirmed };
		this.aliases.set(alias, session);
	}

	/** #5607: a renewal of an alias answered: kept, or another registration's now, when the alias alone ends. */
	private settleAlias(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		alias: OwnedSessionId,
		still: boolean,
		confirmed: ClockMark,
	): void {
		if (this.presence.get(session) !== entry || entry.alias !== alias) return;
		if (still) {
			alias.confirmed = laterMark(alias.confirmed, confirmed);
			return;
		}
		this.dropAlias(entry);
		this.publishPresence(session, entry);
		this.serial(deliveryTargetIdentity(session), () => this.recordKnown(session, entry));
	}

	private dropAlias(entry: PresenceEntry): void {
		const alias = entry.alias;
		if (alias === undefined) return;
		delete entry.alias;
		const holder = this.aliases.get(alias.intercomSessionId);
		if (holder !== undefined && this.presence.get(holder) === entry) this.aliases.delete(alias.intercomSessionId);
	}

	/** #5607: other brokers see a changed alias at once, not only at the next renewal of the presence lease. */
	private publishPresence(session: BrokerConnectedSession, entry: PresenceEntry): void {
		this.serial(deliveryTargetIdentity(session), async () => {
			if (this.presence.get(session) !== entry || entry.lease === undefined) return;
			const renewed = await this.state.leases.renew(entry.lease, this.presenceSubject(session));
			if (renewed.status !== "renewed") entry.lease = undefined;
		});
	}

	/**
	 * #5607: whether `known` is the record of a session here that answers to `target`, asked for exactly, as an id it
	 * awaits or one it holds as a confirmed alias.
	 */
	private awaitedHere(known: KnownSessionState, target: string): boolean {
		if (known.aliasSessionId !== target) return false;
		for (const [session, entry] of this.presence) {
			if (deliveryTargetIdentity(session) !== known.targetIdentity) continue;
			if (entry.awaits?.id === target || this.aliasTarget(target) === session) return true;
		}
		return false;
	}

	/**
	 * #5607: whether the session of the record `known` still answers to its other id `alias`: no registration owns that
	 * id with a live renewal, or the one that does is the registration whose live presence publishes it.
	 */
	private async aliasStillAnswers(known: KnownSessionState, alias: string): Promise<boolean> {
		const owner = await this.state.knownSessions.owners?.ownerOf(alias);
		if (owner === undefined || owner.ageMs > BROKER_LEASE_STALE_AFTER_MS) return true;
		const presence = await this.state.leases.read({ kind: "presence", targetIdentity: known.targetIdentity });
		return (
			presence.status === "found" &&
			presence.lease.ageMs <= BROKER_LEASE_STALE_AFTER_MS &&
			publishesOwnedAlias(presence.lease, alias, owner)
		);
	}

	/**
	 * #5607: the live presence of another broker's session that holds `target` as an alias, while its registration owns
	 * the id by the shared store's word (the same owner token, renewed within the stale age): an alias it lost meanwhile,
	 * to a registration on any broker, its own included, is not routed to, however long its presence still names it.
	 */
	private async aliasHolder(live: readonly LeaseState[], target: string): Promise<LeaseState | undefined> {
		const holder = live.find(
			(lease) => (lease.subject as RecipientPresenceSubject).aliases?.some((alias) => alias.id === target) === true,
		);
		if (holder === undefined) return undefined;
		const owner = await this.state.knownSessions.owners?.ownerOf(target);
		return owner !== undefined && owner.ageMs <= BROKER_LEASE_STALE_AFTER_MS && publishesOwnedAlias(holder, target, owner)
			? holder
			: undefined;
	}

	/**
	 * #5607: the session here that holds `sessionId` as an alias, confirmed its own within `SESSION_ID_OWNER_SAFE_MS`:
	 * what answers for the alias without a check, as a known-session record or a reply from it does. Undefined otherwise.
	 */
	aliasTarget(sessionId: string): BrokerConnectedSession | undefined {
		const session = this.localAliasTarget(sessionId);
		const alias = session === undefined ? undefined : this.presence.get(session)?.alias;
		return alias !== undefined && elapsedSince(alias.confirmed) < SESSION_ID_OWNER_SAFE_MS ? session : undefined;
	}

	/**
	 * #5607: the session here that holds `sessionId` as an alias, confirmed recently or not, for a plain send from a
	 * session on this broker: as a send to its own id, that send waits for one check of the alias within the local
	 * bound (`sendOwnerChecks`), is delivered here while the shared store does not answer it, and takes the shared
	 * route once the store says the alias is no longer this session's.
	 */
	localAliasTarget(sessionId: string): BrokerConnectedSession | undefined {
		const session = this.aliases.get(sessionId);
		if (session === undefined) return undefined;
		const entry = this.presence.get(session);
		if (entry?.alias?.intercomSessionId !== sessionId || entry.fenced === true) return undefined;
		return this.host.sessions.get(session.info.id) === session ? session : undefined;
	}

	/** #5607: another registration owns `session`'s id: it is disconnected here, once, to reconnect for a fresh id. */
	private lostSessionId(session: BrokerConnectedSession, entry: PresenceEntry): void {
		if (this.presence.get(session) !== entry || entry.fenced === true) return;
		entry.fenced = true;
		entry.adoption?.decided.resolve("lost");
		// An alias it holds stops routing to it now; its departure gives it back.
		const alias = entry.alias;
		if (alias !== undefined && this.aliases.get(alias.intercomSessionId) === session)
			this.aliases.delete(alias.intercomSessionId);
		this.host.fence(session);
	}

	/**
	 * #5607: the checks a send waits for: its sender's and its local recipient's ids, and the alias it was sent to when it
	 * reached its local recipient through one, where any needs one. Undefined on the healthy path.
	 */
	private sendOwnerChecks(request: RemoteSendRequest): SendOwnerChecks | undefined {
		const sender = this.ownerCheck(request.from);
		const local = request.localTarget;
		const target = local === undefined ? undefined : this.ownerCheck(local);
		const alias =
			local !== undefined && request.target !== local.info.id && this.localAliasTarget(request.target) === local
				? this.aliasCheck(local)
				: undefined;
		if (sender === undefined && target === undefined && alias === undefined) return undefined;
		return {
			...(sender === undefined ? {} : { sender }),
			...(target === undefined ? {} : { target }),
			...(alias === undefined ? {} : { alias }),
		};
	}

	/** #5607: what a send's checks found within `boundMs`; one not answered by then is `unknown`. */
	private async sendVerdicts(checks: SendOwnerChecks, boundMs: number): Promise<SendOwnerVerdicts> {
		const own: OwnerVerdict = "own";
		const unknown: OwnerVerdict = "unknown";
		const [sender, target, alias] = await Promise.all([
			checks.sender?.within(boundMs, unknown) ?? own,
			checks.target?.within(boundMs, unknown) ?? own,
			checks.alias?.within(boundMs, unknown) ?? own,
		]);
		return { sender, target, alias };
	}

	private holdsSessionId(sessionId: string, returnAddress: string | undefined): Promise<boolean> {
		return holdsSessionId(this.state.knownSessions, sessionId, returnAddress);
	}

	/**
	 * A session registered here: record it as known and take its presence lease, retrying briefly while the broker
	 * it left still holds it. Resolves once other brokers can resolve it, or after `boundMs` while the database does not
	 * answer; what waits for it is delivered after. `boundMs` is `PRESENCE_REGISTRATION_BOUND_MS`, less what the session's id
	 * claim gave itself past its own bound (`presenceBoundAfterClaim`).
	 */
	sessionRegistered(
		session: BrokerConnectedSession,
		consumed?: ConsumedReservation,
		reclaim?: SessionIdReclaimRequest,
		grant?: SessionIdGrant,
		awaits?: string,
		recovery?: string,
		boundMs: number = PRESENCE_REGISTRATION_BOUND_MS,
	): Promise<void> {
		if (this.closed || this.presence.has(session)) return Promise.resolve();
		const entry: PresenceEntry = { registeredSeq: ++this.registrationSeq };
		const presented = grant?.recovery ?? reclaim?.recovery ?? recovery;
		if (presented !== undefined) entry.presented = presented;
		// The registration of a released subagent its owner authorized has the asks parked for it moved to it (`rebindParked`).
		if (consumed?.childName !== undefined && consumed.authorizedBy !== undefined) entry.releasedChild = true;
		// An unanswered claim's registration awaits the id only once its binding write did not keep it (below).
		if (
			awaits !== undefined &&
			reclaim === undefined &&
			awaits !== session.info.id &&
			this.state.knownSessions.owners !== undefined
		)
			entry.awaits = { id: awaits, token: randomUUID(), ...(recovery === undefined ? {} : { recovery }) };
		// #5607: the token its claim took the id with, or one of its own for an id given here. A granted id is its own as
		// of its claim's write.
		const owner = this.newOwner(grant?.token ?? reclaim?.token);
		if (grant !== undefined && this.state.knownSessions.owners !== undefined)
			entry.owner = { intercomSessionId: session.info.id, token: owner.token, confirmed: grant.confirmed };
		// #5607: a session registered while routing was still opening got its id with nothing shared to check it against:
		// it has yet to take the id, and nothing is routed for it as the id's owner until it has.
		if (this.adopting.delete(session) && this.state.knownSessions.owners !== undefined)
			entry.adoption = adoption(owner.token);
		this.presence.set(session, entry);
		const identity = deliveryTargetIdentity(session);
		// #5607: an unanswered claim's binding write decides the session's id as the registration begins, not behind the
		// departure of the session's earlier connection here, which may outlast the presence wait: what it decides from
		// (its claim's own write, the presence of the session on other brokers, the id's owner) is none of that departure's
		// to change. What the registration records of the session, and its presence, still follow the departure (below).
		const decided =
			reclaim === undefined || entry.adoption !== undefined
				? undefined
				: this.bindRegistration(session, entry, owner, reclaim, grant);
		decided?.catch(() => {});
		// #4488: read as the registration begins, so a reservation a release of the child makes from here on is newer.
		const insertedBy = consumed?.childName === undefined ? undefined : this.state.reservations.insertionMark();
		insertedBy?.catch(() => {});
		let resolveInitialScan: () => void = () => {};
		const initialScanPromise = new Promise<void>((res) => {
			resolveInitialScan = res;
		});
		const initialScanEntry = { promise: initialScanPromise, resolve: resolveInitialScan };
		this.initialScans.get(identity)?.resolve();
		this.initialScans.set(identity, initialScanEntry);
		const startedMono = performance.now();
		return new Promise<void>((resolve) => {
			let resolved = false;
			const finish = (): void => {
				if (resolved) return;
				resolved = true;
				clearTimeout(bound);
				resolve();
			};
			// If `boundMs` already elapsed monotonically during an earlier step (e.g., synchronous SQLite I/O or an
			// event-loop stall), resolve and yield once before starting the next store write so `registered` flushes to
			// the client before background persistence continues. Zero overhead while still within `boundMs`.
			const yieldIfOverdue = async (): Promise<void> => {
				if (resolved || performance.now() - startedMono < boundMs) return;
				finish();
				await new Promise<void>((resume) => setImmediate(resume));
			};
			const bound = setTimeout(finish, boundMs);
			bound.unref?.();
			this.serial(identity, async () => {
				let shouldScan = false;
				try {
					// #5607: a session registered while routing was opening takes its id now, or reconnects for a fresh one. A
					// write that fails leaves it to take the id at the next check (`renewOwners`).
					if (decided === undefined && entry.adoption !== undefined) {
						// Decided by whichever write answers first with the id taken or lost; the first write failing leaves it to
						// the next renewal.
						const pending = entry.adoption;
						const first = this.adoptionCheck(session, entry).answered();
						if ((await Promise.race([pending.decided.promise, first])) !== "own") return;
					} else {
						if (!(await (decided ?? this.bindRegistration(session, entry, owner, reclaim, grant)))) return;
						// A registration whose id was decided early, and that lost it while it waited here, takes nothing more.
						if (decided !== undefined && entry.fenced === true) return;
					}
					await yieldIfOverdue();
					await this.recordKnown(session, entry);
					await yieldIfOverdue();
					for (let attempt = 0; ; attempt++) {
						await this.acquirePresence(session, entry);
						if (entry.lease !== undefined || attempt >= PRESENCE_HANDOVER_ATTEMPTS || this.presence.get(session) !== entry)
							break;
						await yieldIfOverdue();
						await new Promise<void>((wait) => setTimeout(wait, PRESENCE_HANDOVER_RETRY_MS * 2 ** attempt).unref());
					}
					if (consumed !== undefined) {
						// #5138: recorded before the store is asked, so a step a store error interrupts is retried at renewal.
						const { childName, authorizedBy } = consumed;
						const registration =
							childName !== undefined && authorizedBy !== undefined ? { childName, authorizedBy } : undefined;
						if (entry.lease === undefined) entry.rebind = registration;
						entry.unfinished = {
							consume: consumed,
							mark: insertedBy,
							rebind: registration,
							attempts: 0,
						};
						await yieldIfOverdue();
						await this.finishRegistration(session, entry);
					}
					shouldScan = true;
				} finally {
					finish();
					const finishInitial = () => {
						if (this.initialScans.get(identity) === initialScanEntry) this.initialScans.delete(identity);
						resolveInitialScan();
					};
					if (shouldScan && !this.closed) {
						void this.scanIdentity(identity).finally(finishInitial);
					} else {
						finishInitial();
					}
				}
			});
		});
	}

	/**
	 * #5138: run the session's store steps not yet done. Each runs once more after a failure, at each renewal, until
	 * it succeeds or `REGISTRATION_STEP_ATTEMPTS` attempts failed; a failure is reported.
	 */
	private async finishRegistration(session: BrokerConnectedSession, entry: PresenceEntry): Promise<void> {
		const unfinished = entry.unfinished;
		if (unfinished === undefined) return;
		unfinished.attempts++;
		const failures: unknown[] = [];
		const { consume } = unfinished;
		if (consume !== undefined) {
			try {
				await this.consumeReservation(
					await this.registeredConsumption(session, entry, unfinished, consume),
					session.info.id,
				);
				delete unfinished.consume;
			} catch (error) {
				failures.push(error);
			}
		}
		const { rebind } = unfinished;
		if (rebind !== undefined) {
			try {
				await this.rebindParked(session, rebind);
				delete unfinished.rebind;
			} catch (error) {
				failures.push(error);
			}
		}
		if (unfinished.failTerminal === true) {
			try {
				await this.failTerminalAsks(session);
				delete unfinished.failTerminal;
			} catch (error) {
				failures.push(error);
			}
		}
		const done =
			unfinished.consume === undefined && unfinished.rebind === undefined && unfinished.failTerminal === undefined;
		// Steps run one at a time per session (`serial`), so `entry.unfinished` is still this record.
		if (done || unfinished.attempts >= REGISTRATION_STEP_ATTEMPTS) delete entry.unfinished;
		if (failures.length > 0) throw failures[0];
	}

	/**
	 * What a registration's consume ends. #4488: the child may have been released since the registration began, while
	 * its presence was being taken over. A reservation its owner made for that release must stay, or the released child
	 * is unreachable: by the child's name, only reservations older than the registration end, none once the session
	 * left, and none when the mark could not be read (#5138); the capability's own one always ends.
	 */
	private async registeredConsumption(
		session: BrokerConnectedSession,
		entry: PresenceEntry,
		unfinished: UnfinishedRegistration,
		consumed: ConsumedReservation,
	): Promise<ConsumedReservation> {
		const ownOnly: ConsumedReservation = {
			groups: consumed.groups,
			...(consumed.capability === undefined ? {} : { capability: consumed.capability }),
		};
		if (this.presence.get(session) !== entry) return ownOnly;
		// A retried consume ends the same reservations: the mark is read once, as the registration began.
		const { mark } = unfinished;
		if (mark === undefined) return consumed;
		try {
			const insertedBy = await mark;
			unfinished.consume = { ...consumed, insertedBy };
		} catch (error) {
			this.report(error);
			unfinished.consume = ownOnly;
		}
		delete unfinished.mark;
		return unfinished.consume;
	}

	/** Presence or memberships changed: the shared subject follows them. */
	sessionUpdated(session: BrokerConnectedSession): void {
		const entry = this.presence.get(session);
		if (this.closed || entry === undefined) return;
		this.serial(deliveryTargetIdentity(session), async () => {
			if (entry.unbound === true) return;
			if (session.info.replyCapability === "terminal" && entry.terminal !== true) {
				entry.terminal = true;
				// #5138: recorded before the store is asked, so a store error is retried at renewal, not lost.
				entry.unfinished = { ...entry.unfinished, failTerminal: true, attempts: 0 };
			}
			await this.recordKnown(session, entry);
			if (entry.unfinished?.failTerminal === true) await this.finishRegistration(session, entry);
			if (entry.lease === undefined) return;
			const renewed = await this.state.leases.renew(entry.lease, this.presenceSubject(session));
			if (renewed.status !== "renewed") entry.lease = undefined;
		});
	}

	/**
	 * The session can no longer answer: the asks other nodes delivered to it get the terminal error a local asker gets
	 * (`failTerminalQuestions`), as a reply correlated to each ask. A remote asker's error travels the outbox, so its
	 * route stays open until that reply is delivered and then closes like any answered ask.
	 */
	private async failTerminalAsks(target: BrokerConnectedSession): Promise<void> {
		const listed = await this.state.pendingAsks.listForTarget(target.info.id);
		if (listed.status !== "listed") return;
		const reason = terminalChildAskRefusal(target.info.name, target.terminalAt);
		await this.failAsksTo(target.info, listed.asks, reason, "terminal", "reply");
	}

	/**
	 * #4842: the session ended without replying: the asks other nodes delivered to it fail as a local asker's do
	 * (`Session "<name>" ended before replying`), each asker told once through the outbox, held for an away asker.
	 */
	private async failEndedAsks(target: BrokerConnectedSession, asks: readonly PendingAsk[]): Promise<void> {
		const reason = `Session "${target.info.name ?? target.info.id}" ended before replying`;
		await this.failAsksTo(target.info, asks, reason, "ended", "failure");
	}

	/**
	 * #4992: the owner of released subagents left, or dropped one (`reservationKey`): the asks parked for them end, as
	 * its local parked questions do (`failParkedQuestions`), and each asker is told once on any node that the subagent
	 * ended before replying, through the outbox, held for an away asker.
	 */
	private async failParkedAsks(ownerSessionId: string, reservationKey?: string): Promise<void> {
		const ended = await this.state.pendingAsks.endParked(ownerSessionId, reservationKey);
		if (ended.status === "listed") await this.failAsksOfEnded(ended.asks);
	}

	/**
	 * #4992: asks whose target ended, marked so in the shared state, each failed for its asker as sent by that target, as
	 * Intercom last knew it. The departure that marked them fails them; `sweepEndedAsks` fails those a broker that stopped
	 * meanwhile left.
	 */
	private async failAsksOfEnded(endedAsks: readonly PendingAsk[]): Promise<void> {
		const byTarget = new Map<string, PendingAsk[]>();
		for (const ask of endedAsks) byTarget.set(ask.targetSessionId, [...(byTarget.get(ask.targetSessionId) ?? []), ask]);
		for (const [targetSessionId, asks] of byTarget) {
			const known = await this.state.knownSessions.lookup(targetSessionId, KNOWN_SESSION_RETENTION_MS);
			const subagent =
				known.status === "found"
					? known.sessions.find((session) => session.intercomSessionId === targetSessionId)
					: undefined;
			const from: SessionInfo = {
				id: targetSessionId,
				...(subagent?.name === undefined ? {} : { name: subagent.name }),
				...(subagent === undefined ? {} : { group: subagent.group, groups: [...subagent.groups] }),
				cwd: "",
				model: "",
				pid: 0,
				startedAt: 0,
				lastActivity: Date.now(),
			};
			const reason = `Session "${from.name ?? targetSessionId}" ended before replying`;
			await this.failAsksTo(from, asks, reason, "ended", "failure");
		}
	}

	/**
	 * #4992: fail the asks that ended more than a stale claim's age ago, which the broker that marked them left,
	 * after reconciling any claimed routes whose outbox row already reached a terminal state.
	 */
	private async sweepEndedAsks(): Promise<void> {
		await this.state.pendingAsks.settleTerminalClaims?.();
		const ended = await this.state.pendingAsks.listEnded(OUTBOX_CLAIM_STALE_AFTER_MS);
		if (ended.status === "listed") await this.failAsksOfEnded(ended.asks);
	}

	/**
	 * #5154: a recipient whose broker stopped before it recorded the recipient leaving looks like a session that may come
	 * back. One that has not, within its bound (`LOST_RECIPIENT_UNAVAILABLE_AFTER_MS` once its broker restarted, or
	 * `LOST_RECIPIENT_STALE_LEASE_AFTER_MS` past its presence lease going stale) and whose owner holds no reservation
	 * for its return, has its unparked asks failed as "unavailable": marked ended, so of brokers that find it lost at
	 * once only the one that marked an ask tells its asker, through the outbox as an ended recipient's failure.
	 */
	private sweepLostRecipients(): Promise<void> {
		return (this.lostSweepRunning ??= this.sweepLostRecipientsOnce().finally(() => {
			this.lostSweepRunning = undefined;
		}));
	}

	private async sweepLostRecipientsOnce(): Promise<void> {
		if (this.closed) return;
		const { afterRestartMs, afterStaleLeaseMs } = this.lostBounds;
		const { leases, pendingAsks } = this.state;
		let sweeper: Lease | undefined;
		if (pendingAsks.coordinatesLostSweep === true) {
			if (this.lostSweep === undefined) {
				const current = await leases.read(LOST_SWEEP_MAINTENANCE);
				if (
					current.status === "found" &&
					current.lease.holderId !== this.brokerId &&
					current.lease.ageMs <= LOST_SWEEP_STALE_AFTER_MS
				) return;
			}
			const acquired = await leases.acquire(LOST_SWEEP_MAINTENANCE, this.brokerId, LOST_SWEEP_STALE_AFTER_MS);
			this.lostSweep = sweeper = acquired.status === "acquired" ? acquired.lease : undefined;
			if (sweeper === undefined) return;
			if (this.closed) {
				await leases.release(sweeper);
				return;
			}
		}
		const lostAfterMs = BROKER_LEASE_STALE_AFTER_MS + afterStaleLeaseMs;
		// #6560: read only the leases stale past the bound. While every broker renews its sessions', this is none.
		const aged =
			leases.listAged === undefined
				? (await leases.listLive("presence", Number.MAX_SAFE_INTEGER)).filter((lease) => lease.ageMs >= lostAfterMs)
				: await leases.listAged("presence", lostAfterMs);
		const lost = new Map<string, { from: SessionInfo; targetIdentity: string; boundMs: number }>();
		for (const lease of aged) {
			const subject = lease.subject as RecipientPresenceSubject;
			lost.set(subject.session.id, {
				from: subject.session,
				targetIdentity: subject.targetIdentity,
				boundMs: afterStaleLeaseMs,
			});
		}
		for (const known of await this.state.knownSessions.listLost(afterRestartMs)) {
			const from: SessionInfo = {
				id: known.intercomSessionId,
				...(known.name === undefined ? {} : { name: known.name }),
				group: known.group,
				groups: [...known.groups],
				cwd: "",
				model: "",
				pid: 0,
				startedAt: 0,
				lastActivity: Date.now(),
			};
			lost.set(known.intercomSessionId, { from, targetIdentity: known.targetIdentity, boundMs: afterRestartMs });
		}
		if (lost.size === 0) return;
		// A session lost under one identity may be present under another: the live leases, read only when one is lost.
		const live = new Set<string>();
		for (const lease of await leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS)) {
			const subject = lease.subject as RecipientPresenceSubject;
			live.add(subject.session.id);
			live.add(subject.targetIdentity);
		}
		for (const [sessionId, { from, targetIdentity, boundMs }] of lost) {
			if (this.closed) return;
			if (live.has(sessionId) || live.has(targetIdentity) || this.host.sessions.has(sessionId)) continue;
			if (await this.reservedForReturn(sessionId, targetIdentity, from) || this.host.sessions.has(sessionId)) continue;
			const ended = await pendingAsks.endLost(
				sessionId,
				sweeper === undefined ? undefined : { targetIdentity, sweeper },
			);
			if (ended.status !== "listed") continue;
			const reason = lostRecipientReason(from.name ?? sessionId, boundMs);
			await this.failAsksTo(from, ended.asks, reason, "ended", "failure", true);
		}
	}

	/** #5154: whether an owner holds a reservation for this session's return, as for a released subagent. */
	private async reservedForReturn(sessionId: string, targetIdentity: string, from: SessionInfo): Promise<boolean> {
		const sender = { sessionId, groups: [...sessionGroups(from)] };
		for (const id of [sessionId, returnAddressOf(targetIdentity)]) {
			if (id === undefined) continue;
			const lookup = await this.state.reservations.lookup(normalizeTarget(id), sender, BROKER_LEASE_STALE_AFTER_MS);
			if (lookup.status === "reserved") return true;
		}
		return false;
	}

	/**
	 * #4852: the session ended: the open questions released subagents asked it fail through each subagent's owner, as a
	 * reply to them would arrive, so the subagent is told once that its recipient ended before replying.
	 */
	private async failReleasedAsksTo(target: BrokerConnectedSession): Promise<void> {
		const open = await this.state.releasedAsks.openForReplier(target.info.id);
		if (open.status !== "listed") return;
		const reason = `Session "${target.info.name ?? target.info.id}" ended before replying`;
		for (const ask of open.asks) {
			const message: Message = {
				id: `ended:${ask.questionId}`,
				timestamp: Date.now(),
				replyTo: ask.questionId,
				replyError: reason,
				content: { text: reason },
			};
			const owner = await ownerOfAsker(this.state, ask);
			if (owner === undefined) continue;
			const frame: ReleasedAskerReplyFrame = {
				type: "released_child_reply",
				childName: ask.childName,
				replyTo: ask.questionId,
				from: target.info,
				message,
			};
			// #4992: queued before its question is claimed. The owner's broker hands it over only while it holds the
			// question (`releasedReplyHandoffRefusal`), so a broker that stops before the claim still has it delivered, and
			// a reply that claimed the question first has it refused. Owed to the open question, so a full queue takes it.
			const enqueued = await this.state.outbox.enqueue({
				targetIdentity: owner.identity,
				originBrokerId: this.brokerId,
				digest: crossNodeDigest(JSON.stringify(frame)),
				frame,
				owed: true,
				...offlineHost(owner.hostBrokerId),
			});
			if (enqueued.status === "invalid" || enqueued.status === "full") continue;
			if (enqueued.status === "inserted" && owner.hostBrokerId !== undefined) {
				await this.bus.publish({
					brokerId: owner.hostBrokerId,
					reason: "outbox",
					version: enqueued.row.sequence,
					targetIdentity: owner.identity,
				});
			}
			await this.state.releasedAsks.claim({
				questionId: ask.questionId,
				replierSessionId: ask.replierSessionId,
				replyMessageId: message.id,
			});
		}
	}

	/**
	 * Send each asker a failure correlated to its ask through the claimed outbox path. Both local and remote
	 * askers enqueue their failure frame with `routeClaim` (`kind`: `"reply"` for un-ended terminal asks, `"failure"`
	 * for ended/parked/lost asks) in one transaction so a competing user reply and a failure claim exclude each other
	 * atomically; the route stays claimed until delivery settles it (`settleClaim` / `settleTerminalClaims`).
	 */
	private async failAsksTo(
		from: SessionInfo,
		asks: readonly PendingAsk[],
		reason: string,
		idPrefix: string,
		claimKind: "reply" | "failure",
		retryLater = false,
	): Promise<void> {
		if (asks.length === 0) return;
		const live = (await this.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS)).filter(
			(lease) => lease.subject.kind === "presence",
		);
		for (const ask of asks) {
			const route = {
				replySenderSessionId: ask.targetSessionId,
				replyTargetSessionId: ask.senderSessionId,
				replyTo: ask.messageId,
			};
			const frame: IntercomDeliveryFrame = {
				type: "message",
				from,
				replyClaim: { askerSessionId: ask.senderSessionId },
				message: {
					id: `${idPrefix}:${ask.messageId}`,
					timestamp: Date.now(),
					replyTo: ask.messageId,
					replyError: reason,
					// #5154: the recipient may only be away: asking again later may reach it.
					...(retryLater ? { retryLater: true as const } : {}),
					content: { text: reason },
				},
			};
			const local = this.host.sessions.get(ask.senderSessionId);
			let targetIdentity: string | undefined;
			let isLocal = false;
			let hosted: LeaseState | undefined;
			if (local !== undefined && (await this.holdsSessionId(ask.senderSessionId, local.registrationReturnAddress))) {
				targetIdentity = deliveryTargetIdentity(local);
				isLocal = true;
				// #5145: a broker that stopped after queueing this failure left the outcome to its claimed outbox row;
				// Trigger a local scan instead of clearing by route or double-delivering.
				const queued = await this.state.outbox.read(frame.message.id);
				if (queued.status === "found" && queued.row.state !== "failed") {
					void this.scanIdentity(targetIdentity);
					continue;
				}
			} else {
				hosted = live.find((lease) => (lease.subject as RecipientPresenceSubject).session.id === ask.senderSessionId);
				if (
					hosted !== undefined &&
					(await this.holdsSessionId(
						ask.senderSessionId,
						returnAddressOf((hosted.subject as RecipientPresenceSubject).targetIdentity),
					))
				) {
					targetIdentity = (hosted.subject as RecipientPresenceSubject).targetIdentity;
				} else {
					// The first record under the id is the bound session's: its binding was taken from that record or before it.
					const known = await this.state.knownSessions.lookup(ask.senderSessionId, KNOWN_SESSION_RETENTION_MS);
					const asker =
						known.status === "found"
							? known.sessions.find((session) => session.intercomSessionId === ask.senderSessionId)
							: undefined;
					targetIdentity = asker?.targetIdentity;
				}
			}
			if (targetIdentity === undefined) {
				// No known asker anywhere: clear only if unclaimed (`clearReply` leaves any live claim untouched).
				await this.state.pendingAsks.clearReply(route);
				continue;
			}
			const enqueued = await this.state.outbox.enqueue({
				targetIdentity,
				originBrokerId: this.brokerId,
				digest: crossNodeDigest(
					JSON.stringify({
						id: frame.message.id,
						fromId: from.id,
						replyTo: ask.messageId,
						replyError: reason,
						retryLater,
						targetIdentity,
					}),
				),
				frame,
				owed: true,
				routeClaim: { route, kind: claimKind },
				...(isLocal ? {} : offlineHost(hosted?.holderId)),
			});
			// `unclaimable`: already claimed by a reply/failure or already settled; `full`/`invalid`: retry on sweep.
			if (enqueued.status === "conflict") {
				if (isLocal) void this.scanIdentity(targetIdentity);
				continue;
			}
			if (enqueued.status === "unclaimable" || enqueued.status === "full" || enqueued.status === "invalid") continue;
			crashPoint(ASK_FAILURE_QUEUED);
			if (isLocal) {
				void this.scanIdentity(targetIdentity);
			} else if (enqueued.status === "inserted" && hosted !== undefined) {
				await this.bus.publish({
					brokerId: hosted.holderId,
					reason: "outbox",
					version: enqueued.row.sequence,
					targetIdentity,
				});
			}
		}
	}

	/**
	 * A session left (cleanly or not): it stays known, so sends to it are queued until it returns anywhere. `ended`: it
	 * ended for good; otherwise a top-level session is only away, and its asks, sent and received, stay open (#4751).
	 */
	sessionLeft(session: BrokerConnectedSession, released?: ReleasedTarget, ended = true): void {
		const entry = this.presence.get(session);
		if (this.closed || entry === undefined) return;
		this.presence.delete(session);
		// #5607: a registration still taking its id that leaves decides nothing more; an alias it holds is given back.
		entry.adoption?.decided.resolve("unknown");
		const alias = entry.alias;
		if (alias !== undefined && this.aliases.get(alias.intercomSessionId) === session)
			this.aliases.delete(alias.intercomSessionId);
		// Its id names another session across nodes: that session's asks and records are not this one's to end.
		const unbound = entry.unbound === true;
		const identity = deliveryTargetIdentity(session);
		if (![...this.presence.keys()].some((other) => deliveryTargetIdentity(other) === identity)) {
			const initial = this.initialScans.get(identity);
			if (initial !== undefined) {
				this.initialScans.delete(identity);
				initial.resolve();
			}
		}
		const claims = [...this.inflight.values()].filter((inflight) => inflight.session === session);
		for (const inflight of claims) {
			this.inflight.delete(inflight.row.messageId);
			inflight.finishOpening?.();
		}
		for (const [release, owner] of [...this.activeOpenings]) {
			if (owner === session) release();
		}
		this.outboxSendsChanged();
		for (const waiter of [...this.waiters.values()]) {
			// #4642: a hosted session shares its host's socket; only its own sends end with it.
			const sentBySession =
				session.hostedBy === undefined ? waiter.socket === session.socket : waiter.senderSessionId === session.info.id;
			if (sentBySession) this.dropWaiter(waiter);
		}
		// One answered `queued` was accepted, and stays held for the child.
		const holds = [...this.holds.values()].filter((hold) => hold.senderId === session.info.id && hold.answered === undefined);
		for (const hold of holds) {
			clearTimeout(hold.timer);
			this.holds.delete(hold.messageId);
		}
		const sessionId = session.info.id;
		this.serial(identity, async () => {
			if (unbound) return;
			// #5607: another registration owns its id now, and what is shared under the id is that registration's: only what
			// this registration held itself is given back.
			if (alias !== undefined) await this.releaseOwner(alias);
			if (entry.fenced === true) {
				await this.releaseClaims(claims.map((inflight) => inflight.claim));
				const stillHere = [...this.presence.keys()].some((other) => deliveryTargetIdentity(other) === identity);
				if (entry.lease !== undefined && !stillHere) {
					await this.state.leases.release(entry.lease);
					await this.wakeWaitingOrigins(identity);
				}
				for (const hold of holds) await this.state.heldSends.drop(hold.messageId);
				await this.releaseMirrorsOf(sessionId);
				return;
			}
			// #5607: first, so the session is free to take its id again on any broker while the rest of its departure runs.
			if (entry.owner !== undefined && entry.handsOver !== true) await this.releaseOwner(entry.owner);
			// #4751: a top-level session that is only away keeps its asks: a reply to it is queued in the outbox like any
			// send to an offline session, and its own recipient may still answer once it is back.
			const away = session.supervisorId === undefined && !ended;
			// #4842: a terminal session's remaining routes are the failures it already sent, so they are not sent again.
			const terminal = session.info.replyCapability === "terminal";
			// #4992: the replies it sent before it left are queued first, so the asks they answer do not fail. Then, before
			// anything else, the asks that end with it are marked so in the shared state: should this broker stop before
			// their askers are told, another broker tells them (`sweepEndedAsks`).
			// #4386: asks to a released subagent are parked instead; registering again on any node takes its presence over
			// first, so its rebinding always finds them.
			await this.serials.get(`reply:${sessionId}`);
			// #4997: its kept asks that move to the shared state get there first, so they end there, once.
			if (!away && !terminal) await this.moveAsksTo(session).catch((error: Error) => this.report(error));
			const ending = (async () => ({
				asks:
					away || (terminal && released === undefined)
						? []
						: await settleAsksToDeparted(this.state, sessionId, released),
				// #4992: the asks parked for its released subagents end with it, ended or away, as its local ones do.
				parked: await this.state.pendingAsks.endParked(sessionId),
			}))();
			const marked = await ending.catch((error: Error) => {
				this.report(error);
				return undefined;
			});
			// #4386: a released subagent's asks outlive its pending-ask routes, and are kept before it stops being live, so
			// a reply never finds it offline with only its pending asks. A failed write loses them, as a lost local route
			// does: the subagent then wakes at its reply deadline.
			await keepReleasedAsks(this.state, session).catch((error: Error) => this.report(error));
			await this.releaseClaims(claims.map((inflight) => inflight.claim));
			// #4842: an ask that ends with its recipient fails for its asker on any node.
			await (away ? Promise.resolve() : this.state.pendingAsks.pruneSender(sessionId).then(() => undefined))
				.then(async () => {
					if (!away && terminal && released === undefined) {
						await this.state.pendingAsks.takeForTarget(sessionId);
					} else if (!away && !terminal) {
						await this.failEndedAsks(session, marked?.asks ?? []);
						// #4852: so are the questions released subagents asked it, through their owners.
						if (released === undefined) await this.failReleasedAsksTo(session);
					}
					if (marked?.parked.status === "listed") await this.failAsksOfEnded(marked.parked.asks);
				})
				.catch((error: Error) => this.report(error));
			// A session that reconnected here before its old connection was noticed gone holds the same presence lease (same
			// holder, same token): the old connection leaving must not end it for the live one.
			const stillHere = [...this.presence.keys()].some((other) => deliveryTargetIdentity(other) === identity);
			if (entry.lease !== undefined && !stillHere) {
				await this.state.leases.release(entry.lease);
				await this.wakeWaitingOrigins(identity);
			}
			await this.recordKnown(session, entry);
			// #4488: a released child's departure queues again what it never confirmed, and ends its presence, only now.
			// Its owner's broker may have looked for sends waiting for it before then, as it made the child wakeable.
			this.wakeIfWaitedFor(session);
			for (const hold of holds) await this.state.heldSends.drop(hold.messageId);
			await this.releaseMirrorsOf(sessionId);
		});
	}

	/** The reservations this broker mirrors for the owner `ownerSessionId`, released as it leaves. */
	private async releaseMirrorsOf(ownerSessionId: string): Promise<void> {
		for (const [key, mirror] of [...this.mirrored]) {
			if (mirror.lease.ownerSessionId !== ownerSessionId) continue;
			this.mirrored.delete(key);
			await this.state.reservations.release(mirror.lease);
			await this.wakeHeldOrigins(key);
		}
	}

	/** #4488: behind any reserve of it still checking, look again whether sends wait for a released child that left. */
	private wakeIfWaitedFor(session: BrokerConnectedSession): void {
		const ids = new Set(
			[session.info.id, session.registrationReturnAddress].flatMap((id) => (id === undefined ? [] : [normalizeTarget(id)])),
		);
		for (const [key, mirror] of this.mirrored) {
			if (!mirror.wake || mirror.woken === true || !mirror.aliases.some((alias) => ids.has(normalizeTarget(alias)))) continue;
			this.serial(`reservation:${key}`, () => this.wakeWaitingChild(key));
		}
	}

	/** #3761 `received` from a local recipient; true when it confirms a message row this broker claimed for it. */
	received(recipient: BrokerConnectedSession, messageId: string): boolean {
		const inflight = this.inflight.get(messageId);
		if (inflight === undefined || inflight.identity !== deliveryTargetIdentity(recipient)) return false;
		if (inflight.row.frame.type !== "message") return false;
		this.settleDelivered(inflight, recipient, inflight.row.frame);
		return true;
	}

	/**
	 * #4386: the owner answered a handoff of its released subagent's reply that this broker claimed from the shared
	 * outbox; true when it was one. Only an answer to the handoff it was written with settles the row.
	 */
	releasedReplyAcknowledged(
		owner: BrokerConnectedSession,
		messageId: string,
		handoffId: string | undefined,
		accepted: boolean,
	): boolean {
		const inflight = this.inflight.get(messageId);
		if (inflight?.released === undefined || inflight.released.handoffId !== handoffId) return false;
		if (inflight.identity !== deliveryTargetIdentity(owner)) return false;
		this.inflight.delete(messageId);
		void this.settleReleasedReply(inflight, inflight.released.frame, accepted).catch((error: Error) => {
			this.report(error);
			// Not settled: hand the row back so it is handed over again and settled then.
			void this.state.outbox
				.releaseClaim(inflight.claim)
				.then(() => this.scanIdentity(inflight.identity))
				.catch((released: Error) => this.report(released));
		});
		return true;
	}

	private async settleReleasedReply(
		inflight: Inflight,
		frame: ReleasedAskerReplyFrame,
		accepted: boolean,
	): Promise<void> {
		const outcome = releasedReplyAckOutcome(accepted, inflight.claim.attempt, frame.childName);
		const question = { questionId: frame.replyTo, replierSessionId: frame.from.id, replyMessageId: frame.message.id };
		if (outcome.kind === "delivered") {
			if ((await this.state.outbox.markDelivered(inflight.claim)).status !== "delivered") return;
			await this.state.releasedAsks.answer(question);
		} else {
			if ((await this.state.outbox.markFailed(inflight.claim, outcome.reason)).status !== "failed") return;
			if (outcome.question === "reopen") await this.state.releasedAsks.reopen(question);
			else await this.state.releasedAsks.answer(question);
		}
		await this.wakeOrigin(inflight.row);
	}

	/**
	 * #3983 `saving` from a local recipient: it is still saving a row this broker claimed for it. Recorded on the
	 * row, so the sender's broker keeps its sender waiting. True when it matches such a row.
	 */
	saving(recipient: BrokerConnectedSession, messageId: string): boolean {
		const inflight = this.inflight.get(messageId);
		if (inflight === undefined || inflight.identity !== deliveryTargetIdentity(recipient)) return false;
		const report = this.state.outbox.reportSaving?.(inflight.claim);
		if (report !== undefined) void report.catch((error: Error) => this.report(error));
		return true;
	}

	/**
	 * Sessions other brokers host now (live presence leases), keyed by session id, for `list`: a session connected
	 * through another node is a live peer exactly like a local one. Group visibility is the caller's, as for local
	 * sessions. A database that fails or does not answer within `REMOTE_SESSIONS_BOUND_MS` yields none.
	 */
	remoteSessions(): Promise<Map<string, { readonly info: SessionInfo }>> {
		const remote = new Map<string, { readonly info: SessionInfo }>();
		if (this.closed) return Promise.resolve(remote);
		// #5607: the local sessions whose ids need checking are checked within the same bound, so one that lost its id is
		// disconnected before the list is answered. Without an answer it is listed, as the local list never depends on the
		// shared database.
		const owners = [...this.host.sessions.values()].flatMap((session) => this.ownerCheck(session) ?? []);
		const checked =
			owners.length === 0
				? undefined
				: Promise.all(owners.map((owner) => owner.within(REMOTE_SESSIONS_BOUND_MS, "unknown" as const)));
		return Promise.all([checked, this.listRemoteSessions(remote)]).then(([, listed]) => {
			for (const id of [...listed.keys()]) if (this.host.sessions.has(id)) listed.delete(id);
			return listed;
		});
	}

	private listRemoteSessions(
		remote: Map<string, { readonly info: SessionInfo }>,
	): Promise<Map<string, { readonly info: SessionInfo }>> {
		return new Promise((resolve) => {
			const bound = setTimeout(() => resolve(new Map()), REMOTE_SESSIONS_BOUND_MS);
			bound.unref?.();
			void this.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS).then(
				(live) => {
					clearTimeout(bound);
					for (const lease of live) {
						if (lease.subject.kind !== "presence" || lease.holderId === this.brokerId) continue;
						const info = lease.subject.session;
						if (!remote.has(info.id)) remote.set(info.id, { info });
					}
					resolve(remote);
				},
				(error: Error) => {
					clearTimeout(bound);
					this.report(error);
					resolve(new Map());
				},
			);
		});
	}

	/**
	 * Whether another broker holds the live presence of `targetIdentity`: a registration of that identity is connected
	 * there. Read behind what this broker already queued for the identity, without holding up what it queues next, so a
	 * slow read never delays a later registration of it. A database that fails or does not answer within
	 * `REMOTE_SESSIONS_BOUND_MS` counts as no, and its late answer is ignored.
	 */
	identityPresentElsewhere(targetIdentity: string): Promise<boolean> {
		if (this.closed) return Promise.resolve(false);
		const earlier = this.serials.get(targetIdentity) ?? Promise.resolve();
		return new Promise((resolve) => {
			const bound = setTimeout(() => resolve(false), REMOTE_SESSIONS_BOUND_MS);
			bound.unref?.();
			void earlier
				.then(() => this.state.leases.read({ kind: "presence", targetIdentity }))
				.then(
					(read) =>
						resolve(
							read.status === "found" &&
								read.lease.holderId !== this.brokerId &&
								read.lease.ageMs < BROKER_LEASE_STALE_AFTER_MS,
						),
					(error: Error) => {
						this.report(error);
						resolve(false);
					},
				)
				.finally(() => clearTimeout(bound));
		});
	}

	/**
	 * The host names of the other brokers whose membership lease is live, for status reports. `undefined` when the
	 * database fails or does not answer within `REMOTE_SESSIONS_BOUND_MS`.
	 */
	peerBrokers(): Promise<string[] | undefined> {
		if (this.closed) return Promise.resolve(undefined);
		return new Promise((resolve) => {
			const bound = setTimeout(() => resolve(undefined), REMOTE_SESSIONS_BOUND_MS);
			bound.unref?.();
			void this.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS).then(
				(live) => {
					clearTimeout(bound);
					resolve(
						live.flatMap((lease) =>
							lease.subject.kind === "broker" && lease.holderId !== this.brokerId ? [lease.subject.nodeId] : [],
						),
					);
				},
				(error: Error) => {
					clearTimeout(bound);
					this.report(error);
					resolve(undefined);
				},
			);
		});
	}

	// ---------------------------------------------------------------------------------------------------------
	// Restoring reservations (§5.7): mirror this broker's reservations so senders on any host hold their sends.

	/**
	 * Resolves true once other brokers can find the reservation, or false when its shared write failed or did not answer
	 * within `RESERVATION_PUBLISH_BOUND_MS`: the reservation then holds sends on this broker, and the write is retried at
	 * each renewal until it lands or the reservation ends.
	 */
	restoringReserved(
		capability: string,
		ownerSessionId: string,
		childName: string,
		group: string,
		aliases: readonly string[],
		dormant: boolean,
		options: ReservationOptions = {},
	): Promise<boolean> {
		if (this.closed) return Promise.resolve(true);
		const reservationKey = reservationKeyFor(capability);
		const pending: UnpublishedReservation = {
			capability,
			ownerSessionId,
			owner: this.host.sessions.get(ownerSessionId),
			childName,
			group,
			aliases,
			dormant,
			options,
		};
		this.unpublished.set(reservationKey, pending);
		this.serial(`reservation:${reservationKey}`, () => this.publishReservation(reservationKey, pending, false));
		// #5352: the owner is acknowledged once other brokers can find the reservation, so a sender that learns of the
		// child afterwards is held rather than told it is not found. A database that does not answer is waited for only
		// up to `RESERVATION_PUBLISH_BOUND_MS`.
		const written = this.serials.get(`reservation:${reservationKey}`) ?? Promise.resolve();
		return new Promise<boolean>((resolve) => {
			const settle = () => resolve(this.unpublished.get(reservationKey) !== pending);
			const bound = setTimeout(settle, RESERVATION_PUBLISH_BOUND_MS);
			bound.unref?.();
			void written.finally(() => {
				clearTimeout(bound);
				settle();
			});
		});
	}

	/**
	 * Write a reservation made here to the shared database. It stays unpublished, for the renewal to write again, only
	 * while the write fails. The first write runs in its key's order, so a release or departure after it ends what it
	 * wrote; a `retry` writes nothing once the reservation was released, consumed, replaced or made again, or its owner
	 * left, and ends what it wrote when that happened while it was writing.
	 */
	private async publishReservation(reservationKey: string, pending: UnpublishedReservation, retry: boolean): Promise<void> {
		const { capability, ownerSessionId, owner, childName, group, aliases, dormant, options } = pending;
		if (
			retry &&
			(this.unpublished.get(reservationKey) !== pending ||
				this.host.sessions.get(ownerSessionId) !== owner ||
				!this.host.holdsReservation(capability, ownerSessionId))
		) {
			if (this.unpublished.get(reservationKey) === pending) this.unpublished.delete(reservationKey);
			return;
		}
		const settled = () => {
			if (this.unpublished.get(reservationKey) === pending) this.unpublished.delete(reservationKey);
		};
		const wake = options.wake === true;
		const previous = this.mirrored.get(reservationKey);
		const reserved = await this.state.reservations.reserve({
			reservationKey,
			ownerSessionId,
			ownerBrokerId: this.brokerId,
			childName,
			childTarget: normalizeTarget(childName),
			aliases: aliases.map(normalizeTarget).filter((alias) => alias.length > 0),
			group,
			dormant,
			wake,
			...(options.replaceAliases === true ? { replaceAliases: true } : {}),
			staleAfterMs: BROKER_LEASE_STALE_AFTER_MS,
		});
		settled();
		if (reserved.status === "not-owner") {
			this.host.revokeReleasedReservation(reservationKey, ownerSessionId);
			return;
		}
		if (reserved.status !== "reserved") return;
		// The owner left (or its id was taken over) while the reserve was being written: its departure scanned the
		// mirrors before this one existed, so end the reservation here instead of renewing it for a gone owner. A retry
		// likewise ends what it wrote for a reservation its child took, or a newer one replaced, meanwhile: those ran
		// outside this key's order.
		if (
			this.host.sessions.get(ownerSessionId) !== owner ||
			(retry && !this.host.holdsReservation(capability, ownerSessionId))
		) {
			await this.state.reservations.release(reserved.lease);
			await this.wakeHeldOrigins(reservationKey);
			if (retry) this.republishSuperseded(reserved.superseded);
			return;
		}
		const woken =
			wake && previous?.woken === true && previous.lease.fencingToken === reserved.lease.fencingToken;
		const superseded = new Set(
			previous?.lease.fencingToken === reserved.lease.fencingToken ? previous.superseded : undefined,
		);
		for (const key of reserved.superseded) {
			superseded.add(key);
			for (const earlier of this.mirrored.get(key)?.superseded ?? []) superseded.add(earlier);
		}
		this.mirrored.set(reservationKey, {
			lease: reserved.lease,
			wake,
			aliases,
			group,
			...(woken ? { woken } : {}),
			...(superseded.size > 0 ? { superseded: [...superseded] } : {}),
			...(isReleasedReservationKey(capability) ? {} : { capability }),
			publication: pending,
		});
		await this.wakeWaitingChild(reservationKey);
	}

	/**
	 * #5352: a stale retry ended the newer reservations of its child that it superseded as it wrote: the ones this broker
	 * still holds are written again, in their keys' order.
	 */
	private republishSuperseded(keys: readonly string[]): void {
		for (const key of keys) {
			const publication = this.mirrored.get(key)?.publication;
			if (publication === undefined || !this.host.holdsReservation(publication.capability, publication.ownerSessionId))
				continue;
			this.mirrored.delete(key);
			this.unpublished.set(key, publication);
			this.serial(`reservation:${key}`, () => this.publishReservation(key, publication, true));
		}
	}

	/**
	 * #4401: ask the owner to wake a released child it reserved here while sends wait for it, once per reservation.
	 * Derived from the shared state on every reserve and backup poll, so a broker that restarted, or a new owner
	 * process that reserves the child again, replays a wake a crash lost.
	 */
	private async wakeWaitingChild(reservationKey: string): Promise<void> {
		const mirror = this.mirrored.get(reservationKey);
		if (mirror?.wake !== true || mirror.woken === true) return;
		const reservation = await this.activeReservation(reservationKey);
		if (reservation?.wake !== true) return;
		const waiting = await this.sendsWaitFor(reservation, mirror.aliases, mirror.group);
		if (waiting === undefined || mirror.woken === true) return;
		await this.requestWake(reservation, waiting.messageId, waiting.chain);
	}

	/**
	 * Sends held for the reservation, or queued in the shared outbox for a session the child registered as while no
	 * broker hosts that session. A session is matched only by the exact ids its owner reserved, never by name. An id no
	 * known session holds any more, because the brokers forgot the child after `KNOWN_SESSION_RETENTION_MS` while its
	 * owner was away, still finds the sends queued for it: under the delivery identities a session registered with that
	 * id in the reserved group has (#4401).
	 */
	private async sendsWaitFor(
		reservation: RestoringReservation,
		aliases: readonly string[],
		group: string,
	): Promise<{ readonly messageId: string; readonly chain?: RestoringReservationWakeChain } | undefined> {
		const held = await this.state.heldSends.list(reservation.reservationKey);
		// The first held send that may wake the child asks for the wake, with the chain the broker holding it stamped from
		// its sender. One from a chain of wakes too long is passed over, and reaches the child with the one that wakes it;
		// so is one whose chain is not known (an older broker held it), which woke the child itself when it was held.
		const bounded = this.host.releasedWakeBudget !== undefined;
		const first =
			held.status === "listed"
				? held.sends.find(
						(send) =>
							(!bounded || send.chain !== undefined) && this.chainRefusal(reservation, send.chain) === undefined,
					)
				: undefined;
		if (first !== undefined)
			return first.chain === undefined
				? { messageId: first.request.message.id }
				: { messageId: first.request.message.id, chain: first.chain };
		for (const alias of aliases) {
			const known = await this.state.knownSessions.lookup(alias, KNOWN_SESSION_RETENTION_MS);
			if (known.status !== "found") continue;
			const matching = known.sessions.filter(
				(session) => session.intercomSessionId === alias || session.atomicSessionId === alias,
			);
			const identities =
				matching.length > 0
					? matching.map((session) => session.targetIdentity)
					: forgottenSessionIdentities(alias, group);
			for (const targetIdentity of identities) {
				const presence = await this.state.leases.read({ kind: "presence", targetIdentity });
				if (presence.status === "found" && presence.lease.ageMs < BROKER_LEASE_STALE_AFTER_MS) continue;
				const queued = await this.state.outbox.listUndelivered(targetIdentity, 1);
				if (queued.status === "listed" && queued.rows.length > 0) return { messageId: queued.rows[0].messageId };
			}
		}
		return undefined;
	}

	/**
	 * Ask the broker that owns a released child's reservation to wake it; this broker when it is the owner. `chain` is the
	 * wake chain of the registered sender of the send that asks, which that broker's bounds apply.
	 */
	private async requestWake(
		reservation: RestoringReservation,
		messageId: string,
		chain?: RestoringReservationWakeChain,
	): Promise<void> {
		const { reservationKey, ownerBrokerId, fencingToken, wakeGeneration } = reservation;
		const requested = await this.state.reservations.requestWake(reservationKey, {
			fencingToken,
			wakeGeneration,
			messageId,
			...(chain === undefined ? {} : { chain }),
		});
		if (requested.status !== "requested") return;
		if (ownerBrokerId === this.brokerId) await this.deliverWakeRequests();
		else await this.bus.publish({ brokerId: ownerBrokerId, reason: "outcome", version: 0 });
	}

	/** The wake chain of `sender`, registered here, as other brokers read it: depth 1 for a sender that starts none. */
	private senderChain(sender: BrokerConnectedSession): RestoringReservationWakeChain | undefined {
		const budget = this.host.releasedWakeBudget;
		if (budget === undefined) return undefined;
		const chain = budget.chainOfSender(sender);
		const remainingMs = budget.chainRemainingMs(chain);
		return chain.depth > 1 && remainingMs > 0 ? { depth: chain.depth, remainingMs } : { depth: 1, remainingMs: 0 };
	}

	/**
	 * Why a send with `chain` may not wake `reservation`'s child: it comes from a chain of wakes too long. Undefined when it
	 * may, or when its chain is not known.
	 */
	private chainRefusal(reservation: RestoringReservation, chain: RestoringReservationWakeChain | undefined): string | undefined {
		const budget = this.host.releasedWakeBudget;
		if (budget === undefined || chain === undefined) return undefined;
		const verdict = budget.check(
			reservation.ownerSessionId,
			reservation.childName,
			budget.chainFrom(chain.depth, chain.remainingMs),
		);
		return verdict.ok ? undefined : verdict.why;
	}

	/**
	 * Tell the owners connected here that a send started holding for a released child they reserved (#4326): each
	 * request only while its reservation stands in the wake generation it was taken for, read when it is handled, so a
	 * request handled late never wakes a later generation.
	 */
	private async deliverWakeRequests(): Promise<void> {
		const taken = await this.state.reservations.takeWakeRequests(this.brokerId);
		if (taken.status !== "taken") return;
		for (const request of taken.requests) {
			const current = await this.activeReservation(request.reservationKey);
			if (current?.wake !== true || current.ownerSessionId !== request.ownerSessionId || !sameEpoch(current, request))
				continue;
			// The wake went out for a generation whose wake was deferred: its deferral is over, whichever request sent it.
			if (this.deliverWakeRequest(request) === "sent" && current.wakeDeferred === true)
				await this.endDeferral(request.reservationKey, current);
		}
	}

	/**
	 * Tell the owner to wake its released child, within the wake bounds its broker keeps for the child, with the chain the
	 * broker that admitted the asking send stamped. Over the rate, the wake goes out when the bounds allow it, and
	 * meanwhile the brokers holding sends for the child learn when it is due (a request for the same wake generation
	 * waits for that one); past the chain depth, it does not go out. A wake that goes out is recorded on the owner's
	 * reservation of the child, so the child counts as woken that far down the chain when it comes back.
	 */
	private deliverWakeRequest(request: RestoringReservationWakeRequest): WakeDelivery {
		if (this.closed) return "unsent";
		const owner = this.host.sessions.get(request.ownerSessionId);
		if (owner === undefined) return "unsent";
		// Taken for a reservation this broker no longer mirrors under that fencing token: an earlier one's, so stale.
		const mirrored = this.mirrored.get(request.reservationKey);
		if (mirrored !== undefined && mirrored.lease.fencingToken !== request.fencingToken) return "stale";
		const budget = this.host.releasedWakeBudget;
		let depth = 1;
		if (budget !== undefined) {
			const pending = this.deferredWakes.get(request.reservationKey);
			if (pending !== undefined) {
				if (sameEpoch(pending.epoch, request)) return "deferred";
				clearTimeout(pending.timer);
				this.deferredWakes.delete(request.reservationKey);
			}
			const chain = request.chain === undefined ? undefined : budget.chainFrom(request.chain.depth, request.chain.remainingMs);
			const verdict = budget.check(request.ownerSessionId, request.childName, chain);
			if (!verdict.ok) return "refused";
			if (verdict.deferMs !== undefined && verdict.deferMs > 0) {
				this.deferWakeRequest(request, verdict.deferMs);
				return "deferred";
			}
			depth = verdict.depth;
		}
		const mirror = this.mirrored.get(request.reservationKey);
		const written = this.host.write(owner.socket, {
			type: "restoring_recipient_wake",
			childName: request.childName,
			...(mirror?.capability === undefined ? {} : { capability: mirror.capability }),
		});
		// One written nowhere did not wake the child, and counts as no wake: a later look may ask again.
		if (!written) return "unsent";
		budget?.commit(request.ownerSessionId, request.childName, depth);
		this.host.releasedWakeSent?.(request.ownerSessionId, request.childName, depth);
		if (mirror !== undefined) mirror.woken = true;
		void this.guard(this.markWakeSent(request.reservationKey, request));
		return "sent";
	}

	/**
	 * The wake of `epoch` went out to its owner: the reservation says so, and the brokers holding sends for it read it
	 * again, so they answer their senders and hold the sends until the child comes back. Not marked, the holds end as
	 * any hold does.
	 */
	private async markWakeSent(key: string, epoch: RestoringReservationWakeEpoch): Promise<void> {
		const marked = await this.state.reservations.wakeSent?.(key, epoch);
		if (marked?.status === "deferred") await this.tellHoldingBrokers(key);
	}

	/**
	 * The wake bounds deferred `request` by `deferMs`: it is asked again then (see `redeliverDeferredWake`), and the due
	 * time is written to the reservation, for the wake generation the request was taken for, for the brokers holding
	 * sends for the child.
	 */
	private deferWakeRequest(request: RestoringReservationWakeRequest, deferMs: number): void {
		const key = request.reservationKey;
		const deferred: DeferredWake = {
			timer: setTimeout(
				() => {
					if (this.deferredWakes.get(key) !== deferred) return;
					this.deferredWakes.delete(key);
					void this.guard(this.redeliverDeferredWake(request, deferred));
				},
				Math.min(Math.ceil(deferMs), 2 ** 31 - 1),
			),
			epoch: { fencingToken: request.fencingToken, wakeGeneration: request.wakeGeneration },
		};
		deferred.timer.unref?.();
		this.deferredWakes.set(key, deferred);
		void this.guard(this.publishDeferredWake(key, deferred, deferMs));
	}

	/** Write when the deferred wake is due, for its wake generation only, and tell the brokers holding sends for it. */
	private async publishDeferredWake(key: string, deferred: DeferredWake, deferMs: number): Promise<void> {
		const written = await this.state.reservations.deferWake?.(key, deferred.epoch, deferMs);
		if (written?.status !== "deferred" || this.deferredWakes.get(key) !== deferred) return;
		await this.tellHoldingBrokers(key);
	}

	/** Tell the brokers holding sends for `key` to read its reservation again. */
	private async tellHoldingBrokers(key: string): Promise<void> {
		const held = await this.state.heldSends.list(key);
		if (held.status !== "listed") return;
		for (const origin of new Set(held.sends.map((send) => send.originBrokerId))) {
			if (origin === this.brokerId) void this.guard(this.checkHolds());
			else await this.bus.publish({ brokerId: origin, reason: "outcome", version: 0 });
		}
	}

	/**
	 * A deferred wake is due. It goes out only while its child's reservation stands in the wake generation it was
	 * deferred for, owned by the same owner here, and the child was not woken meanwhile. For a later release or wake
	 * generation of the child, the child is woken only for sends that wait for it now, with their own chains, so a timer
	 * of an earlier release never wakes a later one for nothing.
	 */
	private async redeliverDeferredWake(request: RestoringReservationWakeRequest, deferred: DeferredWake): Promise<void> {
		const key = request.reservationKey;
		if (this.closed) return;
		const current = await this.activeReservation(key);
		if (current?.wake !== true || current.ownerSessionId !== request.ownerSessionId) return;
		const mirror = this.mirrored.get(key);
		if (mirror === undefined || mirror.lease.fencingToken !== current.fencingToken) return;
		// Another request sent the wake meanwhile: the deferral is over all the same.
		if (mirror.woken === true) {
			if (sameEpoch(deferred.epoch, current)) await this.endDeferral(key, deferred.epoch);
			return;
		}
		if (this.deferredWakes.has(key)) return;
		if (!sameEpoch(deferred.epoch, current)) {
			await this.wakeWaitingChild(key);
			return;
		}
		const delivery = this.deliverWakeRequest(request);
		if (delivery === "deferred" || delivery === "stale") return;
		// Written nowhere while its owner is still connected: tried again shortly, still deferred meanwhile.
		if (delivery === "unsent" && !this.closed && this.host.sessions.has(request.ownerSessionId)) {
			this.deferWakeRequest(request, DEFERRED_WAKE_RETRY_MS);
			return;
		}
		// It went out, was refused, or its owner is gone: the deferral is over, and the brokers holding sends for it give
		// the child the usual hold from now, never more.
		await this.endDeferral(key, deferred.epoch);
	}

	/**
	 * The deferred wake of `key`'s `epoch` is over: written to the reservation, and told to the brokers holding sends.
	 * A write that fails is tried again at each outcome poll, so no deferral outlives its wake.
	 */
	private async endDeferral(key: string, epoch: RestoringReservationWakeEpoch): Promise<void> {
		const ended = await this.state.reservations.wakeWentOut?.(key, epoch).catch(() => undefined);
		if (ended === undefined || ended.status === "invalid") {
			if (this.state.reservations.wakeWentOut !== undefined) this.deferralsToEnd.set(key, epoch);
			return;
		}
		if (this.deferralsToEnd.get(key) === epoch) this.deferralsToEnd.delete(key);
		if (ended.status === "deferred") await this.tellHoldingBrokers(key);
	}

	/**
	 * Stop holding a send that was answered `queued` here, whose sender was then told it failed: nothing hands it on or
	 * refuses it again. False when it is not held here.
	 */
	dropAnsweredHold(messageId: string): boolean {
		const hold = this.holds.get(messageId);
		if (hold?.answered === undefined) return false;
		clearTimeout(hold.timer);
		this.holds.delete(messageId);
		void this.state.heldSends.drop(messageId).catch((error: unknown) => this.report(error));
		return true;
	}

	/**
	 * A send this broker held, and answered `queued`, before it restarted: held again only for the reservation `pin` names
	 * (or the one that superseded it) while the same owner holds it, with the chain its row was stamped with, behind what
	 * that reservation holds already. Otherwise its sender is told it was not delivered: it never goes to another
	 * recipient of the name. Calls hold in the order they come.
	 */
	async holdKept(held: HeldSend, pin: HeldSendPin): Promise<void> {
		const fail = (reason: string): void => this.host.failHeld?.(held, pin.childName, reason);
		let read = await this.state.reservations.read(pin.reservationKey);
		for (let hop = 0; hop < MAX_SUPERSEDED_HOPS && read.status === "ended" && read.end.outcome === "superseded"; hop++)
			read = await this.state.reservations.read(read.end.by);
		if (this.closed) return;
		if (read.status === "ended" && read.end.outcome === "released" && read.end.refusal !== undefined) {
			fail(read.end.refusal);
			return;
		}
		if (read.status !== "active" || read.reservation.ownerSessionId !== pin.ownerSessionId) {
			fail(notHeldAgainReason(pin.childName));
			return;
		}
		const reservation = read.reservation;
		if (reservation.gone !== undefined) {
			fail(reservation.gone);
			return;
		}
		// The owner reserves the same child again, by its ids, not another child it gave the name to.
		if (!pin.recipients.some((id) => reservedIds(reservation).includes(id))) {
			fail(notHeldAgainReason(pin.childName));
			return;
		}
		const listed = await this.state.heldSends.list(reservation.reservationKey);
		const ahead = listed.status === "listed" ? listed.sends : [];
		if (listed.status !== "listed" || ahead.length >= MAX_HELD_SENDS) {
			fail(restoringRecipientRetryReason(reservation.childName));
			return;
		}
		// As for a send held now: one from a chain of wakes too long is kept only behind one that may wake the child.
		const tooDeep = this.chainRefusal(reservation, pin.chain);
		if (tooDeep !== undefined && ahead.every((send) => this.chainRefusal(reservation, send.chain) !== undefined)) {
			fail(notWokenReason(reservation.childName, tooDeep));
			return;
		}
		const row = {
			reservationKey: reservation.reservationKey,
			originBrokerId: this.brokerId,
			senderSessionId: held.senderId,
			request: held.clientMessage as HeldSendRequest,
			...(pin.chain === undefined ? {} : { chain: pin.chain }),
		};
		let result = await this.state.heldSends.hold(row);
		if (result.status === "duplicate" && (await this.state.heldSends.drop(held.messageId)).status === "dropped")
			result = await this.state.heldSends.hold(row);
		if (this.closed) return;
		if (result.status !== "held") {
			fail(restoringRecipientRetryReason(reservation.childName));
			return;
		}
		// Its wake went out: it waits for the child with no deadline; otherwise for the deferred wake and the usual hold.
		const timeoutMs =
			reservation.wakeSent === true
				? undefined
				: Math.ceil(reservation.wakeDueInMs ?? 0) + RESTORING_RECIPIENT_HOLD_MS;
		const hold: TrackedHold = {
			messageId: held.messageId,
			reservationKey: reservation.reservationKey,
			childName: reservation.childName,
			target: normalizeTarget(held.clientMessage.to),
			// Ahead of anything its sender sends after the restart.
			arrival: 0,
			socket: held.socket,
			senderId: held.senderId,
			...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
			clientMessage: held.clientMessage,
			reasonCode: unrestoredReasonCode(reservation.reservationKey, reservation.wake),
			...(timeoutMs === undefined
				? {}
				: {
						timer: setTimeout(() => {
							if (this.holds.get(held.messageId) === hold) void this.expireHold(held.messageId, 0);
						}, Math.min(timeoutMs, 2 ** 31 - 1)),
					}),
			expiresAt: timeoutMs === undefined ? Number.POSITIVE_INFINITY : performance.now() + timeoutMs,
			arm: 0,
			...(held.senderReturnAddress === undefined ? {} : { senderReturnAddress: held.senderReturnAddress }),
			answered: held,
			...(pin.chain === undefined ? {} : { chain: pin.chain }),
			pin,
			heldAgain: true,
		};
		hold.timer?.unref?.();
		this.holds.set(held.messageId, hold);
		// The first row the reservation has asks for its wake, unless its chain is not known.
		if (reservation.wake && ahead.length === 0 && pin.chain !== undefined)
			await this.requestWake(reservation, held.messageId, pin.chain);
		void this.guard(this.checkHolds());
	}

	/** The owner released the reservation; `gone` is the formatted gone refusal kept as a marker. */
	restoringReleased(capability: string, ownerSessionId: string, gone?: string, refusal?: string): void {
		if (this.closed) return;
		const reservationKey = reservationKeyFor(capability);
		// #5352: a reservation whose write has not landed is not written after its release.
		if (this.unpublished.get(reservationKey)?.ownerSessionId === ownerSessionId) this.unpublished.delete(reservationKey);
		// Behind the reserve on the same key: a release while the reserve is still being written ends what it wrote.
		this.serial(`reservation:${reservationKey}`, async () => {
			// #4386: asks parked for a released subagent its owner no longer holds end here, as its local ones do; #4992:
			// each asker is told, on any node.
			await this.failParkedAsks(ownerSessionId, reservationKey);
			const mirror = this.mirrored.get(reservationKey);
			if (mirror === undefined || mirror.lease.ownerSessionId !== ownerSessionId) return;
			if (gone === undefined) this.mirrored.delete(reservationKey);
			await this.state.reservations.release(
				mirror.lease,
				gone !== undefined ? { gone } : refusal !== undefined ? { refusal } : undefined,
			);
			await this.wakeHeldOrigins(reservationKey);
		});
	}

	/** `sessionId`: the registering child's, kept with the reservations it ends. */
	private async consumeReservation(consumed: ConsumedReservation, sessionId: string): Promise<void> {
		const reservationKey =
			consumed.capability !== undefined
				? reservationKeyFor(consumed.capability)
				: consumed.childName === undefined
					? undefined
					: releasedReservationKey(consumed.childName);
		if (reservationKey === undefined) return;
		// #5352: the child took its reservation; one whose write has not landed is not written now.
		this.unpublished.delete(reservationKey);
		const result = await this.state.reservations.consume(
			reservationKey,
			consumed.childName === undefined
				? undefined
				: {
						childTarget: normalizeTarget(consumed.childName),
						groups: [...consumed.groups],
						...(consumed.authorizedBy === undefined ? {} : { authorizedBy: consumed.authorizedBy }),
						...(consumed.capability === undefined ? { releasedOnly: true as const } : {}),
						...(consumed.insertedBy === undefined ? {} : { insertedBy: consumed.insertedBy }),
						sessionId,
					},
		);
		if (result.status !== "consumed") return;
		for (const key of result.reservationKeys) {
			const superseded = this.mirrored.get(key)?.superseded ?? [];
			this.mirrored.delete(key);
			await this.wakeHeldOrigins(key);
			// #4488: a send held for a reservation this one took over, such as a released child's before its wake
			// restored it, is handed on now that the child is back, not at its origin's next outcome poll.
			for (const earlier of superseded) await this.wakeHeldOrigins(earlier);
		}
	}

	/**
	 * Tell every origin holding a send for this reservation to read it; drop rows no live broker owns. An origin missing
	 * from the live brokers, as one that just restarted can be, may still hold its sends, and hands them on whether or not
	 * their rows are still here: it is told too, rather than left to find them at its next poll (#4326).
	 */
	private async wakeHeldOrigins(reservationKey: string): Promise<void> {
		const listed = await this.state.heldSends.list(reservationKey);
		if (listed.status !== "listed" || listed.sends.length === 0) return;
		const live = new Set(
			(await this.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS)).map((lease) => lease.holderId),
		);
		const origins = new Set<string>();
		for (const send of listed.sends) {
			origins.add(send.originBrokerId);
			if (!live.has(send.originBrokerId) && send.originBrokerId !== this.brokerId)
				await this.state.heldSends.drop(send.request.message.id);
		}
		for (const origin of origins) {
			if (origin === this.brokerId) void this.checkHolds();
			else await this.bus.publish({ brokerId: origin, reason: "outcome", version: 0 });
		}
	}

	// ---------------------------------------------------------------------------------------------------------
	// Sending to another node

	/** Answer a send no local session resolved: another node's session, a shared hold, an offline session, or none. */
	routeSend(request: RemoteSendRequest): void {
		if (this.activeLocalCommit !== undefined && this.activeLocalCommit.clientMessage === request.clientMessage) {
			this.activeLocalCommit.reentrant = request;
			return;
		}
		const startedAt = performance.now();
		const senderKey = deliveryTargetIdentity(request.from);
		let pendingLocalTargetIdentities: Set<string> | undefined;
		if (
			request.localTarget === undefined &&
			!request.requirePendingReply &&
			request.returnPathArrivalSeq !== undefined &&
			mayUseReturnPath(request.message, request.supervisorSend, request.from)
		) {
			const senders = this.host.returnPaths?.pendingSendersForTarget(
				request.from,
				request.target,
				request.returnPathArrivalSeq,
			);
			if (senders !== undefined) {
				for (const identity of senders) {
					if (this.localSessionFor(identity) !== undefined) {
						pendingLocalTargetIdentities ??= new Set();
						pendingLocalTargetIdentities.add(identity);
					}
				}
			}
		}
		const ticket = this.sendOrder.begin(
			request.localTarget === undefined
				? {
						senderKey,
						rawTarget: request.target,
						arrivedRegSeq: this.registrationSeq,
						isLocal: false,
						...(pendingLocalTargetIdentities === undefined ? {} : { pendingLocalTargetIdentities }),
					}
				: {
						senderKey,
						rawTarget: request.target,
						arrivedRegSeq: this.registrationSeq,
						isLocal: true,
						targetIdentity: deliveryTargetIdentity(request.localTarget),
					},
		);
		const handOff = this.handOffs.get(request.message.id);
		if (this.handedOn.delete(request.clientMessage)) {
			const handedOnFrom = handOff?.hold.clientMessage === request.clientMessage ? handOff.hold.arrival : undefined;
			this.handedOnTickets.set(ticket, handedOnFrom ?? ticket.seq);
		}
		if (handOff !== undefined && handOff.ticket === undefined && handOff.hold.clientMessage === request.clientMessage)
			handOff.ticket = ticket;
		const existingProgress = this.sendProgress.get(request.clientMessage);
		const progress: SendProgress = {
			startedAt: existingProgress?.startedAt ?? startedAt,
			clientDeadlineAt: existingProgress?.clientDeadlineAt ?? startedAt + SEND_RESPONSE_TIMEOUT_MS,
			hadProgress: false,
			lastProgressAt: startedAt,
			reportingEnabled: request.localTarget === undefined,
			socket: request.socket,
			messageId: request.message.id,
			...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
			ticket,
			...(request.localTarget !== undefined && request.requirePendingReply ? { requirePendingReplyLocal: true as const } : {}),
		};
		this.sendProgress.set(request.clientMessage, progress);
		this.ticketProgress.set(ticket, progress);
		// #4386: one sender's replies are routed in the order it sent them, so they reach an owner in that order.
		// #4992: a departing replier waits for this queue, so its asks fail only after the replies it sent are queued.
		if (isReleasedReplyCandidate(request)) {
			const replyKey = `reply:${request.from.info.id}`;
			let lane = this.replyLanes.get(replyKey);
			if (lane === undefined) {
				lane = { queued: 0 };
				this.replyLanes.set(replyKey, lane);
			}
			lane.queued += 1;
			if (request.localTarget !== undefined) this.sendOrder.markUnbounded(ticket);
			const queuedBehind = lane.queued > 1;
			if (queuedBehind) {
				progress.waitingOnReplyKey = replyKey;
				progress.reportingEnabled = true;
				this.trackQueuedProgress(senderKey, progress);
				this.syncProgressFromBlocker(progress, this.resolveBlockerProgress(progress, ticket));
				this.scheduleProgressHold(progress, startedAt);
			}
			this.serial(replyKey, async () => {
				if (queuedBehind) this.untrackQueuedProgress(senderKey, progress);
				this.syncProgressFromBlocker(progress, lane.lastProgress);
				progress.waitingOnReplyKey = undefined;
				if (request.localTarget !== undefined) {
					this.stopProgress(progress);
				} else if (progress.hadProgress) {
					this.scheduleProgressHold(progress);
				}
				lane.active = ticket;
				lane.lastProgress = progress;
				try {
					await this.routeSendSafely(request, ticket, true);
				} finally {
					if (lane.active === ticket) lane.active = undefined;
					lane.queued -= 1;
					if (lane.queued <= 0 && this.replyLanes.get(replyKey) === lane) this.replyLanes.delete(replyKey);
				}
			});
		} else {
			void this.routeSendSafely(request, ticket, true);
		}
	}

	private async routeSendSafely(request: RemoteSendRequest, ticket: SendOrderTicket, ownsTicket: boolean): Promise<void> {
		const startedAt = performance.now();
		const openingDeadlineAt = this.returnPathOpeningDeadlineAt(request, startedAt);
		// #5607: a sender or local recipient whose id may have passed to another registration is checked first.
		const owners = this.sendOwnerChecks(request);
		try {
			if (this.closed) return;
			if (request.localTarget !== undefined)
				await this.answerLocalRetry(request, request.localTarget, owners, ticket, openingDeadlineAt);
			else if (owners === undefined) await this.route(request, ticket, openingDeadlineAt);
			else if (await this.senderOwns(request, owners)) {
				this.markRoutingProgress(request);
				await this.route(request, ticket, openingDeadlineAt);
			}
		} catch (error) {
			this.report(error);
			if (this.closed) return;
			// A row that may deliver the message may have been saved: whether it arrives is unknown, not "nothing was sent",
			// and delivering it here as well could deliver it twice.
			if (this.mayHaveSaved.has(request.clientMessage)) {
				this.failOutcomeUnknown(request, SAVED_SEND_STORAGE_UNAVAILABLE_REASON);
				return;
			}
			// Local delivery does not depend on the shared database (spec §8).
			if (request.localTarget !== undefined) {
				const remainingMs = Math.max(0, startedAt + LOCAL_RETRY_LOOKUP_BOUND_MS - performance.now());
				await this.deliverLocally(request, request.localTarget, ticket, remainingMs, openingDeadlineAt);
				return;
			}
			this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
		} finally {
			const progress = this.sendProgress.get(request.clientMessage);
			if (progress !== undefined) this.stopProgress(progress);
			if (ownsTicket) {
				if (ticket.phase !== "committing") this.sendOrder.finish(ticket);
				const waiter = this.waiters.get(request.message.id);
				if (waiter !== undefined) waiter.routed = true;
			}
			if (this.handOffs.get(request.message.id)?.ticket === ticket) this.handOffs.delete(request.message.id);
		}
	}

	private returnPathOpeningDeadlineAt(request: RemoteSendRequest, startedAt: number): number {
		const progress = this.sendProgress.get(request.clientMessage);
		const clientDeadline = progress?.clientDeadlineAt ?? startedAt + SEND_RESPONSE_TIMEOUT_MS;
		const capDeadline = (progress?.startedAt ?? startedAt) + RECIPIENT_SAVE_MAX_WAIT_MS;
		const defaultDeadline = this.host.returnPaths?.openingWaitDeadline() ?? startedAt + RETURN_PATH_OPENING_WAIT_MS;
		const base = request.returnPathDeadlineAt ?? defaultDeadline;
		return Math.min(base, clientDeadline, capDeadline);
	}

	private trackOpening(session: BrokerConnectedSession, finish: (() => void) | undefined): (() => void) | undefined {
		if (finish === undefined) return undefined;
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			this.activeOpenings.delete(release);
			finish();
		};
		this.activeOpenings.set(release, session);
		return release;
	}

	private stopProgress(progress: SendProgress): void {
		progress.reportingEnabled = false;
		progress.stopReporting?.();
	}

	private trackQueuedProgress(senderKey: string, progress: SendProgress): void {
		let set = this.queuedProgress.get(senderKey);
		if (set === undefined) {
			set = new Set();
			this.queuedProgress.set(senderKey, set);
		}
		set.add(progress);
	}

	private untrackQueuedProgress(senderKey: string, progress: SendProgress): void {
		const set = this.queuedProgress.get(senderKey);
		if (set === undefined) return;
		set.delete(progress);
		if (set.size === 0) this.queuedProgress.delete(senderKey);
	}

	/**
	 * Event-driven horizon progress reporter: never arms a timer when there is no store progress or while
	 * `desired = min(startedAt + RECIPIENT_SAVE_MAX_WAIT_MS, lastProgressAt + RECIPIENT_RECEIPT_TIMEOUT_MS)` still
	 * fits inside `clientDeadlineAt - MIN_WAIT_CLIENT_MARGIN_MS`. When an actual store answer advances `desired`
	 * past that margin, schedules at most one timer (bounded by `RECIPIENT_SAVING_REPORT_INTERVAL_MS` and
	 * `clientDeadlineAt - MIN_WAIT_CLIENT_MARGIN_MS`) to extend the sender without ever shrinking an existing hold.
	 */
	private scheduleProgressHold(progress: SendProgress, now = performance.now()): void {
		if (!progress.reportingEnabled || !progress.hadProgress || this.closed) return;
		if (progress.socket.destroyed === true || progress.socket.writableEnded === true) {
			this.stopProgress(progress);
			return;
		}
		const capAt = progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS;
		if (now >= capAt || now >= progress.clientDeadlineAt) {
			this.stopProgress(progress);
			return;
		}
		const desired = Math.min(capAt, progress.lastProgressAt + RECIPIENT_RECEIPT_TIMEOUT_MS);
		if (now >= desired || desired + MIN_WAIT_CLIENT_MARGIN_MS <= progress.clientDeadlineAt) return;
		const guardAt = progress.clientDeadlineAt - MIN_WAIT_CLIENT_MARGIN_MS;
		if (now >= guardAt) {
			const timeoutMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, desired - now);
			if (timeoutMs > 0) {
				progress.stopReporting?.();
				this.sendHoldFrame(progress.socket, progress.messageId, progress.attemptId, timeoutMs, progress);
			}
			return;
		}
		const delayMs = Math.min(RECIPIENT_SAVING_REPORT_INTERVAL_MS, guardAt - now);
		const fireAt = now + delayMs;
		if (progress.scheduledFireAt !== undefined && progress.scheduledFireAt <= fireAt) return;
		progress.stopReporting?.();
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = (): void => {
			active = false;
			if (timer !== undefined) {
				clearTimeout(timer);
				timer = undefined;
			}
			if (progress.stopReporting === stop) {
				progress.stopReporting = undefined;
				progress.scheduledFireAt = undefined;
			}
			this.progressStops.delete(stop);
		};
		progress.stopReporting = stop;
		progress.scheduledFireAt = fireAt;
		this.progressStops.add(stop);
		timer = setTimeout(() => {
			if (!active || !progress.reportingEnabled || this.closed) {
				stop();
				return;
			}
			stop();
			if (progress.socket.destroyed === true || progress.socket.writableEnded === true) {
				progress.reportingEnabled = false;
				return;
			}
			const tickNow = performance.now();
			const tickCapAt = progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS;
			if (tickNow >= tickCapAt || tickNow >= progress.clientDeadlineAt) {
				progress.reportingEnabled = false;
				return;
			}
			const tickDesired = Math.min(tickCapAt, progress.lastProgressAt + RECIPIENT_RECEIPT_TIMEOUT_MS);
			if (tickNow >= tickDesired || tickDesired + MIN_WAIT_CLIENT_MARGIN_MS <= progress.clientDeadlineAt) return;
			const timeoutMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, tickDesired - tickNow);
			if (timeoutMs > 0) {
				this.sendHoldFrame(progress.socket, progress.messageId, progress.attemptId, timeoutMs, progress);
			}
		}, delayMs);
		timer.unref?.();
	}

	private resolveBlockerProgress(progress: SendProgress, ticket?: SendOrderTicket): SendProgress | undefined {
		let curProgress: SendProgress | undefined = progress;
		let curTicket: SendOrderTicket | undefined = ticket;
		let blocker: SendProgress | undefined;
		for (let hops = 0; hops < 64 && curProgress !== undefined; hops++) {
			let nextTicket: SendOrderTicket | undefined;
			if (curProgress.waitingOnReplyKey !== undefined) {
				const lane = this.replyLanes.get(curProgress.waitingOnReplyKey);
				if (lane?.active !== undefined) {
					nextTicket = lane.active;
				} else {
					return lane?.lastProgress ?? blocker;
				}
			} else if (curTicket !== undefined) {
				nextTicket = this.sendOrder.blockingTicket(curTicket);
			}
			if (nextTicket === undefined || (curTicket !== undefined && nextTicket.seq >= curTicket.seq)) {
				return blocker;
			}
			curTicket = nextTicket;
			curProgress = this.ticketProgress.get(nextTicket);
			if (curProgress !== undefined) blocker = curProgress;
		}
		return blocker;
	}

	private syncProgressFromBlocker(progress: SendProgress, blocker: SendProgress | undefined): void {
		if (blocker === undefined || !blocker.hadProgress) return;
		progress.hadProgress = true;
		if (blocker.lastProgressAt > progress.lastProgressAt) {
			progress.lastProgressAt = blocker.lastProgressAt;
		}
	}

	private notifyQueuedProgress(senderKey: string, source: SendProgress, now: number): void {
		const queued = this.queuedProgress.get(senderKey);
		if (queued === undefined) return;
		for (const waiting of queued) {
			if (!waiting.reportingEnabled) continue;
			const blocker = this.resolveBlockerProgress(waiting, waiting.ticket);
			if (blocker !== source) continue;
			this.syncProgressFromBlocker(waiting, source);
			this.scheduleProgressHold(waiting, now);
		}
	}

	private markRoutingProgress(request: RemoteSendRequest): void {
		this.storeAnswered();
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined) {
			const now = performance.now();
			progress.hadProgress = true;
			if (now > progress.lastProgressAt) progress.lastProgressAt = now;
			this.scheduleProgressHold(progress, now);
			this.notifyQueuedProgress(deliveryTargetIdentity(request.from), progress, now);
		}
	}

	private sendHoldFrame(
		socket: BrokerConnectedSession["socket"],
		messageId: string,
		attemptId: string | undefined,
		timeoutMs: number,
		deadline: { clientDeadlineAt: number },
	): void {
		const nextDeadline = performance.now() + timeoutMs + HELD_SEND_GRACE_MS;
		if (nextDeadline > deadline.clientDeadlineAt) deadline.clientDeadlineAt = nextDeadline;
		this.host.write(socket, {
			type: "send_held",
			messageId,
			...(attemptId === undefined ? {} : { attemptId }),
			timeoutMs,
		});
	}

	private extendBeforeLocalReceiptWait(request: RemoteSendRequest, target: BrokerConnectedSession): void {
		if (target.acknowledgesReceipt !== true || !this.sameLocalTarget(target)) return;
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress === undefined) return;
		const now = performance.now();
		const remaining = Math.max(0, progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS - now);
		const waitMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, remaining);
		if (waitMs > 0 && progress.clientDeadlineAt - (now + waitMs) < MIN_WAIT_CLIENT_MARGIN_MS) {
			this.sendHoldFrame(request.socket, request.message.id, request.attemptId, waitMs, progress);
		}
	}

	/** Wait for strictly earlier remote/local sends to `options.targetIdentity`, inheriting blocker store progress. */
	private async waitForEarlierRemote(
		request: RemoteSendRequest,
		ticket: SendOrderTicket,
		options: WaitForEarlierOptions,
	): Promise<void> {
		const wait = this.sendOrder.waitForEarlier(ticket, options);
		if (wait === undefined) return;
		const senderKey = ticket.senderKey;
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined) {
			this.trackQueuedProgress(senderKey, progress);
			this.syncProgressFromBlocker(progress, this.resolveBlockerProgress(progress, ticket));
			this.scheduleProgressHold(progress);
		}
		try {
			await wait;
		} finally {
			if (progress !== undefined) this.untrackQueuedProgress(senderKey, progress);
		}
		const lastBlocker = this.sendOrder.lastBlockingTicket(ticket);
		if (progress !== undefined && lastBlocker !== undefined) {
			this.syncProgressFromBlocker(progress, this.ticketProgress.get(lastBlocker));
			this.scheduleProgressHold(progress);
		}
	}

	/** Latest monotonic store-progress timestamp for `earlier` or its upstream blocker chain, if any. */
	private blockerProgressAt(earlier: SendOrderTicket): number | undefined {
		const own = this.ticketProgress.get(earlier);
		if (own === undefined) return undefined;
		let latest = own.hadProgress ? own.lastProgressAt : undefined;
		const upstream = this.resolveBlockerProgress(own, earlier);
		if (upstream !== undefined && upstream.hadProgress) {
			latest = latest === undefined ? upstream.lastProgressAt : Math.max(latest, upstream.lastProgressAt);
		}
		const active = upstream ?? own;
		if (
			latest === undefined &&
			active.requirePendingReplyLocal === true &&
			active.waitingOnReplyKey === undefined &&
			this.storeAnsweredAt >= active.startedAt
		) {
			latest = this.storeAnsweredAt;
		}
		return latest;
	}

	/**
	 * Store-silence window for a plain local send waiting on `earlier`. A local `requirePendingReply` reply has a
	 * `PRESENCE_REGISTRATION_BOUND_MS` shared-route adoption budget, so once the shared store is proven responsive a
	 * single contended write (> 300 ms) must not let later plain sends overtake it; soft replies and unsettled outbox
	 * retries keep `LOCAL_RETRY_LOOKUP_BOUND_MS`.
	 */
	private localBlockerSilenceMs(earlier: SendOrderTicket): number {
		const own = this.ticketProgress.get(earlier);
		if (own === undefined) return LOCAL_RETRY_LOOKUP_BOUND_MS;
		const active = this.resolveBlockerProgress(own, earlier) ?? own;
		return active.requirePendingReplyLocal === true ? PRESENCE_REGISTRATION_BOUND_MS : LOCAL_RETRY_LOOKUP_BOUND_MS;
	}

	/** Wait for strictly earlier sends from the same sender to `target` before performing a local commit. */
	private async waitForEarlierLocal(
		ticket: SendOrderTicket,
		target: BrokerConnectedSession,
		localBound?: Promise<"expired">,
		localBoundExpired?: boolean,
	): Promise<void> {
		const entry = this.presence.get(target);
		const names: string[] = [];
		if (target.info.name !== undefined) names.push(target.info.name);
		if (target.registrationName !== undefined && target.registrationName !== target.info.name)
			names.push(target.registrationName);
		const aliases: string[] = [];
		if (entry?.awaits !== undefined) aliases.push(entry.awaits.id);
		if (entry?.alias !== undefined) aliases.push(entry.alias.intercomSessionId);
		const targetMatch: TargetMatchInfo = {
			sessionId: target.info.id,
			...(names.length === 0 ? {} : { names }),
			...(target.registrationReturnAddress === undefined
				? {}
				: { atomicSessionId: target.registrationReturnAddress }),
			...(aliases.length === 0 ? {} : { aliases }),
		};
		const hasBound = localBound !== undefined || localBoundExpired === true;
		const ownProgress = hasBound ? this.ticketProgress.get(ticket) : undefined;
		const wait = this.sendOrder.waitForEarlier(ticket, {
			targetIdentity: deliveryTargetIdentity(target),
			...(entry === undefined ? {} : { targetRegSeq: entry.registeredSeq }),
			...(entry?.awaits === undefined ? {} : { awaitedId: entry.awaits.id }),
			...(entry?.alias === undefined ? {} : { aliasId: entry.alias.intercomSessionId }),
			targetMatch,
			...(localBound === undefined ? {} : { localBound }),
			...(localBoundExpired === true ? { localBoundExpired: true } : {}),
			...(hasBound
				? {
						blockerProgressAt: (earlier) => this.blockerProgressAt(earlier),
						progressSilenceMs: (earlier) => this.localBlockerSilenceMs(earlier),
						maxLocalWaitUntil: (ownProgress?.startedAt ?? performance.now()) + PRESENCE_REGISTRATION_BOUND_MS,
					}
				: {}),
		});
		if (wait !== undefined) await wait;
	}

	/**
	 * #6637: a send to a session here goes after its sender's earlier sends to that session still in the shared outbox
	 * (sent while it was offline or on another broker, and answered): it waits until this broker has written each of them
	 * to the session, or each settled otherwise. A wait bounded by the local lookup's bound let it overtake them whenever the
	 * session's registration and first claim took longer, as on a far-away database, or the claim found the rows still
	 * held by the broker the session left. Only a sender with an unsettled outbox send to the session ever waits. The
	 * sender is held meanwhile, and refused as retryable at the save cap. True to take the local path; false when the
	 * send was answered or the router closed.
	 */
	private async waitForEarlierOutboxSends(
		request: RemoteSendRequest,
		senderKey: string,
		target: BrokerConnectedSession,
	): Promise<boolean> {
		const identity = deliveryTargetIdentity(target);
		const pair = outboxPairKey(senderKey, identity);
		if (!this.unsettledOutboxPairs.has(pair)) return true;
		const earlier = new Set<string>();
		for (const waiter of this.waiters.values())
			if (
				waiter.routed === true &&
				waiter.messageId !== request.message.id &&
				outboxPairKey(waiter.senderKey, waiter.targetIdentity) === pair
			)
				earlier.add(waiter.messageId);
		const written = (): boolean => {
			for (const messageId of earlier)
				if (!this.waiters.has(messageId) || this.inflight.get(messageId)?.session === target) earlier.delete(messageId);
			return earlier.size === 0;
		};
		if (written()) return true;
		// A registration's first scan is still to come; otherwise a scan that ended without them looks again now.
		if (!this.initialScans.has(identity)) void this.scanIdentity(identity);
		const progress = this.sendProgress.get(request.clientMessage);
		const startedAt = progress?.startedAt ?? performance.now();
		const deadline = { clientDeadlineAt: progress?.clientDeadlineAt ?? startedAt + SEND_RESPONSE_TIMEOUT_MS };
		const capAt = startedAt + RECIPIENT_SAVE_MAX_WAIT_MS;
		while (!this.closed && !written()) {
			// A session that left takes the local path's fallback, which routes the send through the outbox behind them.
			if (this.host.sessions.get(target.info.id) !== target) return true;
			const now = performance.now();
			if (now >= capAt) {
				this.fail(request, EARLIER_SENDS_UNDELIVERED_REASON);
				return false;
			}
			const guardAt = deadline.clientDeadlineAt - MIN_WAIT_CLIENT_MARGIN_MS;
			if (now >= guardAt) {
				this.sendHoldFrame(
					request.socket,
					request.message.id,
					request.attemptId,
					Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, capAt - now),
					deadline,
				);
				if (progress !== undefined) progress.clientDeadlineAt = deadline.clientDeadlineAt;
				continue;
			}
			await new Promise<void>((resolve) => {
				const wake = (): void => {
					clearTimeout(timer);
					this.outboxSendWatchers.delete(wake);
					resolve();
				};
				const timer = setTimeout(wake, Math.min(capAt, guardAt) - now);
				timer.unref?.();
				this.outboxSendWatchers.add(wake);
			});
		}
		return !this.closed;
	}

	/** #6637: an outbox send was written to its recipient here or settled, or a recipient left: waits look again. */
	private outboxSendsChanged(): void {
		for (const wake of [...this.outboxSendWatchers]) wake();
	}

	/**
	 * Hand a local send back to `handleBrokerSend` while capturing any synchronous re-entrant fallback into
	 * `routeSend` (e.g. if the local target disconnected, was fenced, or lost an alias mid-lookup) so the fallback
	 * runs in place on the same order ticket without self-deadlock or priority inversion.
	 */
	private async commitLocalNotFound(
		request: RemoteSendRequest,
		ticket: SendOrderTicket,
		openingDeadlineAt?: number,
	): Promise<void> {
		if (this.closed) return;
		if (request.localTarget !== undefined && openingDeadlineAt !== undefined) {
			await this.awaitLocalReturnPathIfRefused(request, request.localTarget, ticket, openingDeadlineAt);
			if (this.closed) return;
			this.extendBeforeLocalReceiptWait(request, request.localTarget);
		}
		const frame: { readonly clientMessage: SendClientMessage; reentrant?: RemoteSendRequest } = {
			clientMessage: request.clientMessage,
		};
		const previous = this.activeLocalCommit;
		this.activeLocalCommit = frame;
		try {
			request.notFound();
		} finally {
			this.activeLocalCommit = previous;
		}
		if (frame.reentrant !== undefined && !this.closed) {
			this.sendOrder.reenterRemote(ticket);
			const progress = this.sendProgress.get(frame.reentrant.clientMessage);
			if (progress !== undefined && frame.reentrant.localTarget === undefined) {
				progress.reportingEnabled = true;
				if (progress.hadProgress) this.scheduleProgressHold(progress);
			}
			await this.routeSendSafely(frame.reentrant, ticket, false);
			return;
		}
		// `handleBrokerSend` schedules `afterDurable(forward)` on `deliveredMessages.durable()` and returns synchronously.
		// Mark `ticket` as `"committing"` so consecutive plain local sends still join the same fsync batch while later
		// outbox/unbounded/remote sends wait until `forward()` has written to `target.socket` before overtaking it.
		const pendingDurable = this.host.deliveredMessages.durable?.();
		if (pendingDurable !== undefined && !this.closed) {
			this.sendOrder.markCommitting(ticket);
			const finishTicket = (): void => {
				this.sendOrder.finish(ticket);
			};
			void pendingDurable.then(finishTicket, finishTicket);
		}
	}

	/**
	 * Keep `ticket` in place while a local cross-group send waits for a matching in-flight return-path opening, so the
	 * send never releases its SendOrderGate slot early or re-enters `routeSend` for a second outbox lookup.
	 */
	private async awaitLocalReturnPathIfRefused(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		ticket: SendOrderTicket,
		openingDeadlineAt: number,
	): Promise<void> {
		const returnPaths = this.host.returnPaths;
		if (
			returnPaths === undefined ||
			request.requirePendingReply ||
			request.supervisorSend ||
			request.returnPathArrivalSeq === undefined ||
			!mayUseReturnPath(request.message, request.supervisorSend, request.from)
		)
			return;
		const isCrossGroupRefusal = (): boolean => {
			if (reachesSession(request.from, target.info)) return false;
			if (
				isVerticalBypass({
					replyTo: request.message.replyTo,
					sender: request.from.info,
					target: target.info,
					supervisorCache: this.host.supervisorCache,
				})
			)
				return false;
			if (
				request.message.replyTo !== undefined &&
				this.host.pendingQuestions.matchesReply(request.from.info.id, target.info.id, request.message.replyTo)
			)
				return false;
			return !returnPaths.allows(request.from, returnPathParty(target), request.message.id);
		};
		const targetParty = returnPathParty(target);
		if (!isCrossGroupRefusal() || !returnPaths.hasPendingOpening(request.from, targetParty, request.returnPathArrivalSeq))
			return;
		this.sendOrder.markUnbounded(ticket);
		while (!this.closed && isCrossGroupRefusal()) {
			const outcome = await this.awaitReturnPathOpening(
				request.from,
				targetParty,
				request.returnPathArrivalSeq,
				openingDeadlineAt,
			);
			if (this.closed || outcome !== "settled") return;
		}
	}

	/**
	 * A send to a session here that the shared database failed for is delivered locally. #5607: a reply that this
	 * broker's own routes say answers an ask to its sender's alias goes out as from that alias while the alias is
	 * confirmed its own, and is refused as retryable while it is not: the database that could confirm it failed.
	 */
	private async deliverLocally(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		ticket: SendOrderTicket,
		remainingBoundMs: number,
		openingDeadlineAt: number,
	): Promise<void> {
		let bound: ReturnType<typeof setTimeout> | undefined;
		let boundExpired = remainingBoundMs <= 0;
		const expired =
			boundExpired
				? Promise.resolve("expired" as const)
				: new Promise<"expired">((resolve) => {
						bound = setTimeout(() => {
							boundExpired = true;
							resolve("expired");
						}, remainingBoundMs);
						bound.unref?.();
					});
		try {
			await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
		} finally {
			clearTimeout(bound);
		}
		if (this.closed) return;
		const replyTo = request.message.replyTo;
		const alias = this.replyAlias(request);
		const pending = this.host.pendingQuestions;
		if (replyTo === undefined || alias === undefined || pending.matchesReply(request.from.info.id, target.info.id, replyTo)) {
			this.extendBeforeLocalReceiptWait(request, target);
			return this.commitLocalNotFound(request, ticket, openingDeadlineAt);
		}
		// Only the database that failed could show an ask to the alias that no route here names: a reply that must answer
		// an open ask is refused as retryable, not for good.
		if (!pending.matchesReply(alias.id, target.info.id, replyTo)) {
			if (request.requirePendingReply) return this.refuseRouteUnavailable(request);
			this.extendBeforeLocalReceiptWait(request, target);
			return this.commitLocalNotFound(request, ticket, openingDeadlineAt);
		}
		const sending = this.answeringAsHeld(request, alias);
		if (sending === UNCERTAIN_ALIAS) return this.refuseRouteUnavailable(request);
		const chosen = sending ?? request;
		this.extendBeforeLocalReceiptWait(chosen, target);
		await this.commitLocalNotFound(chosen, ticket, openingDeadlineAt);
	}

	/** Whether this broker's own routes authorize `request`'s reply to `target`. */
	private routedHere(request: RemoteSendRequest, target: BrokerConnectedSession): boolean {
		const replyTo = request.message.replyTo;
		return (
			replyTo !== undefined && this.host.pendingQuestions.matchesReply(request.from.info.id, target.info.id, replyTo)
		);
	}

	/**
	 * #5607: a send through the shared state goes out under its sender's id only once the store confirms the id is still
	 * the sender's; it needs the store anyway. A store that does not answer within `SESSION_ID_CLAIM_BOUND_MS` fails it as
	 * an unreachable store does; a sender that lost its id was disconnected here, and nothing goes out for it.
	 */
	private async senderOwns(request: RemoteSendRequest, owners: SendOwnerChecks): Promise<boolean> {
		const verdict = (await this.sendVerdicts(owners, SESSION_ID_CLAIM_BOUND_MS)).sender;
		if (verdict === "own") return true;
		if (verdict === "unknown")
			this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
		return false;
	}

	private awaitReturnPathOpeningForTarget(
		from: BrokerConnectedSession,
		target: string,
		beforeSeq: number | undefined,
		deadlineAt: number,
	): Promise<ReturnPathOpeningWaitOutcome | "none"> {
		if (this.closed || beforeSeq === undefined || this.host.returnPaths === undefined) return Promise.resolve("none");
		return new Promise<ReturnPathOpeningWaitOutcome | "none">((resolve) => {
			const waited = this.host.returnPaths!.whenOpeningForTarget(from, target, beforeSeq, deadlineAt, resolve);
			if (!waited) resolve("none");
		});
	}

	private awaitReturnPathOpening(
		from: BrokerConnectedSession,
		target: ReturnPathParty,
		beforeSeq: number | undefined,
		deadlineAt: number,
	): Promise<ReturnPathOpeningWaitOutcome | "none"> {
		if (this.closed || beforeSeq === undefined || this.host.returnPaths === undefined) return Promise.resolve("none");
		return new Promise<ReturnPathOpeningWaitOutcome | "none">((resolve) => {
			const waited = this.host.returnPaths!.whenOpening(from, target, beforeSeq, deadlineAt, resolve);
			if (!waited) resolve("none");
		});
	}

	private async route(request: RemoteSendRequest, ticket: SendOrderTicket, openingDeadlineAt: number): Promise<void> {
		if (request.message.replyTo !== undefined) {
			const settling = [...this.settling];
			if (settling.length > 0) {
				const answeredBefore = this.storeAnsweredAt;
				await Promise.all(settling);
				if (this.storeAnsweredAt > answeredBefore) this.markRoutingProgress(request);
			}
		}
		if (this.closed) return;
		if (await this.routeReleasedReply(request, undefined, ticket)) return;
		if (this.closed) return;
		if (await this.holdBehindEarlierHold(request, ticket)) return;
		if (this.closed) return;
		const from = request.from;
		const leases = this.state.leases;
		// Presences are stored with every string well formed (#6560): a target ending in half a surrogate pair names them
		// as their stored strings do.
		const target = request.target.toWellFormed();
		for (;;) {
			// Only the presences the target may name, by index, where the store can (#6560): what follows resolves the
			// target among those alone, as it would among every live presence.
			const candidates =
				leases.listLiveFor === undefined
					? leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS)
					: leases.listLiveFor(target, BROKER_LEASE_STALE_AFTER_MS);
			const live = (await candidates).filter(
				(lease) =>
					lease.subject.kind === "presence" &&
					lease.holderId !== this.brokerId &&
					!this.host.sessions.has(lease.subject.session.id),
			);
			if (this.closed) return;
			this.markRoutingProgress(request);
			const presenceOf = (lease: LeaseState) => lease.subject as RecipientPresenceSubject;
			// #5607: a plain send to an id a session holds as an alias reaches that session.
			const plain = isPlainSend(request);
			const exact =
				live.find((lease) => presenceOf(lease).session.id === target) ??
				(plain && request.exactTarget !== true ? await this.aliasHolder(live, target) : undefined);
			if (this.closed) return;
			let resolved: LeaseState | undefined = exact;
			if (resolved === undefined && request.exactTarget !== true) {
				const replyAuthorized = await this.replyAuthorizedTargets(
					request,
					live.map((lease) => presenceOf(lease).session.id),
				);
				if (this.closed) return;
				const visible = live.filter((lease) => {
					const info = presenceOf(lease).session;
					return (
						reachesSession(from, info) ||
						(request.supervisorSend && info.id === from.supervisorId) ||
						replyAuthorized.has(info.id)
					);
				});
				const nonAgentNamed = visible.some(
					(lease) =>
						!isAgentRecipient(presenceOf(lease).session) &&
						presenceOf(lease).session.name?.toLowerCase() === target.toLowerCase(),
				);
				const agents = visible.filter((lease) => isAgentRecipient(presenceOf(lease).session));
				const infos = agents.map((lease) => presenceOf(lease).session);
				let resolution: SessionTargetResolution = resolveSessionTarget(infos, target);
				if (resolution.kind === "not_found") {
					resolution = resolveSessionTargetByHostSessionId(infos, target, (info) => {
						const lease = agents.find((candidate) => presenceOf(candidate).session === info);
						return lease === undefined
							? undefined
							: returnAddressOf(presenceOf(lease).targetIdentity)?.toWellFormed();
					});
				}
				// A sender this one holds a return path to answers to its name only when nothing visible does.
				const answerable =
					resolution.kind === "not_found"
						? live.filter(
								(lease) =>
									isAgentRecipient(presenceOf(lease).session) &&
									!agents.includes(lease) &&
									this.holdsReturnPath(request, {
										sessionId: presenceOf(lease).session.id,
										identity: stableIdentity(presenceOf(lease).targetIdentity),
									}),
							)
						: [];
				if (answerable.length > 0) {
					const answered = resolveSessionTarget(
						answerable.map((lease) => presenceOf(lease).session),
						target,
					);
					if (answered.kind !== "not_found") {
						resolution = answered;
						agents.push(...answerable);
					}
				}
				if (resolution.kind === "resolved") {
					const session = resolution.session;
					resolved = agents.find((lease) => presenceOf(lease).session === session);
				} else if (resolution.kind !== "not_found") {
					this.fail(request, sessionTargetFailureReason(request.clientMessage.to, resolution));
					return;
				} else if (nonAgentNamed) {
					this.fail(request, NON_AGENT_RECIPIENT_REFUSAL);
					return;
				}
			}
			// A presence whose id is bound to another session's return address (from a broker that grants ids without
			// binding them) is not that session: what is addressed to the id waits for the session it is bound to.
			if (resolved !== undefined) {
				const holds = await this.holdsSessionId(
					presenceOf(resolved).session.id,
					returnAddressOf(presenceOf(resolved).targetIdentity),
				);
				if (this.closed) return;
				this.markRoutingProgress(request);
				if (!holds) resolved = undefined;
			}
			if (resolved === undefined && request.exactTarget === true) {
				request.notFound();
				return;
			}
			if (resolved !== undefined) {
				const subject = presenceOf(resolved);
				await this.deliverThroughOutbox(
					request,
					{
						identity: subject.targetIdentity,
						sessionId: subject.session.id,
						groups: sessionGroups(subject.session),
						gates: subject.session,
						hostBrokerId: resolved.holderId,
					},
					ticket,
					openingDeadlineAt,
					{
						sessionId: subject.session.id,
						...(subject.session.name === undefined ? {} : { names: [subject.session.name] }),
						...(returnAddressOf(subject.targetIdentity) === undefined
							? {}
							: { atomicSessionId: returnAddressOf(subject.targetIdentity) }),
						...(subject.aliases === undefined || subject.aliases.length === 0
							? {}
							: { aliases: subject.aliases.map((alias) => alias.id) }),
					},
				);
				return;
			}
			if (!request.supervisorSend && !request.requirePendingReply && request.expectedRecipientId === undefined) {
				if (await this.holdForRemoteReservation(request, ticket)) return;
				if (this.closed) return;
				this.markRoutingProgress(request);
			}
			const known = await this.resolveKnownSession(request);
			if (this.closed) return;
			this.markRoutingProgress(request);
			if (known === "answered") return;
			if (known !== undefined) {
				await this.deliverThroughOutbox(
					request,
					{
						identity: known.targetIdentity,
						sessionId: known.intercomSessionId,
						groups: new Set(known.groups),
						gates: known,
					},
					ticket,
					openingDeadlineAt,
					{
						sessionId: known.intercomSessionId,
						...(known.name === undefined ? {} : { names: [known.name] }),
						...(known.atomicSessionId === undefined ? {} : { atomicSessionId: known.atomicSessionId }),
						...(known.aliasSessionId === undefined ? {} : { aliases: [known.aliasSessionId] }),
					},
				);
				return;
			}
			// Refusal path only: after all visible/remote/known resolution found nothing, wait up to the per-send bound if
			// a matching cross-group opening handed over before this send arrived is still settling.
			if (
				!request.requirePendingReply &&
				mayUseReturnPath(request.message, request.supervisorSend, from) &&
				request.returnPathArrivalSeq !== undefined
			) {
				const outcome = await this.awaitReturnPathOpeningForTarget(
					from,
					request.target,
					request.returnPathArrivalSeq,
					openingDeadlineAt,
				);
				if (this.closed) return;
				if (outcome === "settled") {
					// If the settled opening was from a local session on this broker, deliver locally while keeping `ticket`.
					const localAnswerable = (this.host.returnPaths?.answerable(from) ?? []).filter((session) =>
						isAgentRecipient(session.info),
					);
					const localMatch = resolveSessionTarget(
						localAnswerable.map((session) => session.info),
						request.target,
					);
					if (localMatch.kind === "resolved") {
						const localSession = this.host.sessions.get(localMatch.session.id);
						if (localSession !== undefined) {
							await this.waitForEarlierLocal(ticket, localSession);
							if (this.closed) return;
							this.extendBeforeLocalReceiptWait(request, localSession);
							await this.commitLocalNotFound(request, ticket);
							return;
						}
					}
					continue;
				}
			}
			if (this.closed) return;
			request.notFound();
			return;
		}
	}

	/** #4386: a reply to a released asker's question goes to the asker's owner, once; true when it was one. */
	private async routeReleasedReply(
		request: RemoteSendRequest,
		answered?: ReleasedAskRecord,
		ticket?: SendOrderTicket,
	): Promise<boolean> {
		const decision = await decideReleasedAskerReply(this.state, request, answered);
		if (decision === undefined) return false;
		switch (decision.kind) {
			case "refused":
				this.failReleasedReply(request, decision.error);
				return true;
			case "deliver": {
				// Released-child replies are already strictly ordered per sender by `serial("reply:...")` (#4386),
				// and non-reply sends never commit to a `released-reply:*` target: resolve the ticket target so
				// unrelated later sends do not wait, and never stall behind unrelated still-resolving plain sends.
				if (ticket !== undefined) {
					this.sendOrder.markUnbounded(ticket);
					this.sendOrder.resolveTarget(ticket, `released-reply:${decision.owner.identity}`);
					if (this.closed) return true;
				}
				await this.sendReleasedReply(request, decision);
				return true;
			}
		}
	}

	/**
	 * #4997: a reply to a session on this broker, whose ask this broker's own routes do not know: an ask delivered while
	 * its peers were on different brokers, or kept while one was away, has its route in the shared state. Both peers are
	 * here now, so the route becomes this broker's own, and the shared one is settled, so the ask has one outcome.
	 */
	/**
	 * #4997: a reply to a session here that no route authorizes, here or in the shared state, while a broker that may
	 * keep its ask's route is down, is refused as retryable rather than by the local path's final refusal. True when
	 * the reply was answered. #5607: `decisionStartedAt` is when the lookup of its ask's route in the shared state
	 * began (`adoptSharedRouteWithin`); both lookups together end within `PRESENCE_REGISTRATION_BOUND_MS` of it, so the
	 * reply, and the next reply its sender queued behind it, are answered before the sender stops waiting.
	 */
	private sameLocalTarget(target: BrokerConnectedSession): boolean {
		const current = this.host.sessions.get(target.info.id);
		return current !== undefined && deliveryTargetIdentity(current) === deliveryTargetIdentity(target);
	}

	private async routeUnreachable(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		decisionStartedAt: number,
	): Promise<boolean> {
		const replyTo = request.message.replyTo;
		if (!request.requirePendingReply || replyTo === undefined) return false;
		if (!this.sameLocalTarget(target)) return false;
		if (this.host.pendingQuestions.matchesReply(request.from.info.id, target.info.id, replyTo)) return false;
		// A retry of a reply already delivered here is answered by the local path.
		if (this.host.deliveredMessages.lookupForTarget(request.message.id, request.signature, deliveryTargetIdentity(target)) !== "miss")
			return false;
		const asker = { sessionId: target.info.id, identity: deliveryTargetIdentity(target) };
		const elsewhere = this.routeMayBeElsewhere(request, asker.sessionId, asker.identity).catch((error: Error) => {
			this.report(error);
			return true;
		});
		// A shared database that stops answering leaves the reply undecided: it is refused as retryable, once, within the
		// bound, so neither it nor the sender's later replies wait on that database for good. It authorizes nothing.
		const remainingMs = Math.max(0, decisionStartedAt + PRESENCE_REGISTRATION_BOUND_MS - performance.now());
		let bound: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<"expired">((resolve) => {
			bound = setTimeout(() => resolve("expired"), remainingMs);
			bound.unref?.();
		});
		try {
			const decided = await Promise.race([elsewhere, expired]);
			if (decided === false) return false;
		} finally {
			clearTimeout(bound);
		}
		this.refuseRouteUnavailable(request);
		return true;
	}

	private isRestoredFencedFor(request: RemoteSendRequest, target: BrokerConnectedSession): boolean {
		const replyTo = request.message.replyTo;
		if (replyTo === undefined) return false;
		if (this.host.pendingQuestions.isRestoredFenced(request.from.info.id, target.info.id, replyTo)) return true;
		const alias = this.replyAlias(request);
		return alias !== undefined && this.host.pendingQuestions.isRestoredFenced(alias.id, target.info.id, replyTo);
	}

	/**
	 * The send to deliver locally: `request`, or (#5607) `request` answering as its sender's alias; `UNCERTAIN_ALIAS`
	 * when only an ask to an alias whose ownership is not confirmed now would authorize it.
	 */
	private async adoptSharedRouteWithin(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
	): Promise<
		RemoteSendRequest | SharedRouteReply | typeof UNCERTAIN_ALIAS | typeof UNCERTAIN_ROUTE | typeof ENDED_ROUTE
	> {
		const late = { abandoned: false };
		const adopted = this.adoptSharedRoute(request, target, late);
		// A reply that must answer an open ask can only be authorized by the shared state when this broker's routes do not
		// authorize it, so it waits for that state longer than a send the local path delivers anyway.
		const boundMs =
			request.requirePendingReply || this.isRestoredFencedFor(request, target)
				? PRESENCE_REGISTRATION_BOUND_MS
				: LOCAL_RETRY_LOOKUP_BOUND_MS;
		let bound: ReturnType<typeof setTimeout> | undefined;
		const expired = new Promise<"expired">((resolve) => {
			bound = setTimeout(() => resolve("expired"), boundMs);
			bound.unref?.();
		});
		try {
			const settled = await Promise.race([adopted, expired]);
			if (settled !== "expired") return settled;
			// The send takes the local path now: a route found later is left where it is, for a retry to find.
			late.abandoned = true;
			adopted.catch((error: Error) => this.report(error));
			// A fenced restored route must never fall through to local authorization before shared withdrawal resolves.
			if (this.isRestoredFencedFor(request, target)) return UNCERTAIN_ROUTE;
		} catch (error) {
			this.report(error);
			if (this.isRestoredFencedFor(request, target)) return UNCERTAIN_ROUTE;
			// #4997, #5607: a reply that must answer an open ask, whose route only the shared database that failed
			// could show, is refused as retryable (`route_unavailable`), never for good. A retry of a reply already
			// delivered locally still falls through to the local delivery cache.
			if (
				request.requirePendingReply &&
				!this.routedHere(request, target) &&
				this.host.deliveredMessages.lookupForTarget(
					request.message.id,
					request.signature,
					deliveryTargetIdentity(target),
				) === "miss"
			)
				return UNCERTAIN_ROUTE;
		} finally {
			clearTimeout(bound);
		}
		return request;
	}

	private async adoptSharedRoute(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		late: { readonly abandoned: boolean },
	): Promise<
		RemoteSendRequest | SharedRouteReply | typeof UNCERTAIN_ALIAS | typeof UNCERTAIN_ROUTE | typeof ENDED_ROUTE
	> {
		const replyTo = request.message.replyTo;
		if (replyTo === undefined || !this.sameLocalTarget(target)) return request;
		// #5607: an ask to the id its sender holds as an alias, received under that id, is answered as that id.
		const alias = this.replyAlias(request);
		const repliers = alias === undefined ? [request.from.info.id] : [request.from.info.id, alias.id];
		const answering = (replier: string) =>
			replier === request.from.info.id || late.abandoned || alias === undefined
				? request
				: (this.answeringAsHeld(request, alias) ?? request);
		const routedHere = () =>
			repliers.find((replier) => this.host.pendingQuestions.matchesReply(replier, target.info.id, replyTo));
		const here = routedHere();
		if (here !== undefined && alias !== undefined && here === alias.id) await this.confirmAlias(request, alias);
		if (here !== undefined) return answering(here);
		// An ask whose route is still moving there from this broker is in the shared state once that move is done.
		const settling = [...this.settling];
		if (settling.length > 0) {
			const answeredBefore = this.storeAnsweredAt;
			await Promise.all(settling);
			if (this.storeAnsweredAt > answeredBefore) this.markRoutingProgress(request);
		}
		const moved = routedHere();
		if (moved !== undefined && alias !== undefined && moved === alias.id) await this.confirmAlias(request, alias);
		if (moved !== undefined) return answering(moved);
		let ended = false;
		for (const replySenderSessionId of repliers) {
			const route = { replySenderSessionId, replyTargetSessionId: target.info.id, replyTo };
			const matched = await this.state.pendingAsks.matchesReply(route);
			this.markRoutingProgress(request);
			if (matched.status === "ended") {
				ended = true;
				continue;
			}
			if (matched.status !== "match" && matched.status !== "claimed") continue;
			if (alias !== undefined && replySenderSessionId === alias.id) await this.confirmAlias(request, alias);
			if (late.abandoned || !this.sameLocalTarget(target)) return request;
			// Another reply holds the route: refused as retryable until that settles.
			if (matched.status === "claimed") return UNCERTAIN_ROUTE;
			if (!(await this.holdsSessionId(target.info.id, target.registrationReturnAddress))) {
				const entry = this.presence.get(target);
				if (entry !== undefined) this.lostSessionId(target, entry);
				return request;
			}
			const sending = answering(replySenderSessionId);
			// Its alias lost meanwhile authorizes nothing; one held unconfirmed leaves the shared route where it is.
			if (sending === UNCERTAIN_ALIAS || (sending === request && replySenderSessionId !== request.from.info.id))
				return sending;
			// The route stays shared. The reply claims it in the write that queues it, and is handed over from the
			// outbox, as a reply from another broker would be: one owner decides the ask's outcome either way.
			return { shared: sending };
		}
		if (ended) return ENDED_ROUTE;
		if (repliers.some((replier) => this.host.pendingQuestions.isRestoredFenced(replier, target.info.id, replyTo)))
			return UNCERTAIN_ROUTE;
		return request;
	}

	/**
	 * #5607: the id `request`'s sender holds as an alias, for a reply that may answer an ask that id received (the
	 * session's earlier id, before it moved back to its own), and whether it is confirmed its own now, as `aliasTarget`
	 * requires. Undefined for any other send, and for a sender holding no alias: nothing else is looked up for those.
	 */
	private replyAlias(request: RemoteSendRequest): HeldAlias | undefined {
		if (!isReleasedReplyCandidate(request)) return undefined;
		const session = this.host.sessions.get(request.from.info.id);
		const entry = session === undefined ? undefined : this.presence.get(session);
		const alias = entry?.alias;
		if (alias === undefined || entry?.fenced === true) return undefined;
		const id = alias.intercomSessionId;
		return { id, token: alias.token, confirmed: this.aliasTarget(id) === session };
	}

	/**
	 * #5607: an alias held but not confirmed recently is checked once, as a send to it is (`aliasCheck`), within the
	 * claim's bound, before a reply goes out as from it: it is then confirmed, revoked, or still unknown.
	 */
	private async confirmAlias(request: RemoteSendRequest, alias: HeldAlias): Promise<void> {
		if (alias.confirmed) return;
		const session = this.host.sessions.get(request.from.info.id);
		await (session === undefined ? undefined : this.aliasCheck(session))?.within(SESSION_ID_CLAIM_BOUND_MS, "unknown");
	}

	/**
	 * #5607: `request` as from `alias`, an ask to which authorizes it, decided now, after the lookups that found that ask:
	 * only while its sender still holds that same alias (by its token), confirmed its own now. `UNCERTAIN_ALIAS` while it
	 * holds it unconfirmed; undefined once it lost it.
	 */
	private answeringAsHeld(
		request: RemoteSendRequest,
		alias: HeldAlias,
	): RemoteSendRequest | typeof UNCERTAIN_ALIAS | undefined {
		const now = this.replyAlias(request);
		if (now === undefined || now.id !== alias.id || now.token !== alias.token) return undefined;
		return now.confirmed ? this.answeringAs(request, now.id) : UNCERTAIN_ALIAS;
	}

	/**
	 * #5607: `request`, a reply only the route of an ask to its sender's alias `alias` authorizes, goes out as from that
	 * id, the one its asker asked: its shared route and its local delivery alike. Its sender's other sends do not.
	 */
	private answeringAs(request: RemoteSendRequest, alias: string): RemoteSendRequest {
		const from = { ...request.from, info: { ...request.from.info, id: alias } };
		answerAs(request.clientMessage, from);
		return { ...request, from };
	}

	/**
	 * #4997: the session ended: its kept asks that move to the shared state get there first, so they fail there, once.
	 * One the shared state does not take fails here, as on a single node.
	 */
	private async moveAsksTo(session: BrokerConnectedSession): Promise<void> {
		const pending = this.host.pendingQuestions;
		const moving = pending.movableDormant().filter((ask) => ask.targetSessionId === session.info.id);
		await this.publishAwayRoutes(moving);
		await Promise.all([...this.settling]);
		if (!moving.some((ask) => pending.isDormant(ask))) return;
		const reason = `Session "${session.info.name ?? session.info.id}" ended before replying`;
		pending.failDormantForTarget(session.info, reason, "recipient-ended", session.registrationReturnAddress);
	}

	private hasUnpublishedAwayRoutes(): boolean {
		return this.unpublishedAwayRoutes.size > 0 || this.publishingAwayRoutes > 0;
	}

	private clearAwayRouteRetryTimer(): void {
		if (this.awayRouteRetryTimer !== undefined) {
			clearTimeout(this.awayRouteRetryTimer);
			this.awayRouteRetryTimer = undefined;
		}
		this.awayRouteRetryAttempt = 0;
	}

	/** #4997: schedule one bounded exponential-backoff retry for unpublished away routes or pending route settlements. */
	private scheduleAwayRouteRetry(): void {
		if (this.closed || this.awayRouteRetryTimer !== undefined) return;
		const delayMs = Math.min(1_000 * 2 ** this.awayRouteRetryAttempt, BROKER_LEASE_RENEW_INTERVAL_MS);
		this.awayRouteRetryAttempt = Math.min(this.awayRouteRetryAttempt + 1, 8);
		this.awayRouteRetryTimer = setTimeout(() => {
			this.awayRouteRetryTimer = undefined;
			this.retryUnpublishedAwayRoutes();
		}, delayMs);
		this.awayRouteRetryTimer.unref?.();
	}

	private bumpRouteEpoch(key: string): number {
		const next = ++this.nextRouteEpoch;
		this.routeEpochs.set(key, next);
		return next;
	}

	private pruneRouteEpoch(key: string, expectedEpoch?: number): void {
		if (this.pendingRouteSettlements.has(key)) return;
		if (expectedEpoch === undefined || this.routeEpochs.get(key) === expectedEpoch) {
			this.routeEpochs.delete(key);
		}
	}

	private recordPublishedOrder(key: string, order: number): void {
		if (this.publishedOrders.has(key)) this.publishedOrders.delete(key);
		else if (this.publishedOrders.size >= 10_000) {
			const oldest = this.publishedOrders.keys().next().value;
			if (oldest !== undefined) this.publishedOrders.delete(oldest);
		}
		this.publishedOrders.set(key, order);
	}

	/** #4997: serialize membership lease subject updates so stale snapshots can never overwrite a newer true marker. */
	private syncMembershipSubject(force = false): Promise<void> {
		let done!: () => void;
		const synced = new Promise<void>((resolve) => {
			done = resolve;
		});
		this.serial("membership-subject", async () => {
			try {
				const membership = this.membership;
				const advertised = this.hasUnpublishedAwayRoutes();
				if (this.closed || membership === undefined) return;
				if (!force && advertised === this.leaseAdvertisesUnpublishedAwayRoutes) return;
				const renewed = await this.state.leases.renew(membership, this.membershipSubject());
				this.storeAnswered();
				if (this.membership === membership) {
					if (renewed.status === "renewed") this.leaseAdvertisesUnpublishedAwayRoutes = advertised;
					else this.membership = undefined;
				}
			} catch (error) {
				this.report(error);
				if (!this.closed && this.hasUnpublishedAwayRoutes() !== this.leaseAdvertisesUnpublishedAwayRoutes) {
					this.scheduleAwayRouteRetry();
				}
			} finally {
				done();
			}
		});
		return synced;
	}

	/**
	 * #4997: withdraw (`release`, generation-fenced by exact `expectedOrder` captured at publish time and local `epoch`)
	 * or permanently settle (`clear`, persisted in `away-asks.sqlite` across restarts) a shared route. Never downgrades
	 * `"clear"` to `"release"`, and never falls back to an unfenced `"release"` when `expectedOrder` is unknown.
	 */
	private async settleOrQueueSharedRoute(
		question: PendingQuestion,
		mode: "release" | "clear",
		epoch?: number,
	): Promise<void> {
		const key = askKey(question);
		const existing = this.pendingRouteSettlements.get(key);
		const effectiveMode: "release" | "clear" = existing?.mode === "clear" || mode === "clear" ? "clear" : "release";
		const route = {
			replySenderSessionId: question.targetSessionId,
			replyTargetSessionId: question.senderSessionId,
			replyTo: question.messageId,
		};
		if (effectiveMode === "release") {
			const effectiveEpoch = epoch ?? existing?.epoch;
			if (effectiveEpoch !== undefined && this.routeEpochs.get(key) !== effectiveEpoch) {
				if (existing?.mode === "release") this.pendingRouteSettlements.delete(key);
				this.pruneRouteEpoch(key);
				return;
			}
			this.pendingRouteSettlements.set(key, {
				question,
				mode: "release",
				...(effectiveEpoch === undefined ? {} : { epoch: effectiveEpoch }),
			});
			try {
				// Promote the restored route to shared storage without withdrawing any shared copy or unfencing locally:
				// once recorded (or confirmed duplicate/settled), shared state is the sole authority and replies resolve
				// through the shared claim path (`adoptSharedRoute` -> `replyThroughOutbox`).
				await this.state.pendingAsks.record({
					senderSessionId: question.senderSessionId,
					targetSessionId: question.targetSessionId,
					messageId: question.messageId,
				});
				this.storeAnswered();
				this.adopted.delete(key);
				this.host.pendingQuestions.dropRoute(question);
				const current = this.pendingRouteSettlements.get(key);
				if (current?.mode === "release" && (effectiveEpoch === undefined || current.epoch === effectiveEpoch))
					this.pendingRouteSettlements.delete(key);
				this.pruneRouteEpoch(key, effectiveEpoch);
			} catch (error) {
				if (this.membership !== undefined) this.scheduleAwayRouteRetry();
				throw error;
			}
			return;
		}
		this.pendingRouteSettlements.set(key, { question, mode: "clear" });
		this.publishedOrders.delete(key);
		try {
			this.host.pendingQuestions.recordPendingSharedSettlement(question, "clear");
		} catch (error) {
			// Local journaling failure must never block authoritative shared `clearReply`; in-memory retry stays armed.
			this.report(error);
		}
		try {
			this.adopted.delete(key);
			await this.state.pendingAsks.clearReply(route);
			this.storeAnswered();
			try {
				this.host.pendingQuestions.forgetPendingSharedSettlement(question);
			} catch (error) {
				this.report(error);
			}
			if (this.pendingRouteSettlements.get(key)?.mode === "clear") this.pendingRouteSettlements.delete(key);
			this.pruneRouteEpoch(key);
		} catch (error) {
			if (this.membership !== undefined) this.scheduleAwayRouteRetry();
			throw error;
		}
	}

	/**
	 * #4997: drain persisted local `"clear"` settlements and publish all locally kept movable/fenced dormant asks
	 * before this broker retires its previous instance or acquires its membership lease. Each ask is durably fenced
	 * (`publishing = 1`) in `away-asks.sqlite` BEFORE `pendingAsks.record`, and any transient store failure propagates
	 * out of `MultiNodeRouter.start` with the fence persisted on disk so local authorization remains denied and the
	 * predecessor lease stays intact until startup reconciliation succeeds.
	 */
	private async publishStartupAwayRoutes(): Promise<void> {
		for (const persisted of this.host.pendingQuestions.pendingSharedSettlements()) {
			const key = askKey(persisted.question);
			this.pendingRouteSettlements.set(key, { question: persisted.question, mode: "clear" });
		}
		for (;;) {
			let progressed = false;
			for (const entry of [...this.pendingRouteSettlements.values()]) {
				if (this.closed) return;
				await this.settleOrQueueSharedRoute(entry.question, entry.mode, entry.epoch);
				progressed = true;
			}
			const pending = this.host.pendingQuestions
				.movableDormant()
				.filter((question) => !this.invalidAwayRoutes.has(askKey(question)));
			if (pending.length === 0) {
				if (this.pendingRouteSettlements.size === 0) return;
				if (!progressed) return;
				continue;
			}
			for (const question of pending) {
				if (this.closed) return;
				const key = askKey(question);
				if (!this.host.pendingQuestions.beginPublishingDormant(question)) continue;
				const existingSettlement = this.pendingRouteSettlements.get(key);
				if (existingSettlement?.mode === "release") this.pendingRouteSettlements.delete(key);
				if (this.routeEpochs.has(key)) this.bumpRouteEpoch(key);
				const ask = {
					senderSessionId: question.senderSessionId,
					targetSessionId: question.targetSessionId,
					messageId: question.messageId,
				};
				const recorded = await this.state.pendingAsks.record(ask, { advanceGeneration: true });
				this.storeAnswered();
				if (recorded.status === "invalid") {
					this.host.pendingQuestions.abortPublishingDormant(question);
					this.recordInvalidAwayRoute(key);
					continue;
				}
				progressed = true;
				if (recorded.status === "settled") this.publishedOrders.delete(key);
				else if (recorded.order !== undefined) this.recordPublishedOrder(key, recorded.order);
				this.unpublishedAwayRoutes.delete(key);
				// #4997: shared transfer confirmed ("recorded" | "duplicate" | "settled"): complete via dedicated operation.
				this.host.pendingQuestions.completePublishingDormant(question);
				this.pruneRouteEpoch(key);
			}
			if (!progressed && this.pendingRouteSettlements.size === 0) return;
		}
	}

	private recordInvalidAwayRoute(key: string): void {
		if (this.invalidAwayRoutes.size >= 1_000) this.invalidAwayRoutes.clear();
		this.invalidAwayRoutes.add(key);
		this.unpublishedAwayRoutes.delete(key);
	}

	/**
	 * #4997: move locally kept dormant asks between two top-level sessions to shared storage. Each ask is durably fenced
	 * (`publishing = 1` in `away-asks.sqlite`) BEFORE `pendingAsks.record` so no local restoration, answer, hold, drop,
	 * or failure can occur while publication is in flight or its outcome is unknown. While any away route is in flight
	 * or awaiting retry after a transient failure, this broker's membership lease advertises `unpublishedAwayRoutes` so
	 * peer brokers keep unmatched replies retryable (`route_unavailable`) until publication succeeds.
	 */
	publishAwayRoutes(questions: readonly PendingQuestion[]): Promise<void> {
		if (questions.length === 0) return Promise.resolve();
		for (const question of questions) {
			const key = askKey(question);
			if (this.invalidAwayRoutes.has(key)) continue;
			// Synchronously invalidate any stale queued `"release"` before enqueuing on `"away-routes"`.
			let dormant = false;
			try {
				dormant = this.host.pendingQuestions.isDormant(question);
			} catch (error) {
				this.unpublishedAwayRoutes.set(key, question);
				this.report(error);
				continue;
			}
			if (dormant) {
				const existing = this.pendingRouteSettlements.get(key);
				if (existing?.mode === "release") this.pendingRouteSettlements.delete(key);
				if (this.routeEpochs.has(key)) this.bumpRouteEpoch(key);
			}
		}
		let finished!: () => void;
		const publishing = new Promise<void>((resolve) => {
			finished = resolve;
		});
		this.settling.add(publishing);
		void publishing.finally(() => this.settling.delete(publishing));
		// One move at a time, serialized with generation-fenced withdrawals on `"away-routes"`.
		this.serial("away-routes", async () => {
			let incremented = false;
			try {
				const active: PendingQuestion[] = [];
				for (const question of questions) {
					const key = askKey(question);
					if (this.invalidAwayRoutes.has(key)) continue;
					try {
						if (!this.host.pendingQuestions.isDormant(question)) {
							this.unpublishedAwayRoutes.delete(key);
							continue;
						}
						active.push(question);
					} catch (error) {
						this.unpublishedAwayRoutes.set(key, question);
						this.report(error);
					}
				}
				if (active.length === 0) return;
				this.publishingAwayRoutes += 1;
				incremented = true;
				await this.syncMembershipSubject();
				for (const question of active) {
					if (this.closed) return;
					const key = askKey(question);
					try {
						// Durably fence (`publishing = 1`) before touching shared state; skip if already taken locally before fence.
						if (!this.host.pendingQuestions.beginPublishingDormant(question)) {
							this.unpublishedAwayRoutes.delete(key);
							continue;
						}
						const ask = {
							senderSessionId: question.senderSessionId,
							targetSessionId: question.targetSessionId,
							messageId: question.messageId,
						};
						const recorded = await this.state.pendingAsks.record(ask, { advanceGeneration: true });
						this.storeAnswered();
						if (recorded.status === "invalid") {
							this.host.pendingQuestions.abortPublishingDormant(question);
							this.recordInvalidAwayRoute(key);
							continue;
						}
						if (recorded.status === "settled") this.publishedOrders.delete(key);
						else if (recorded.order !== undefined) this.recordPublishedOrder(key, recorded.order);
						this.unpublishedAwayRoutes.delete(key);
						// Dedicated publish-completion operation removes the fenced (`publishing = 1`) local row.
						this.host.pendingQuestions.completePublishingDormant(question);
						this.pruneRouteEpoch(key);
					} catch (error) {
						// Uncertain local fence or shared write: retain in `unpublishedAwayRoutes` so the lease marker
						// stays advertised and bounded retry reconciles without skipping remaining asks.
						let stillDormant: boolean;
						try {
							stillDormant = this.host.pendingQuestions.isDormant(question);
						} catch {
							stillDormant = true;
						}
						if (stillDormant) this.unpublishedAwayRoutes.set(key, question);
						this.report(error);
					}
				}
			} catch (error) {
				for (const question of questions) {
					const key = askKey(question);
					if (!this.invalidAwayRoutes.has(key)) this.unpublishedAwayRoutes.set(key, question);
				}
				this.report(error);
			} finally {
				try {
					if (incremented) this.publishingAwayRoutes -= 1;
					await this.syncMembershipSubject();
					if (
						this.unpublishedAwayRoutes.size > 0 ||
						this.pendingRouteSettlements.size > 0 ||
						this.hasUnpublishedAwayRoutes() !== this.leaseAdvertisesUnpublishedAwayRoutes
					)
						this.scheduleAwayRouteRetry();
					else this.clearAwayRouteRetryTimer();
				} catch (error) {
					this.report(error);
					this.scheduleAwayRouteRetry();
				} finally {
					finished();
				}
			}
		});
		return publishing;
	}

	/** #4997: retry any failed away-route publications and pending route settlements without stacking concurrent passes. */
	private retryUnpublishedAwayRoutes(): void {
		if (this.closed || this.retryingAwayRoutes) return;
		const pending = new Map<string, PendingQuestion>();
		let localReadFailed = false;
		for (const [key, question] of this.unpublishedAwayRoutes) {
			if (this.invalidAwayRoutes.has(key)) {
				this.unpublishedAwayRoutes.delete(key);
				continue;
			}
			try {
				if (!this.host.pendingQuestions.isDormant(question)) {
					this.unpublishedAwayRoutes.delete(key);
					continue;
				}
			} catch (error) {
				localReadFailed = true;
				this.report(error);
			}
			pending.set(key, question);
		}
		try {
			for (const question of this.host.pendingQuestions.movableDormant()) {
				const key = askKey(question);
				if (!this.invalidAwayRoutes.has(key)) pending.set(key, question);
			}
		} catch (error) {
			localReadFailed = true;
			this.report(error);
		}
		if (pending.size === 0 && this.pendingRouteSettlements.size === 0) {
			if (localReadFailed) {
				this.scheduleAwayRouteRetry();
			} else if (this.hasUnpublishedAwayRoutes() === this.leaseAdvertisesUnpublishedAwayRoutes) {
				this.clearAwayRouteRetryTimer();
			} else {
				void this.syncMembershipSubject();
			}
			return;
		}
		this.retryingAwayRoutes = true;
		let finished!: () => void;
		const retrying = new Promise<void>((resolve) => {
			finished = resolve;
		});
		this.settling.add(retrying);
		void retrying.finally(() => this.settling.delete(retrying));
		this.serial("away-routes", async () => {
			try {
				for (const entry of [...this.pendingRouteSettlements.values()]) {
					if (this.closed) return;
					try {
						await this.settleOrQueueSharedRoute(entry.question, entry.mode, entry.epoch);
					} catch (error) {
						this.report(error);
					}
				}
			} finally {
				finished();
			}
		});
		const publish = pending.size > 0 ? this.publishAwayRoutes([...pending.values()]) : Promise.resolve();
		void Promise.all([retrying, publish]).finally(() => {
			this.retryingAwayRoutes = false;
			if (this.closed) return;
			if (
				this.unpublishedAwayRoutes.size > 0 ||
				this.pendingRouteSettlements.size > 0 ||
				this.hasUnpublishedAwayRoutes() !== this.leaseAdvertisesUnpublishedAwayRoutes
			)
				this.scheduleAwayRouteRetry();
			else {
				this.clearAwayRouteRetryTimer();
				void this.syncMembershipSubject();
			}
		});
	}

	/**
	 * #4997: asks this broker restored from dormant local storage when both peers reconnected here: keep them fenced
	 * from local authorization, record each in shared storage (without withdrawing any existing shared row), and drop
	 * the local copy so every reply resolves through the single shared claim path.
	 */
	settleRestoredRoutes(questions: readonly PendingQuestion[]): void {
		if (questions.length === 0) return;
		this.host.pendingQuestions.fenceRestored(questions);
		const scheduled: Array<{
			readonly question: PendingQuestion;
			readonly key: string;
			readonly epoch: number;
		}> = [];
		for (const question of questions) {
			const key = askKey(question);
			this.publishedOrders.delete(key);
			const epoch = this.bumpRouteEpoch(key);
			scheduled.push({ question, key, epoch });
		}
		let finished!: () => void;
		const promoting = new Promise<void>((resolve) => {
			finished = resolve;
		});
		this.settling.add(promoting);
		void promoting.finally(() => this.settling.delete(promoting));
		this.serial("away-routes", async () => {
			try {
				for (const { question, key, epoch } of scheduled) {
					if (this.closed || this.routeEpochs.get(key) !== epoch) {
						this.pruneRouteEpoch(key);
						continue;
					}
					try {
						await this.settleOrQueueSharedRoute(question, "release", epoch);
					} catch (error) {
						this.report(error);
						this.scheduleAwayRouteRetry();
					}
				}
			} finally {
				finished();
			}
		});
	}

	/** #4997: the asks this broker took over from the shared state, until they are answered here. */
	private readonly adopted = new Set<string>();

	/**
	 * #4997: an ask this broker took over from the shared state was answered here: it is settled there too, so a copy
	 * of its route that a stopped broker kept is not recorded again, and its recipient's end fails nothing.
	 */
	private answeredHere(question: PendingQuestion): void {
		const key = askKey(question);
		if (!this.adopted.delete(key) && !this.pendingRouteSettlements.has(key)) return;
		const settling = this.settleOrQueueSharedRoute(question, "clear").catch((error: Error) => {
			this.report(error);
			this.scheduleAwayRouteRetry();
		});
		this.settling.add(settling);
		void settling.finally(() => this.settling.delete(settling));
	}

	/**
	 * #4386: a released asker that woke on this broker, under the id it asked with, resolves here, but its question to
	 * this reply's sender is kept only in the shared state. The question, for a reply to it that this broker's own ask
	 * routes do not answer: the reply goes to the asker's owner as on any other broker.
	 */
	private async movedReleasedAsk(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
	): Promise<ReleasedAskRecord | undefined> {
		if (!isReleasedReplyCandidate(request)) return undefined;
		if (this.host.pendingQuestions.matchesReply(request.from.info.id, target.info.id, request.message.replyTo)) {
			return undefined;
		}
		return releasedAskAnswered(this.state, request);
	}

	/**
	 * Where a send answered from its row went: the local session, or for a released asker's reply its owner. A settled
	 * reply needs nothing more; an unsettled one waits for the owner where it is live, or as queued when its presence
	 * cannot be read within the local bound.
	 */
	private async rowRecipient(
		row: OutboxRow,
		target: BrokerConnectedSession,
		expired: Promise<"expired">,
	): Promise<RemoteTarget> {
		if (row.frame.type !== "released_child_reply") {
			return {
				identity: deliveryTargetIdentity(target),
				sessionId: target.info.id,
				groups: sessionGroups(target.info),
				gates: target.info,
				hostBrokerId: this.brokerId,
			};
		}
		const offline: RemoteTarget = { identity: row.targetIdentity, sessionId: "", groups: new Set(), gates: {} };
		if (row.state === "delivered" || row.state === "failed") return offline;
		const owner = ownerOfReleasedReplyRow(this.state, row).catch((error: Error) => {
			this.report(error);
			return undefined;
		});
		const found = await Promise.race([owner, expired]);
		return found === "expired" || found === undefined ? offline : { ...found, groups: new Set(), gates: {} };
	}

	/** Enqueue the owner's frame; a same-id retry is answered from the row it already has, exactly as any send. */
	private async sendReleasedReply(request: RemoteSendRequest, decision: ReleasedReplyDelivery): Promise<void> {
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined && performance.now() >= progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS) {
			await this.reopenQuestion(decision);
			this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
			return;
		}
		const { owner, frame } = decision;
		const digest = crossNodeDigest(request.signature);
		const enqueued = await this.state.outbox
			.enqueue({
				targetIdentity: owner.identity,
				originBrokerId: this.brokerId,
				digest,
				frame,
				...offlineHost(owner.hostBrokerId),
			})
			.catch((error: Error) => {
				// Giving the question back does not take back a row the failed enqueue may have written: that row can still
				// claim the question and deliver the reply, unless the failure shows that nothing was written.
				if (!enqueueWroteNothing(error)) this.mayHaveSaved.add(request.clientMessage);
				return this.reopenAfter(decision, error);
			});
		this.markRoutingProgress(request);
		if (enqueued.status === "conflict") {
			await this.reopenQuestion(decision);
			this.failConflict(request);
			return;
		}
		if (enqueued.status === "invalid" || enqueued.status === "unclaimable") {
			await this.reopenQuestion(decision);
			this.fail(request, "Session not found");
			return;
		}
		if (enqueued.status === "full") {
			await this.reopenQuestion(decision);
			this.fail(request, outboxFullReason(enqueued));
			return;
		}
		this.mayHaveSaved.add(request.clientMessage);
		await this.answerExistingRow(request, { ...owner, groups: new Set(), gates: {} }, digest, enqueued.row);
	}

	/** #4386: a reply that claimed its question but left no row to hand over gives the question back to other replies. */
	private async reopenQuestion(decision: ReleasedReplyDelivery): Promise<void> {
		if (decision.claim !== undefined) await this.state.releasedAsks.reopen(decision.claim);
	}

	/** The enqueue failed: give the question back, and fail with that failure, joined by the reopen's if it failed too. */
	private async reopenAfter(decision: ReleasedReplyDelivery, failure: Error): Promise<never> {
		const cleanup = await this.reopenQuestion(decision).then(
			() => undefined,
			(error: Error) => error,
		);
		if (cleanup === undefined) throw failure;
		throw new AggregateError([failure, cleanup], `${failure.message}; reopening its question failed too: ${cleanup.message}`, {
			cause: failure,
		});
	}

	/**
	 * #4386: a released subagent registered again: its parked asks follow it here, and askers on this broker follow it
	 * when it registered under another session id.
	 */
	private async rebindParked(session: BrokerConnectedSession, registration: ReleasedRegistration): Promise<void> {
		const rebound = await rebindParkedAsks(this.state, registration, session.info.id);
		for (const ask of rebound) {
			const asker = this.host.sessions.get(ask.senderSessionId);
			if (asker === undefined) continue;
			this.host.write(asker.socket, {
				type: "peer_rebound",
				replyTo: ask.messageId,
				previousSessionId: ask.previousTargetSessionId,
				sessionId: session.info.id,
			});
		}
	}

	private failReleasedReply(request: RemoteSendRequest, error: IntercomReleasedReplyError): void {
		this.host.write(request.socket, {
			type: "delivery_failed",
			messageId: request.message.id,
			attemptId: request.attemptId,
			reason: error.message,
			reasonCode: error.code,
			error: serializeIntercomReleasedReplyError(error),
		});
	}

	/**
	 * A send that resolved to a session on this broker: a same-id retry of a send that already went through the shared
	 * outbox (its recipient has since moved here) is answered from that row, never delivered again; a reply to a
	 * question that a released asker, since woken here, asked through another broker goes to its owner; any other send
	 * takes the local path. Lookups the shared database does not answer within `LOCAL_RETRY_LOOKUP_BOUND_MS` take the
	 * local path too, and their late answers are ignored: the send has been answered once already.
	 */
	private async answerLocalRetry(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		owners: SendOwnerChecks | undefined,
		ticket: SendOrderTicket,
		openingDeadlineAt: number,
	): Promise<void> {
		const lookup = this.state.outbox.read(request.message.id);
		// #5607: a lookup that fails while an owner check is still answering is reported when it is awaited below, not
		// left unobserved meanwhile. The checks are waited for within the lookup's own bound, counted from now.
		if (owners !== undefined) lookup.catch(() => {});
		const verdicts = owners === undefined ? undefined : this.sendVerdicts(owners, LOCAL_RETRY_LOOKUP_BOUND_MS);
		const released = this.movedReleasedAsk(request, target).catch((error: Error) => {
			this.report(error);
			return undefined;
		});
		let bound: ReturnType<typeof setTimeout> | undefined;
		let boundExpired = false;
		let sending = request;
		const expired = new Promise<"expired">((resolve) => {
			bound = setTimeout(() => {
				boundExpired = true;
				resolve("expired");
			}, LOCAL_RETRY_LOOKUP_BOUND_MS);
			bound.unref?.();
		});
		try {
			// #5607: checked within the same bound as the lookup. Without an answer the send takes the local path, which
			// never depends on the shared database (spec §8); the check keeps running, and acts on a lost id when it answers.
			if (verdicts !== undefined) {
				const found = await verdicts;
				if (found.sender === "lost" || found.target === "lost" || found.alias === "lost") {
					lookup.catch((error: Error) => this.report(error));
					// A sender disconnected here has nothing to be answered; a recipient disconnected here, or an alias it
					// no longer holds, is looked for wherever that id lives now.
					if (found.sender !== "lost") {
						await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
						await this.commitLocalNotFound(request, ticket, openingDeadlineAt);
					}
					return;
				}
			}
			const existing = await Promise.race([lookup, expired]);
			if (existing === "expired") {
				lookup.catch((error: Error) => this.report(error));
				if (request.message.replyTo !== undefined) {
					if (!this.routedHere(request, target)) this.sendOrder.markUnbounded(ticket);
					const decisionStartedAt = performance.now();
					const adopted = await this.adoptSharedRouteWithin(request, target);
					if (adopted === UNCERTAIN_ALIAS || adopted === UNCERTAIN_ROUTE)
						return this.refuseRouteUnavailable(request);
					// Its target ended, and the failure its asker gets answers the ask: no reply does, on any path.
					if (adopted === ENDED_ROUTE) {
						if (!request.supervisorSend) return this.fail(request, UNAUTHORIZED_REPLY_REASON);
						sending = request;
					} else if ("shared" in adopted) {
						await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
						return this.replyThroughOutbox(adopted.shared, target, ticket, openingDeadlineAt);
					} else {
						// #4997: a reply whose ask's route may be on a broker that is down is refused as retryable here too, not by
						// the local path's final refusal just because the outbox lookup was slow.
						if (await this.routeUnreachable(adopted, target, decisionStartedAt)) return;
						sending = adopted;
					}
				}
				await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
				if (!(await this.waitForEarlierOutboxSends(sending, ticket.senderKey, target))) return;
				this.extendBeforeLocalReceiptWait(sending, target);
				await this.commitLocalNotFound(sending, ticket, openingDeadlineAt);
				return;
			}
			this.markRoutingProgress(request);
			if (existing.status === "found") {
				const digest = crossNodeDigest(request.signature);
				const recipient = await this.rowRecipient(existing.row, target, expired);
				await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
				if (this.closed) return;
				if (existing.row.state === "delivered" || existing.row.state === "failed") {
					// Already settled earlier: this retry writes no frame to target.socket, so release its order ticket
					// before post-settlement store writes (`sentMessages.accept`) so later local sends never wait on them.
					this.sendOrder.finish(ticket);
					await this.answerExistingRow(request, recipient, digest, existing.row);
					return;
				}
				this.sendOrder.markUnbounded(ticket);
				await this.answerExistingRow(request, recipient, digest, existing.row);
				if (recipient.hostBrokerId === this.brokerId) {
					await Promise.race([this.scanIdentity(recipient.identity), expired]);
				}
				return;
			}
			const moved = await Promise.race([released, expired]);
			if (moved !== "expired" && isReleasedReplyCandidate(request) && !this.routedHere(request, target)) {
				this.markRoutingProgress(request);
			}
			if (moved !== "expired" && moved !== undefined) {
				this.sendOrder.markUnbounded(ticket);
				if (await this.routeReleasedReply(request, moved, ticket)) return;
			}
			if (request.message.replyTo !== undefined) {
				if (!this.routedHere(request, target)) this.sendOrder.markUnbounded(ticket);
				const decisionStartedAt = performance.now();
				const adopted = await this.adoptSharedRouteWithin(request, target);
				if (adopted === UNCERTAIN_ALIAS || adopted === UNCERTAIN_ROUTE) return this.refuseRouteUnavailable(request);
				// Its target ended, and the failure its asker gets answers the ask: no reply does, on any path.
				if (adopted === ENDED_ROUTE) {
					if (!request.supervisorSend) return this.fail(request, UNAUTHORIZED_REPLY_REASON);
					sending = request;
				} else if ("shared" in adopted) {
					await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
					return this.replyThroughOutbox(adopted.shared, target, ticket, openingDeadlineAt);
				} else {
					if (await this.routeUnreachable(adopted, target, decisionStartedAt)) return;
					sending = adopted;
				}
			}
			await this.waitForEarlierLocal(ticket, target, expired, boundExpired);
			if (!(await this.waitForEarlierOutboxSends(sending, ticket.senderKey, target))) return;
			this.extendBeforeLocalReceiptWait(sending, target);
			await this.commitLocalNotFound(sending, ticket, openingDeadlineAt);
		} finally {
			clearTimeout(bound);
		}
	}

	/**
	 * `request`, a reply to `target` on this broker that only its ask's shared route authorizes, claims that route
	 * as it is queued, and this broker hands it over from the outbox (woken at once), as it would a reply from elsewhere.
	 */
	private async replyThroughOutbox(
		request: RemoteSendRequest,
		target: BrokerConnectedSession,
		ticket: SendOrderTicket,
		openingDeadlineAt: number,
	): Promise<void> {
		if (this.closed) return;
		this.sendOrder.markUnbounded(ticket);
		await this.deliverThroughOutbox(
			request,
			{
				identity: deliveryTargetIdentity(target),
				sessionId: target.info.id,
				groups: sessionGroups(target.info),
				gates: target.info,
				hostBrokerId: this.brokerId,
			},
			ticket,
			openingDeadlineAt,
			{
				sessionId: target.info.id,
				...(target.info.name === undefined ? {} : { names: [target.info.name] }),
			},
		);
	}

	/** Whether this send may resolve `target` because its sender holds a return path to it, open or closed. */
	private holdsReturnPath(request: RemoteSendRequest, target: ReturnPathParty): boolean {
		return (
			mayUseReturnPath(request.message, request.supervisorSend, request.from) &&
			this.host.returnPaths?.holds(request.from, target) === true
		);
	}

	/**
	 * The sessions among `sessionIds` this send's `replyTo` answers: a recorded vertical crossing or an open ask route,
	 * exactly as a local reply's candidates (`handleBrokerSend`). Such a session resolves by name across groups; the
	 * outbox write still checks the same authorization.
	 */
	private async replyAuthorizedTargets(request: RemoteSendRequest, sessionIds: readonly string[]): Promise<Set<string>> {
		const authorized = new Set<string>();
		const replyTo = request.message.replyTo;
		if (replyTo === undefined) return authorized;
		const replySenderSessionId = request.from.info.id;
		// #5607: or an open ask to the id its sender holds as an alias, which its reply answers as that id.
		const alias = this.replyAlias(request);
		// A route another reply holds resolves the target too; that reply's claim refuses this one, retryably.
		const answers = async (replier: string, sessionId: string) => {
			const route = { replySenderSessionId: replier, replyTargetSessionId: sessionId, replyTo };
			const match = await this.state.pendingAsks.matchesReply(route);
			return match.status === "match" || match.status === "claimed";
		};
		for (const sessionId of new Set(sessionIds)) {
			if (this.host.supervisorCache.matchReply(replyTo, replySenderSessionId, sessionId)) authorized.add(sessionId);
			else if (await answers(replySenderSessionId, sessionId)) authorized.add(sessionId);
			else if (alias !== undefined && (await answers(alias.id, sessionId))) authorized.add(sessionId);
		}
		return authorized;
	}

	/**
	 * An offline session, resolved exactly as a live remote one is: an exact id first (its recipient checks follow in
	 * `deliverThroughOutbox`), otherwise a visible agent by name or Atomic session id; a visible non-agent of that
	 * name alone is refused as a live one is.
	 */
	private async resolveKnownSession(request: RemoteSendRequest): Promise<KnownSessionState | "answered" | undefined> {
		const found = await this.state.knownSessions.lookup(request.target, KNOWN_SESSION_RETENTION_MS);
		if (found.status !== "found") return undefined;
		const localIdentities = new Set([...this.host.sessions.values()].map(deliveryTargetIdentity));
		const sessions: KnownSessionState[] = [];
		for (const session of found.sessions) {
			// A record under an id bound to another session's return address is not that session's.
			// #5607: one whose session here awaits that very id is reached as from another broker: through the queue for
			// its identity, which this broker takes for it.
			if (localIdentities.has(session.targetIdentity) && !this.awaitedHere(session, request.target)) continue;
			if (await this.holdsSessionId(session.intercomSessionId, session.atomicSessionId)) sessions.push(session);
		}
		const byId = sessions.find((session) => session.intercomSessionId === request.target);
		if (byId !== undefined) return byId;
		// #5607: the other id a session answers to reaches it as that id.
		// #5607: the other id a session answers to reaches it as that id, while that id is bound to its return address
		// and no live registration elsewhere owns it.
		const byAlias = sessions.find((session) => session.aliasSessionId === request.target);
		if (
			byAlias !== undefined &&
			(await this.holdsSessionId(request.target, byAlias.atomicSessionId)) &&
			(await this.aliasStillAnswers(byAlias, request.target))
		)
			return { ...byAlias, intercomSessionId: request.target, aliasSessionId: byAlias.intercomSessionId };
		const replyAuthorized = await this.replyAuthorizedTargets(
			request,
			sessions.map((session) => session.intercomSessionId),
		);
		const shown = sessions.filter(
			(session) =>
				reachesGroups(request.from, session.groups) ||
				(request.supervisorSend && session.intercomSessionId === request.from.supervisorId) ||
				replyAuthorized.has(session.intercomSessionId),
		);
		// A sender this one holds a return path to answers to its name only when nothing visible does.
		const shownNames = new Set(shown.filter(isAgentRecipient).flatMap((session) => [session.name?.toLowerCase(), session.atomicSessionId]));
		const answerable = shownNames.has(request.target.toLowerCase()) || shownNames.has(request.target)
			? []
			: sessions.filter(
					(session) =>
						!shown.includes(session) &&
						this.holdsReturnPath(request, {
							sessionId: session.intercomSessionId,
							identity: stableIdentity(session.targetIdentity),
						}),
				);
		const visible = [...shown, ...answerable];
		const target = request.target.toLowerCase();
		const agents = visible.filter(isAgentRecipient);
		const candidates = [
			["ambiguous_name", agents.filter((session) => session.name?.toLowerCase() === target)],
			["ambiguous_session_id", agents.filter((session) => session.atomicSessionId === request.target)],
		] as const;
		for (const [ambiguity, matches] of candidates) {
			if (matches.length === 1) return matches[0];
			if (matches.length > 1) {
				const infos = matches.map((session) => ({ id: session.intercomSessionId, name: session.name }));
				this.fail(request, sessionTargetFailureReason(request.clientMessage.to, { kind: ambiguity, matches: infos }));
				return "answered";
			}
		}
		if (visible.some((session) => !isAgentRecipient(session) && session.name?.toLowerCase() === target)) {
			this.fail(request, NON_AGENT_RECIPIENT_REFUSAL);
			return "answered";
		}
		return undefined;
	}

	/** Run the origin's routing decisions on the shared state, then enqueue the exact local frame. */
	private async deliverThroughOutbox(
		request: RemoteSendRequest,
		target: RemoteTarget,
		ticket: SendOrderTicket,
		openingDeadlineAt: number,
		targetMatch?: TargetMatchInfo,
	): Promise<void> {
		this.sendOrder.resolveTarget(ticket, target.identity);
		const { message } = request;
		if (!isAgentRecipient(target.gates)) {
			this.fail(request, NON_AGENT_RECIPIENT_REFUSAL);
			return;
		}
		if (request.expectedRecipientId !== undefined && request.expectedRecipientId !== target.sessionId) {
			this.fail(request, "Reply target does not match the expected recipient");
			return;
		}
		const digest = crossNodeDigest(request.signature);
		const existing = await this.state.outbox.read(message.id);
		this.markRoutingProgress(request);
		if (existing.status === "found") {
			await this.waitForEarlierRemote(request, ticket, {
				targetIdentity: target.identity,
				...(targetMatch === undefined ? {} : { targetMatch }),
			});
			if (this.closed) return;
			if (existing.row.state === "delivered" || existing.row.state === "failed") {
				// Already settled earlier: release its order ticket before post-settlement store writes
				// (`sentMessages.accept`) so later sends to this target never wait on them.
				this.sendOrder.finish(ticket);
			}
			await this.answerExistingRow(request, target, digest, existing.row);
			return;
		}
		if (this.answerLocalDelivery(request, target)) return;
		const answering = await this.correlatedReply(request, target.sessionId);
		if (message.replyTo !== undefined) this.markRoutingProgress(request);
		if (answering === UNCERTAIN_ALIAS || answering === UNCERTAIN_ROUTE) return this.refuseRouteUnavailable(request);
		// Its target ended, and the failure its asker gets answers the ask: no reply does, as on the local path.
		if (answering === ENDED_ROUTE && !request.supervisorSend) return this.fail(request, UNAUTHORIZED_REPLY_REASON);
		const correlated = answering === ENDED_ROUTE ? undefined : answering;
		// A plain send also waits for its sender's earlier sends on their way to be held for a released child of that name,
		// and then behind any of them now held (#4326).
		const behindHolds = correlated === undefined && this.mayWaitBehindHolds(request);
		const heldFor = behindHolds ? targetMatch?.names?.map(heldForChild) : undefined;
		await this.waitForEarlierRemote(request, ticket, {
			targetIdentity: target.identity,
			...(targetMatch === undefined ? {} : { targetMatch }),
			...(heldFor === undefined || heldFor.length === 0 ? {} : { sameTargetAs: heldFor }),
		});
		if (this.closed) return;
		if (behindHolds && (await this.holdBehindHeldSend(request, ticket))) return;
		if (this.closed) return;
		// #5607: a reply to an ask its sender's alias received goes out as from that alias.
		await this.enqueueThroughOutbox(correlated ?? request, target, digest, correlated !== undefined, openingDeadlineAt);
		if (this.localSessionFor(target.identity) !== undefined && !this.closed) {
			let bound: ReturnType<typeof setTimeout> | undefined;
			const expired = new Promise<"expired">((resolve) => {
				bound = setTimeout(() => resolve("expired"), LOCAL_RETRY_LOOKUP_BOUND_MS);
				bound.unref?.();
			});
			try {
				await Promise.race([this.scanIdentity(target.identity), expired]);
			} finally {
				clearTimeout(bound);
			}
		}
	}

	/** `request`, checked by `deliverThroughOutbox`, written to the shared outbox; `correlatedReply`: an open ask's reply. */
	private async enqueueThroughOutbox(
		request: RemoteSendRequest,
		target: RemoteTarget,
		digest: string,
		correlatedReply: boolean,
		openingDeadlineAt: number,
	): Promise<void> {
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined && performance.now() >= progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS) {
			this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
			return;
		}
		const { message, from } = request;
		if (request.requirePendingReply && !correlatedReply) {
			await this.refuseUnauthorizedReply(request, { sessionId: target.sessionId, identity: target.identity });
			return;
		}
		const verticalReply =
			message.replyTo !== undefined &&
			this.host.supervisorCache.matchReply(message.replyTo, from.info.id, target.sessionId);
		// A session answers a sender outside its reach whose message reached it here, within the return path's bounds.
		let crossesGroups =
			!request.supervisorSend && !verticalReply && !correlatedReply && !reachesGroups(from, target.groups);
		const answered: ReturnPathParty | undefined =
			crossesGroups && mayUseReturnPath(message, request.supervisorSend, from)
				? { sessionId: target.sessionId, identity: stableIdentity(target.identity) }
				: undefined;
		let returnPath =
			answered !== undefined &&
			this.host.returnPaths?.use(from, answered, message.id, request.returnPathArrivalSeq) === true;
		while (
			!this.closed &&
			crossesGroups &&
			!returnPath &&
			answered !== undefined &&
			!request.requirePendingReply
		) {
			const outcome = await this.awaitReturnPathOpening(
				from,
				answered,
				request.returnPathArrivalSeq,
				openingDeadlineAt,
			);
			if (this.closed) return;
			if (outcome !== "settled") break;
			// The sender may have joined the target's group while waiting, so `delivered` skipped opening a return path.
			crossesGroups =
				!request.supervisorSend && !verticalReply && !correlatedReply && !reachesGroups(from, target.groups);
			if (!crossesGroups) break;
			if (progress !== undefined && performance.now() >= progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS) {
				this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
				return;
			}
			returnPath =
				this.host.returnPaths?.use(from, answered, message.id, request.returnPathArrivalSeq) === true;
		}
		if (this.closed) return;
		if (progress !== undefined && performance.now() >= progress.startedAt + RECIPIENT_SAVE_MAX_WAIT_MS) {
			this.fail(request, SHARED_STORAGE_UNAVAILABLE_REASON, request.requirePendingReply ? "session_not_found" : undefined);
			return;
		}
		if (crossesGroups && !returnPath) {
			this.fail(
				request,
				answered !== undefined && this.host.returnPaths?.closed(from, answered) === true
					? returnPathClosedReason(request.clientMessage.to)
					: from.reach === undefined
						? TARGET_GROUP_REFUSAL
						: outsideReachReason(from.reach),
			);
			return;
		}
		if (message.expectsReply === true && target.gates.replyCapability === "terminal") {
			this.fail(request, terminalChildAskRefusal(target.gates.name));
			return;
		}
		const senderIdentity = returnPathParty(from).identity;
		// A reply its ask's shared route authorizes claims that route in the write that queues it.
		const routeClaim: ReplyRouteClaimRequest | undefined =
			correlatedReply && message.replyTo !== undefined
				? {
						route: { replySenderSessionId: from.info.id, replyTargetSessionId: target.sessionId, replyTo: message.replyTo },
						kind: "reply",
					}
				: undefined;
		const frame: IntercomDeliveryFrame = {
			type: "message",
			from: from.info,
			message,
			...(request.supervisorSend ? { channel: "supervisor" as const } : {}),
			...(!request.supervisorSend && from.reach !== undefined
				? { senderReach: { home: from.reach.home, reachable: [...from.reach.reachable] } }
				: {}),
			...(returnPath ? { returnPath: true as const } : {}),
			...(senderIdentity === undefined ? {} : { senderIdentity }),
			...(routeClaim === undefined ? {} : { replyClaim: { askerSessionId: target.sessionId } }),
		};
		this.mayHaveSaved.add(request.clientMessage);
		const enqueued = await this.reserveAndEnqueue(
			{
				messageId: message.id,
				digest,
				targetIdentity: target.identity,
				...(message.expectsReply === true
					? { questionRoute: { targetSessionId: target.sessionId, senderGroupIdentity: senderGroupIdentity(from) } }
					: {}),
			},
			{
				targetIdentity: target.identity,
				originBrokerId: this.brokerId,
				digest,
				frame,
				...offlineHost(target.hostBrokerId),
				...(routeClaim === undefined ? {} : { routeClaim }),
			},
		);
		this.markRoutingProgress(request);
		if (enqueued.status === "unclaimable") {
			// Nothing was written. The same reply, queued meanwhile through another broker, is answered from its row;
			// otherwise another reply or the target's end holds the route, or it is gone: refused as retryable, and the
			// next attempt decides on the route as it is then.
			const queued = await this.state.outbox.read(message.id);
			if (queued.status === "found") {
				await this.answerExistingRow(request, target, digest, queued.row);
				return;
			}
			this.mayHaveSaved.delete(request.clientMessage);
			this.refuseRouteUnavailable(request);
			return;
		}
		if (enqueued.status === "conflict") {
			this.failConflict(request);
			return;
		}
		if (enqueued.status === "invalid") {
			this.fail(request, "Session not found");
			return;
		}
		if (enqueued.status === "full") {
			this.fail(request, outboxFullReason(enqueued));
			return;
		}
		// #4992: the ask is answered once its reply is queued (its claim): the replier ending before delivery does not
		// also fail it.
		await this.answerExistingRow(request, target, digest, enqueued.row);
	}

	/**
	 * The send that answers an open ask of `asker` with `request`'s reply: `request` itself when the ask's route is to its
	 * sender's id; #5607: `request` as from its sender's alias when the ask's route is to that alias, or `UNCERTAIN_ALIAS`
	 * while that alias is not confirmed its own now. Undefined when no open ask's route authorizes it.
	 */
	private async correlatedReply(
		request: RemoteSendRequest,
		asker: string,
	): Promise<RemoteSendRequest | typeof UNCERTAIN_ALIAS | typeof UNCERTAIN_ROUTE | typeof ENDED_ROUTE | undefined> {
		const replyTo = request.message.replyTo;
		if (replyTo === undefined) return undefined;
		const answers = async (replySenderSessionId: string): Promise<PendingAskMatchResult["status"]> => {
			if (
				this.pendingRouteSettlements.get(
					askKey({ senderSessionId: asker, targetSessionId: replySenderSessionId, messageId: replyTo }),
				)?.mode === "clear"
			)
				return "no-match";
			return (await this.state.pendingAsks.matchesReply({ replySenderSessionId, replyTargetSessionId: asker, replyTo }))
				.status;
		};
		const own = await answers(request.from.info.id);
		if (own === "match") return request;
		const alias = this.replyAlias(request);
		const aliased = alias === undefined ? "no-match" : await answers(alias.id);
		if (alias !== undefined && aliased === "match") {
			await this.confirmAlias(request, alias);
			return this.answeringAsHeld(request, alias);
		}
		// Another reply holds the route: refused as retryable, never sent as a plain message.
		if (own === "claimed" || aliased === "claimed") return UNCERTAIN_ROUTE;
		// Target already ended: permanent refusal without extra lookup.
		if (own === "ended" || aliased === "ended") return ENDED_ROUTE;
		return undefined;
	}

	/**
	 * Reserve the send and enqueue its row: in one write where the store offers it, otherwise in two, forgetting the
	 * reservation of a send the full queue refused. A conflicting reservation is answered `conflict`.
	 */
	private async reserveAndEnqueue(
		reservation: SentMessageReservation,
		request: OutboxEnqueueRequest,
	): Promise<OutboxEnqueueResult> {
		if (this.state.reserveAndEnqueue !== undefined) return this.state.reserveAndEnqueue(reservation, request);
		const reserved = await this.state.sentMessages.reserve(reservation);
		if (reserved.status === "conflict") return { status: "conflict", messageId: reservation.messageId };
		const enqueued = await this.state.outbox.enqueue(request);
		if (enqueued.status === "full" || enqueued.status === "unclaimable") {
			await this.state.sentMessages.forget({ messageId: reservation.messageId, digest: reservation.digest });
		}
		return enqueued;
	}

	/**
	 * A same-id retry of a send this broker delivered locally, whose recipient has since moved to another broker, is
	 * answered from that local delivery (the same check the local path makes), never sent through the outbox again. The
	 * answer waits, as the local path's does, until the records it is decided on are durable; if they never become so, the
	 * outcome is unknown. True when the send was answered.
	 */
	private answerLocalDelivery(request: RemoteSendRequest, target: RemoteTarget): boolean {
		const { message } = request;
		const delivered = this.host.deliveredMessages.lookupForTarget(message.id, request.signature, target.identity);
		if (delivered === "miss") return false;
		if (delivered === "conflict") {
			this.failConflict(request);
			return true;
		}
		if (delivered === "invalid") {
			this.fail(request, "Intercom accepted-delivery authority is invalid; refusing possible duplicate delivery");
			return true;
		}
		const whenDurable = (then: () => void): void =>
			afterDurable(this.host.deliveredMessages, then, () =>
				this.failOutcomeUnknown(request, DELIVERY_NOT_CONFIRMED_REASON),
			);
		if (delivered === "uncertain") {
			whenDurable(() =>
				this.failOutcomeUnknown(
					request,
					"Intercom cannot prove whether this reserved operation reached its recipient; refusing redelivery",
				),
			);
			return true;
		}
		if (message.expectsReply === true) {
			const questionTarget = this.host.deliveredMessages.lookupQuestionTarget(
				message.id,
				request.signature,
				senderGroupIdentity(request.from),
			);
			if (questionTarget === undefined) {
				this.fail(request, "Accepted Intercom question route could not be securely rebound");
				return true;
			}
		}
		whenDurable(() => {
			if (message.expectsReply === true && request.resolveReplyTarget && request.attemptId !== undefined) {
				this.host.write(request.socket, {
					type: "question_target",
					messageId: message.id,
					attemptId: request.attemptId,
					sessionId: target.sessionId,
				});
			}
			this.host.write(request.socket, { type: "delivered", messageId: message.id, attemptId: request.attemptId });
		});
		return true;
	}

	/** Report a row's current state to its sender, and keep waiting on it until it settles. */
	private async answerExistingRow(
		request: RemoteSendRequest,
		target: RemoteTarget,
		digest: string,
		row: OutboxRow,
	): Promise<void> {
		const { message } = request;
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined) this.stopProgress(progress);
		if (row.digest !== digest || row.targetIdentity !== target.identity) {
			this.failConflict(request);
			return;
		}
		if (row.state === "failed") {
			this.fail(request, row.failureReason ?? "Session not found");
			return;
		}
		const asksTarget = message.expectsReply === true && request.resolveReplyTarget && request.attemptId !== undefined;
		if (row.state === "delivered") {
			const now = performance.now();
			const acceptance: SendProgress = {
				startedAt: progress?.startedAt ?? now,
				clientDeadlineAt: progress?.clientDeadlineAt ?? now + SEND_RESPONSE_TIMEOUT_MS,
				hadProgress: true,
				lastProgressAt: now,
				reportingEnabled: true,
				socket: request.socket,
				messageId: message.id,
				...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
			};
			this.scheduleProgressHold(acceptance, now);
			try {
				await this.state.sentMessages.accept({ messageId: message.id, digest });
			} finally {
				this.stopProgress(acceptance);
			}
			if (asksTarget) await this.writeQuestionTarget(request.socket, message.id, request.attemptId, target);
			this.host.write(request.socket, { type: "delivered", messageId: message.id, attemptId: request.attemptId });
			return;
		}
		const offline = target.hostBrokerId === undefined;
		const previous = this.waiters.get(message.id);
		if (previous !== undefined) this.dropWaiter(previous);
		const now = performance.now();
		const waitingSince = progress?.startedAt ?? now;
		const clientDeadlineAt = progress?.clientDeadlineAt ?? now + SEND_RESPONSE_TIMEOUT_MS;
		const waiter: Waiter = {
			messageId: message.id,
			digest,
			socket: request.socket,
			...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
			senderSessionId: request.from.info.id,
			senderKey: deliveryTargetIdentity(request.from),
			sender: reservationSender(request.from),
			expectsReply: message.expectsReply === true,
			resolveReplyTarget: request.resolveReplyTarget,
			targetSessionId: target.sessionId,
			targetIdentity: target.identity,
			queued: offline,
			timer: undefined,
			waitingSince,
			clientDeadlineAt,
		};
		if (offline) {
			this.armWaiter(waiter, DELIVERED_MESSAGE_TTL_MS);
			this.setWaiter(waiter);
			await this.writeQueued(request.socket, message.id, request.attemptId, target.identity);
			return;
		}
		const remaining = this.capRemaining(waiter);
		if (remaining === 0) {
			this.setWaiter(waiter);
			this.expireUncertain(waiter);
			return;
		}
		const receiptWaitMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, remaining);
		this.armWaiter(waiter, receiptWaitMs);
		this.setWaiter(waiter);
		if (waiter.clientDeadlineAt - (now + receiptWaitMs) < MIN_WAIT_CLIENT_MARGIN_MS) {
			this.holdSender(waiter, receiptWaitMs);
		}
		if (asksTarget) await this.writeQuestionTarget(request.socket, message.id, request.attemptId, target);
		await this.bus.publish({
			brokerId: target.hostBrokerId!,
			reason: "outbox",
			version: row.sequence,
			targetIdentity: row.targetIdentity,
		});
		// A clean quit recorded before this send's row was written is seen here; one recorded after it wakes this
		// broker (`wakeWaitingOrigins`), so a send racing its recipient's quit is queued either way. The waiter's own
		// receipt wait keeps running meanwhile, so slow reads here never hold the sender past it.
		void this.queueIfRecipientLeft(waiter).catch((error: Error) => this.report(error));
	}

	private async writeQueued(
		socket: BrokerConnectedSession["socket"],
		messageId: string,
		attemptId: string | undefined,
		identity: string,
	): Promise<void> {
		this.host.write(socket, queuedFrame(messageId, attemptId, await this.queuePosition(identity, messageId)));
	}

	/** #4896: counted, not listed: a send to a busy recipient never reads its whole queue to learn its place. */
	private async queuePosition(identity: string, messageId: string): Promise<number> {
		const counted = await this.state.outbox.undeliveredPosition(identity, messageId);
		return counted.status === "positioned" ? counted.position : 1;
	}

	/**
	 * A send routed to a live recipient that has since quit, before any broker claimed its row: the row was never
	 * written to the recipient and no broker hosts it now, so the sender is to be told `queued`, as for a send routed
	 * after the quit, instead of waiting out a receipt that cannot come and hearing the outcome is uncertain. Presence
	 * is read before the row, so a row still unclaimed was never written to any recipient. Only reads: the row's queue
	 * position when that holds, otherwise undefined.
	 */
	private async positionIfRecipientLeft(waiter: Waiter): Promise<number | undefined> {
		// A recipient connected here has not left: a reply on a shared route is queued for it through the outbox, and this
		// broker hands it over once the recipient's id is confirmed its own, whatever its presence lease says meanwhile.
		if (this.localSessionFor(waiter.targetIdentity) !== undefined) return undefined;
		const presence = await this.state.leases.read({ kind: "presence", targetIdentity: waiter.targetIdentity });
		if (presence.status === "invalid") return undefined;
		if (presence.status === "found" && presence.lease.ageMs < BROKER_LEASE_STALE_AFTER_MS) return undefined;
		const read = await this.state.outbox.read(waiter.messageId);
		if (read.status !== "found" || read.row.state !== "queued" || read.row.claimAttempts !== 0) return undefined;
		return this.queuePosition(waiter.targetIdentity, waiter.messageId);
	}

	/** Tell a still-waiting sender `queued`, at once: every read was made before. True when it was told. */
	private settleQueued(waiter: Waiter, position: number): boolean {
		if (waiter.queued || this.waiters.get(waiter.messageId) !== waiter) return false;
		this.dropWaiter(waiter);
		const queued: Waiter = { ...waiter, queued: true, timer: undefined, capTimer: undefined, holdCheck: undefined };
		this.armWaiter(queued, DELIVERED_MESSAGE_TTL_MS);
		this.setWaiter(queued);
		this.host.write(queued.socket, queuedFrame(queued.messageId, queued.attemptId, position));
		void this.wakeReleasedRecipient(queued).catch((error: Error) => this.report(error));
		return true;
	}

	/**
	 * #4512: a send routed to a released child's presence but written only after the child left, and after its
	 * departure looked for sends waiting for it, is queued with nothing to wake the child before its owner's broker's
	 * next backup poll. This broker makes that check itself: the same reservation, found by the exact ids the
	 * recipient had, the same sends found by the ids its owner reserved, and the same claim on the send it finds, so
	 * the two checks never wake the child twice for one send.
	 */
	private async wakeReleasedRecipient(waiter: Waiter): Promise<void> {
		for (const id of [waiter.targetSessionId, returnAddressOf(waiter.targetIdentity)]) {
			if (id === undefined) continue;
			const lookup = await this.state.reservations.lookup(
				normalizeTarget(id),
				waiter.sender,
				BROKER_LEASE_STALE_AFTER_MS,
			);
			if (lookup.status !== "reserved") continue;
			const { reservation } = lookup;
			if (!reservation.wake) return;
			const aliases = reservation.targets.filter((target) => target !== reservation.childTarget);
			const waiting = await this.sendsWaitFor(reservation, aliases, reservation.group);
			const sender = this.host.sessions.get(waiter.senderSessionId);
			const chain = waiting?.chain ?? (sender === undefined ? undefined : this.senderChain(sender));
			if (waiting !== undefined) await this.requestWake(reservation, waiting.messageId, chain);
			return;
		}
	}

	/**
	 * Off the receipt wait (a wake-up, the outcome poll, right after routing): the waiter's own timers keep running
	 * while this reads, so `expireWaiter` still answers the sender in time, and an answer here after that is dropped.
	 */
	private async queueIfRecipientLeft(waiter: Waiter): Promise<void> {
		if (waiter.queued || this.waiters.get(waiter.messageId) !== waiter) return;
		const position = await this.positionIfRecipientLeft(waiter);
		if (position !== undefined) this.settleQueued(waiter, position);
	}

	/** A recipient left: the brokers waiting on its undelivered rows re-read them, and queue the ones never claimed. */
	private async wakeWaitingOrigins(identity: string): Promise<void> {
		const listed = await this.state.outbox.listUndelivered(identity);
		if (listed.status !== "listed") return;
		for (const origin of new Set(listed.rows.map((row) => row.originBrokerId))) {
			if (origin === this.brokerId) void this.checkOutcomes();
			else await this.bus.publish({ brokerId: origin, reason: "outcome", version: 0 });
		}
	}
	private async writeQuestionTarget(
		socket: BrokerConnectedSession["socket"],
		messageId: string,
		attemptId: string | undefined,
		target: Pick<RemoteTarget, "sessionId">,
	): Promise<void> {
		if (attemptId === undefined) return;
		this.host.write(socket, { type: "question_target", messageId, attemptId, sessionId: target.sessionId });
	}

	/**
	 * A plain send whose sender still has a send held here for the same target is held behind it, even when the target is
	 * back: delivered now, it would reach the target before the held send, which a check of the holds hands on only
	 * later (#4326). It is held for the earlier send's reservation, so the check decides both alike and hands them on in
	 * the order they were held. True when the send was held, refused, or the router closed.
	 */
	private async holdBehindEarlierHold(request: RemoteSendRequest, ticket: SendOrderTicket): Promise<boolean> {
		const earlier = this.earlierHoldsFor(request, ticket);
		const latest = earlier[0];
		if (latest === undefined) return false;
		await this.waitForEarlierRemote(request, ticket, {
			targetIdentity: heldForChild(latest.childName),
			targetMatch: { names: [...new Set(earlier.map((hold) => hold.childName)), request.target] },
		});
		if (this.closed) return true;
		return this.holdBehind(request, ticket, this.earlierHoldsFor(request, ticket));
	}

	/**
	 * A plain send that found its target back and waited for its sender's earlier sends to it: one of them that is held
	 * here now, or being handed on, keeps it behind (#4326). True when the send was held, refused, or the router closed.
	 */
	private async holdBehindHeldSend(request: RemoteSendRequest, ticket: SendOrderTicket): Promise<boolean> {
		const earlier = this.earlierHoldsFor(request, ticket);
		return earlier.length > 0 && (await this.holdBehind(request, ticket, earlier));
	}

	/**
	 * Whether `request` is a plain send that may wait behind a send its sender has held: not a supervisor send, a reply
	 * that needs its pending ask, one to an expected recipient, or one from a client that cannot wait. A held send handed
	 * on is one too: it may have arrived after a send that is held again (#4326).
	 */
	private mayWaitBehindHolds(request: RemoteSendRequest): boolean {
		if (request.supervisorSend || request.requirePendingReply || request.expectedRecipientId !== undefined) return false;
		return request.awaitRestoringRecipient;
	}

	/** When the send routed under `ticket` arrived: its first routing's ticket, also once a check handed it on. */
	private arrivalOf(ticket: SendOrderTicket): number {
		return this.handedOnTickets.get(ticket) ?? ticket.seq;
	}

	/** The sends `request`'s sender holds here for the same target, or is handing on, that arrived before it: latest first. */
	private earlierHoldsFor(request: RemoteSendRequest, ticket: SendOrderTicket): TrackedHold[] {
		if (!this.mayWaitBehindHolds(request)) return [];
		return this.earlierHolds(request.from.info.id, normalizeTarget(request.target), ticket, request.message.id);
	}

	/**
	 * Holds `request` after its sender's sends in `earlier` (latest first) while one of them is still held here or being
	 * handed on: for the reservation of the latest one still held, or, while one is being handed on, of the latest.
	 */
	private async holdBehind(
		request: RemoteSendRequest,
		ticket: SendOrderTicket,
		earlier: readonly TrackedHold[],
	): Promise<boolean> {
		const target = normalizeTarget(request.target);
		const senderId = request.from.info.id;
		// A send that arrived before this one and is still held here, or that this broker is handing on, is waited for:
		// held for the reservation of the latest of them. This broker hands on each send it holds, also one whose row
		// another broker dropped, so what it holds is what is waited for (#4326).
		const earlierHold = earlier.find((hold) => this.holds.get(hold.messageId) === hold) ??
			(this.handingOn(senderId, target, ticket) ? earlier[0] : undefined);
		if (earlierHold === undefined) return false;
		const listed = await this.state.heldSends.list(earlierHold.reservationKey);
		this.markRoutingProgress(request);
		if (listed.status === "listed" && listed.sends.length >= MAX_HELD_SENDS) {
			this.fail(request, restoringRecipientRetryReason(earlierHold.childName), earlierHold.reasonCode);
			return true;
		}
		const chain = this.senderChain(request.from);
		const held = {
			reservationKey: earlierHold.reservationKey,
			originBrokerId: this.brokerId,
			senderSessionId: senderId,
			request: request.clientMessage as HeldSendRequest,
			...(chain === undefined ? {} : { chain }),
		};
		this.mayHaveSaved.add(request.clientMessage);
		let result = await this.state.heldSends.hold(held);
		if (result.status === "duplicate" && (await this.state.heldSends.drop(request.message.id)).status === "dropped") {
			result = await this.state.heldSends.hold(held);
		}
		this.markRoutingProgress(request);
		if (result.status !== "held") return false;
		this.trackHold(request, ticket, earlierHold.reservationKey, earlierHold.childName, earlierHold.reasonCode, chain);
		// The first row its reservation has, as when the earlier send's row was dropped meanwhile, asks for the wake that
		// send's own row asked for (#4326).
		if (listed.status === "listed" && listed.sends.length === 0) {
			const current = await this.activeReservation(earlierHold.reservationKey);
			if (current?.wake === true) await this.requestWake(current, request.message.id, chain);
		}
		void this.guard(this.checkHolds());
		return true;
	}

	/**
	 * The sends other than `messageId` that `senderId` has held here for `target`, or that a check of the holds is
	 * handing on, that arrived before the send routed under `ticket`: the latest first.
	 */
	private earlierHolds(senderId: string, target: string, ticket: SendOrderTicket, messageId: string): TrackedHold[] {
		const arrival = this.arrivalOf(ticket);
		const earlier = (hold: TrackedHold): boolean =>
			hold.messageId !== messageId && holdFrom(hold, senderId, target, arrival);
		const found = new Set<TrackedHold>();
		for (const hold of this.holds.values()) if (earlier(hold)) found.add(hold);
		for (const handOff of this.handOffs.values())
			if (stillHandingOn(handOff, ticket) && earlier(handOff.hold)) found.add(handOff.hold);
		return [...found].sort((a, b) => b.arrival - a.arrival);
	}

	/**
	 * Whether a check of the holds is handing on a send `senderId` held here for `target` that arrived before the send
	 * routed under `ticket`.
	 */
	private handingOn(senderId: string, target: string, ticket: SendOrderTicket): boolean {
		const arrival = this.arrivalOf(ticket);
		for (const handOff of this.handOffs.values())
			if (stillHandingOn(handOff, ticket) && holdFrom(handOff.hold, senderId, target, arrival)) return true;
		return false;
	}

	/**
	 * Keeps a held send until a check of the holds hands it on or it expires, and tells its sender it is held: at once
	 * `queued`, when the wake it waits for was deferred (`current`'s `wakeDueInMs`), so the sender does not wait for that
	 * wake.
	 */
	private trackHold(
		request: RemoteSendRequest,
		ticket: SendOrderTicket,
		reservationKey: string,
		childName: string,
		reasonCode: DeliveryFailureReasonCode,
		chain: RestoringReservationWakeChain | undefined,
		current?: RestoringReservation,
	): void {
		const { message } = request;
		const previous = this.holds.get(message.id);
		if (previous !== undefined) clearTimeout(previous.timer);
		const timer = setTimeout(() => void this.expireHold(message.id, 0), RESTORING_RECIPIENT_HOLD_MS);
		timer.unref?.();
		const returnAddress = request.from.registrationReturnAddress;
		const hold: TrackedHold = {
			messageId: message.id,
			reservationKey,
			childName,
			target: normalizeTarget(request.target),
			arrival: this.handedOnTickets.get(ticket) ?? ticket.seq,
			socket: request.socket,
			senderId: request.from.info.id,
			...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
			clientMessage: request.clientMessage,
			reasonCode,
			timer,
			expiresAt: performance.now() + RESTORING_RECIPIENT_HOLD_MS,
			arm: 0,
			...(returnAddress === undefined ? {} : { senderReturnAddress: returnAddress }),
			...(chain === undefined ? {} : { chain }),
		};
		this.holds.set(message.id, hold);
		const wakeDueInMs = current?.wakeDueInMs;
		if (
			current !== undefined &&
			((current.wakeSent === true && this.answerQueuedHold(hold, current)) ||
				(wakeDueInMs !== undefined && wakeDueInMs > 0 && this.answerDeferredHold(hold, wakeDueInMs, current)))
		) {
			const answered = this.sendProgress.get(request.clientMessage);
			if (answered !== undefined) this.stopProgress(answered);
			return;
		}
		// Stop routing progress reporting before writing the 20 s hold so no 8 s routing hold can shrink it during `requestWake`.
		const progress = this.sendProgress.get(request.clientMessage);
		if (progress !== undefined) {
			this.stopProgress(progress);
			const holdDeadline = performance.now() + RESTORING_RECIPIENT_HOLD_MS + HELD_SEND_GRACE_MS;
			if (holdDeadline > progress.clientDeadlineAt) progress.clientDeadlineAt = holdDeadline;
		}
		this.host.write(request.socket, {
			type: "send_held",
			messageId: message.id,
			...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
			timeoutMs: RESTORING_RECIPIENT_HOLD_MS,
		});
	}

	/** §5.7: a reservation shared by another broker holds this send here, at its origin. */
	private async holdForRemoteReservation(request: RemoteSendRequest, ticket: SendOrderTicket): Promise<boolean> {
		const { from, message } = request;
		const lookup = await this.state.reservations.lookup(
			normalizeTarget(request.target),
			reservationSender(from),
			BROKER_LEASE_STALE_AFTER_MS,
		);
		if (lookup.status === "none" || lookup.status === "invalid") return false;
		const reservation = lookup.reservation;
		if (lookup.status === "gone") {
			this.fail(request, reservation.gone ?? restoringRecipientRetryReason(reservation.childName));
			return true;
		}
		this.markRoutingProgress(request);
		const reservationTarget = heldForChild(reservation.childName);
		const reservationNames = [reservation.childName, ...reservation.targets];
		await this.waitForEarlierRemote(request, ticket, {
			targetIdentity: reservationTarget,
			targetMatch: { names: reservationNames },
		});
		if (this.closed) return true;
		const listed = await this.state.heldSends.list(reservation.reservationKey);
		this.markRoutingProgress(request);
		const count = listed.status === "listed" ? listed.sends.length : 0;
		const reasonCode = unrestoredReasonCode(reservation.reservationKey, reservation.wake);
		if (!request.awaitRestoringRecipient || count >= MAX_HELD_SENDS) {
			this.fail(request, restoringRecipientRetryReason(reservation.childName), reasonCode);
			return true;
		}
		// Stamped from its registered sender, never from the message: a wake asked for it later carries it.
		const chain = this.senderChain(from);
		const held = {
			reservationKey: reservation.reservationKey,
			originBrokerId: this.brokerId,
			senderSessionId: from.info.id,
			request: request.clientMessage as HeldSendRequest,
			...(chain === undefined ? {} : { chain }),
		};
		// A send from a chain of wakes too long wakes nobody: when no send held before it may wake the child, it would be the
		// one to (now, or once the child is wakeable), so it is refused with why; behind one that may, it is held and
		// reaches the child with it.
		const tooDeep = this.chainRefusal(reservation, chain);
		const ahead = listed.status === "listed" ? listed.sends : [];
		if (tooDeep !== undefined && ahead.every((send) => this.chainRefusal(reservation, send.chain) !== undefined)) {
			this.fail(request, notWokenReason(reservation.childName, tooDeep));
			return true;
		}
		this.mayHaveSaved.add(request.clientMessage);
		let result = await this.state.heldSends.hold(held);
		if (result.status === "duplicate" && (await this.state.heldSends.drop(message.id)).status === "dropped") {
			result = await this.state.heldSends.hold(held);
		}
		this.markRoutingProgress(request);
		if (result.status !== "held") return true;
		// #4488: a released child is parked while its owner releases it, then made wakeable, and its owner's broker looks
		// for held sends as it makes it wakeable. When that look came before this send was written and this send found it
		// still parked, only a read made now that the send is written sees it wakeable: one of the two asks for the wake.
		const current =
			reservation.wake || count > 0 ? reservation : await this.activeReservation(reservation.reservationKey);
		if (!reservation.wake && count === 0) this.markRoutingProgress(request);
		const wake = current?.wake === true;
		this.trackHold(
			request,
			ticket,
			reservation.reservationKey,
			reservation.childName,
			wake ? unrestoredReasonCode(reservation.reservationKey, true) : reasonCode,
			chain,
			current,
		);
		if (current?.wake === true && count === 0) {
			await this.requestWake(current, message.id, chain);
		}
		return true;
	}

	private async activeReservation(reservationKey: string): Promise<RestoringReservation | undefined> {
		const read = await this.state.reservations.read(reservationKey);
		return read.status === "active" && read.reservation.gone === undefined ? read.reservation : undefined;
	}

	private async expireHold(messageId: string, arm: number): Promise<void> {
		const hold = this.holds.get(messageId);
		if (hold === undefined) return;
		// Its reservation is read first, as a check of the holds reads it: the wake it waits for may not have gone out yet
		// though the clocks say it is due (the database's clock jumped forward), may have just gone out, or its child may
		// have come back, without this broker being told yet.
		const decision = await this.holdDecision(hold.reservationKey, new Map()).catch(() => undefined);
		// A check of the holds settled or extended it meanwhile: this expiry is stale.
		if (this.holds.get(messageId) !== hold || hold.arm !== arm) return;
		if (decision !== undefined) {
			if (!(await this.settleHold(hold, decision)) || hold.arm !== arm) return;
			if (this.holds.get(messageId) !== hold) return;
		}
		this.holds.delete(messageId);
		clearTimeout(hold.timer);
		try {
			// Its row may be gone already, dropped by a broker that took this one for gone: this broker still holds the send
			// and is the one that answers its sender.
			if ((await this.state.heldSends.drop(messageId)).status === "invalid") return;
		} catch (error) {
			this.report(error);
		}
		this.failHold(hold, restoringRecipientRetryReason(hold.childName), hold.reasonCode);
	}

	/**
	 * The wake `hold` waits for was deferred by the child's owner's broker, and is due in `wakeDueInMs`: the send is held
	 * past it, and its sender is answered `queued` now, once, so it does not wait for that wake. `reservation` is the one
	 * it waits on. False when this broker's host cannot answer a send before it is delivered: the hold stays as it was.
	 */
	private answerDeferredHold(hold: TrackedHold, wakeDueInMs: number, reservation: RestoringReservation): boolean {
		const timeoutMs = Math.ceil(wakeDueInMs) + RESTORING_RECIPIENT_HOLD_MS;
		if (!this.answerHold(hold, reservation, timeoutMs)) return false;
		this.extendHold(hold, timeoutMs);
		return true;
	}

	/**
	 * The wake `hold` waits for went out to the child's owner (`reservation` is `wakeSent`): its sender is answered
	 * `queued` now, once, and the send waits for the child itself with no deadline, until the child registers, or its
	 * owner ends the reservation or leaves it unrenewed for `ENDED_CHILD_OWNER_AWAY_MAX_MS`. An expiry already running
	 * for it is stale. False when this broker's host cannot answer a send before it is delivered.
	 */
	private answerQueuedHold(hold: TrackedHold, reservation: RestoringReservation): boolean {
		if (!this.answerHold(hold, reservation, undefined)) return false;
		clearTimeout(hold.timer);
		hold.timer = undefined;
		hold.arm++;
		hold.expiresAt = Number.POSITIVE_INFINITY;
		return true;
	}

	/** Answer `hold`'s sender `queued`, once, pinned to `reservation`'s child; `timeoutMs` while its wake is deferred. */
	private answerHold(hold: TrackedHold, reservation: RestoringReservation, timeoutMs: number | undefined): boolean {
		const answer = this.host.answerDeferred;
		if (answer === undefined) return false;
		if (hold.answered !== undefined) return true;
		hold.answered = {
			socket: hold.socket,
			senderId: hold.senderId,
			messageId: hold.messageId,
			...(hold.attemptId === undefined ? {} : { attemptId: hold.attemptId }),
			...(hold.senderReturnAddress === undefined ? {} : { senderReturnAddress: hold.senderReturnAddress }),
			clientMessage: hold.clientMessage as HeldSend["clientMessage"],
		};
		hold.pin = {
			childName: hold.childName,
			reservationKey: hold.reservationKey,
			ownerSessionId: reservation.ownerSessionId,
			recipients: reservedIds(reservation),
			...(hold.chain === undefined ? {} : { chain: hold.chain }),
		};
		answer(hold.answered, timeoutMs, hold.pin);
		return true;
	}

	/** Hold `hold` at least `timeoutMs` from now. */
	private extendHold(hold: TrackedHold, timeoutMs: number): void {
		const until = performance.now() + timeoutMs;
		if (until <= hold.expiresAt) return;
		clearTimeout(hold.timer);
		const arm = ++hold.arm;
		hold.timer = setTimeout(() => {
			if (this.holds.get(hold.messageId) === hold) void this.expireHold(hold.messageId, arm);
		}, Math.min(timeoutMs, 2 ** 31 - 1));
		hold.timer.unref?.();
		hold.expiresAt = until;
	}

	/** Tell the sender of `hold` that it was not delivered: as a message, once it was answered `queued`. */
	private failHold(hold: TrackedHold, reason: string, reasonCode?: DeliveryFailureReasonCode): void {
		if (hold.answered !== undefined && this.host.failHeld !== undefined)
			this.host.failHeld(hold.answered, hold.childName, reason);
		else this.writeHoldFailure(hold, reason, reasonCode);
	}

	private writeHoldFailure(hold: TrackedHold, reason: string, reasonCode?: DeliveryFailureReasonCode): void {
		this.host.write(hold.socket, {
			type: "delivery_failed",
			messageId: hold.messageId,
			...(hold.attemptId === undefined ? {} : { attemptId: hold.attemptId }),
			reason,
			...(reasonCode === undefined ? {} : { reasonCode }),
		});
	}

	/** Read the reservation of every send held here and dispatch or refuse the ones whose hold ended (§5.7). */
	private async checkHolds(): Promise<void> {
		if (this.checkingHolds !== undefined) {
			this.checkingHolds.again = true;
			return;
		}
		const state = { again: false };
		this.checkingHolds = state;
		try {
			do {
				state.again = false;
				// Each reservation is read once a pass, for the earliest hold that reaches it, also through a supersession:
				// the sends held for one child are handed on in the order they were held. A later hold that read a
				// reservation again could find it taken after an earlier hold found it still reserved, and be sent before
				// it (#4326).
				const reads = new Map<string, RestoringReservationReadResult>();
				for (const hold of [...this.holds.values()]) {
					const decision = await this.holdDecision(hold.reservationKey, reads);
					if (this.holds.get(hold.messageId) !== hold) continue;
					await this.settleHold(hold, decision);
				}
			} while (state.again && !this.closed);
		} catch (error) {
			this.report(error);
		} finally {
			this.checkingHolds = undefined;
		}
	}

	/**
	 * Acts on what `hold`'s reservation says: keeps it held (past a deferred wake, while that wake has not gone out, and
	 * the usual hold after it once it has), or ends its hold, refusing it or handing it on. True while it stays held.
	 */
	private async settleHold(hold: TrackedHold, decision: HoldDecision): Promise<boolean> {
		if (decision.kind === "keep") {
			const { reservation } = decision;
			// The wake went out: the send waits for the child itself, with no deadline.
			if (reservation?.wakeSent === true && this.answerQueuedHold(hold, reservation)) return true;
			if (decision.wakeDueInMs !== undefined && reservation !== undefined)
				this.answerDeferredHold(hold, decision.wakeDueInMs, reservation);
			else if (decision.wakeDeferred === true) {
				// Due by the clocks, but not sent yet (the database's clock jumped forward): held on.
				if (reservation === undefined || !this.answerDeferredHold(hold, 0, reservation))
					this.extendHold(hold, RESTORING_RECIPIENT_HOLD_MS);
			} else if (hold.answered !== undefined && hold.heldPastWake !== true) {
				// The deferred wake it waited for went out: the child has the usual hold from now to come for it.
				hold.heldPastWake = true;
				this.extendHold(hold, RESTORING_RECIPIENT_HOLD_MS);
			}
			return true;
		}
		this.holds.delete(hold.messageId);
		clearTimeout(hold.timer);
		// Until it is routed again, a later send from its sender waits behind it, also while its row is removed.
		const handOff: HandOff = { hold };
		if (decision.kind === "dispatch") this.handOffs.set(hold.messageId, handOff);
		try {
			// A row already gone was dropped by a broker that took this one for gone: this broker still holds the send and
			// is the one that answers its sender, so it is refused or handed on all the same. Handed on, it keeps its
			// message id, so a copy that went out some other way is not delivered twice.
			if ((await this.state.heldSends.drop(hold.messageId)).status === "invalid") return false;
			if (decision.kind === "refuse") {
				this.failHold(hold, decision.reason);
				return false;
			}
			// One answered `queued` was accepted: it is routed as its sender sent it, also after that sender left.
			const sender = this.host.sessions.get(hold.senderId);
			if (hold.heldAgain === true && hold.answered !== undefined && this.host.dispatchHeld !== undefined) {
				// Kept across a restart: it goes only to the session that ended the reservation by registering as the child
				// it was kept for, under the name it was sent to; otherwise it fails.
				const recipient = keptRecipient(hold, decision);
				if (recipient === undefined) {
					this.failHold(hold, notHeldAgainReason(hold.childName));
					return false;
				}
				this.handedOn.add(hold.clientMessage);
				this.host.dispatchHeld(hold.answered, recipient);
			} else if (hold.answered !== undefined && this.host.dispatchHeld !== undefined) {
				this.handedOn.add(hold.clientMessage);
				this.host.dispatchHeld(hold.answered);
			} else if (sender?.socket === hold.socket) {
				this.handedOn.add(hold.clientMessage);
				this.host.dispatch(hold.socket, hold.clientMessage, hold.senderId);
			}
		} finally {
			// Routed again, it is waited for until that routing ends; otherwise it is not handed on here.
			if (handOff.ticket === undefined && this.handOffs.get(hold.messageId) === handOff)
				this.handOffs.delete(hold.messageId);
		}
		return false;
	}

	/**
	 * Whether the sends held for `reservationKey` stay held, are refused, or are handed on, following supersessions. A
	 * reservation already in `reads` is not read again.
	 */
	private async holdDecision(
		reservationKey: string,
		reads: Map<string, RestoringReservationReadResult>,
	): Promise<HoldDecision> {
		let key = reservationKey;
		for (let hop = 0; hop < MAX_SUPERSEDED_HOPS; hop++) {
			let read = reads.get(key);
			if (read === undefined) {
				read = await this.state.reservations.read(key);
				reads.set(key, read);
			}
			if (read.status === "active") {
				if (read.reservation.gone !== undefined) return { kind: "refuse", reason: read.reservation.gone };
				// Its owner's broker has not renewed it for as long as an owner may be away: the child is not coming back for it.
				if (read.ageMs > ENDED_CHILD_OWNER_AWAY_MAX_MS)
					return { kind: "refuse", reason: ownerAwayReason(read.reservation.childName) };
				const { wakeDueInMs, wakeDeferred } = read.reservation;
				return {
					kind: "keep",
					...(wakeDueInMs === undefined ? {} : { wakeDueInMs }),
					...(wakeDeferred === undefined ? {} : { wakeDeferred }),
					reservation: read.reservation,
				};
			}
			if (read.status === "ended" && read.end.outcome === "superseded") {
				key = read.end.by;
				continue;
			}
			if (read.status === "ended" && read.end.outcome === "released" && read.end.refusal !== undefined)
				return { kind: "refuse", reason: read.end.refusal };
			if (read.status === "ended" && read.end.outcome === "consumed" && read.end.sessionId !== undefined)
				return {
					kind: "dispatch",
					consumedBy: {
						sessionId: read.end.sessionId,
						childTarget: read.end.childTarget ?? "",
						...(read.end.authorizedBy === undefined ? {} : { authorizedBy: read.end.authorizedBy }),
					},
				};
			return read.status === "invalid" ? { kind: "keep" } : { kind: "dispatch" };
		}
		return { kind: "keep" };
	}

	// ---------------------------------------------------------------------------------------------------------
	// Delivering the shared outbox to this broker's sessions

	private scanIdentity(identity: string): Promise<void> {
		if (this.closed) return Promise.resolve();
		const running = this.scanning.get(identity);
		if (running !== undefined) {
			running.rescan = true;
			return running.done;
		}
		const state: { rescan: boolean; done: Promise<void> } = { rescan: false, done: Promise.resolve() };
		this.scanning.set(identity, state);
		const done = (async () => {
			try {
				do {
					state.rescan = false;
					await this.claimFor(identity);
				} while (state.rescan && !this.closed);
			} catch (error) {
				this.report(error);
			} finally {
				if (this.scanning.get(identity) === state) this.scanning.delete(identity);
			}
		})();
		state.done = done;
		return done;
	}

	/**
	 * Scans every recipient this broker hosts. With several, one read first finds those with undelivered rows, and only
	 * they are claimed for: a backup poll or resync across idle recipients costs one statement, not a claim each (#6560).
	 * A row queued after the read is claimed when its send's wake-up hint arrives, or at the next scan, as one queued
	 * right after a claim's own read is. When the read fails, every recipient is claimed for, as without it.
	 */
	private scanAll(): void {
		const identities = [...new Set([...this.host.sessions.values()].map(deliveryTargetIdentity))];
		const outbox = this.state.outbox;
		if (identities.length < 2 || outbox.withUndelivered === undefined) {
			for (const identity of identities) this.scanIdentity(identity);
			return;
		}
		void outbox.withUndelivered(identities).then(
			(found) => {
				for (const identity of identities) if (found.has(identity)) this.scanIdentity(identity);
			},
			(error: unknown) => {
				this.report(error);
				for (const identity of identities) this.scanIdentity(identity);
			},
		);
	}

	private localSessionFor(identity: string): BrokerConnectedSession | undefined {
		for (const session of this.host.sessions.values()) {
			if (deliveryTargetIdentity(session) === identity) return session;
		}
		return undefined;
	}

	private async claimFor(identity: string): Promise<void> {
		const recipient = this.localSessionFor(identity);
		if (recipient === undefined) return;
		// #5607: rows sent to its id across nodes are taken for it only while the store confirms the id is its own; a later
		// scan takes them once it does.
		const owner = this.ownerCheck(recipient);
		if (owner !== undefined && (await owner.within(SESSION_ID_CLAIM_BOUND_MS, "unknown" as const)) !== "own") return;
		const claimed = await this.state.outbox.claim({
			claimantId: this.brokerId,
			targetIdentity: identity,
			staleAfterMs: OUTBOX_CLAIM_STALE_AFTER_MS,
		});
		if (claimed.status === "held") {
			this.heldIdentities.add(identity);
			return;
		}
		this.heldIdentities.delete(identity);
		if (claimed.status !== "claimed") return;
		const releaseUnwrittenTail = async (fromIndex: number): Promise<void> => {
			const tail = claimed.rows.slice(fromIndex);
			const released = await this.releaseClaims(
				tail.map((pending) => pending.claim),
				{ unwritten: true },
			);
			if (this.closed) return;
			for (let remaining = 0; remaining < tail.length; remaining++) {
				if (released[remaining]?.status === "released") await this.wakeOrigin(tail[remaining]!.row);
			}
			if (this.localSessionFor(identity) !== undefined) void this.scanIdentity(identity);
		};
		const recipientStillCurrent = (): boolean => !this.closed && this.localSessionFor(identity) === recipient;
		for (let index = 0; index < claimed.rows.length; index++) {
			const { row, claim } = claimed.rows[index]!;
			if (!recipientStillCurrent()) {
				await releaseUnwrittenTail(index).catch((error: Error) => this.report(error));
				return;
			}
			const session = recipient;
			// Drain any in-flight local `deliveredMessages` sync before handoff/socket write so an outbox delivery never
			// overtakes an earlier local `afterDurable(forward)` write, then re-verify the recipient did not change.
			const pendingLocal = this.host.deliveredMessages.settled?.() ?? this.host.deliveredMessages.durable?.();
			if (pendingLocal !== undefined) {
				await pendingLocal.catch(() => {});
				if (!recipientStillCurrent()) {
					await releaseUnwrittenTail(index).catch((error: Error) => this.report(error));
					return;
				}
			}
			if (row.frame.type === "released_child_reply") {
				const handoffRefusal = await releasedReplyHandoffRefusal(this.state, row.frame);
				if (handoffRefusal !== undefined) {
					const failed = await this.state.outbox.markFailed(claim, handoffRefusal);
					if (failed.status === "failed") await this.wakeOrigin(row);
					continue;
				}
				if (!recipientStillCurrent()) {
					await releaseUnwrittenTail(index).catch((error: Error) => this.report(error));
					return;
				}
				this.handOverReleasedReply({ claim, row, session, identity, released: { handoffId: randomUUID(), frame: row.frame } });
				continue;
			}
			const frame = row.frame;
			const claimedRoute = claimedRouteOf(frame) ?? (await this.routeHeldByRow(frame, session, row));
			const refusal = await this.transitRefusal(frame, session, claimedRoute !== undefined);
			if (refusal !== undefined) {
				const failed = await this.state.outbox.markFailed(claim, refusal);
				if (failed.status === "failed") {
					// Refused before any handoff: a claim never handed over opens its route again.
					if (claimedRoute !== undefined) await this.reopenRouteClaim(claimedRoute, row);
					await this.wakeOrigin(row);
				}
				continue;
			}
			if (!recipientStillCurrent()) {
				await releaseUnwrittenTail(index).catch((error: Error) => this.report(error));
				return;
			}
			// The handoff boundary. Nothing is written to the recipient until the reply's claim on its route, and this
			// broker's delivery claim on its row, both still hold, and the claim records that a handoff may have started.
			if (claimedRoute !== undefined) {
				const handed = await this.state.pendingAsks
					.beginHandoff({ route: claimedRoute, sequence: row.sequence, delivery: claim })
					.catch((error: Error) => error);
				if (handed instanceof Error || handed.status === "invalid") {
					if (handed instanceof Error) this.report(handed);
					// Undecided: this row and the rest of the batch go back unwritten, in order; a later scan decides again.
					await this.releaseClaims(
						claimed.rows.slice(index).map((pending) => pending.claim),
						{ unwritten: true },
					);
					return;
				}
				if (handed.status === "refused") {
					const failed = await this.state.outbox.markFailed(claim, REPLY_ROUTE_CLAIM_LOST_REASON);
					if (failed.status === "failed") await this.wakeOrigin(row);
					continue;
				}
				if (!recipientStillCurrent()) {
					await releaseUnwrittenTail(index).catch((error: Error) => this.report(error));
					return;
				}
			}
			const handedOverMark = this.host.returnPaths?.mark();
			const handedOverAt = this.firstHandedOverAt.get(row.messageId) ?? this.host.returnPaths?.handOverTime();
			const finishOpening =
				session.acknowledgesReceipt === true || handedOverAt === undefined
					? undefined
					: this.trackOpening(
							session,
							this.host.returnPaths?.beginOpening(
								session,
								{ sessionId: frame.from.id, identity: frame.senderIdentity },
								frame.from,
								handedOverAt,
							),
						);
			const inflight: Inflight = {
				claim,
				row,
				session,
				identity,
				...(handedOverAt === undefined ? {} : { handedOverAt }),
				...(handedOverMark === undefined ? {} : { handedOverMark }),
				...(finishOpening === undefined ? {} : { finishOpening }),
				...(claimedRoute === undefined ? {} : { claimedRoute }),
			};
			this.inflight.get(row.messageId)?.finishOpening?.();
			this.inflight.set(row.messageId, inflight);
			const delivery = messageFrameFor(session, frame.from, frame.message, frame.channel);
			this.host.writeConfirmed(session.socket, delivery, (written) => {
				if (this.inflight.get(row.messageId) !== inflight) {
					inflight.finishOpening?.();
					return;
				}
				if (!written) {
					this.inflight.delete(row.messageId);
					inflight.finishOpening?.();
					void this.state.outbox.releaseClaim(claim).catch((error: Error) => this.report(error));
					return;
				}
				// A recipient that never confirms saves is delivered once the frame is written, as locally.
				if (session.acknowledgesReceipt !== true) this.settleDelivered(inflight, session, frame);
			});
			this.outboxSendsChanged();
		}
	}

	/**
	 * #4386: hand a released asker's reply to its owner, under a new handoff id. The owner saves it and wakes the asker
	 * (#4326), and only its answer settles the row: it is never settled by being written, nor by a `received`.
	 */
	private handOverReleasedReply(inflight: Inflight & { readonly released: ReleasedReplyHandoff }): void {
		const { messageId } = inflight.row;
		const { handoffId, frame } = inflight.released;
		this.inflight.set(messageId, inflight);
		this.host.writeConfirmed(inflight.session.socket, { ...frame, handoffId }, (written) => {
			if (written || this.inflight.get(messageId) !== inflight) return;
			this.inflight.delete(messageId);
			void this.state.outbox.releaseClaim(inflight.claim).catch((error: Error) => this.report(error));
		});
	}

	/**
	 * The claimed reply in `row` failed before it was ever handed over: its route opens again, only while it still
	 * holds exactly that claim. A failure here leaves the claim for the terminal sweep, which finds the row failed.
	 */
	private async reopenRouteClaim(route: ReplyRoute, row: OutboxRow): Promise<void> {
		await this.state.pendingAsks
			.reopenClaim({ route, sequence: row.sequence, replyId: row.messageId })
			.catch((error: Error) => this.report(error));
	}

	/**
	 * What can change in transit, and what a row written without it never checked: the recipient's purpose (only
	 * agents receive messages), groups and reply capability (§8, "Split ownership"). A `replyTo` alone authorizes
	 * nothing: only a reply on an open ask route, or a vertical reply between a child and its supervisor, may cross
	 * groups, exactly as the origin decided.
	 */
	private async transitRefusal(
		frame: IntercomDeliveryFrame,
		recipient: BrokerConnectedSession,
		/** A claim on its ask's route authorizes the reply: its handoff checks it. */
		claimed: boolean,
	): Promise<string | undefined> {
		if (!isAgentRecipient(recipient.info)) return NON_AGENT_RECIPIENT_REFUSAL;
		if (frame.message.expectsReply === true && recipient.info.replyCapability === "terminal") {
			return terminalChildAskRefusal(recipient.info.name, recipient.terminalAt);
		}
		// A claimed reply is bound to the exact asker session id it claimed: if the connected recipient under this
		// target identity now has another session id, refuse before handoff so the +C claim reopens cleanly.
		if (frame.replyClaim !== undefined && frame.replyClaim.askerSessionId !== recipient.info.id) {
			return REPLY_ROUTE_CLAIM_LOST_REASON;
		}
		// A reply without a claim to an ask whose shared route is recorded or already settled would answer it beside
		// the reply that claims that route, or after it: it is refused on every path, as any second answer is.
		if (!claimed && frame.message.replyTo !== undefined && frame.channel !== "supervisor") {
			const route = {
				replySenderSessionId: frame.from.id,
				replyTargetSessionId: recipient.info.id,
				replyTo: frame.message.replyTo,
			};
			if (recorded(await this.state.pendingAsks.matchesReply(route)) || (await this.state.pendingAsks.isSettled(route)))
				return REPLY_ROUTE_CLAIM_LOST_REASON;
		}
		// The origin broker carried an answer on a return path it holds (its sender's message reached it there first).
		if (frame.channel === "supervisor" || frame.returnPath === true) return undefined;
		if (
			frame.senderReach === undefined
				? sameGroup(recipient.info, frame.from)
				: reachesAnyGroup(frame.senderReach, sessionGroups(recipient.info))
		)
			return undefined;
		const replyTo = frame.message.replyTo;
		if (replyTo === undefined) return TARGET_GROUP_REFUSAL;
		if (recipient.supervisorId === frame.from.id) return undefined;
		if (this.host.supervisorCache.matchReply(replyTo, frame.from.id, recipient.info.id)) return undefined;
		// An ask's route authorizes only the reply that claimed it, which its handoff checks; a reply without a
		// claim, from a broker of an earlier release among others, never crosses groups by a route.
		return claimed ? undefined : TARGET_GROUP_REFUSAL;
	}

	/**
	 * The route a reply queued without a claim holds all the same: an earlier release queued it, and the upgrade gave its
	 * ask's route to it (`retireLegacyRoutes`), so it is handed over under that claim, as a reply that claimed it is.
	 */
	private async routeHeldByRow(
		frame: OutboxRow["frame"],
		recipient: BrokerConnectedSession,
		row: OutboxRow,
	): Promise<ReplyRoute | undefined> {
		if (frame.type !== "message" || frame.replyClaim !== undefined || frame.channel === "supervisor") return undefined;
		const replyTo = frame.message.replyTo;
		if (replyTo === undefined) return undefined;
		const route = { replySenderSessionId: frame.from.id, replyTargetSessionId: recipient.info.id, replyTo };
		const held = await this.state.pendingAsks.heldClaim(route);
		return held?.sequence === row.sequence && held.replyId === row.messageId ? route : undefined;
	}

	private settleDelivered(inflight: Inflight, recipient: BrokerConnectedSession, frame: IntercomDeliveryFrame): void {
		const { messageId } = inflight.row;
		this.inflight.delete(messageId);
		const finishOpening =
			inflight.finishOpening ??
			(inflight.handedOverAt === undefined
				? undefined
				: this.trackOpening(
						recipient,
						this.host.returnPaths?.beginOpening(
							recipient,
							{ sessionId: frame.from.id, identity: frame.senderIdentity },
							frame.from,
							inflight.handedOverAt,
						),
					));
		let marked = false;
		const settling = (async () => {
			try {
				// Route first (spec §5.4): a settled row is never claimed again, so a route written after `markDelivered`
				// would be lost if this broker stopped between the writes. Redelivery repeats the route write safely.
				if (frame.message.expectsReply === true) {
					const asker = this.host.sessions.get(frame.from.id);
					// The asker is here too: the reply takes the local path, which answers only local routes.
					if (
						asker !== undefined &&
						asker.registrationReturnAddress ===
							(frame.senderIdentity === undefined ? undefined : returnAddressOf(frame.senderIdentity))
					)
						this.host.pendingQuestions.record(frame.from.id, recipient.info.id, frame.message.id);
					else {
						await this.state.pendingAsks.record({
							senderSessionId: frame.from.id,
							targetSessionId: recipient.info.id,
							messageId: frame.message.id,
						});
					}
				}
				// Replies clear their shared pending-ask route after `markDelivered` commits; keeping `wakeOrigin` after
				// `clearReply` prevents the replier from hearing `delivered` and sending a second reply before the route
				// is cleared (#6715). Non-reply deliveries write the outcome hint atomically inside the settlement.
				const delivered = await this.state.outbox.markDelivered(inflight.claim, {
					wakeOrigin: frame.message.replyTo === undefined,
				});
				this.storeAnswered();
				marked = true;
				this.firstHandedOverAt.delete(messageId);
				if (delivered.status !== "delivered") return;
				// Only the reply that claimed the route settles it, by that exact claim; another reply settles nothing.
				const claimedRoute = inflight.claimedRoute;
				if (claimedRoute !== undefined) {
					// A settlement that fails leaves the delivered row's claim to the terminal sweep, which settles it.
					await this.state.pendingAsks
						.settleClaim({ route: claimedRoute, sequence: inflight.row.sequence, replyId: frame.message.id })
						.then(() => this.storeAnswered(), (error: Error) => this.report(error));
				}
				if (frame.channel === "supervisor") {
					this.host.supervisorCache.record(frame.message.id, frame.from.id, recipient.info.id);
				}
				// The sender's identity is the one its origin broker wrote; a frame from an older broker carries none.
				this.host.returnPaths?.delivered(
					recipient,
					{ sessionId: frame.from.id, identity: frame.senderIdentity },
					frame.from,
					frame.message.id,
					inflight.handedOverMark,
					inflight.handedOverAt,
				);
				finishOpening?.();
				if (delivered.woke !== inflight.row.originBrokerId) await this.wakeOrigin(inflight.row);
			} finally {
				finishOpening?.();
			}
		})().catch((error: Error) => {
			this.report(error);
			// Not settled: hand the row back so it is delivered again (the recipient deduplicates) and settled then, with
			// the return path it opens counting from this hand-over, which the recipient confirmed.
			if (!marked) this.keepFirstHandOver(messageId, inflight.handedOverAt);
			void this.state.outbox
				.releaseClaim(inflight.claim)
				.then(() => this.scanIdentity(inflight.identity))
				.catch((released: Error) => this.report(released));
		});
		this.settling.add(settling);
		void settling.finally(() => this.settling.delete(settling));
	}

	private keepFirstHandOver(messageId: string, handedOverAt: number | undefined): void {
		if (handedOverAt === undefined) return;
		this.firstHandedOverAt.set(messageId, handedOverAt);
		while (this.firstHandedOverAt.size > RETURN_PATH_MAX_ENTRIES) {
			const oldest = this.firstHandedOverAt.keys().next().value as string | undefined;
			if (oldest === undefined) break;
			this.firstHandedOverAt.delete(oldest);
		}
	}

	private async releaseClaims(
		claims: readonly OutboxClaim[],
		options?: { readonly unwritten?: boolean },
	): Promise<OutboxReleaseClaimResult[]> {
		if (claims.length === 0) return [];
		const outbox = this.state.outbox;
		if (claims.length > 1 && outbox.releaseClaims !== undefined) {
			return outbox.releaseClaims(claims, options);
		}
		const results: OutboxReleaseClaimResult[] = [];
		for (const claim of claims) results.push(await outbox.releaseClaim(claim, options));
		return results;
	}

	private async wakeOrigin(row: OutboxRow): Promise<void> {
		if (row.originBrokerId === this.brokerId) void this.checkOutcomes();
		else await this.bus.publish({ brokerId: row.originBrokerId, reason: "outcome", version: row.sequence });
	}

	// ---------------------------------------------------------------------------------------------------------
	// Outcomes for the senders this broker serves

	private async checkOutcomes(): Promise<void> {
		if (this.checkingOutcomes !== undefined) {
			this.checkingOutcomes.again = true;
			return;
		}
		const state = { again: false };
		this.checkingOutcomes = state;
		try {
			do {
				state.again = false;
				for (const waiter of [...this.waiters.values()]) {
					const read = await this.state.outbox.read(waiter.messageId);
					if (this.waiters.get(waiter.messageId) !== waiter || read.status !== "found") continue;
					const { row } = read;
					if (row.state === "delivered") await this.finishDelivered(waiter);
					else if (row.state === "failed") {
						this.dropWaiter(waiter);
						this.host.write(waiter.socket, {
							type: "delivery_failed",
							messageId: waiter.messageId,
							attemptId: waiter.attemptId,
							reason: row.failureReason ?? "Session not found",
							// The recipient's broker could not learn whether its recipient saved it.
							...(row.failureReason === UNCERTAIN_RECEIPT_REASON ? { outcomeUnknown: true as const } : {}),
						});
					} else if (row.state === "queued" && row.claimAttempts === 0 && !waiter.queued) {
						// Not awaited: its reads must not hold back the other senders' outcomes.
						void this.queueIfRecipientLeft(waiter).catch((error: Error) => this.report(error));
					}
				}
			} while (state.again && !this.closed);
		} catch (error) {
			this.report(error);
		} finally {
			this.checkingOutcomes = undefined;
		}
	}

	private async finishDelivered(waiter: Waiter): Promise<void> {
		this.dropWaiter(waiter);
		const now = performance.now();
		const acceptance: SendProgress = {
			startedAt: waiter.waitingSince,
			clientDeadlineAt: waiter.clientDeadlineAt,
			hadProgress: true,
			lastProgressAt: now,
			reportingEnabled: true,
			socket: waiter.socket,
			messageId: waiter.messageId,
			...(waiter.attemptId === undefined ? {} : { attemptId: waiter.attemptId }),
		};
		this.scheduleProgressHold(acceptance, now);
		try {
			await this.state.sentMessages.accept({ messageId: waiter.messageId, digest: waiter.digest });
			const afterAccept = performance.now();
			acceptance.lastProgressAt = afterAccept;
			this.scheduleProgressHold(acceptance, afterAccept);
			if (waiter.expectsReply && waiter.resolveReplyTarget && waiter.attemptId !== undefined) {
				// #3777: a recipient that reconnected before confirming answers under its new session id.
				const current = await this.state.leases.read({ kind: "presence", targetIdentity: waiter.targetIdentity });
				const afterLease = performance.now();
				acceptance.lastProgressAt = afterLease;
				this.scheduleProgressHold(acceptance, afterLease);
				if (
					current.status === "found" &&
					current.lease.subject.kind === "presence" &&
					current.lease.subject.session.id !== waiter.targetSessionId
				) {
					await this.writeQuestionTarget(waiter.socket, waiter.messageId, waiter.attemptId, {
						sessionId: current.lease.subject.session.id,
					});
				}
			}
		} finally {
			this.stopProgress(acceptance);
		}
		this.host.write(waiter.socket, { type: "delivered", messageId: waiter.messageId, attemptId: waiter.attemptId });
	}

	private armWaiter(waiter: Waiter, timeoutMs: number): void {
		if (waiter.timer !== undefined) clearTimeout(waiter.timer);
		waiter.timer = setTimeout(() => {
			if (this.waiters.get(waiter.messageId) !== waiter) return;
			if (waiter.queued) {
				this.dropWaiter(waiter);
				return;
			}
			// One hold check per waiter: a wait that ends while the previous check's read is still pending reuses it.
			if (waiter.holdCheck !== undefined) return;
			waiter.holdCheck = this.expireWaiter(waiter)
				.catch((error: Error) => {
					this.report(error);
					this.expireUncertain(waiter);
				})
				.finally(() => {
					waiter.holdCheck = undefined;
				});
		}, timeoutMs);
		waiter.timer.unref?.();
		// #3983: the save cap holds from the sender's own start, whatever the store does.
		if (!waiter.queued && waiter.capTimer === undefined) {
			waiter.capTimer = setTimeout(
				() => this.expireUncertain(waiter),
				Math.max(0, waiter.waitingSince + RECIPIENT_SAVE_MAX_WAIT_MS - performance.now()),
			);
			waiter.capTimer.unref?.();
		}
	}

	/** The sender may wait this much longer under the save cap; 0 once the cap is reached. */
	private capRemaining(waiter: Waiter): number {
		return Math.max(0, waiter.waitingSince + RECIPIENT_SAVE_MAX_WAIT_MS - performance.now());
	}

	/**
	 * #3983: the sender's receipt wait ended. A recipient on another broker that reported, within the last receipt
	 * wait, that it is still saving the message keeps its sender waiting another wait (told `send_held`), within the
	 * save cap. #4443: a recipient that still holds the message but missed that report (it was stalled, or its first
	 * report has not landed yet) gets one more wait to report late; only a second wait in a row without a report
	 * tells the sender that the outcome is uncertain, as does any wait without a recipient holding the message. The
	 * decision reads the outbox row, which can wait behind other writes on the shared connection: a read slower than
	 * `HOLD_CHECK_GRACE_MS` first tells the sender to keep waiting while it finishes (within the cap), and a read that
	 * has not answered within one receipt wait counts as no evidence, so the sender hears the outcome is uncertain. A
	 * row no broker claimed whose recipient has quit is queued for it instead; the reads deciding that run under the
	 * same grace and deadline. Only one decision per waiter is ever in flight, and the cap ends the wait however the
	 * store behaves.
	 */
	private async expireWaiter(waiter: Waiter): Promise<void> {
		const provisional = setTimeout(() => {
			const timeoutMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, this.capRemaining(waiter));
			if (this.waiters.get(waiter.messageId) !== waiter || timeoutMs === 0) return;
			this.armWaiter(waiter, timeoutMs);
			this.holdSender(waiter, timeoutMs);
		}, HOLD_CHECK_GRACE_MS);
		provisional.unref?.();
		let deadline: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<"timed-out">((resolveTimeout) => {
			deadline = setTimeout(() => resolveTimeout("timed-out"), RECIPIENT_RECEIPT_TIMEOUT_MS);
			deadline.unref?.();
		});
		const decide = async () => {
			const read = await this.state.outbox.read(waiter.messageId);
			const unclaimed = read.status === "found" && read.row.state === "queued" && read.row.claimAttempts === 0;
			return { read, queuedAt: unclaimed ? await this.positionIfRecipientLeft(waiter) : undefined };
		};
		let decision: Awaited<ReturnType<typeof decide>> | "timed-out";
		try {
			decision = await Promise.race([decide(), timedOut]);
		} finally {
			clearTimeout(provisional);
			clearTimeout(deadline);
		}
		if (this.waiters.get(waiter.messageId) !== waiter) return;
		if (decision === "timed-out") {
			this.expireUncertain(waiter);
			return;
		}
		const { read, queuedAt } = decision;
		if (read.status === "found" && read.row.state === "delivered") {
			await this.finishDelivered(waiter);
			return;
		}
		const remaining = this.capRemaining(waiter);
		const held = read.status === "found" && read.row.state === "claimed" ? read.row : undefined;
		if (held !== undefined && remaining > 0) {
			const reported = held.savingAgeMs !== undefined && held.savingAgeMs < RECIPIENT_RECEIPT_TIMEOUT_MS;
			if (reported || waiter.missedSavingReport !== true) {
				waiter.missedSavingReport = !reported;
				const timeoutMs = Math.min(RECIPIENT_RECEIPT_TIMEOUT_MS, remaining);
				this.armWaiter(waiter, timeoutMs);
				this.holdSender(waiter, timeoutMs);
				return;
			}
		}
		if (queuedAt !== undefined && this.settleQueued(waiter, queuedAt)) return;
		this.expireUncertain(waiter);
	}

	private holdSender(waiter: Waiter, timeoutMs: number): void {
		if (this.waiters.get(waiter.messageId) !== waiter) return;
		this.sendHoldFrame(waiter.socket, waiter.messageId, waiter.attemptId, timeoutMs, waiter);
	}

	private expireUncertain(waiter: Waiter): void {
		if (this.waiters.get(waiter.messageId) !== waiter) return;
		this.dropWaiter(waiter);
		this.host.write(waiter.socket, {
			type: "delivery_failed",
			messageId: waiter.messageId,
			attemptId: waiter.attemptId,
			reason: UNCERTAIN_RECEIPT_REASON,
			outcomeUnknown: true,
		});
	}

	private setWaiter(waiter: Waiter): void {
		const previous = this.waiters.get(waiter.messageId);
		if (previous !== undefined) this.dropWaiter(previous);
		this.waiters.set(waiter.messageId, waiter);
		const pair = outboxPairKey(waiter.senderKey, waiter.targetIdentity);
		this.unsettledOutboxPairs.set(pair, (this.unsettledOutboxPairs.get(pair) ?? 0) + 1);
	}

	private dropWaiter(waiter: Waiter): void {
		if (this.waiters.get(waiter.messageId) === waiter) {
			this.waiters.delete(waiter.messageId);
			const pair = outboxPairKey(waiter.senderKey, waiter.targetIdentity);
			const next = (this.unsettledOutboxPairs.get(pair) ?? 0) - 1;
			if (next <= 0) this.unsettledOutboxPairs.delete(pair);
			else this.unsettledOutboxPairs.set(pair, next);
			this.outboxSendsChanged();
		}
		if (waiter.timer !== undefined) clearTimeout(waiter.timer);
		if (waiter.capTimer !== undefined) clearTimeout(waiter.capTimer);
	}

	// ---------------------------------------------------------------------------------------------------------
	// Hints, polls and renewals

	private onWakeUp(event: WakeUpEvent): void {
		if (this.closed) return;
		if (event.kind === "resync") {
			this.scanAll();
			void this.checkOutcomes();
			void this.guard(this.checkHolds());
			void this.guard(this.deliverWakeRequests());
			return;
		}
		if (event.hint.reason === "outbox") {
			// A hint that names its recipient concerns that recipient's queue alone; one from an earlier release names none.
			const target = event.hint.targetIdentity;
			if (target === undefined) this.scanAll();
			else if (this.localSessionFor(target) !== undefined) void this.scanIdentity(target);
		} else {
			void this.checkOutcomes();
			void this.guard(this.checkHolds());
			void this.guard(this.deliverWakeRequests());
		}
	}

	private membershipSubject(): BrokerMembershipSubject {
		return {
			kind: "broker",
			brokerId: this.brokerId,
			nodeId: this.nodeId,
			startedAt: Date.now(),
			instanceKey: this.instanceKey,
			pid: this.pid,
			...(this.home === undefined ? {} : { home: this.home }),
			ownWakeUpChannel: true,
			...(this.hasUnpublishedAwayRoutes() ? { unpublishedAwayRoutes: true as const } : {}),
		};
	}

	/**
	 * #5038: an earlier instance of this broker (same host and socket) still listed as live whose process has exited
	 * died without releasing anything. Its presence leases would keep other brokers routing to it, and keep sessions
	 * that re-register here from taking their presence, and its outbox claims would hold its recipients' queues, until
	 * they go stale; retire them now. Its claimed rows are delivered again, once, by whoever claims them next.
	 */
	/**
	 * #5038: whether the process an earlier instance recorded still runs. #5252: where the host reads process starts, a
	 * process that started after that instance recorded its own start is a later one the host gave its id to, and one
	 * whose start cannot be read is unknown, never taken for that instance (a short-lived later process is often gone
	 * before its start is read).
	 */
	private async stillRuns(pid: number, recordedStartedAt: number | undefined): Promise<boolean> {
		if (!this.isProcessAlive(pid)) return false;
		if (recordedStartedAt === undefined) return true;
		const startedAt = await this.processStartedAt(pid);
		if (startedAt === null) return true;
		return startedAt !== undefined && startedAt <= recordedStartedAt;
	}

	private async retirePreviousInstances(): Promise<void> {
		// #5252: also once its leases went stale, as when a loaded host delays this start past the stale window: they are
		// still held, and its recipients count as lost only once it is retired here.
		for (const lease of await this.state.leases.listLive("broker", Number.MAX_SAFE_INTEGER)) {
			const { instanceKey, pid, startedAt } = lease.subject as Partial<BrokerMembershipSubject>;
			if (instanceKey !== this.instanceKey || pid === undefined || (await this.stillRuns(pid, startedAt))) continue;
			// #5154: the sessions it had present may have ended with it unrecorded: they are lost until they register again.
			const present = (await this.state.leases.listLive("presence", Number.MAX_SAFE_INTEGER)).filter(
				(presence) => presence.holderId === lease.holderId,
			);
			await this.state.knownSessions.markLost(
				present.map((presence) => (presence.subject as RecipientPresenceSubject).targetIdentity),
			);
			await this.state.leases.retireHolder(lease.holderId);
			// #5607: the ids its registrations owned are free for those sessions to take again.
			await this.state.knownSessions.owners?.retireBroker(lease.holderId);
			await this.state.outbox.releaseClaimsOf(lease.holderId);
		}
	}

	private async renew(): Promise<void> {
		// Batch membership and all live presence lease renewals into one shared-store transaction when `renewMany` is
		// available (1 fsync instead of N+1 sequential fsyncs on SQLite), falling back to concurrent `allSettled` renew
		// calls on custom stores so a single presence rejection never discards fulfilled renewals or membership
		// reacquisition. Each callback guards against a newer lease replacing the captured one while renewal is in flight
		// and preserves per-lease `entry.unfinished` retry parity even when a presence lease returns stale.
		const membership = this.membership;
		const batch: LeaseRenewalRequest[] = [];
		const handlers: Array<(renewed: LeaseRenewResult) => void> = [];
		const hasMembership = membership !== undefined;
		if (membership !== undefined) {
			// Omit `subject` here so `renewMany` only extends `renewed_at` and never overwrites a concurrent
			// `syncMembershipSubject` update (`unpublishedAwayRoutes: true`) with an older snapshot.
			batch.push({ lease: membership });
			handlers.push((renewed) => {
				this.storeAnswered();
				if (this.membership === membership && renewed.status !== "renewed") this.membership = undefined;
			});
		}
		const missingPresence: Array<readonly [BrokerConnectedSession, PresenceEntry]> = [];
		for (const [session, entry] of this.presence) {
			const lease = entry.lease;
			if (lease !== undefined) {
				batch.push({ lease, subject: this.presenceSubject(session) });
				handlers.push((renewed) => {
					if (this.presence.get(session) !== entry || entry.lease !== lease) return;
					if (renewed.status !== "renewed") {
						entry.lease = undefined;
					} else if (entry.knownAt === undefined || Date.now() - entry.knownAt >= KNOWN_SESSION_REFRESH_INTERVAL_MS) {
						// A live session stays known: retention counts from its last renewal, not from its registration.
						this.serial(deliveryTargetIdentity(session), () => this.recordKnown(session, entry));
					}
					if (entry.unfinished !== undefined) {
						this.serial(deliveryTargetIdentity(session), async () => {
							if (this.presence.get(session) === entry) await this.finishRegistration(session, entry);
						});
					}
				});
			} else {
				missingPresence.push([session, entry]);
			}
		}
		let hasError = false;
		let firstError: unknown;
		let membershipRejected = false;
		if (batch.length > 0) {
			if (this.state.leases.renewMany !== undefined) {
				const results = await this.state.leases.renewMany(batch);
				for (let i = 0; i < handlers.length; i++) {
					const result = results[i];
					if (result !== undefined) handlers[i]!(result);
				}
			} else {
				const settled = await Promise.allSettled(
					batch.map((request) => this.state.leases.renew(request.lease, request.subject)),
				);
				for (let i = 0; i < handlers.length; i++) {
					const outcome = settled[i]!;
					if (outcome.status === "fulfilled") handlers[i]!(outcome.value);
					else {
						if (hasMembership && i === 0) membershipRejected = true;
						if (!hasError) {
							hasError = true;
							firstError = outcome.reason;
						}
					}
				}
			}
		}
		if (this.membership === undefined && !membershipRejected) {
			const advertised = this.hasUnpublishedAwayRoutes();
			const acquired = await this.state.leases.acquire(
				this.membershipSubject(),
				this.brokerId,
				BROKER_LEASE_STALE_AFTER_MS,
			);
			if (acquired.status === "acquired") {
				this.membership = acquired.lease;
				this.leaseAdvertisesUnpublishedAwayRoutes = advertised;
			}
		}
		if (hasError) throw firstError;
		for (const [session, entry] of missingPresence) {
			this.serial(deliveryTargetIdentity(session), async () => {
				// #5607: a session still to take its id is not presented across nodes before it has.
				if (this.presence.get(session) !== entry || entry.unbound === true || entry.adoption !== undefined) return;
				await this.acquirePresence(session, entry);
				const { rebind } = entry;
				if (entry.lease !== undefined && rebind !== undefined) {
					// #5138: kept as an unfinished step until it succeeds, so a store error does not lose it.
					delete entry.rebind;
					entry.unfinished = { ...(entry.unfinished ?? { attempts: 0 }), rebind };
				}
				try {
					await this.finishRegistration(session, entry);
				} finally {
					if (entry.lease !== undefined) this.scanIdentity(deliveryTargetIdentity(session));
				}
			});
		}
		const inflights = [...this.inflight.values()];
		const dropUnrenewed = (inflight: Inflight, renewed: OutboxRenewClaimResult) => {
			if (renewed.status !== "renewed" && this.inflight.get(inflight.row.messageId) === inflight) {
				this.inflight.delete(inflight.row.messageId);
				inflight.finishOpening?.();
			}
		};
		// #6560: every claim in flight renewed in one statement, not a transaction each.
		const outbox = this.state.outbox;
		if (inflights.length > 1 && outbox.renewClaims !== undefined) {
			const renewed = await outbox.renewClaims(inflights.map((inflight) => inflight.claim));
			inflights.forEach((inflight, index) => dropUnrenewed(inflight, renewed[index]!));
		} else for (const inflight of inflights) dropUnrenewed(inflight, await outbox.renewClaim(inflight.claim));
		const mirrors = [...this.mirrored];
		const dropUnrenewedMirror = (
			key: string,
			mirror: MirroredReservation,
			renewed: RestoringReservationRenewResult,
		) => {
			if (renewed.status !== "renewed" && this.mirrored.get(key) === mirror) this.mirrored.delete(key);
		};
		const reservations = this.state.reservations;
		if (mirrors.length > 0 && reservations.renewMany !== undefined) {
			const renewed = await reservations.renewMany(mirrors.map(([, mirror]) => mirror.lease));
			mirrors.forEach(([key, mirror], index) => dropUnrenewedMirror(key, mirror, renewed[index]!));
		} else {
			for (const [key, mirror] of mirrors)
				dropUnrenewedMirror(key, mirror, await reservations.renew(mirror.lease));
		}
		// #5352: a reservation whose write failed or did not answer is written again, in order behind its key's steps.
		for (const [key, pending] of this.unpublished) {
			if (this.pendingPublishRetries.has(key)) continue;
			this.pendingPublishRetries.add(key);
			this.serial(`reservation:${key}`, () =>
				this.publishReservation(key, pending, true).finally(() => this.pendingPublishRetries.delete(key)),
			);
		}
		this.retryUnpublishedAwayRoutes();
		if (this.hasUnpublishedAwayRoutes() !== this.leaseAdvertisesUnpublishedAwayRoutes) {
			void this.syncMembershipSubject();
		}
		for (const identity of [...this.heldIdentities]) this.scanIdentity(identity);
	}

	private async backupPoll(): Promise<void> {
		this.scanAll();
		this.retryUnpublishedAwayRoutes();
		await this.sweepEndedAsks();
		await this.sweepLostRecipients();
		await this.checkOutcomes();
		await this.checkHolds();
		for (const reservationKey of this.mirrored.keys()) {
			if (this.pendingWakeChecks.has(reservationKey)) continue;
			this.pendingWakeChecks.add(reservationKey);
			this.serial(`reservation:${reservationKey}`, () =>
				this.wakeWaitingChild(reservationKey).finally(() => this.pendingWakeChecks.delete(reservationKey)),
			);
		}
	}

	/**
	 * The shared state's maintenance: the rows past their retention deleted, and outbox rows left queued past the
	 * known-session retention expired. One broker of the swarm runs it each `MAINTENANCE_INTERVAL_MS`, the one holding
	 * the maintenance lease, as Oban's pruner runs on its leader and River's on its maintenance leader: when every broker
	 * ran it at every backup poll, a swarm of brokers sent the same deletes over and over. A broker that is not the
	 * maintainer reads the lease and goes on while another holds it live; the maintainer takes it again, which renews
	 * it, and so stays the maintainer while it runs. Once it stops, its lease goes stale after
	 * `MAINTENANCE_STALE_AFTER_MS` (or is free at once, when it closed) and the next broker to check takes it over.
	 * Nothing here is needed for delivery; that stays in `backupPoll`. On PostgreSQL the more frequent sweep for a
	 * stopped broker's recipients elects its own leader, independently of retention.
	 */
	private async maintain(): Promise<void> {
		const { leases } = this.state;
		if (this.maintenance === undefined) {
			const found = await leases.read({ kind: "maintenance", task: RETENTION_MAINTENANCE.task });
			if (
				found.status === "found" &&
				found.lease.holderId !== this.brokerId &&
				found.lease.ageMs <= MAINTENANCE_STALE_AFTER_MS
			)
				return;
		}
		const acquired = await leases.acquire(RETENTION_MAINTENANCE, this.brokerId, MAINTENANCE_STALE_AFTER_MS);
		this.maintenance = acquired.status === "acquired" ? acquired.lease : undefined;
		if (this.maintenance === undefined || this.closed) return;
		await this.state.pendingAsks.settleTerminalClaims?.();
		await this.state.outbox.prune(DELIVERED_MESSAGE_TTL_MS, KNOWN_SESSION_RETENTION_MS);
		await this.state.sentMessages.prune(DELIVERED_MESSAGE_TTL_MS);
		await this.state.reservations.prune(DELIVERED_MESSAGE_TTL_MS);
		await this.state.releasedAsks.prune(DELIVERED_MESSAGE_TTL_MS);
		await this.state.knownSessions.prune(KNOWN_SESSION_RETENTION_MS);
	}

	private async outcomePoll(): Promise<void> {
		if ([...this.waiters.values()].some((waiter) => !waiter.queued)) await this.checkOutcomes();
		if (this.holds.size > 0) await this.checkHolds();
		if (this.mirrored.size > 0) await this.deliverWakeRequests();
		for (const [key, epoch] of [...this.deferralsToEnd]) await this.endDeferral(key, epoch);
	}

	private async recordKnown(session: BrokerConnectedSession, entry: PresenceEntry): Promise<void> {
		// #5607: a session that awaits the id it asked for, or holds one as an alias, is known by that id too.
		await this.state.knownSessions.record(
			this.knownOf(session, entry.alias?.intercomSessionId ?? entry.awaits?.id),
		);
		entry.knownAt = Date.now();
	}

	private async acquirePresence(session: BrokerConnectedSession, entry: PresenceEntry): Promise<void> {
		const acquired = await this.state.leases.acquire(
			this.presenceSubject(session),
			this.brokerId,
			BROKER_LEASE_STALE_AFTER_MS,
		);
		if (acquired.status === "acquired") entry.lease = acquired.lease;
	}

	private presenceSubject(session: BrokerConnectedSession): RecipientPresenceSubject {
		// #5607: an id it holds as an alias is resolved to it by other brokers too, while it is still its registration's.
		const alias = this.presence.get(session)?.alias;
		return {
			kind: "presence",
			targetIdentity: deliveryTargetIdentity(session),
			session: session.info,
			...(alias === undefined
				? {}
				: { aliases: [{ id: alias.intercomSessionId, owner: ownerWitness(alias.token) }] }),
		};
	}

	private knownOf(session: BrokerConnectedSession, aliasSessionId?: string): KnownSession {
		return {
			targetIdentity: deliveryTargetIdentity(session),
			intercomSessionId: session.info.id,
			...(aliasSessionId === undefined ? {} : { aliasSessionId }),
			...(session.info.name === undefined ? {} : { name: session.info.name }),
			...(session.registrationReturnAddress === undefined ? {} : { atomicSessionId: session.registrationReturnAddress }),
			group: normalizeGroup(session.registrationGroup),
			groups: [...sessionGroups(session.info)],
			...(session.info.recipientPurpose === undefined ? {} : { recipientPurpose: session.info.recipientPurpose }),
			...(session.info.replyCapability === undefined ? {} : { replyCapability: session.info.replyCapability }),
		};
	}

	private fail(request: RemoteSendRequest, reason: string, reasonCode?: DeliveryFailureReasonCode): void {
		this.host.write(request.socket, {
			type: "delivery_failed",
			messageId: request.message.id,
			attemptId: request.attemptId,
			reason,
			...(reasonCode === undefined ? {} : { reasonCode }),
		});
	}

	/** The message, or an earlier attempt of it, may have reached its recipient: its sender hears the outcome is unknown. */
	private failOutcomeUnknown(request: RemoteSendRequest, reason: string): void {
		this.host.write(request.socket, {
			type: "delivery_failed",
			messageId: request.message.id,
			attemptId: request.attemptId,
			reason,
			outcomeUnknown: true,
		});
	}

	private failConflict(request: RemoteSendRequest): void {
		this.host.write(request.socket, {
			type: "delivery_failed",
			messageId: request.message.id,
			attemptId: request.attemptId,
			reason: `Intercom message ID '${request.message.id}' was already delivered with a different target or payload`,
			reasonCode: "message_id_conflict",
		});
	}

	/** Run `operation` after every earlier operation for the same key, so a leave never overtakes its register. */
	private serial(key: string, operation: () => Promise<void>): void {
		const previous = this.serials.get(key) ?? Promise.resolve();
		const next = previous.then(operation).catch((error: Error) => this.report(error));
		this.serials.set(key, next);
		void next.finally(() => {
			if (this.serials.get(key) === next) this.serials.delete(key);
		});
	}

	private every(intervalMs: number, tick: () => Promise<void>): void {
		let running = false;
		const timer = setInterval(() => {
			if (running || this.closed) return;
			running = true;
			void tick()
				.catch((error: Error) => this.report(error))
				.finally(() => {
					running = false;
				});
		}, intervalMs);
		timer.unref?.();
		this.timers.push(timer);
	}

	private async guard(operation: Promise<void>): Promise<void> {
		try {
			await operation;
		} catch (error) {
			this.report(error);
		}
	}

	private report(error: unknown): void {
		const text = error instanceof Error ? error.message : String(error);
		if (text === this.lastError) return;
		this.lastError = text;
		console.error(`Intercom multi-node routing: ${text}`);
	}

	/** Give this broker's presence and membership leases up, then close the bus and the store. */
	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		for (const stop of [...this.progressStops]) stop();
		this.progressStops.clear();
		this.queuedProgress.clear();
		this.replyLanes.clear();
		this.sendOrder.close();
		// Release every pending return-path opening (both `inflight` and `settleDelivered`) before awaiting `serials`,
		// so a serialized reply waiting on a pending opening wakes immediately and never deadlocks shutdown.
		for (const release of [...this.activeOpenings.keys()]) release();
		this.activeOpenings.clear();
		for (const initial of this.initialScans.values()) initial.resolve();
		this.initialScans.clear();
		for (const timer of this.timers) clearInterval(timer);
		this.clearAwayRouteRetryTimer();
		// #5607: the ids an unanswered claim may still bind are given up with all of this broker's (`retireBroker`).
		for (const use of this.unansweredClaims.values()) use.resolve("kept");
		this.unansweredClaims.clear();
		for (const waiter of [...this.waiters.values()]) this.dropWaiter(waiter);
		this.unsettledOutboxPairs.clear();
		for (const hold of this.holds.values()) clearTimeout(hold.timer);
		for (const deferred of this.deferredWakes.values()) clearTimeout(deferred.timer);
		this.deferredWakes.clear();
		this.holds.clear();
		await Promise.all([...this.serials.values()]);
		try {
			await this.releaseClaims([...this.inflight.values()].map((inflight) => inflight.claim));
			for (const entry of this.presence.values()) {
				if (entry.lease !== undefined) await this.state.leases.release(entry.lease);
			}
			// #5607: its sessions' ids are free for them to take again on another broker, as their presences are.
			await this.state.knownSessions.owners?.retireBroker(this.brokerId);
			if (this.membership !== undefined) await this.state.leases.release(this.membership);
			// Free for the next broker to check, rather than once it went stale.
			if (this.maintenance !== undefined) await this.state.leases.release(this.maintenance);
			if (this.lostSweep !== undefined) await this.state.leases.release(this.lostSweep);
		} catch (error) {
			this.report(error);
		}
		this.inflight.clear();
		this.presence.clear();
		this.unpublishedAwayRoutes.clear();
		this.invalidAwayRoutes.clear();
		this.pendingRouteSettlements.clear();
		this.routeEpochs.clear();
		this.publishedOrders.clear();
		await this.subscription?.close();
		await this.bus.close();
		await this.state.close();
	}
}

/** The maintenance lease of the shared state's retention (`maintain`). */
const RETENTION_MAINTENANCE: MaintenanceSubject = { kind: "maintenance", task: "retention" };

/** A target identity a return path can bind: a registration's return address, never a reusable bare session id. */
function stableIdentity(targetIdentity: string): string | undefined {
	return targetIdentity.startsWith('["return",') ? targetIdentity : undefined;
}

function outboxPairKey(senderKey: string, targetIdentity: string): string {
	return `${senderKey}\0${targetIdentity}`;
}
