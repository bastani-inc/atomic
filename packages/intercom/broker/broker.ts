// MUST stay first: ESM evaluates static dependencies before the importer's body, so this is the
// only position from which the stderr cap covers the other modules' own initialization.
import "./bounded-stderr-install.js";
// MUST stay second: it announces the broker's pid before the rest of the module graph loads (see start-announcement.ts).
import "./announce-on-import.js";
import net from "net";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync } from "fs";
import { access, rm, writeFile } from "fs/promises";
import { hostname } from "os";
import { dirname } from "path";
import { createHash, randomUUID } from "crypto";
import { createMessageReader, INTERCOM_MAX_FRAME_BYTES, type JsonWireValue } from "./framing.js";
import {
  type BrokerOutboundFrame,
  clientHostsSessions,
  discardHeldWrites,
  flushHeldWrites,
  type HeldWrite,
  holdWrites,
  isHoldingWrites,
  recordClientProtocol,
  recordClientTakesIdHandoff,
  releaseHeldWrites,
  writeMessageIfOpen,
  writeMessageWithOutcome,
} from "./socket-writes.js";
import { BROKER_PROTOCOL, isBrokerProtocolRange, protocolRangeOf } from "./protocol-version.js";
import { isSocketAnswering } from "./socket-liveness.js";
import { writeFileWholeSync } from "./write-whole.js";
import {
  acquireSocketReplacementLock,
  latestSocketReplacementGeneration,
  type SocketReplacementLock,
} from "./socket-replacement-lock.js";
import { type BrokerWatchdog, startBrokerWatchdog } from "./watchdog.js";
import { retractBrokerStartAnnouncement } from "./start-announcement.js";
import { processStart } from "./stale-lock-file.js";
import { type HeldDirectory, holdDirectory, socketPathIdentity } from "./directory-hold.js";
import { newStartIdentity, pidPublication, readPidPublication } from "./pid-publication.js";
import { createBrokerHostIdentityReader, systemSources } from "./broker-instance.js";
import {
	chooseBrokerSocketPath,
	consumeBrokerSocketPathOverride,
	getBrokerAwayAsksPath,
	getBrokerDeliveredMessagesPath,
	getBrokerEndedChildQueuePath,
	getBrokerPidPath,
	getBrokerRetiringPath,
	getBrokerSocketPath,
	getBrokerSocketReplacementLockPath,
	getBrokerWatchdogLogPath,
	getIntercomDirPath,
	recordBrokerSocketPath,
} from "./paths.js";
import { describeSharedStorage, sharedStorageDigest, sharedStorageSettingSource } from "./shared-storage-setting.js";
import type {
	SessionInfo,
	Message,
	BrokerMessage,
	BrokerStatusReport,
	DeliveryFailureReasonCode,
	SupervisorRegistration,
	ReleasedChildRefusal,
	HostedSessionAssignment,
	HostedSessionRefusal,
} from "../types.js";
import {
  afterDurable,
  DELIVERED_MESSAGE_MAX_ENTRIES,
  DELIVERY_NOT_CONFIRMED_REASON,
  DeliveredMessageCache,
  prepareDeliveredMessagesFile,
} from "./delivered-message-cache.js";
import { isMessage, isSessionRegistration } from "./client-message-validation.js";
import {
	deliveryTargetIdentity,
	handleBrokerSend,
  type BrokerConnectedSession,
type ReleasedAskerReplyRouter,
	type RemoteSendRequest,
	type RemoteSendRouter,
	type RestoringRecipientHold,
	createReturnPathAuthority,
	mayUseReturnPath,
	type ReturnPathAuthority,
	returnPathParty,
	type SendClientMessage,
	detachSend,
	messageFrameFor,
	retargetSendToSessionId,
	resolveSessionAliasesWith,
	senderAtReceipt,
} from "./send-handler.js";
import { isVerticalBypass } from "./group-isolation.js";
import { buildMessageSendSignature } from "./send-signature.js";
import {
  DurableEndedQueue,
  ENDED_QUEUE_SEND_BUDGET_MS,
  isRestoredSend,
  type KeptFailure,
  type RestoredEndedQueues,
  shouldHoldSendForEndedQueueRestore,
} from "./durable-ended-queue.js";
import type * as OpenBrokerStateModule from "./open-broker-state.js";
import type * as EndedChildQueueStoreModule from "./sql-ended-child-queue-store.js";
import type { EndedChildQueueStore } from "./sql-ended-child-queue-store.js";
import { ReturnPaths } from "./return-paths.js";
import {
  type BrokerStateOpener,
  type HeldSendPin,
  LOCAL_RETRY_LOOKUP_BOUND_MS,
  MultiNodeRouter,
  readSharedStorageSetting,
  registrationBoundAfterClaim,
  resolveMultiNodeStartup,
  SHARED_STORAGE_UNAVAILABLE_REASON,
  type SessionIdClaimProgress,
  type SessionIdGrant,
  type PendingRouteSettlement,
  type UnansweredSessionIdClaim,
} from "./multinode-router.js";
import { BROKER_CONNECT_TIMEOUT_MS } from "./registration-bounds.js";
import { OUTBOX_BACKUP_POLL_INTERVAL_MS } from "./multinode-state-store.js";
import { SupervisorChannelCache } from "./supervisor-channel.js";
import { SessionIdReclaim } from "./session-id-reclaim.js";
import {
	isReleasedReservationKey,
	isRestoringRecipientAlias,
	isValidChildName,
	normalizeReservationTarget,
	type ParsedReleasedChild,
	RELEASED_CHILD_FRAME_MAX,
	releasedReservationKey,
	validateReleasedChildFrame,
} from "./released-children.js";
import {
	boundedReleaseReasons,
	type HeldSend,
	type RestoringRecipientAdmission,
	RestoringRecipients,
	type ReleasedWakeBudget,
	RELEASED_RECIPIENT_TARGET,
	type RestoringRecipientWake,
} from "./restoring-recipients.js";
import {
	addressesRegisteredChild,
	notAddressedReason,
	notHeldAgainReason,
	notKeptReason,
	type ReleasedKeepOutcome,
	releasedKeepFailure,
	releasedQueueFull,
} from "./released-queue.js";
import {
	DepartedChildren,
	departureKey,
	type DurableWakeCommitOutcome,
	type HeldSendRefusal,
	type JournalDeparture,
	mayHaveReachedReason,
	notResumedReason,
	validateEndedChildrenFrame,
	type WakeSender,
} from "./departed-children.js";
import {
	EndedChildQueueDeadlineError,
	EndedChildQueueFullError,
	EndedChildQueuePreWriteError,
	EndedChildWakeBudget,
	type EndedChildWakeFailure,
	type EndedChildWakeRequest,
	isHeldWhilePaused,
	isMaybeDelivered,
	isQueuedForWake,
	markQueuedForWake,
	PAUSED_LIVE_RECIPIENT_TARGET,
	sendWakesEndedRecipient,
	setWakeChain,
	type WakeChainEvidence,
	wakeChainOf,
} from "./ended-child-wakes.js";
import { type IntercomRecipientGoneError, serializeIntercomRecipientGoneError } from "./recipient-gone-errors.js";
import { NotHostedSessionError, serializeIntercomHostedSessionError } from "./hosted-session-errors.js";
import {
  LEGACY_LIVE_ROUTE_REFUSAL,
  type ParsedHostedSession,
  validateHostSessionsFrame,
  validateUnhostSessionsFrame,
} from "./hosted-sessions.js";
import { answerLegacyWorkflowFrame, legacyNotificationSend } from "./legacy-workflow-frames.js";
import {
  failRefusedReleasedAsk,
  ReleasedAskerReplies,
  type RefusedReleasedAskerRoute,
  type ReleasedAskerReplyRoute,
} from "./released-asker-replies.js";
import {
  crashPoint,
  DEPARTURE_ASKS_TAKEN,
  DEPARTURE_ASKS_TO_IT_FAILED,
  DEPARTURE_ASKS_TO_IT_TAKEN,
  ENDED_QUEUE_HANDED_OVER,
  ENDED_QUEUE_KEPT,
  ENDED_QUEUE_RECEIVED,
  heldInputMaxBytes,
  storeOpenDelayMs,
  storePreparationWaitMs,
} from "./crash-points.js";
import { releasedAskerReplyRefusal } from "./released-asker-remote-replies.js";
import { normalizeGroup, normalizeGroups } from "../group.js";
import { handleBrokerPresence, replaceSessionReach } from "./presence-handler.js";
import { PresenceFanout } from "./presence-fanout.js";
import {
	type HoldSender,
	knownGroupSummaries,
	reachesGroups,
	reachesSession,
	sessionGroups,
	setSessionGroups,
} from "./group-membership.js";
import { ROUTE_UNAVAILABLE_REASON } from "./delivery-failure-reason.js";
import { replyToList } from "./list-reply.js";
import {
	admitsMemberships,
	canPeek,
	childReachPolicy,
	createReachPolicy,
	type IntercomReachPolicy,
	isReachable,
	reachPolicyError,
} from "../reach-policy.js";
import { type PendingQuestion, PendingQuestionIndex } from "./pending-question-index.js";
import { AwayAsks, awayQueueFullReason, prepareAwayAsksFile } from "./away-asks.js";
import { STORE_PREPARATION_WAIT_MS, StoreFilesNotReadyInTime } from "./store-preparation.js";
import { terminalChildAskRefusal } from "../recipient-purpose.js";
import {
  RECIPIENT_LEAVING_RECEIPT_REASON,
  RECIPIENT_LEFT_RECEIPT_REASON,
  RecipientReceipts,
  UNCERTAIN_RECEIPT_REASON,
} from "./recipient-receipts.js";
import { deliverAskFailure, deliverHeldToAsker, failLostReply } from "./ask-failures.js";
import { DELIVERED_MESSAGE_TTL_MS, RECIPIENT_RECEIPT_TIMEOUT_MS } from "../retry-policy.js";
import { isAgentRecipient } from "../recipient-purpose.js";
import {
  BROKER_RETIRING_CODE,
  BROKER_RETIRING_REASON,
  BROKER_ROUTING_CHANGED_CODE,
  BROKER_ROUTING_CHANGED_REASON,
} from "../recoverable-disconnect.js";
import { SUPERVISOR_AUTHORIZATION_REFUSED_CODE, SUPERVISOR_AUTHORIZATION_REFUSED_REASON } from "../supervisor-refusal.js";

const INTERCOM_DIR = getIntercomDirPath();
/** Consumed once at startup and removed from `process.env` so broker-spawned host commands never inherit it. */
const BROKER_SOCKET_PATH_OVERRIDE = consumeBrokerSocketPathOverride();
/** The socket clients reach the running broker on, until this broker chooses its own under the startup lock (#5040). */
let SOCKET_PATH = BROKER_SOCKET_PATH_OVERRIDE ?? getBrokerSocketPath();
const BROKER_IDLE_TIMEOUT_MS = 5_000;
const UNCLASSIFIED_CONNECTION_RECHECK_MS = 100;
const PID_PATH = getBrokerPidPath();
const RETIRING_PATH = getBrokerRetiringPath();

const SOCKET_REPLACEMENT_LOCK_PATH = getBrokerSocketReplacementLockPath();

const LISTEN_ATTEMPTS = 5;
const LISTEN_RETRY_DELAY_MS = 100;
const SOCKET_OWNERSHIP_CHECK_MS = 1_000;
const SHUTDOWN_CLOSE_BOUND_MS = 2_000;
/**
 * The most the broker holds, across every connection, of the frames that wait while the first registration's files are
 * made ready: two of the largest frames it takes. Each connection is read no further once it has a frame held.
 */
const HELD_INPUT_MAX_BYTES = 2 * INTERCOM_MAX_FRAME_BYTES;

/** What a registration is answered with once this broker is closing: the client spawns the replacement and registers again. */
const RETIRING_REFUSAL = {
  type: "registration_failed",
  reason: BROKER_RETIRING_REASON,
  code: BROKER_RETIRING_CODE,
} as const;
const ROUTING_CHANGED_REFUSAL = {
  type: "registration_failed",
  reason: BROKER_ROUTING_CHANGED_REASON,
  code: BROKER_ROUTING_CHANGED_CODE,
} as const;
const NO_SHARED_STORAGE_REASON = "no shared storage selection (top-level `storage` in global settings, or ATOMIC_STORAGE)";
/** The off reasons `resolveBrokerStateSource` reports without an error, as the log and `broker_status` state them. */
const MULTI_NODE_OFF_REASONS: Readonly<Record<string, string>> = {
  "no-storage": "the shared storage selection names no database",
  memory: "the shared storage selection is in memory",
  "domain-only-adapter": "the storage adapter has no openDatabase hook",
};

/** The socket lock, or undefined when a starting broker still holds it after `budgetMs`. */
async function acquireSocketLockWithin(budgetMs: number): Promise<SocketReplacementLock | undefined> {
  // A lock taken after the budget is never released by hand: the broker exits at once, and a lock whose holder is dead
  // is taken over.
  return Promise.race([
    acquireSocketReplacementLock(SOCKET_REPLACEMENT_LOCK_PATH).catch(() => undefined),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), budgetMs).unref()),
  ]);
}

function exitBecauseLiveBrokerOwnsSocket(): never {
  console.error(`Intercom broker not started: a live broker already answers on ${SOCKET_PATH}`);
  process.exit(0);
}

type ConnectedSession = BrokerConnectedSession;

interface PendingReleasedReplyAck {
  readonly handoffId: string;
  /** Who the reply is from: the replier, or the recipient that ended, for a failed ask the broker made (#4751). */
  readonly from: SessionInfo;
  /** A failed ask the broker made: no replier waits for its outcome, so the broker keeps it until it is delivered. */
  readonly synthetic?: true;
  /** The reply itself, delivered to the child as an ordinary send when no call of the child waits for it (#4751). */
  readonly message: Message;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly socket: net.Socket;
  readonly attemptId?: string;
  readonly ownerSessionId: string;
  readonly questionId: string;
  readonly childName: string;
  readonly route: ReleasedAskerReplyRoute;
}

/** What registering a session reads from its validated `register` message. */
interface SessionRegistrationRequest {
  readonly session: Omit<SessionInfo, "id">;
  readonly registrationGroup?: unknown;
  readonly returnAddress?: unknown;
  readonly supervisorOwnerToken?: unknown;
  readonly acknowledgesReceipt?: unknown;
  readonly supervisor?: unknown;
  readonly reachPolicy?: IntercomReachPolicy;
}

function isSupervisorRegistration(value: unknown): value is SupervisorRegistration {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const registration = value as Record<string, unknown>;
  return typeof registration.capability === "string"
    && typeof registration.supervisorSessionId === "string";
}

const RESTORING_RECIPIENT_ALIASES_MAX = 4;

function isRestoringRecipientAliasList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= RESTORING_RECIPIENT_ALIASES_MAX && value.every((alias) => typeof alias === "string");
}

const HOSTED_REPLY_ONLY_REFUSAL =
	"A session hosted by a session with an Intercom reach policy can only reply to an ask it received";

function isPendingReply(clientMessage: SendClientMessage): boolean {
	const message = clientMessage.message;
	return (
		clientMessage.type === "send" &&
		clientMessage.requirePendingReply === true &&
		isMessage(message) &&
		message.replyTo !== undefined &&
		message.expectsReply !== true
	);
}

function hostedWithinReach(reach: IntercomReachPolicy, item: ParsedHostedSession): boolean {
	for (const group of normalizeGroups(item.session.groups, item.session.group)) {
		if (!isReachable(reach, group)) return false;
	}
	return true;
}

function readRegistrationReach(
	frame: JsonWireValue | undefined,
	session: Omit<SessionInfo, "id">,
	registrationGroup: string | undefined,
): { readonly reach?: IntercomReachPolicy; readonly refusal?: string } {
	if (frame === undefined) return {};
	if (typeof frame !== "object" || frame === null || Array.isArray(frame)) throw new Error("Invalid reach policy");
	const error = reachPolicyError(frame.home, frame.reachable);
	if (error !== undefined || typeof frame.home !== "string" || !Array.isArray(frame.reachable)
    || !frame.reachable.every((group): group is string => typeof group === "string"))
    throw new Error(`Invalid reach policy: ${error ?? "reachable"}`);
	const reach = createReachPolicy(frame.home, frame.reachable);
	const groups = [...normalizeGroups(session.groups, session.group)];
	if (registrationGroup !== undefined && normalizeGroup(registrationGroup) !== reach.home)
		return { refusal: `Intercom registration group ${normalizeGroup(registrationGroup)} is not the reach policy's home group ${reach.home}` };
	if (!admitsMemberships(reach, groups))
		return {
			refusal: `Intercom memberships ${groups.join(", ")} are outside the reach policy (home group ${reach.home}; reachable groups: ${reach.reachable.join(", ") || "none"})`,
		};
	return { reach };
}

/** #5999: a sender that may wake an ended subagent: who the owner is told woke it, and its own key as a subagent. */
function wakeSenderOf(from: ConnectedSession): WakeSender {
	const name = from.info.name?.trim();
	return {
		...holdSenderOf(from),
		waker: { id: from.info.id, ...(name ? { name } : {}) },
		...(from.supervisorId !== undefined && from.registrationName !== undefined
			? { wakeKey: departureKey(from.supervisorId, from.registrationName) }
			: {}),
	};
}

function holdSenderOf(from: ConnectedSession, answersAsk?: true): HoldSender {
	return {
		id: from.info.id,
		info: from.info,
		...(from.reach === undefined ? {} : { reach: from.reach }),
		...(answersAsk === undefined ? {} : { answersAsk }),
	};
}

let endedChildQueueStoreModule: Promise<typeof EndedChildQueueStoreModule> | undefined;

/** Whether this broker runs from its TypeScript source, not the prebuilt `broker.bundle.mjs` an install runs. */
const RUN_FROM_SOURCE = import.meta.url.endsWith(".ts");

/**
 * #5999 durable wake queue: the store's code, loaded when a session first registers or as a broker warms it, once; a
 * load that failed is tried again.
 */
function loadEndedChildQueueStore(): Promise<typeof EndedChildQueueStoreModule> {
  endedChildQueueStoreModule ??= import("./sql-ended-child-queue-store.js").catch((error: unknown) => {
    endedChildQueueStoreModule = undefined;
    throw error;
  });
  return endedChildQueueStoreModule;
}

/** Multi-node: the shared database's stores' code, loaded as routing starts, or as a broker from source starts. */
function loadOpenBrokerState(): Promise<typeof OpenBrokerStateModule> {
  return import("./open-broker-state.js");
}

class IntercomBroker {
  private sessions = new Map<string, ConnectedSession>();
  /** #5146: presence frames gathered per recipient, so they grow with the changes, not their square. */
  private readonly presenceFanout = new PresenceFanout(this.sessions, (socket, message) => {
    writeMessageIfOpen(socket, message);
  });
  /** #4642: the sessions each connection hosts, by the hosting session's id. */
  private hostedSessions = new Map<string, Set<string>>();
  private unclassifiedConnections = new Map<net.Socket, number>();
  private server: net.Server;
  private readonly instanceId = randomUUID();
  private releaseOrder = 0;
  private shutdownTimer: NodeJS.Timeout | null = null;
  private watchdog: BrokerWatchdog | undefined;
  private boundSocketIdentity: string | undefined;
  private lastConnectionAt = performance.now();
  private deliveredMessageCache: DeliveredMessageCache | undefined;
  /** The Intercom directory this broker created as it started, held for as long as it runs: its state goes there only. */
  private readonly intercomDirectory: HeldDirectory | undefined;
  /** #5038: what tells this host apart (`brokerHostIdentity`), read once it is known, saving nothing outside that directory. */
  private readonly hostIdentity = createBrokerHostIdentityReader(() =>
    systemSources(INTERCOM_DIR, () => this.holdsIntercomDirectory()),
  );
  /**
   * #4727: the durable delivered-message authority is opened when the first session registers, before that session can
   * send, so a broker that idles out having served no session leaves no durable state in the agent directory. A broker
   * that does serve one reads what its predecessors recorded, so a retried send is still deduplicated across restarts.
   */
  /** #5607: the store of asks for away sessions, once opened: it keeps the multi-node id hand-overs too. */
  private awayAsks: AwayAsks | undefined;
  /** #4997: whether `awayAsks` was opened durably from disk (vs memory fallback or open failure). */
  private awayAsksDurable = false;
  /** #4997: shared-route withdrawals/settlements whose store write failed, persisted across multi-node startup retries. */
  private readonly pendingRouteSettlements = new Map<string, PendingRouteSettlement>();

  private openDeliveredMessages(): DeliveredMessageCache {
    if (this.deliveredMessageCache !== undefined) return this.deliveredMessageCache;
    // Kept in memory once the directory this broker created is gone: it never creates a removed directory again. Kept
    // in memory too once making the files ready outlasted its wait, or while it runs: the thread may hold them.
    const busy = this.storeFilesPreparing ? "the threads making its files ready still run" : this.storeFilesNotReady;
    const durable = this.holdsIntercomDirectory() && busy === undefined;
    if (!durable)
      console.error(
        `Intercom broker keeps delivered messages and away asks in memory only: ${busy ?? "its Intercom directory was removed"}`,
      );
    // #4751: what waits for away sessions is kept with the same lifetime as the delivered-message authority.
    const resolveReturnAddress = (sessionId: string): string | undefined =>
      this.sessions.get(sessionId)?.registrationReturnAddress ?? this.sessionIdReclaim.retiredReturnAddress(sessionId);
    try {
      // #4829: live asks are written to it too, with their peers' return addresses, so they outlive this broker.
      const awayAsks = new AwayAsks(durable ? getBrokerAwayAsksPath() : undefined, undefined, undefined, durable);
      this.awayAsks = awayAsks;
      this.awayAsksDurable = durable;
      this.pendingQuestions.useAwayStore(awayAsks, resolveReturnAddress);
    } catch (error) {
      console.error(`Intercom broker keeps away asks in memory only: ${error instanceof Error ? error.message : String(error)}`);
      // #4997: attach an explicit broker-owned in-memory fallback so later durable recovery (`retryDurableAwayAsks`)
      // adopts every dormant/held row kept during the fallback window instead of overwriting a lazy index store.
      const fallback = new AwayAsks();
      this.awayAsks = fallback;
      this.awayAsksDurable = false;
      this.pendingQuestions.useAwayStore(fallback, resolveReturnAddress);
    }
    this.deliveredMessageCache = new DeliveredMessageCache(
      DELIVERED_MESSAGE_TTL_MS,
      DELIVERED_MESSAGE_MAX_ENTRIES,
      durable ? getBrokerDeliveredMessagesPath() : undefined,
      undefined,
      durable,
    );
    return this.deliveredMessageCache;
  }

  /**
   * #4997: retry opening the durable `away-asks.sqlite` store ONLY from the backing-off `startMultiNode` loop (never
   * from the per-send `deliveredMessages` getter) once any timed-out preparation thread has exited, carrying over any
   * rows kept in the temporary in-memory fallback store so multi-node routing can recover without restarting.
   */
  private retryDurableAwayAsks(): void {
    if (
      this.awayAsksDurable ||
      !this.holdsIntercomDirectory() ||
      this.storeFilesPreparing ||
      this.awayFileNotReady !== undefined
    )
      return;
    let awayAsks: AwayAsks | undefined;
    try {
      const previous = this.awayAsks;
      awayAsks = new AwayAsks(getBrokerAwayAsksPath(), undefined, undefined, true);
      if (previous !== undefined) {
        awayAsks.adoptFrom(previous);
        previous.close();
      }
      this.awayAsks = awayAsks;
      this.awayAsksDurable = true;
      this.pendingQuestions.useAwayStore(
        awayAsks,
        (sessionId) =>
          this.sessions.get(sessionId)?.registrationReturnAddress ?? this.sessionIdReclaim.retiredReturnAddress(sessionId),
      );
    } catch (error) {
      if (awayAsks !== undefined && this.awayAsks !== awayAsks) {
        try {
          awayAsks.close();
        } catch {
          // Best-effort cleanup of the unopened destination handle; source remains attached.
        }
      }
      console.error(`Intercom broker keeps away asks in memory only: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * #4997: refuse to retire a crashed predecessor or advertise this broker's multi-node lease while a durable
   * `away-asks.sqlite` exists on disk (or cannot be confirmed absent) without having been read durably.
   */
  private requireDurableAwayAsksReadable(): void {
    if (this.awayAsksDurable || !this.holdsIntercomDirectory()) return;
    const path = getBrokerAwayAsksPath();
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    }
    throw new Error(
      `Durable away-ask store at ${path} could not be read (${this.awayFileNotReady ?? "open failed"}); delaying multi-node routing so peer brokers keep replies retryable`,
    );
  }

  /** Settles once the files the first registration opens were made ready off the event loop, however that ended. */
  private storesPrepared: Promise<void> | undefined;
  /** Why the files were not ready in time, once making them ready outlasted its wait: they are then never opened. */
  private storeFilesNotReady: string | undefined;
  /** #4997: why the away-ask file preparation thread still holds it; cleared once that thread exits so startup retries can open it durably. */
  private awayFileNotReady: string | undefined;
  private pendingAwayPrepWorkers = 0;
  /** Whether threads are making the files ready now: nothing opens them meanwhile. */
  private storeFilesPreparing = false;
  /** Whether those files are ready (or will be opened as before): frames that need them are handled at once. */
  private storesReady = false;
  /** Frames that arrived while the files were made ready: handled in arrival order once they are. */
  private heldInput: Array<{ readonly socket: net.Socket; readonly bytes: number; readonly handle: () => void }> | undefined;
  /** The held frames' size on the wire, across every connection. */
  private heldInputBytes = 0;
  /**
   * The connections a held frame came on: they are read no further until the frames are released, so a client that
   * keeps writing meanwhile waits on its own socket, and what is held stays within what one read brought in.
   */
  private readonly pausedForHeldInput = new Set<net.Socket>();

  /**
   * Makes the files the broker keeps for sessions ready on threads of their own, before the first registration opens
   * them: on a busy disk, writing their schema there would hold every client's request for seconds. The threads write
   * only while the Intercom directory is still the one this broker holds. A file that could not be made ready is opened
   * as before, which makes it ready or keeps its store in memory. Once the wait for a thread passed (counted from when it
   * started), the registrations held meanwhile go on, with both stores in memory: a thread that has not ended may hold
   * the files still.
   */
  private prepareStores(): Promise<void> {
    if (this.storesPrepared !== undefined) return this.storesPrepared;
    const directory = this.intercomDirectory;
    if (this.deliveredMessageCache !== undefined || directory === undefined || !this.holdsIntercomDirectory()) {
      this.storesPrepared = Promise.resolve();
      return this.storesPrepared;
    }
    const options = {
      delayMs: storeOpenDelayMs(),
      waitMs: storePreparationWaitMs(STORE_PREPARATION_WAIT_MS),
      directory: { path: directory.path, identity: directory.identity },
    };
    const report = (store: "away-ask" | "delivery-record") => (error: unknown) => {
      const why = error instanceof Error ? error.message : String(error);
      if (error instanceof StoreFilesNotReadyInTime) {
        const reason = `its ${store} file was not ready within ${options.waitMs} ms, and the thread making it ready may still hold it`;
        this.storeFilesNotReady ??= reason;
        if (store === "away-ask") {
          this.awayFileNotReady = reason;
          this.pendingAwayPrepWorkers += 1;
          void error.settled.finally(() => {
            if (--this.pendingAwayPrepWorkers === 0) this.awayFileNotReady = undefined;
          });
        }
        return;
      }
      console.error(`Intercom broker could not make its ${store} file ready off its event loop, so it opens it there: ${why}`);
    };
    this.storeFilesPreparing = true;
    this.storesPrepared = Promise.all([
      prepareAwayAsksFile(getBrokerAwayAsksPath(), options).catch(report("away-ask")),
      prepareDeliveredMessagesFile(getBrokerDeliveredMessagesPath(), true, options).catch(report("delivery-record")),
    ]).then(() => {
      // Every caller that opens the files (the first registration, multi-node routing's start) waits for this promise,
      // so each opens them after this one decision.
      this.storeFilesPreparing = false;
    });
    return this.storesPrepared;
  }

  /**
   * Handles a frame now, or, while the first registration's files are made ready, once they are, in arrival order with
   * every other frame that came meanwhile: a connection's frames are never handled out of the order it sent them. A
   * health or control request needs no file and is answered at once (on a connection with no frame held), so a broker
   * waiting on its disk is not taken for a hung one, and one told to stop stops.
   * What is held across every connection stays under {@link HELD_INPUT_MAX_BYTES}: a frame past it ends its connection,
   * whose client connects again, as after any lost connection.
   */
  private receive(
    socket: net.Socket,
    msg: JsonWireValue,
    bytes: number,
    handle: () => void,
    fail: (error: Error) => void,
  ): void {
    const health = typeof msg === "object" && msg !== null && !Array.isArray(msg) && msg.type === "health";
    // Control requests (`atomic intercom restart`, `atomic storage status`) read no store either: like a health request,
    // they are answered at once, so a broker told to stop while it waits stops then.
    const control =
      health ||
      (typeof msg === "object" && msg !== null && !Array.isArray(msg) && (msg.type === "broker_status" || msg.type === "shutdown"));
    const registration =
      typeof msg === "object" && msg !== null && !Array.isArray(msg) && (msg.type === "register" || msg.type === "register_verified");
    if (this.heldInput === undefined && (this.storesReady || !registration || this.shuttingDown)) {
      handle();
      return;
    }
    if (this.heldInput !== undefined && control && !this.pausedForHeldInput.has(socket)) {
      handle();
      return;
    }
    if (this.heldInputBytes + bytes > heldInputMaxBytes(HELD_INPUT_MAX_BYTES)) {
      fail(new Error("Intercom broker holds too much input while it opens its files; connect again"));
      return;
    }
    socket.pause();
    this.pausedForHeldInput.add(socket);
    const held = (): void => {
      if (socket.destroyed || socket.writableEnded) return;
      try {
        handle();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        fail(new Error(`Failed to handle intercom message: ${message}`, { cause: error }));
      }
    };
    this.heldInputBytes += bytes;
    if (this.heldInput !== undefined) {
      this.heldInput.push({ socket, bytes, handle: held });
      return;
    }
    this.heldInput = [{ socket, bytes, handle: held }];
    void this.prepareStores().then(() => this.releaseHeldInput());
  }

  /** A connection that closed while its frames were held: they are dropped now, and no longer count. */
  private forgetHeldInput(socket: net.Socket): void {
    this.pausedForHeldInput.delete(socket);
    if (this.heldInput === undefined || !this.heldInput.some((entry) => entry.socket === socket)) return;
    this.heldInput = this.heldInput.filter((entry) => {
      if (entry.socket !== socket) return true;
      this.heldInputBytes -= entry.bytes;
      return false;
    });
  }

  /**
   * The files are ready: the frames held meanwhile are handled now, in one go, before any frame that comes later, and
   * the connections they came on are read again.
   */
  private releaseHeldInput(): void {
    this.storesReady = true;
    const held = this.heldInput ?? [];
    this.heldInput = undefined;
    this.heldInputBytes = 0;
    for (const { handle } of held) handle();
    const paused = [...this.pausedForHeldInput];
    this.pausedForHeldInput.clear();
    for (const socket of paused) if (!socket.destroyed) socket.resume();
    this.scheduleShutdownCheck();
  }

  /**
   * Whether the Intercom directory is still the one this broker created as it started. Once it was removed (the agent
   * directory was deleted while this broker ran), or created again by the next broker a live session started, this
   * broker writes nothing there: it never creates the directory again, and never writes into another broker's.
   */
  private holdsIntercomDirectory(): boolean {
    return this.intercomDirectory?.held() === true;
  }

  private get deliveredMessages(): DeliveredMessageCache {
    return this.openDeliveredMessages();
  }
  private supervisorChannel = new SupervisorChannelCache();
  private sessionIdReclaim = new SessionIdReclaim();
  /** Connections whose requested id is being checked against its multi-node binding before they register. */
  private readonly claimingSessionIds = new Set<net.Socket>();
  /**
   * #5607: connections whose claim of their id went unanswered and whose binding write has not yet decided which id
   * they hold. They are about to register, so the broker does not retire for want of sessions meanwhile.
   */
  private readonly settlingRegistrations = new Set<net.Socket>();
  /** In-flight retiring-refusal socket flushes awaited before exit, bounded by `SHUTDOWN_CLOSE_BOUND_MS`. */
  private readonly retiringRefusals = new Set<Promise<void>>();
  private pendingQuestions = new PendingQuestionIndex();
  private receipts = new RecipientReceipts<ConnectedSession>();
  // #4751: an ask has no expiry, so a released asker's route lasts until the child or its owner ends or it is back.
  private releasedAskerReplies = new ReleasedAskerReplies(undefined, Number.POSITIVE_INFINITY, undefined, () => {
    console.error("Intercom broker released-asker reply route capacity reached; dropped routes are counted in broker_status");
  });
  private releasedReplyAcks = new Map<string, PendingReleasedReplyAck>();
  /** #5999: the bounds on message wakes; with the durable wake queue, what they count outlives the broker too. */
  private readonly wakeBudget = new EndedChildWakeBudget();
  /** Sends answered `queued` while held on another broker's reservation, routed now, by message id. */
  private readonly routedAnswered = new Map<string, HeldSend>();
  /** Wakes for answers held for released children that the bounds deferred, by child key. */
  private readonly deferredReplyWakes = new Map<string, ReturnType<typeof setTimeout>>();
  /** Released children are woken by messages within the same bounds, counted under the same keys, as ended ones. */
  private restoringRecipients = new RestoringRecipients(
    (held, reason, reasonCode, error) => {
      if (isQueuedForWake(held)) this.failQueuedForWake([{ held, childName: held.clientMessage.to.trim(), reason }]);
      else if (error === undefined) this.failHeldSend(held, reason, reasonCode);
      else this.failHeldSendWith(held, error);
    },
    undefined,
    {
      budget: this.releasedWakeBudget(),
      wake: (wake) => this.wakeRestoringRecipientOwner(wake),
      deferred: (held, timeoutMs) => this.answerDeferredSend(held, timeoutMs),
      log: (text) => console.error(text),
    },
  );
  /** #5999 durable wake queue: where messages for subagents that ended are kept, so a broker restart loses none. */
  private readonly endedQueue = new DurableEndedQueue({
    openStore: () => this.openEndedQueueStore(),
    routingStarted: () => (this.sharedStorageSetting === undefined ? undefined : this.multiNodeFirstAttempt),
    // #6126: the local store's code can take longer to load than the open wait on a busy machine; the wait counts from it.
    storeCodeLoaded: () => (this.sharedStorageSetting === undefined ? loadEndedChildQueueStore() : undefined),
    retireStore: () => this.retireEndedQueueStore(),
    budget: this.wakeBudget,
    delivered: (held) => this.queuedMessageState(held),
    log: (text) => console.error(text),
  });
  /**
   * #5999 durable wake queue: the broker before this one: the pid its pid file names and the start identity that file
   * carries (none from an earlier version), and the socket lock generation it left.
   */
  private predecessor: { readonly pid?: string; readonly identity?: string; readonly generationBefore?: number } = {};
  /**
   * #5999 durable wake queue: this broker's start identity, published in its pid file and recorded with the store it
   * holds: every broker writes the pid file as it starts, so a later one that gets the same pid replaces it.
   */
  private readonly startIdentity = newStartIdentity();
  /** Multi-node: opens the durable wake queue in the shared database, once routing is on. */
  private openSharedEndedQueue:
    | ((owner: { readonly home: string; readonly holder: string; readonly retire?: boolean }) => Promise<EndedChildQueueStore>)
    | undefined;
  /** #4639: subagents whose session is gone, held for until they return or their owner says why they ended. */
  private departedChildren = new DepartedChildren(
    (refusals) => this.refuseHeldSends(refusals),
    undefined,
    undefined,
    undefined,
    {
      // #5999: a subagent that ended but can be resumed is woken for a message through its owner, within these bounds.
      failed: (failures) => this.failQueuedForWake(failures),
      wake: (request) => this.wakeEndedChildOwner(request),
      budget: this.wakeBudget,
      ownerLive: (ownerSessionId) => this.sessions.has(ownerSessionId),
      ownerHost: (ownerSessionId) => this.sessions.get(ownerSessionId)?.registrationReturnAddress,
      journal: this.endedQueue.journal,
      evicted: (sends) => this.dispatchHeldSends(sends),
      // Durable wake queue: the caps count what a message takes in the store, and what the store keeps.
      storedBytes: (held) => this.endedQueue.storedBytes(held),
      storedCounts: (departure) => this.endedQueue.storedCounts(departure),
    },
  );
  /** Return paths: who may answer a sender outside its groups that wrote to it. */
  private readonly returnPaths = new ReturnPaths();
  private readonly returnPathAuthority: ReturnPathAuthority = createReturnPathAuthority(this.returnPaths, this.sessions);
  /** Multi-node S5: set only when the agent directory's settings select a top-level shared `storage`. */
  private readonly sharedStorageSetting = readSharedStorageSetting(dirname(INTERCOM_DIR));
  private readonly routeRemote: RemoteSendRouter | undefined =
    this.sharedStorageSetting === undefined ? undefined : (request) => this.routeRemoteSend(request);
  private multiNode: MultiNodeRouter | undefined;
  private multiNodeStatus: "starting" | "on" | "off" | "unavailable" = "off";
  /** Why multi-node routing is off or unavailable, for `broker_status` and the log. */
  private multiNodeReason: string | undefined = NO_SHARED_STORAGE_REASON;
  private multiNodeFirstAttempt: Promise<void> = Promise.resolve();
  /** Sends held while `multiNodeStatus === "starting"`, drained synchronously in FIFO order when startup settles. */
  private readonly pendingMultiNodeSends: Array<{
    request: RemoteSendRequest;
    settled: boolean;
    bound?: NodeJS.Timeout;
  }> = [];
  /** In-place replacement target when a timed-out local send during `starting` synchronously re-enters as remote. */
  private activeStartingFallback:
    | { readonly entry: { request: RemoteSendRequest; settled: boolean; bound?: NodeJS.Timeout }; replaced: boolean }
    | undefined;
  private shuttingDown = false;
  /** Held from before this broker writes its pid file until it listens or gives up starting. */
  private releaseStartupLock: () => void = () => {};
  private releaseStartupLockAsync: () => Promise<void> = async () => {};
  /** Settles once the lock taken to start is released after the broker listens. */
  private startupLockReleased: Promise<void> = Promise.resolve();
  private holdsStartupLock: () => boolean = () => false;

  constructor() {
    // #5607: with multi-node routing, a plain send to an id a session here holds as an alias reaches that session.
    resolveSessionAliasesWith(this.sessions, (sessionId) => this.multiNode?.localAliasTarget(sessionId));
    mkdirSync(INTERCOM_DIR, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(INTERCOM_DIR, 0o700);
    this.intercomDirectory = holdDirectory(INTERCOM_DIR);
    this.server = net.createServer(this.handleConnection.bind(this));
    this.pendingQuestions.failThroughOwnerWhen((question) => this.releasedAskerReplies.hasOwnedRoute(question));
    // #5095: a reply that never reached its asker after its recipient ended fails the ask then, once.
    this.pendingQuestions.onReplyLost((question, held, askerReturnAddress) =>
      failLostReply({
        question,
        held,
        askerReturnAddress,
        asker: this.sessions.get(question.senderSessionId),
        pending: this.pendingQuestions,
        write: this.writeAfterDeparture,
      }),
    );
    // #4997: an ask between two top-level sessions may follow either of them to another broker, even after a crash.
    this.pendingQuestions.movableWhen((question) =>
      [question.senderSessionId, question.targetSessionId].every((id) => this.isTopLevel(this.sessions.get(id))),
    );
    // #4992: a reply or failure held for a released subagent wakes it through its owner, also after a restart.
    this.pendingQuestions.onHeldForReleasedAsker((ownerSessionId, childName, replierSessionId) => {
      // The answer comes from another session: the child is woken as far down the chain as that session is.
      const replier = this.sessions.get(replierSessionId);
      const chain = replier === undefined ? undefined : this.wakeBudget.captureChain(wakeSenderOf(replier).wakeKey);
      // Its owner is not back yet, as after a broker restart: the chain waits for its next reservation of the child,
      // whose wake for the answer is then as deep.
      if (this.restoringRecipients.releasedOwner(childName) !== ownerSessionId) {
        if (chain !== undefined) this.restoringRecipients.rememberAnswerChain(ownerSessionId, childName, chain);
        return;
      }
      this.afterDeparture(() => this.wakeReleasedChildForReply(ownerSessionId, childName, chain ?? "unknown"));
    });
    this.pendingQuestions.failToConnectedAskerWhen((question, returnAddress) =>
      this.isConnectedAs(question.senderSessionId, returnAddress),
    );
    // #4829: a released subagent's asks outlive this broker too; the next one keeps them for the subagent's return.
    this.releasedAskerReplies.persistWith({
      kept: (question) => this.pendingQuestions.writeLive(question),
      removed: (question) => this.pendingQuestions.forgetLive([question]),
      batch: (work) => this.pendingQuestions.batch(work),
    });
    this.releasedAskerReplies.refuseWith((route) => this.failRefusedReleasedRoute(route));
  }

  /**
   * The pid file is written before the socket can accept a connection, so a client that has connected always finds
   * it (#4409). Brokers start one at a time under the socket lock, so one that yields never claims the pid file.
   */
  async start(): Promise<void> {
    // Run from source, the stores' code loads through the TypeScript loader, which blocks this broker while it reads and
    // compiles it: on a busy machine for seconds, past the bounds of a request waiting on it. So the code this broker
    // serves with (the local wake queue's, or the shared database's) is loaded before it answers, and before it takes the
    // socket lock or writes its pid file, so the seconds it can take never leave a broker that holds them without
    // listening. The prebuilt broker carries that code in its one file, and loads it when a store first opens.
    if (RUN_FROM_SOURCE) {
      await (this.sharedStorageSetting === undefined ? loadEndedChildQueueStore() : loadOpenBrokerState()).catch(
        () => {},
      );
    }
    let startupLock: SocketReplacementLock;
    try {
      startupLock = await acquireSocketReplacementLock(SOCKET_REPLACEMENT_LOCK_PATH, {
        onWait: () => console.error(`Intercom broker waiting for another broker starting on ${SOCKET_PATH}`),
      });
    } catch (error) {
      console.error(`Intercom broker not started: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    this.releaseStartupLock = startupLock;
    this.releaseStartupLockAsync = startupLock.releaseAsync;
    this.holdsStartupLock = startupLock.held;
    // Read again under the lock: a broker that started meanwhile may have recorded a socket of its own.
    SOCKET_PATH = BROKER_SOCKET_PATH_OVERRIDE ?? getBrokerSocketPath();
    if (await isSocketAnswering(SOCKET_PATH)) {
      this.releaseStartupLock();
      exitBecauseLiveBrokerOwnsSocket();
    }
    SOCKET_PATH = BROKER_SOCKET_PATH_OVERRIDE ?? chooseBrokerSocketPath();
    // #5999 durable wake queue: which broker served before this one, as every version leaves it: the pid file it wrote
    // (kept when it crashed), and the socket lock generation before the one this broker took.
    const taken = latestSocketReplacementGeneration(SOCKET_REPLACEMENT_LOCK_PATH);
    this.predecessor = {
      ...this.readPidRecord(),
      ...(taken === undefined ? {} : { generationBefore: taken - 1 }),
    };
    writeFileWholeSync(PID_PATH, pidPublication(process.pid, this.startIdentity));
    try {
      unlinkSync(RETIRING_PATH);
    } catch {
      // No leftover retiring marker from a previous broker.
    }
    this.recordSocketPath();
    this.listen(1);
    if (this.sharedStorageSetting !== undefined) this.startMultiNode(this.sharedStorageSetting);
    else console.error(`Intercom multi-node routing is off: ${NO_SHARED_STORAGE_REASON}`);
    process.on("SIGTERM", () => this.shutdown());
    process.on("SIGINT", () => this.shutdown());
  }

  private listen(attempt: number): void {
    if (!this.holdsStartupLock()) {
      this.exitHavingLostStartupLock();
      return;
    }
    const onError = (error: NodeJS.ErrnoException) => {
      void this.recoverFromListenError(error, attempt);
    };
    this.server.once("error", onError);
    this.server.listen(SOCKET_PATH, () => {
      this.server.off("error", onError);
      if (process.platform !== "win32") {
        const identity = socketPathIdentity(SOCKET_PATH);
        if (identity === undefined) {
          this.rebindVanishedSocket(attempt);
          return;
        }
        this.boundSocketIdentity = identity;
      }
      // Released off the broker's thread: it already serves its sessions, and handing the lock on renames directories,
      // which a busy disk can make slow. Shutdown waits for it before it takes the lock again.
      this.startupLockReleased = this.releaseStartupLockAsync();
      // The pid file takes over from the start-up announcement the moment the broker answers.
      retractBrokerStartAnnouncement();
      console.log(`Intercom broker started (pid: ${process.pid})`);
      this.watchdog = startBrokerWatchdog(SOCKET_PATH, this.instanceId, getBrokerWatchdogLogPath());
      this.lastConnectionAt = performance.now();
      this.scheduleShutdownCheck();
      if (this.boundSocketIdentity !== undefined) this.watchSocketOwnership();
      this.warmEndedQueueStore();
    });
  }

  /**
   * #5999 durable wake queue: a broker taking over the local store an earlier broker left loads the store's code as it
   * starts. The first registration waits a bounded time for the store, and on a busy machine loading that code alone
   * could use it up, so the earlier broker's messages were kept in memory only and lost. Nothing is opened here.
   */
  private warmEndedQueueStore(): void {
    if (this.sharedStorageSetting !== undefined) return;
    // Looked for off the event loop: a slow home directory must not hold the broker's first answers.
    void access(getBrokerEndedChildQueuePath()).then(
      () => loadEndedChildQueueStore().catch(() => {}),
      () => {},
    );
  }

  /**
   * #5040: the path this broker just bound is gone. The startup lock is still held, so no broker that takes it can have
   * bound the path since; the server is closed while nothing is there for its close to unlink, and bound again.
   */
  private rebindVanishedSocket(attempt: number): void {
    if (!this.holdsStartupLock()) {
      this.exitHavingLostStartupLock();
      return;
    }
    this.server.close();
    if (attempt >= LISTEN_ATTEMPTS) {
      console.error(`Intercom broker could not listen on ${SOCKET_PATH}: the socket vanished after it was bound`);
      this.abandonStart();
      process.exit(1);
    }
    console.error(`Intercom broker socket ${SOCKET_PATH} vanished after it was bound; binding it again`);
    this.listen(attempt + 1);
  }

  private ownsSocketPath(): boolean {
    if (this.boundSocketIdentity === undefined) return process.platform === "win32";
    return socketPathIdentity(SOCKET_PATH) === this.boundSocketIdentity;
  }

  /**
   * A broker whose socket path now leads to another broker can no longer be reached by new clients, so its sessions
   * would be stranded. It shuts down instead, and its clients reconnect through broker.sock to the broker that owns it.
   */
  private watchSocketOwnership(): void {
    const timer = setInterval(() => {
      if (this.ownsSocketPath()) return;
      clearInterval(timer);
      console.error(`Intercom broker lost ${SOCKET_PATH} to another broker; shutting down so its sessions reconnect`);
      this.shutdown();
    }, SOCKET_OWNERSHIP_CHECK_MS);
    timer.unref();
  }

  /** Take over only a stale socket: a path a live broker answers on is never unlinked. */
  private async recoverFromListenError(error: NodeJS.ErrnoException, attempt: number): Promise<void> {
    if (error.code === "EADDRINUSE" && (await isSocketAnswering(SOCKET_PATH))) {
      this.abandonStart();
      exitBecauseLiveBrokerOwnsSocket();
    }
    if (error.code !== "EADDRINUSE" || attempt >= LISTEN_ATTEMPTS) {
      console.error(`Intercom broker could not listen on ${SOCKET_PATH}: ${error.message}`);
      this.abandonStart();
      process.exit(1);
    }
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => setTimeout(resolve, LISTEN_RETRY_DELAY_MS));
      this.listen(attempt + 1);
      return;
    }
    if (!this.holdsStartupLock()) {
      this.exitHavingLostStartupLock();
      return;
    }
    try {
      unlinkSync(SOCKET_PATH);
    } catch {
      // A clean path has no stale socket to remove.
    }
    this.listen(attempt + 1);
  }

  /** Sessions whose runtime or temp directory differs from this broker's find its socket through the record (#5040). */
  private recordSocketPath(): void {
    try {
      recordBrokerSocketPath(SOCKET_PATH);
    } catch (error) {
      console.error(`Intercom broker could not record its socket path ${SOCKET_PATH}:`, error);
    }
  }

  private exitHavingLostStartupLock(): void {
    console.error(`Intercom broker not started: it lost the socket lock for ${SOCKET_PATH} while starting`);
    this.abandonStart();
    process.exit(1);
  }

  /** A broker that does not start leaves no pid file of its own and lets the next starting broker go ahead. */
  private abandonStart(): void {
    this.unlinkRuntimeFilesIfOwned();
    this.releaseStartupLock();
  }

  private handleConnection(socket: net.Socket): void {
    let sessionId: string | null = null;
    this.unclassifiedConnections.set(socket, performance.now());
    const recordActivity = () => {
      this.lastConnectionAt = performance.now();
      this.restartShutdownCheck();
    };

    const reader = createMessageReader((msg, bytes) => {
      if (socket.destroyed || socket.writableEnded) return;
      if (this.unclassifiedConnections.delete(socket)) {
        const health = typeof msg === "object" && msg !== null && !Array.isArray(msg) && msg.type === "health";
        if (!health) recordActivity();
      }
      this.receive(
        socket,
        msg,
        bytes,
        () =>
          this.handleMessage(socket, msg, sessionId, (id) => {
            sessionId = id;
          }),
        (error) => socket.destroy(error),
      );
    }, (error) => {
      socket.destroy(error);
    });

    socket.on("data", reader);
    socket.once("close", () => this.forgetHeldInput(socket));

    // Retire the session as soon as its socket stops being able to accept a
    // frame, not only on 'close'. A peer that half-closes -- or one whose
    // writable side the broker itself ended after refusing a registration --
    // can keep its read side open indefinitely, so 'close' may never arrive
    // while the session is still in the fan-out map and every broadcast, ack
    // and delivery targets a socket whose writable side is already gone.
    //
    // 'end' is a safe retirement point: Node runs its automatic end() after the
    // user listeners, so the socket is still writable here and no final frame
    // is lost. disconnectSession is idempotent, so 'end', 'error' and 'close'
    // may each fire without duplicating the departure broadcast.
    const retire = () => {
      if (this.unclassifiedConnections.delete(socket)) recordActivity();
      const departing = sessionId;
      if (departing === null) return;
      sessionId = null;
      // #5607: a session fenced here left already, and its id may name another session by now.
      if (this.sessions.get(departing)?.socket !== socket) return;
      this.disconnectSession(departing);
    };

    socket.on("end", () => {
      retire();
      this.scheduleShutdownCheck();
    });

    socket.on("close", () => {
      this.claimingSessionIds.delete(socket);
      this.settlingRegistrations.delete(socket);
      retire();
      this.scheduleShutdownCheck();
    });

    socket.on("error", (error) => {
      console.error("Socket error:", error);
      this.claimingSessionIds.delete(socket);
      this.settlingRegistrations.delete(socket);
      retire();
      this.scheduleShutdownCheck();
    });
  }

  private scheduleShutdownCheck(delayMs = BROKER_IDLE_TIMEOUT_MS): void {
    if (this.shutdownTimer) return;

    const timer = setTimeout(() => {
      if (this.shutdownTimer !== timer) return;
      if (this.sessions.size !== 0) {
        this.shutdownTimer = null;
        return;
      }
      // Decided after the next poll for I/O: a loop held up past the window runs this timer before it accepts a
      // connection that already waits, or reads a first frame that already arrived, which would otherwise be refused as
      // the broker retires. Until then the fired timer stays the pending check, so activity meanwhile restarts the window
      // as it would before the timer fired, and the check armed in its place decides instead.
      setImmediate(() => {
        if (this.shutdownTimer !== timer) return;
        this.shutdownTimer = null;
        if (this.sessions.size !== 0) return;
        const now = performance.now();
        const awaitingFirstFrame = [...this.unclassifiedConnections.values()]
          .some((acceptedAt) => now - acceptedAt < BROKER_IDLE_TIMEOUT_MS);
        if (
          awaitingFirstFrame ||
          this.claimingSessionIds.size > 0 ||
          this.settlingRegistrations.size > 0 ||
          this.heldInput !== undefined
        ) {
          this.scheduleShutdownCheck(UNCLASSIFIED_CONNECTION_RECHECK_MS);
          return;
        }
        const idleMs = Math.round(performance.now() - this.lastConnectionAt);
        console.log(`No sessions connected for ${idleMs}ms since the last connection, shutting down`);
        this.shutdown();
      });
    }, delayMs);
    this.shutdownTimer = timer;
  }

  private restartShutdownCheck(): void {
    if (!this.shutdownTimer) return;
    clearTimeout(this.shutdownTimer);
    this.shutdownTimer = null;
    this.scheduleShutdownCheck();
  }

  /**
   * End a connection the broker itself is refusing, and retire its session first.
   *
   * `socket.end()` only sends FIN. A peer opened with `allowHalfOpen` — or one
   * that simply has not read yet — never has to close in response, so without
   * this the refused session would stay in the fan-out map indefinitely: still
   * advertised by `list`, still acked as `delivered`, and still written to by
   * every broadcast even though its writable side is gone.
   */
  private endRefusedConnection(
    socket: net.Socket,
    currentId: string | null,
    setId: (id: string | null) => void,
  ): void {
    if (currentId !== null) {
      this.disconnectSession(currentId);
      setId(null);
    }
    socket.end();
    this.scheduleShutdownCheck();
  }
	private canInspectSelectedGroup(requester: ConnectedSession, selectedGroup: string): boolean {
		return requester.reach === undefined || canPeek(requester.reach, normalizeGroup(selectedGroup));
	}

	/** Whether a live session here other than `departed` is registered under `departed`'s return-path identity. */
	private identityLiveHere(departed: ConnectedSession, identity: string): boolean {
		for (const session of this.sessions.values()) {
			if (session === departed || session.registrationReturnAddress !== departed.registrationReturnAddress) continue;
			if (returnPathParty(session).identity === identity) return true;
		}
		return false;
	}

  /** #4642: register one session hosted by `hostId`, listed and addressed like a connected one, on the host's socket. */
  private hostSession(hostId: string, socket: net.Socket, item: ParsedHostedSession, confined: boolean): ConnectedSession {
    const id = randomUUID();
    const initialGroups = normalizeGroups(item.session.groups, item.session.group);
    const legacyGroup = normalizeGroup(item.session.group ?? initialGroups.values().next().value);
    const info: SessionInfo = { ...item.session, id };
    setSessionGroups(info, confined ? new Set([legacyGroup]) : initialGroups, legacyGroup);
    const name = info.name?.trim();
    const hosted: ConnectedSession = {
      socket,
      info,
      registrationGroup: legacyGroup,
      ...(name ? { registrationName: name } : {}),
      ...(item.returnAddress === undefined ? {} : { registrationReturnAddress: item.returnAddress }),
      hostedBy: hostId,
      ...(confined ? { reach: childReachPolicy(legacyGroup) } : {}),
    };
    this.sessions.set(id, hosted);
    let hosts = this.hostedSessions.get(hostId);
    if (hosts === undefined) {
      hosts = new Set();
      this.hostedSessions.set(hostId, hosts);
    }
    hosts.add(id);
    this.broadcastToMemberships({ type: "session_joined", session: info }, sessionGroups(info), id);
    return hosted;
  }

  /** #4642: a send as a session this connection does not host is refused with `NotHostedSessionError`. */
  private refuseHostedSender(socket: net.Socket, clientMessage: SendClientMessage, hostedSender: string): void {
    const message = clientMessage.message;
    const error = new NotHostedSessionError({ sessionId: hostedSender });
    writeMessageIfOpen(socket, {
      type: "delivery_failed",
      messageId: isMessage(message) ? message.id : "unknown",
      ...(typeof clientMessage.attemptId === "string" ? { attemptId: clientMessage.attemptId } : {}),
      reason: error.message,
      reasonCode: error.code,
      error: serializeIntercomHostedSessionError(error),
    });
  }

  /**
   * Register the session under the id it was granted, and complete its registration (see `register`). `unanswered`: its
   * claim of the id it asked for went unanswered (#5607). Its binding write, in the place of the fresh id's, may still
   * keep that id; the session is registered here once that write has decided which id it holds, and never shown under
   * the other.
   */
  private completeSessionRegistration(
    socket: net.Socket,
    clientMessage: SessionRegistrationRequest,
    grantedId: string,
    supervisorId: string | undefined,
    setId: (id: string | null) => void,
    unanswered?: UnansweredSessionIdClaim,
    grant?: SessionIdGrant,
    awaits?: string,
    recovery?: string,
    presenceBoundMs?: number,
  ): void {
        if (this.shuttingDown) {
          this.refuseRetiring(socket);
          return;
        }
        let id = grantedId;
        const initialGroups = normalizeGroups(clientMessage.session.groups, clientMessage.session.group);
        const legacyGroup = normalizeGroup(clientMessage.session.group ?? initialGroups.values().next().value);
        const info: SessionInfo = {
          ...clientMessage.session,
          id,
        };
		setSessionGroups(info, initialGroups, legacyGroup);
        const rejoined: ConnectedSession = {
          socket,
          info,
          registrationGroup: clientMessage.reachPolicy?.home ?? (typeof clientMessage.registrationGroup === "string"
            ? normalizeGroup(clientMessage.registrationGroup) : legacyGroup),
			...(typeof info.name === "string" && info.name.trim().length > 0
				? { registrationName: info.name.trim() }
				: {}),
			...(typeof clientMessage.returnAddress === "string"
				? { registrationReturnAddress: clientMessage.returnAddress }
				: {}),
          ...(supervisorId ? { supervisorId } : {}),
          ...(supervisorId && this.sessions.get(supervisorId)?.registrationReturnAddress !== undefined
            ? { supervisorReturnAddress: this.sessions.get(supervisorId)?.registrationReturnAddress }
            : {}),
          ...(typeof clientMessage.supervisorOwnerToken === "string"
            ? { supervisorOwnerToken: clientMessage.supervisorOwnerToken }
            : {}),
          ...(clientMessage.acknowledgesReceipt === true ? { acknowledgesReceipt: true as const } : {}),
          ...(clientMessage.reachPolicy === undefined ? {} : { reach: clientMessage.reachPolicy }),
        };
        const register = (): void => {
          setId(id);
          this.sessions.set(id, rejoined);
        };
        // #5607: until its binding write decides its id, the session is still claiming it, as it was before.
        let settled = unanswered === undefined || this.multiNode === undefined;
        if (settled) register();
        else {
          this.claimingSessionIds.add(socket);
          this.settlingRegistrations.add(socket);
        }

        if (this.shutdownTimer) {
          clearTimeout(this.shutdownTimer);
          this.shutdownTimer = null;
        }

        const consumedCapability =
          supervisorId && isSupervisorRegistration(clientMessage.supervisor) ? clientMessage.supervisor.capability : undefined;
        const completeRegistration = (held: readonly HeldWrite[] = []): void => {
          const receiptFrames =
            rejoined?.acknowledgesReceipt === true ? this.receipts.framesFor(deliveryTargetIdentity(rejoined)) : [];
          // #4751: a session back under its id takes up the asks it sent or was sent before it went away.
          // When multi-node routing is enabled, restored routes start fenced until shared withdrawal resolves.
          const restored = this.pendingQuestions.restoreDormant(
            id,
            rejoined?.registrationReturnAddress,
            (sessionId, returnAddress) => this.isConnectedAs(sessionId, returnAddress),
            { fence: this.multiNode !== undefined },
          );
          const returnAddress = rejoined?.registrationReturnAddress;
          const heldForAsker = this.pendingQuestions.heldForAsker(returnAddress);
          const registered = info.name?.trim();
          const child = registered !== undefined && supervisorId !== undefined ? this.sessions.get(id) : undefined;
          const heldForReleasedChild =
            registered !== undefined && supervisorId !== undefined && child !== undefined
              ? this.pendingQuestions.takeHeldForReleasedChild(registered, supervisorId)
              : [];
          const registeredSession = this.sessions.get(id);
          const keptFailures =
            registeredSession !== undefined
              ? this.endedQueue.takeFailures(rejoined?.registrationReturnAddress, id)
              : [];
          const departedSends =
            registered !== undefined && supervisorId !== undefined
              ? this.departedChildren.registered(registered, sessionGroups(info), supervisorId, info.id)
              : [];
          const restoredSends = this.restoringRecipients.consume(
            consumedCapability,
            registered
              ? { childName: registered, groups: sessionGroups(info), ...(supervisorId ? { authorizedBy: supervisorId } : {}) }
              : undefined,
          );
          const startupDeliveries =
            this.multiNode !== undefined ||
            (this.endedQueue.restorePhase !== "idle" && this.endedQueue.restorePhase !== "ready") ||
            held.length > 0 ||
            receiptFrames.length > 0 ||
            heldForAsker.length > 0 ||
            heldForReleasedChild.length > 0 ||
            keptFailures.length > 0 ||
            departedSends.length > 0 ||
            restoredSends.length > 0;
          // #3761: echoing the capability tells the client this broker understands `received`; an old broker never does.
          writeMessageIfOpen(socket, {
            type: "registered",
            sessionId: id,
            ...(supervisorId ? { supervisorSessionId: supervisorId } : {}),
            ...(clientMessage.acknowledgesReceipt === true ? { acknowledgesReceipt: true as const } : {}),
            // Advertised so a 0.9.x session sends its workflow frames with a `requestId`, which this broker can answer
            // in place; it no longer advertises `claimsWorkflowInvocations`, so 0.9.x never sends a claim.
            acknowledgesPendingStageRoutes: true as const,
            withdrawsPendingStageRoutes: true as const,
            refusesPendingStageRoutesInPlace: true as const,
            brokerStatus: true as const,
            extendsSaves: true as const,
            acceptsLeaving: true as const,
            marksEndedChildren: true as const,
            wakesEndedChildren: true as const,
            // #5999: a client that kept messages queued for subagents that ended learns when a new broker lost them: this
            // names what keeps them, the durable wake queue's store (the same across restarts) or this process's memory.
            instanceId: this.endedQueue.storeId ?? this.instanceId,
            ...(this.endedQueue.durable ? { dropsEndedQueued: true as const } : {}),
            stampsReleasedChildren: true as const,
            multiNodeRouting: this.multiNodeStatus,
            protocol: { ...BROKER_PROTOCOL },
            ...(clientMessage.reachPolicy === undefined ? {} : { enforcesReach: true as const }),
            startupBarrier: true as const,
            startupDeliveries,
            // #5607: the id it asked for is another registration's for now; it gets it back as an alias once that one
            // gives it up or goes stale, so it keeps asking for that id rather than this one.
            ...(awaits === undefined || awaits === id ? {} : { awaitsSessionId: awaits }),
          });
          if (isAgentRecipient(info)) this.broadcastToMemberships({ type: "session_joined", session: info }, sessionGroups(info), id);
          // #3761: messages written to this recipient's previous connection that it never confirmed saving go out again.
          // #5095: the asks whose reply goes out again here are answered unless it lapses unsaved.
          const replyingTo = new Set<string>();
          if (receiptFrames.length > 0) {
            const heldFrames = new Set(held.map((write) => write.message));
            for (const frame of receiptFrames) {
              if (!heldFrames.has(frame)) writeMessageIfOpen(socket, frame);
              if (frame.type === "message" && frame.message.replyTo !== undefined && frame.message.replyError === undefined)
                replyingTo.add(JSON.stringify([frame.from.id, frame.message.replyTo]));
            }
          }
          // Multi-node S5: frames written while registration waited for the presence lease follow `registered`.
          flushHeldWrites(socket, held);
          // #4997: their shared routes, if they had moved there too, are settled: this broker answers them now.
          this.multiNode?.settleRestoredRoutes(restored);
          // #4997: and any kept ask that has not reached the shared state yet (its earlier move failed) tries again.
          void this.multiNode?.publishAwayRoutes(this.pendingQuestions.movableDormant());
          // What was held for it while it was away (replies, failed asks) is delivered once: a recipient that confirms
          // saves releases each when saved, and its inbox shows a redelivered copy only once.
          for (const heldItem of heldForAsker) {
            // #5095: a failure of an ask whose reply went out again stays held: saving the reply releases it.
            if (heldItem.message.replyError !== undefined && replyingTo.has(JSON.stringify([heldItem.from.id, heldItem.message.replyTo])))
              continue;
            const written = writeMessageIfOpen(socket, { type: "message", from: heldItem.from, message: heldItem.message });
            // #5149: a socket that closed during registration keeps them held for its next connection.
            if (written && clientMessage.acknowledgesReceipt !== true)
              this.pendingQuestions.releaseHeld(heldItem.message.id, returnAddress);
          }
          // #3760: a restored subagent is back under the capability its owner reserved it with; the sends held
          // for it while it was being restored go out now, once each and in the order they arrived.
          if (registered !== undefined && supervisorId !== undefined) {
            this.pendingQuestions.forgetReleasedAsker(rejoined?.registrationReturnAddress);
            // #4751: a released subagent back under its owner takes up the routes of its pending asks, including one
            // whose reply is held for it, so their replies reach it as a live asker.
            for (const question of this.pendingQuestions.takeParkedAskers(registered, supervisorId))
              this.pendingQuestions.record(id, question.targetSessionId, question.messageId);
            for (const route of this.releasedAskerReplies.takeChild(registered, supervisorId))
              this.pendingQuestions.record(id, route.replierSessionId, route.questionId);
            // #5004: held again under its own return address until it saved it, so a subagent that dies first gets it again.
            if (child !== undefined)
              for (const heldItem of heldForReleasedChild)
                deliverHeldToAsker(
                  {
                    asker: child,
                    question: { senderSessionId: id, targetSessionId: heldItem.from.id, messageId: heldItem.message.replyTo ?? heldItem.message.id },
                    from: heldItem.from,
                    pending: this.pendingQuestions,
                    write: writeMessageIfOpen,
                    legacy: { type: "message", from: heldItem.from, message: heldItem.message },
                  },
                  heldItem.message,
                );
            for (const question of this.pendingQuestions.takeParked(registered, supervisorId)) {
              this.pendingQuestions.record(question.senderSessionId, id, question.messageId);
              const asker = this.sessions.get(question.senderSessionId);
              if (asker !== undefined) writeMessageIfOpen(asker.socket, {
                type: "peer_rebound", replyTo: question.messageId, previousSessionId: question.targetSessionId, sessionId: id,
              });
            }
          }
          // #5999 durable wake queue: a message it queued for a subagent that ended, which failed while it was away, is told
          // now, once.
          if (registeredSession !== undefined)
            for (const failure of keptFailures)
              this.tellKeptFailure(registeredSession, failure);
          // #4639: a subagent whose session dropped is back under its owner's authorization; its held sends follow.
          // #5999: what was queued for its wake goes first: it was sent before anything its restart held since.
          for (const send of departedSends.filter(isQueuedForWake)) this.dispatchQueuedForWake(send, registered, id);
          // A message answered `queued` for a released child goes to the child that registered, under the owner's
          // authorization, only when it was sent to a name or id this child registered with.
          const queuedRestored = registered === undefined ? [] : restoredSends.filter(isQueuedForWake);
          for (const send of queuedRestored) {
            if (addressesRegisteredChild(send.clientMessage.to, { name: registered as string, id, ...(returnAddress === undefined ? {} : { returnAddress }) }))
              this.dispatchQueuedForWake(send, registered, id);
            else
              this.failQueuedForWake([
                {
                  held: send,
                  childName: registered as string,
                  reason: notAddressedReason(registered as string, send.clientMessage.to.trim()),
                },
              ]);
          }
          this.dispatchHeldSends(restoredSends.filter((send) => !queuedRestored.includes(send)));
          this.dispatchHeldSends(departedSends.filter((send) => !isQueuedForWake(send)));
        };
        // #5101: set while its routes are being restored, as its registration completes.
        let restoring: object | undefined;
        // #5607: register the session as its binding write decided: under its unanswered claim's id when that write kept
        // it and no session here holds it, otherwise under the fresh id. Once only; true when it kept the claimed id.
        const settle = (keep: boolean): boolean => {
          if (settled) return false;
          settled = true;
          this.claimingSessionIds.delete(socket);
          this.settlingRegistrations.delete(socket);
          if (this.shuttingDown) return false;
          const kept = keep && unanswered !== undefined && !this.sessions.has(unanswered.sessionId);
          if (kept) {
            id = unanswered.sessionId;
            info.id = id;
          }
          register();
          // #5101: its routes are restored only as its registration completes (see below).
          restoring = this.pendingQuestions.beginRestoring(id);
          // Its connection closed while the write was deciding: it leaves as if it closed now.
          if (socket.destroyed || socket.writableEnded) {
            setId(null);
            this.disconnectSession(id);
            this.scheduleShutdownCheck();
          }
          return kept;
        };
        // Multi-node S5: brokers on other hosts find this session through its presence lease, so registration
        // completes once the lease is written (or bounded attempts found it still held elsewhere). The session is
        // routable meanwhile, so its frames are held until `registered` is written.
        const presence = this.multiNode?.sessionRegistered(
          rejoined,
          consumedCapability === undefined && !info.name?.trim()
            ? undefined
            : {
                ...(consumedCapability === undefined ? {} : { capability: consumedCapability }),
                ...(info.name?.trim() ? { childName: info.name.trim() } : {}),
                groups: sessionGroups(info),
                ...(supervisorId ? { authorizedBy: supervisorId } : {}),
              },
          settled || unanswered === undefined ? undefined : { ...unanswered, settle, unsettled: () => !settled },
          grant,
          awaits,
          recovery,
          presenceBoundMs,
        );
        // #5999 durable wake queue: `registered` names what keeps queued messages, decided once, when the first session
        // registers (bounded by ENDED_QUEUE_OPEN_WAIT_MS once the store can open, and by ENDED_QUEUE_TOTAL_WAIT_MS in all).
        const keeper = this.endedQueue.decided
          ? undefined
          : this.endedQueue.decide((snapshot) => this.restoreEndedQueue(snapshot));
        if (presence === undefined && keeper === undefined) completeRegistration();
        else {
          holdWrites(socket);
          // #5101: routable now, but its routes are restored only as its registration completes; a reply that only a
          // restored route would authorize waits for that rather than being refused.
          if (settled) restoring = this.pendingQuestions.beginRestoring(id);
          void Promise.all([presence, keeper]).then(() => {
            // #5607: a binding write that has not decided by now leaves the session under the fresh id.
            settle(false);
            const held = releaseHeldWrites(socket);
            try {
              if (!this.shuttingDown && this.sessions.get(id) === rejoined) completeRegistration(held);
              else discardHeldWrites(held);
            } finally {
              if (restoring !== undefined) this.pendingQuestions.finishRestoring(id, restoring);
            }
          });
        }
  }

  private handleMessage(
    socket: net.Socket,
    msg: JsonWireValue,
    currentId: string | null,
    setId: (id: string | null) => void,
  ): void {
    if (typeof msg !== "object" || msg === null || Array.isArray(msg) || typeof msg.type !== "string") {
      throw new Error("Invalid client message");
    }

    // A JSON object whose `type` is a string: checked just above.
    const clientMessage = msg as { [key: string]: JsonWireValue } & { type: string };

    if (clientMessage.type === "health") {
      if (typeof clientMessage.requestId !== "string" || clientMessage.requestId.length > 128) {
        throw new Error("Invalid health request");
      }
      writeMessageIfOpen(socket, { type: "health", requestId: clientMessage.requestId, instanceId: this.instanceId });
      return;
    }

    // Control requests need no registration: `atomic intercom restart` and `atomic storage status` send them.
    if (clientMessage.type === "broker_status" || clientMessage.type === "shutdown") {
      if (typeof clientMessage.requestId !== "string") throw new Error(`Invalid ${clientMessage.type} message`);
      const requestId = clientMessage.requestId;
      if (clientMessage.type === "broker_status") {
        void this.statusReport().then((report) => writeMessageIfOpen(socket, { type: "broker_status", requestId, report }));
        return;
      }
      console.error("Intercom broker shutting down on request, so its sessions reconnect to a new broker");
      writeMessageWithOutcome(socket, { type: "shutdown_ack", requestId }, () => this.shutdown());
      return;
    }

    // Every message but a registration comes from a registered session: the cases below read `currentId!`.
    if (currentId === null && clientMessage.type !== "register" && clientMessage.type !== "register_verified") {
      throw new Error(`Received ${clientMessage.type} before register`);
    }

    switch (clientMessage.type) {
      case "register":
      case "register_verified": {
        if (this.shuttingDown) {
          // A client that connected while this broker was closing (a multi-node broker takes up to two seconds to give
          // its leases up) learns it lost the race and spawns the replacement, instead of finding its socket reset.
          this.refuseRetiring(socket);
          return;
        }
        if (clientMessage.type === "register_verified") {
          const expected = clientMessage.expectedRouting;
          if (typeof expected !== "object" || expected === null || Array.isArray(expected) || typeof expected.acrossMachines !== "boolean") {
            throw new Error("Invalid expected routing");
          }
          if (expected.acrossMachines !== (this.multiNodeStatus !== "off")) {
            writeMessageIfOpen(socket, ROUTING_CHANGED_REFUSAL);
            socket.end();
            return;
          }
        }
        if (!isSessionRegistration(clientMessage.session)) {
          throw new Error("Invalid register message");
        }
		if (clientMessage.registrationGroup !== undefined &&
			(typeof clientMessage.registrationGroup !== "string" || clientMessage.registrationGroup.trim().length === 0)) {
			throw new Error("Invalid registration group");
		}
		if (clientMessage.returnAddress !== undefined &&
			(typeof clientMessage.returnAddress !== "string" || clientMessage.returnAddress.length === 0)) {
			throw new Error("Invalid return address");
		}
		if (clientMessage.supervisorOwnerToken !== undefined
			&& (typeof clientMessage.supervisorOwnerToken !== "string" || !clientMessage.supervisorOwnerToken)) {
			throw new Error("Invalid supervisor owner token");
		}
		if (clientMessage.preferredSessionId !== undefined && typeof clientMessage.preferredSessionId !== "string") {
			throw new Error("Invalid preferred session id");
		}
		if (clientMessage.acknowledgesReceipt !== undefined && clientMessage.acknowledgesReceipt !== true) {
			throw new Error("Invalid receipt acknowledgement capability");
		}
		if (clientMessage.protocol !== undefined && !isBrokerProtocolRange(clientMessage.protocol)) {
			throw new Error("Invalid protocol range");
		}
		if (
			clientMessage.connectTimeoutMs !== undefined &&
			(typeof clientMessage.connectTimeoutMs !== "number" ||
				!Number.isFinite(clientMessage.connectTimeoutMs) ||
				clientMessage.connectTimeoutMs <= 0)
		) {
			throw new Error("Invalid connect timeout");
		}
		const registrationReach = readRegistrationReach(
			clientMessage.reach,
			clientMessage.session,
			typeof clientMessage.registrationGroup === "string" ? clientMessage.registrationGroup : undefined,
		);
		if (registrationReach.refusal !== undefined) {
			writeMessageIfOpen(socket, {
				type: "registration_failed",
				reason: registrationReach.refusal,
				code: "reach_policy_refused",
			});
			this.endRefusedConnection(socket, currentId, setId);
			return;
		}

        if (currentId || this.claimingSessionIds.has(socket)) {
          throw new Error("Received duplicate register message");
        }
        // #4538: a client that names no range is a 0.9.71-or-older client, which drops its connection over a frame
        // type it does not know; such frames are never written to it.
        recordClientProtocol(
          socket,
          protocolRangeOf(isBrokerProtocolRange(clientMessage.protocol) ? clientMessage.protocol : undefined),
        );
        // #5607: an id hand-over is written only to a client that said it takes ids back.
        recordClientTakesIdHandoff(socket, clientMessage.takesIdHandoff === true);

        let supervisorId: string | undefined;
        if (clientMessage.supervisor !== undefined) {
          const childName = clientMessage.session.name?.trim();
          const claimedSupervisorId = isSupervisorRegistration(clientMessage.supervisor) && childName
            ? this.supervisorChannel.claim(clientMessage.supervisor.capability, childName)
            : undefined;
          if (!claimedSupervisorId || !this.sessions.has(claimedSupervisorId)) {
            writeMessageIfOpen(socket, {
              type: "registration_failed",
              reason: SUPERVISOR_AUTHORIZATION_REFUSED_REASON,
              code: SUPERVISOR_AUTHORIZATION_REFUSED_CODE,
            });
            this.endRefusedConnection(socket, currentId, setId);
            return;
          }
          supervisorId = claimedSupervisorId;
        }

        this.openDeliveredMessages();
        const clientTimeoutMs =
          typeof clientMessage.connectTimeoutMs === "number" ? clientMessage.connectTimeoutMs : BROKER_CONNECT_TIMEOUT_MS;
        const readMono = performance.now();
        const clientRemainingMs = (): number =>
          Math.max(0, clientTimeoutMs - Math.max(0, performance.now() - readMono));
        // #3760: a restored or reconnected session keeps the id peers know when it is free; never a live one.
        const preferred = this.sessionIdReclaim.grant(
          clientMessage.preferredSessionId,
          clientMessage.returnAddress,
          (sessionId) => this.sessions.has(sessionId),
        );
        const multiNode = this.multiNode;
        const returnAddress = clientMessage.returnAddress;
        const registration: SessionRegistrationRequest = {
          ...clientMessage,
          session: clientMessage.session,
          ...(registrationReach.reach === undefined ? {} : { reachPolicy: registrationReach.reach }),
        };
        if (preferred !== undefined && multiNode !== undefined && typeof returnAddress === "string") {
          // In multi-node mode the id carries authority on every broker (shared ask routes and known sessions name
          // sessions by id), so it is granted only to the return address it is bound to in shared storage.
          this.claimingSessionIds.add(socket);
          // #5607: an id held here for this session is taken back by the registration of its own delivery identity only.
          const initialGroups = normalizeGroups(clientMessage.session.groups, clientMessage.session.group);
          const home =
            registration.reachPolicy?.home ??
            (typeof clientMessage.registrationGroup === "string"
              ? normalizeGroup(clientMessage.registrationGroup)
              : normalizeGroup(clientMessage.session.group ?? initialGroups.values().next().value));
          // #5607: a client that takes ids back is told which id it awaits; a hand-over it presents takes one.
          const takesIdHandoff = clientMessage.takesIdHandoff === true;
          const idHandoff = typeof clientMessage.idHandoff === "string" ? clientMessage.idHandoff : undefined;
          const claimProgress: SessionIdClaimProgress = { extendedMs: 0 };
          void multiNode
            .claimSessionId(
              preferred,
              returnAddress,
              JSON.stringify(["return", returnAddress, normalizeGroup(home)]),
              idHandoff,
              claimProgress,
            )
            .then((claimed) => {
              this.claimingSessionIds.delete(socket);
              // #5607: the id granted is the one asked for, or one held here for this session since it awaited it. An id
              // this registration took but does not use is given back at once.
              const grantedId = claimed.status === "granted" ? claimed.grant.sessionId : undefined;
              const granted =
                claimed.status === "granted" && grantedId !== undefined && !this.sessions.has(grantedId)
                  ? claimed.grant
                  : undefined;
              const giveBack = () => {
                if (claimed.status === "granted")
                  void multiNode.releaseOwner({ intercomSessionId: claimed.grant.sessionId, token: claimed.grant.token });
                else if (claimed.status === "unanswered")
                  void multiNode.releaseOwner(
                    { intercomSessionId: claimed.unanswered.sessionId, token: claimed.unanswered.token },
                    claimed.unanswered.claim,
                  );
              };
              if (socket.destroyed || socket.writableEnded) {
                giveBack();
                return;
              }
              if (this.shuttingDown) {
                giveBack();
                this.refuseRetiring(socket);
                return;
              }
              if (claimed.status === "granted" && granted === undefined) giveBack();
              // #5607: a hand-over whose hold lapsed that could not take the id this time (or whose claim went unanswered
              // and is not kept) leaves the session awaiting it too.
              const awaited =
                takesIdHandoff &&
                (claimed.status === "held" || (claimed.status === "unanswered" && claimed.unanswered.recovery !== undefined));
              const unanswered = claimed.status === "unanswered" ? claimed.unanswered : undefined;
              const presenceBoundMs = registrationBoundAfterClaim(claimProgress, clientRemainingMs());
              this.completeSessionRegistration(
                socket,
                registration,
                granted !== undefined ? granted.sessionId : randomUUID(),
                supervisorId,
                setId,
                unanswered,
                granted,
                // #5607: held by another registration of this session (or for this one, by a hand-over that did not take
                // it this time): a client that takes ids back awaits it, and keeps asking for it rather than saving the
                // fresh one.
                awaited ? preferred : undefined,
                !awaited ? undefined : claimed.status === "held" ? claimed.recovery : claimed.unanswered.recovery,
                // The claim and the presence wait together stay within the client's registration wait.
                presenceBoundMs,
              );
            })
            .catch((error: unknown) => {
              this.claimingSessionIds.delete(socket);
              socket.destroy(error instanceof Error ? error : new Error(String(error)));
            });
          break;
        }
        this.completeSessionRegistration(
          socket,
          registration,
          preferred ?? randomUUID(),
          supervisorId,
          setId,
          undefined,
          undefined,
          undefined,
          undefined,
          registrationBoundAfterClaim({ extendedMs: 0 }, clientRemainingMs()),
        );
        break;
      }

      case "leaving": {
        // Its session is quitting: it confirms nothing more, though its connection stays for its shutdown work.
        const leaving = this.sessions.get(currentId!);
        if (leaving !== undefined) {
          leaving.leaving = true;
          this.endReceiptWaitsOn(leaving, RECIPIENT_LEAVING_RECEIPT_REASON);
        }
        break;
      }

      case "unregister": {
        // A recipient that leaves confirms nothing more on this connection.
        const leaving = this.sessions.get(currentId!);
        if (leaving !== undefined) this.endReceiptWaitsOn(leaving, RECIPIENT_LEFT_RECEIPT_REASON);
        // #4751: a session that can be resumed is only away; one that cannot has ended.
        this.disconnectSession(currentId!, clientMessage.resumable !== true);
        setId(null);
        this.scheduleShutdownCheck();
        break;
      }

      case "list": {
        if (typeof clientMessage.requestId !== "string") {
          throw new Error("Invalid list message");
        }
        if (clientMessage.group !== undefined && typeof clientMessage.group !== "string") {
          throw new Error("Invalid list group");
        }

        const requester = currentId ? this.sessions.get(currentId) : undefined;
		if (requester === undefined) throw new Error("Session not found");
		const requestId = clientMessage.requestId;
		const selectedGroup = clientMessage.group;
		const multiNode = this.multiNode;
		replyToList({
			requestId,
			requesterInfo: requester.info,
			...(requester.reach === undefined ? {} : { requesterReach: requester.reach }),
			selectedGroup,
			localSessions: () => this.sessions,
			remoteSessions: multiNode === undefined ? undefined : () => multiNode.remoteSessions(),
			canInspectSelectedGroup: (group) => this.canInspectSelectedGroup(requester, group),
			write: (reply) => {
				// #5146: presence gathered for this session goes first, so a list never precedes a staler update.
				this.presenceFanout.flush(socket);
				writeMessageIfOpen(socket, reply);
			},
		});
        break;
      }

      case "barrier": {
        if (typeof clientMessage.requestId !== "string" || clientMessage.requestId.length > 128) {
          throw new Error("Invalid barrier message");
        }
        const requester = currentId ? this.sessions.get(currentId) : undefined;
        if (requester === undefined) throw new Error("Session not found");
        const requestId = clientMessage.requestId;
        const reply = (): void => {
          this.presenceFanout.flush(socket);
          writeMessageIfOpen(socket, { type: "barrier_ack", requestId });
        };
        // Held startup sends wait on the open delivery-authority batch before writing to the child's socket, so wait
        // for any open batch first so `barrier_ack` never overtakes a startup delivery on the wire.
        const pendingDelivery = this.deliveredMessages.settled();
        if (pendingDelivery === undefined) reply();
        else void pendingDelivery.then(reply);
        break;
      }

	  case "list_groups": {
		if (typeof clientMessage.requestId !== "string") throw new Error("Invalid list_groups message");
		const requester = currentId ? this.sessions.get(currentId) : undefined;
		if (requester === undefined) throw new Error("Session not found");
		writeMessageIfOpen(socket, {
			type: "groups",
			requestId: clientMessage.requestId,
			groups: knownGroupSummaries(this.sessions, requester.info, requester.reach),
		});
        break;
      }

      case "authorize_supervisor": {
        const supervisor = this.sessions.get(currentId!);
        if (!supervisor?.supervisorOwnerToken || typeof clientMessage.requestId !== "string"
          || typeof clientMessage.childName !== "string" || !clientMessage.childName.trim()
          || (clientMessage.capability !== undefined && typeof clientMessage.capability !== "string")) {
          throw new Error("Invalid authorize_supervisor message");
        }
        const childName = clientMessage.childName.trim();
        const capability = this.supervisorChannel.authorize(
          supervisor.info.id,
          supervisor.supervisorOwnerToken,
          childName,
          typeof clientMessage.capability === "string" ? clientMessage.capability : undefined,
        );
        writeMessageIfOpen(socket, {
          type: "supervisor_authorized",
          requestId: clientMessage.requestId,
          capability,
          supervisorSessionId: supervisor.info.id,
          childName,
        });
        break;
      }

      case "reserve_restoring_recipient": {
        const owner = this.sessions.get(currentId!);
        if (
          owner === undefined || typeof clientMessage.requestId !== "string" ||
          typeof clientMessage.capability !== "string" || !clientMessage.capability ||
          (clientMessage.group !== undefined && typeof clientMessage.group !== "string") ||
          (clientMessage.dormant !== undefined && typeof clientMessage.dormant !== "boolean") ||
          (clientMessage.aliases !== undefined && !isRestoringRecipientAliasList(clientMessage.aliases)) ||
          (clientMessage.holdMs !== undefined &&
            (typeof clientMessage.holdMs !== "number" || !Number.isInteger(clientMessage.holdMs) || clientMessage.holdMs <= 0))
        ) {
          throw new Error("Invalid reserve_restoring_recipient message");
        }
        // Only the supervisor the capability was issued to may hold sends for that child (#3760).
        const childName = isReleasedReservationKey(clientMessage.capability)
          ? undefined
          : this.supervisorChannel.supervisedChildName(clientMessage.capability, currentId!);
        const aliases = (clientMessage.aliases ?? []) as string[];
        if (childName === undefined || !aliases.every(isRestoringRecipientAlias)) {
          writeMessageIfOpen(socket, {
            type: "restoring_recipient_ack",
            requestId: clientMessage.requestId,
            error: childName === undefined
              ? "Only the supervisor authorized for this subagent can reserve its Intercom targets"
              : "A restoring subagent can be reserved only under its name and session ids",
          });
          break;
        }
        const published = this.reserveRestoringRecipient(
          clientMessage.capability,
          currentId!,
          childName,
          normalizeGroup(typeof clientMessage.group === "string" ? clientMessage.group : owner.registrationGroup),
          aliases,
          {
            dormant: clientMessage.dormant === true,
            ...(typeof clientMessage.holdMs === "number" ? { holdMs: clientMessage.holdMs } : {}),
          },
        );
        // #5999: a subagent resumed for a message keeps what was queued for it until it registers.
        this.dispatchHeldSends(this.departedChildren.supersede(currentId!, childName, true));
        // #5352: acknowledged once senders on other brokers can find the reservation (bounded by the router).
        const requestId = clientMessage.requestId;
        // `published: false`: reserved here, and written for other brokers once the shared database takes it.
        void published.then((visible) =>
          writeMessageIfOpen(socket, { type: "restoring_recipient_ack", requestId, ...(visible ? {} : { published: false }) }),
        );
        break;
      }

      case "host_sessions": {
        const host = this.sessions.get(currentId!);
        if (
          host === undefined ||
          host.hostedBy !== undefined ||
          typeof clientMessage.requestId !== "string" ||
          !clientHostsSessions(socket)
        ) {
          throw new Error("Invalid host_sessions message");
        }
        const requestId = clientMessage.requestId;
        const validation = validateHostSessionsFrame(clientMessage.sessions);
        if (!validation.ok) {
          writeMessageIfOpen(socket, { type: "hosted_sessions_ack", requestId, refusal: validation.refusal });
          break;
        }
        const hostReach = host.reach;
        const outsideReach =
          hostReach === undefined ? undefined : validation.sessions.find((item) => !hostedWithinReach(hostReach, item));
        if (outsideReach !== undefined) {
          writeMessageIfOpen(socket, {
            type: "hosted_sessions_ack",
            requestId,
            refusal: { code: "invalid_hosted_session", key: outsideReach.key },
          });
          break;
        }
        const assignments: Array<HostedSessionAssignment & { liveRouteRefusal?: string }> = [];
        const presences: Promise<void>[] = [];
        // #4639: a host back after its connection closed takes over the departures it kept; hosting a name again ends its.
        this.adoptOrphans(currentId!, host);
        for (const item of validation.sessions) {
          const hosted = this.hostSession(currentId!, socket, item, hostReach !== undefined);
          if (hosted.registrationName !== undefined)
            this.dispatchHeldSends(this.departedChildren.supersede(currentId!, hosted.registrationName));
          const presence = this.multiNode?.sessionRegistered(hosted);
          if (presence !== undefined) presences.push(presence);
          // A 0.9.x host's released workflow stage asks for a live route too: it is hosted, and the route refused.
          assignments.push({
            key: item.key,
            sessionId: hosted.info.id,
            ...(item.liveRoute === true ? { liveRouteRefusal: LEGACY_LIVE_ROUTE_REFUSAL } : {}),
          });
        }
        // Multi-node: the answer waits until other brokers can resolve the hosted sessions, as `registered` does.
        const answer = (): void => {
          writeMessageIfOpen(socket, { type: "hosted_sessions_ack", requestId, sessions: assignments });
        };
        if (presences.length === 0) answer();
        else void Promise.all(presences).then(answer);
        break;
      }

      case "unhost_sessions": {
        if (typeof clientMessage.requestId !== "string" || !this.sessions.has(currentId!)) {
          throw new Error("Invalid unhost_sessions message");
        }
        const validation = validateUnhostSessionsFrame(clientMessage.sessionIds);
        const hosted = this.hostedSessions.get(currentId!);
        const refusal: HostedSessionRefusal | undefined = validation.ok
          ? validation.sessionIds
              .filter((sessionId) => hosted?.has(sessionId) !== true)
              .map((sessionId) => ({ code: "not_hosted_by_connection" as const, sessionId }))[0]
          : validation.refusal;
        if (!validation.ok || refusal !== undefined) {
          writeMessageIfOpen(socket, { type: "hosted_sessions_ack", requestId: clientMessage.requestId, refusal });
          break;
        }
        for (const sessionId of validation.sessionIds) this.disconnectSession(sessionId);
        writeMessageIfOpen(socket, { type: "hosted_sessions_ack", requestId: clientMessage.requestId });
        break;
      }

      case "reserve_released_children": {
        const owner = this.sessions.get(currentId!);
        if (owner === undefined || typeof clientMessage.requestId !== "string") {
          throw new Error("Invalid reserve_released_children message");
        }
        // #4639: a host session back after its connection closed takes over the released children it kept.
        this.adoptOrphans(currentId!, owner);
        const validation = validateReleasedChildFrame(clientMessage.children);
        const refusal = validation.ok ? this.releasedChildrenRefusal(owner, validation.children) : validation.refusal;
        if (!validation.ok || refusal !== undefined) {
          writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId, refusal });
          break;
        }
        const published: Promise<boolean>[] = [];
        // Stamp installation, not the later completion of route publication.
        const order = clientMessage.releaseStamp === true ? ++this.releaseOrder : undefined;
        for (const child of validation.children) {
          published.push(this.reserveReleasedChild(currentId!, owner.registrationGroup, child, order));
          this.releasedAskerReplies.attach(child.childName, currentId!);
          // #4751: a failed ask kept for the child wakes it again, so it is delivered. A reply kept for it wakes it only
          // as far down the chain as its replier was, when that is still known (not after a broker restart); otherwise it
          // waits for the child's next wake.
          if (child.wake && this.pendingQuestions.hasHeldForReleasedChild(child.childName, currentId!))
            this.wakeReleasedChildForReply(currentId!, child.childName);
          else if (child.wake && this.pendingQuestions.hasHeldForReleasedAsker(child.childName, currentId!))
            this.wakeReleasedChildForReply(currentId!, child.childName, "unknown");
          this.adoptRestoredReleased(currentId!, child.childName);
          this.dispatchHeldSends(this.departedChildren.supersede(currentId!, child.childName));
        }
        // #5352: acknowledged once senders on other brokers can find the reservations (bounded by the router).
        const requestId = clientMessage.requestId;
        void Promise.all(published).then((visible) =>
          writeMessageIfOpen(socket, {
            type: "released_children_ack",
            requestId,
            ...(visible.every(Boolean) ? {} : { published: false }),
            ...(order === undefined ? {} : { releaseStamp: { broker: this.instanceId, order } }),
          }),
        );
        break;
      }

      case "drop_ended_queued": {
        const { messageIds } = clientMessage;
        if (!Array.isArray(messageIds) || messageIds.length > 1_024 || !messageIds.every((id) => typeof id === "string")) {
          throw new Error("Invalid drop_ended_queued message");
        }
        // Durable wake queue: this session was told these were lost; only its own are dropped, and nobody is told again.
        const session = currentId === null ? undefined : this.sessions.get(currentId);
        if (session !== undefined)
          this.endedQueue.settled(
            this.departedChildren.dropQueued(messageIds as string[], (held) =>
              held.senderReturnAddress === undefined
                ? held.senderId === session.info.id
                : held.senderReturnAddress === session.registrationReturnAddress,
            ),
          );
        break;
      }

      case "answer_ended_child_wake": {
        const { childName, wakeId, accepted, reason } = clientMessage;
        if (
          typeof childName !== "string" ||
          typeof wakeId !== "string" ||
          typeof accepted !== "boolean" ||
          (reason !== undefined && typeof reason !== "string")
        ) {
          throw new Error("Invalid answer_ended_child_wake message");
        }
        // #5999: only the owner the wake was asked of answers it; any other answer names no wake of its own.
        this.departedChildren.answerWake(currentId!, childName, wakeId, accepted, reason?.slice(0, 1_000));
        break;
      }

      case "verify_released_child": {
        const { requestId, childName, order } = clientMessage;
        if (typeof requestId !== "string" || typeof childName !== "string" || typeof order !== "number") {
          throw new Error("Invalid verify_released_child message");
        }
        // Unlike a reservation or wake, a check cannot adopt an orphan or change anyone's hold deadline.
        const current = clientMessage.broker === this.instanceId && currentId !== null &&
          this.sessions.get(currentId)?.socket === socket && this.restoringRecipients.isCurrentRelease(childName, currentId, order);
        writeMessageIfOpen(socket, { type: "released_children_ack", requestId, current });
        break;
      }

      case "mark_ended_children": {
        const owner = this.sessions.get(currentId!);
        if (owner === undefined || typeof clientMessage.requestId !== "string") {
          throw new Error("Invalid mark_ended_children message");
        }
        this.adoptOrphans(currentId!, owner);
        const validation = validateEndedChildrenFrame(clientMessage.children, owner.registrationGroup);
        const refusal = validation.ok
          ? this.releasedChildrenRefusal(owner, validation.children.map((child) => ({ ...child, wake: false })))
          : validation.refusal;
        if (!validation.ok || refusal !== undefined) {
          writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId, refusal });
          break;
        }
        const marked = this.departedChildren.mark(currentId!, validation.children, (held) =>
          this.endedQueueDeadlines.get(held.clientMessage as SendClientMessage),
        );
        this.refuseHeldSends(marked.refused);
        for (const { held, reason } of marked.conflicts) this.failHeldSend(held, reason, "message_id_conflict");
        // #5999: sends that waited for this verdict and asked to wake their subagent are queued for it now.
        for (const { held, target, kept } of marked.queued) this.answerQueuedForWake(held, target, kept);
        for (const { held, target, kept } of marked.committing) {
          this.answerCommittingWake(held, target, kept, this.deadlineOf(held.clientMessage as SendClientMessage));
        }
        for (const held of marked.uncounted) this.decideOnceCounted(held);
        for (const wake of marked.wakes) this.wakeEndedChildOwner(wake);
        this.dispatchHeldSends(marked.evicted);
        writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId });
        break;
      }

      case "drop_released_children": {
        const owner = this.sessions.get(currentId!);
        if (
          owner === undefined ||
          typeof clientMessage.requestId !== "string" ||
          !Array.isArray(clientMessage.childNames) ||
          clientMessage.childNames.length > RELEASED_CHILD_FRAME_MAX ||
          !clientMessage.childNames.every((name) => typeof name === "string") ||
          (clientMessage.gone !== undefined && typeof clientMessage.gone !== "string") ||
          (clientMessage.refusal !== undefined && typeof clientMessage.refusal !== "string")
        ) {
          throw new Error("Invalid drop_released_children message");
        }
        this.adoptOrphans(currentId!, owner);
        const childNames = clientMessage.childNames as string[];
        const refusal = childNames
          .map((childName) => this.releasedChildOwnerRefusal(owner, childName))
          .find((candidate) => candidate !== undefined);
        if (refusal !== undefined) {
          writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId, refusal });
          break;
        }
        for (const childName of childNames) {
          this.releaseReservation(releasedReservationKey(childName), currentId!, clientMessage.gone, clientMessage.refusal);
          this.failParkedQuestions(this.pendingQuestions.takeParked(childName, currentId!), undefined, childName);
          this.failParkedKept(currentId!, childName);
          this.releasedAskerReplies.dropChild(childName, currentId!);
        }
        writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId });
        break;
      }

      case "acknowledge_released_child_wake": {
        const owner = this.sessions.get(currentId!);
        if (owner === undefined || typeof clientMessage.requestId !== "string" || typeof clientMessage.childName !== "string") {
          throw new Error("Invalid acknowledge_released_child_wake message");
        }
        this.adoptOrphans(currentId!, owner);
        const childName = clientMessage.childName;
        const valid = isValidChildName(childName);
        const refusal: ReleasedChildRefusal | undefined = valid ? this.releasedChildOwnerRefusal(owner, childName) : undefined;
        const extended = valid && refusal === undefined ? this.restoringRecipients.extendHolds(childName, currentId!) : undefined;
        if (extended === undefined) {
          writeMessageIfOpen(socket, {
            type: "released_children_ack",
            requestId: clientMessage.requestId,
            refusal: refusal ?? { code: "unknown_released_child", childName },
            ...(clientMessage.releaseStamp === true ? { releaseStamp: { broker: this.instanceId, order: ++this.releaseOrder } } : {}),
          });
          break;
        }
        for (const { held, timeoutMs } of extended) {
          if (isQueuedForWake(held)) continue;
          writeMessageIfOpen(held.socket, {
            type: "send_held",
            messageId: held.messageId,
            ...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
            timeoutMs,
          });
        }
        writeMessageIfOpen(socket, { type: "released_children_ack", requestId: clientMessage.requestId });
        break;
      }

      case "release_restoring_recipient": {
        if (
          typeof clientMessage.requestId !== "string" || typeof clientMessage.capability !== "string" ||
          (clientMessage.gone !== undefined && typeof clientMessage.gone !== "string") ||
          (clientMessage.refusal !== undefined && typeof clientMessage.refusal !== "string")
        ) {
          throw new Error("Invalid release_restoring_recipient message");
        }
        this.releaseReservation(clientMessage.capability, currentId!, clientMessage.gone, clientMessage.refusal);
        writeMessageIfOpen(socket, { type: "restoring_recipient_ack", requestId: clientMessage.requestId });
        break;
      }

		case "send":
		case "supervisor_send": {
			const hostedSender = clientMessage.hostedSender;
			if (hostedSender === undefined) {
				this.dispatchSend(socket, clientMessage, currentId);
				break;
			}
			if (typeof hostedSender !== "string") throw new Error("Invalid hostedSender");
			if (this.hostedSessions.get(currentId!)?.has(hostedSender) !== true) {
				this.refuseHostedSender(socket, clientMessage, hostedSender);
				break;
			}
			if (this.sessions.get(currentId!)?.reach !== undefined && !isPendingReply(clientMessage)) {
				const message = clientMessage.message;
				writeMessageIfOpen(socket, {
					type: "delivery_failed",
					messageId: isMessage(message) ? message.id : "unknown",
					...(typeof clientMessage.attemptId === "string" ? { attemptId: clientMessage.attemptId } : {}),
					reason: HOSTED_REPLY_ONLY_REFUSAL,
				});
				break;
			}
			this.dispatchSend(socket, clientMessage, hostedSender);
			break;
		}

		case "released_child_reply_ack": {
			if (typeof clientMessage.messageId !== "string" || typeof clientMessage.accepted !== "boolean") {
				throw new Error("Invalid released_child_reply_ack message");
			}
			const owner = currentId === null ? undefined : this.sessions.get(currentId);
			const handoffId = typeof clientMessage.handoffId === "string" ? clientMessage.handoffId : undefined;
			if (owner !== undefined && this.multiNode?.releasedReplyAcknowledged(owner, clientMessage.messageId, handoffId, clientMessage.accepted)) {
				break;
			}
			const pending = this.releasedReplyAcks.get(clientMessage.messageId);
			if (pending?.ownerSessionId === currentId && pending.handoffId === clientMessage.handoffId) {
				this.settleReleasedReply(
					clientMessage.messageId,
					clientMessage.accepted ? "accepted" : clientMessage.deliverToChild === true ? "deliver" : "refused",
				);
			}
			break;
		}

		case "received": {
			if (typeof clientMessage.messageId !== "string") throw new Error("Invalid received message");
			const recipient = this.sessions.get(currentId!);
			// #4751: only the asker a message is held for, proven by its return address, releases it.
			if (recipient !== undefined)
				this.pendingQuestions.releaseHeld(clientMessage.messageId, recipient.registrationReturnAddress);
			if (recipient?.acknowledgesReceipt === true) {
				this.multiNode?.received(recipient, clientMessage.messageId);
				this.receipts.settle(
					clientMessage.messageId,
					deliveryTargetIdentity(recipient),
					recipient,
					clientMessage.paused === true ? true : undefined,
				);
			}
			break;
		}

		case "saving": {
			if (typeof clientMessage.messageId !== "string") throw new Error("Invalid saving message");
			const recipient = this.sessions.get(currentId!);
			if (recipient?.acknowledgesReceipt === true && !this.multiNode?.saving(recipient, clientMessage.messageId))
				this.receipts.extend(clientMessage.messageId, deliveryTargetIdentity(recipient));
			break;
		}

      case "set_reach": {
        const session = this.sessions.get(currentId!);
        if (session === undefined || typeof clientMessage.requestId !== "string") throw new Error("Invalid set_reach message");
        const requestId = clientMessage.requestId;
        if (session.reach === undefined) {
          writeMessageIfOpen(socket, {
            type: "reach_failed",
            requestId,
            reason: "This session registered without an Intercom reach policy, so its reach cannot change",
          });
          break;
        }
        const error = reachPolicyError(session.reach.home, clientMessage.reachable);
        if (error !== undefined || !Array.isArray(clientMessage.reachable)
          || !clientMessage.reachable.every((group): group is string => typeof group === "string")) {
          writeMessageIfOpen(socket, { type: "reach_failed", requestId, reason: error ?? "Intercom reachable must be an array" });
          break;
        }
        this.replaceReach(session, createReachPolicy(session.reach.home, clientMessage.reachable));
        writeMessageIfOpen(socket, {
          type: "reach_ack",
          requestId,
          reachable: [...session.reach.reachable],
          groups: [...sessionGroups(session.info)],
        });
        break;
      }

      case "presence":
	  case "join_group":
	  case "leave_group": {
        const wasTerminal = this.sessions.get(currentId!)?.info.replyCapability === "terminal";
        handleBrokerPresence(
          socket,
          clientMessage,
          currentId,
          this.sessions,
          (target, message) => writeMessageIfOpen(target, message),
          this.pendingQuestions,
          (peer, changed) => this.presenceFanout.queue(peer, changed.info.id),
        );
        const updated = this.sessions.get(currentId!);
        // #4751: a recipient that can no longer answer fails the asks of released subagents waiting for it.
        if (updated !== undefined && !wasTerminal && updated.info.replyCapability === "terminal")
          this.failReleasedAsksTo(
            updated.info,
            updated.socket,
            terminalChildAskRefusal(updated.info.name, updated.terminalAt),
            "terminal",
          );
        if (updated !== undefined) this.multiNode?.sessionUpdated(updated);
        break;
      }

      case "send_pending_stage_notification":
        // A 0.9.x run's notice that a message queued for one of its stages will not be delivered: sent on as an
        // ordinary send from this connection (Atomic 0.10.0 removed workflows; see `legacy-workflow-frames.ts`).
        this.dispatchSend(
          socket,
          legacyNotificationSend(
            clientMessage,
            this.sessions.values(),
            currentId === null ? undefined : this.sessions.get(currentId)?.registrationGroup,
          ),
          currentId,
        );
        break;

      case "register_pending_stage_route":
      case "withdraw_pending_stage_route":
      case "claim_workflow_invocation":
      case "register_live_workflow_stage_route":
      case "pending_stage_message_result":
      case "pending_stage_notification_result":
        // A 0.9.x session's workflow frame: answered in place, never by ending the connection (Atomic 0.10.0 removed
        // workflows; see `legacy-workflow-frames.ts`).
        answerLegacyWorkflowFrame(socket, clientMessage);
        break;

      default:
        throw new Error(`Unknown client message type: ${clientMessage.type}`);
    }
  }

  /** Server deadline assigned at send receipt (client timeout minus safety margin) for ended-queue waits. */
  private readonly endedQueueDeadlines = new WeakMap<SendClientMessage, number>();
  /** Sends whose restore-barrier wait reached their server deadline and now fall through to ordinary routing. */
  private readonly restoreDeadlinePassed = new WeakSet<SendClientMessage>();
  /** Active deadline timers for in-flight durable wake commits; cleared on broker shutdown. */
  private readonly committingWakeTimers = new Set<ReturnType<typeof setTimeout>>();

  private deadlineOf(clientMessage: SendClientMessage): number {
    let deadline = this.endedQueueDeadlines.get(clientMessage);
    if (deadline === undefined) {
      deadline = performance.now() + ENDED_QUEUE_SEND_BUDGET_MS;
      this.endedQueueDeadlines.set(clientMessage, deadline);
    }
    return deadline;
  }

  /** Route one send or ask frame, as received or again after a restoring subagent's hold ends (#3760). */
  private dispatchSend(socket: net.Socket, clientMessage: SendClientMessage, senderId: string | null): void {
    const deadlineAt = this.deadlineOf(clientMessage);
    // Durable wake queue: a send to a subagent an earlier broker kept messages for waits until they are taken up again, so
    // a sender's later message never overtakes its earlier ones. Sends to other sessions never wait.
    if (
      typeof clientMessage.to === "string" &&
      !this.restoreDeadlinePassed.has(clientMessage) &&
      this.endedQueue.restorePhase !== "idle" &&
      this.endedQueue.restorePhase !== "ready"
    ) {
      const sender = senderId === null ? undefined : this.sessions.get(senderId);
      const supervisorSend = clientMessage.type === "supervisor_send";
      const message = isMessage(clientMessage.message) ? clientMessage.message : undefined;
      if (!supervisorSend || (sender?.supervisorId !== undefined && clientMessage.to.trim() === sender.supervisorId)) {
        const extraReachable: ConnectedSession[] = [];
        const returnPathReachable: ConnectedSession[] = [];
        if (sender !== undefined) {
          if (supervisorSend && sender.supervisorId !== undefined) {
            const supervisor = this.sessions.get(sender.supervisorId);
            if (supervisor !== undefined) extraReachable.push(supervisor);
          }
          const replyTo = message?.replyTo;
          if (replyTo !== undefined) {
            for (const session of this.sessions.values()) {
              if (
                this.pendingQuestions.matchesReply(sender.info.id, session.info.id, replyTo) ||
                isVerticalBypass({
                  replyTo,
                  sender: sender.info,
                  target: session.info,
                  supervisorCache: this.supervisorChannel,
                })
              ) {
                extraReachable.push(session);
              }
            }
          }
          if (message !== undefined && mayUseReturnPath(message, supervisorSend, sender)) {
            for (const session of this.returnPathAuthority.answerable(sender)) returnPathReachable.push(session);
          }
        }
        const plainSend =
          !supervisorSend &&
          message?.replyTo === undefined &&
          clientMessage.requirePendingReply !== true &&
          clientMessage.expectedRecipientId === undefined;
        if (
          shouldHoldSendForEndedQueueRestore(this.endedQueue, clientMessage.to, sender, this.sessions, {
            ...(this.multiNode === undefined || !plainSend
              ? {}
              : { localAliasTarget: (target) => this.multiNode?.localAliasTarget(target) }),
            ...(extraReachable.length === 0 ? {} : { extraReachable }),
            ...(returnPathReachable.length === 0 ? {} : { returnPathReachable }),
          })
        ) {
          this.endedQueue.whenRestored(
            () => this.dispatchSend(socket, clientMessage, senderId),
            deadlineAt,
            () => {
              // On deadline expiry during restore, release into ordinary routing rather than emitting a queue-specific
              // error before queue authority is established (prevents disclosing hidden or colliding targets).
              this.restoreDeadlinePassed.add(clientMessage);
              this.dispatchSend(socket, clientMessage, senderId);
            },
          );
          return;
        }
      }
    }
    handleBrokerSend(
      socket,
      clientMessage,
      senderId,
      this.sessions,
      this.deliveredMessages,
      writeMessageIfOpen,
      this.supervisorChannel,
      this.pendingQuestions,
      writeMessageWithOutcome,
      this.holdForRestoringRecipient,
      this.receipts,
      this.routeRemote,
      (sender, group) => this.canInspectSelectedGroup(sender, group),
      this.routeReleasedAskerReply,
      this.returnPathAuthority,
      (ended) => this.endConnectionAfterUnsavedSend(ended),
    );
  }

  /**
   * A send's delivery record could not be saved, so it was not sent. End its sender's connection, retiring the sessions on
   * it first (a peer need not close in response), so that what it sent after that send is not handled ahead of it: its
   * client sends those again, in order, on a new connection.
   */
  private endConnectionAfterUnsavedSend(socket: net.Socket): void {
    for (const [id, session] of [...this.sessions]) if (session.socket === socket) this.disconnectSession(id);
    socket.end();
    this.scheduleShutdownCheck();
  }

  private readonly routeReleasedAskerReply: ReleasedAskerReplyRouter = ({
    socket,
    from,
    message,
    target,
    attemptId,
    expectedRecipientId,
  }) => {
    const route = this.releasedAskerReplies.take(message.replyTo, from.info.id, target, expectedRecipientId);
    if (route === undefined) return false;
    if (this.releasedReplyAcks.has(message.id)) {
      this.releasedAskerReplies.restore(route, route.ownerSessionId);
      writeMessageIfOpen(socket, {
        type: "delivery_failed",
        messageId: message.id,
        ...(attemptId === undefined ? {} : { attemptId }),
        reason: `Intercom message ID '${message.id}' is already waiting for a released subagent's owner to confirm another reply`,
        reasonCode: "message_id_conflict",
      });
      return true;
    }
    const ask = {
      messageId: route.questionId,
      senderSessionId: route.askerSessionId,
      targetSessionId: route.replierSessionId,
    };
    // #4997: refuse local released-asker hand-off while the ask is fenced for shared-store transfer.
    if (this.pendingQuestions.isPublishingDormant(ask)) {
      this.releasedAskerReplies.restore(route, route.ownerSessionId);
      writeMessageIfOpen(socket, {
        type: "delivery_failed",
        messageId: message.id,
        ...(attemptId === undefined ? {} : { attemptId }),
        reason: ROUTE_UNAVAILABLE_REASON,
        routeUnavailable: true,
      });
      return true;
    }
    this.pendingQuestions.forgetDormant(ask);
    this.handOffReleasedReply(route, from.info, message, socket, attemptId);
    return true;
  };

  /** Hand a reply to a released subagent's ask to its owner, which saves it for a waiting call or lets it through. */
  private handOffReleasedReply(
    route: ReleasedAskerReplyRoute,
    from: SessionInfo,
    message: Message & { readonly replyTo: string },
    socket: net.Socket,
    attemptId?: string,
    synthetic = false,
  ): void {
    const owner = this.sessions.get(route.ownerSessionId);
    const timer = setTimeout(() => this.settleReleasedReply(message.id, "uncertain"), RECIPIENT_RECEIPT_TIMEOUT_MS);
    timer.unref?.();
    const handoffId = randomUUID();
    const pending: PendingReleasedReplyAck = {
      handoffId,
      from,
      ...(synthetic ? { synthetic: true as const } : {}),
      message,
      timer,
      socket,
      ...(attemptId === undefined ? {} : { attemptId }),
      ownerSessionId: route.ownerSessionId,
      questionId: route.questionId,
      childName: route.childName,
      route,
    };
    this.releasedReplyAcks.set(message.id, pending);
    // The replier's call waits for the owner's confirmation, up to RECIPIENT_RECEIPT_TIMEOUT_MS plus the client's
    // HELD_SEND_GRACE_MS, rather than its own shorter deadline: a broker that answers within that grace (a busy machine)
    // still settles the call. One slower than that still loses the answer to the call's timer.
    if (!synthetic)
      writeMessageIfOpen(socket, {
        type: "send_held",
        messageId: message.id,
        ...(attemptId === undefined ? {} : { attemptId }),
        timeoutMs: RECIPIENT_RECEIPT_TIMEOUT_MS,
      });
    const written =
      owner !== undefined &&
      writeMessageIfOpen(owner.socket, {
        type: "released_child_reply",
        childName: route.childName,
        handoffId,
        replyTo: route.questionId,
        from,
        message,
      });
    if (!written) this.settleReleasedReply(message.id, "refused");
  }

  /**
   * #4751: a recipient that ended, or can no longer answer, fails the asks of released subagents that wait for it: each
   * gets a failed-ask message through the same owner handoff as a reply.
   */
  private failReleasedAsksTo(target: SessionInfo, socket: net.Socket, reason: string, idPrefix: string): void {
    for (const route of this.releasedAskerReplies.takeForReplier(target.id)) {
      // #4996: handed to the owner once the departure in progress, if any, is saved; one id per ask (#5004).
      this.afterDeparture(() => this.handOffReleasedReply(
        route,
        target,
        {
          id: `${idPrefix}:${route.questionId}`,
          timestamp: Date.now(),
          replyTo: route.questionId,
          replyError: reason,
          content: { text: reason },
        },
        socket,
        undefined,
        true,
      ));
    }
  }

  private settleReleasedReply(messageId: string, outcome: "accepted" | "refused" | "uncertain" | "deliver"): void {
    const pending = this.releasedReplyAcks.get(messageId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.releasedReplyAcks.delete(messageId);
    const attempt = pending.attemptId === undefined ? {} : { attemptId: pending.attemptId };
    if (outcome === "deliver" && this.deliverReplyToReleasedChild(pending)) return;
    if (pending.synthetic === true && outcome !== "accepted") {
      // #4751: the owner did not save the failed ask; it is kept for the child, which gets it when its owner reserves
      // or wakes it again and it registers.
      this.pendingQuestions.holdForReleasedChild(pending.childName, pending.ownerSessionId, {
        askerSessionId: pending.route.askerSessionId,
        from: pending.from,
        message: pending.message,
      });
      return;
    }
    if (outcome === "accepted") {
      this.deliveredMessages.settleQuestion(pending.questionId);
      // The replier hears `delivered` only once the answered question is durable, as any other delivery.
      afterDurable(
        this.deliveredMessages,
        () => writeMessageIfOpen(pending.socket, { type: "delivered", messageId, ...attempt }),
        () =>
          writeMessageIfOpen(pending.socket, {
            type: "delivery_failed",
            messageId,
            ...attempt,
            reason: DELIVERY_NOT_CONFIRMED_REASON,
          }),
      );
      return;
    }
    const ownerStillHolds = this.restoringRecipients.releasedOwner(pending.childName) === pending.ownerSessionId;
    if (outcome === "uncertain") {
      // The owner may have saved the reply, late or before disconnecting; its record will deduplicate a later retry.
      this.releasedAskerReplies.restore(pending.route, ownerStillHolds ? pending.ownerSessionId : undefined);
    } else if (ownerStillHolds) {
      this.releasedAskerReplies.restore(pending.route, pending.ownerSessionId);
    }
    // #4996: a replier is told its reply failed only once the departure in progress, if any, is saved.
    this.writeAfterDeparture(pending.socket, {
      type: "delivery_failed",
      messageId,
      ...attempt,
      reason: outcome === "uncertain" ? UNCERTAIN_RECEIPT_REASON : releasedAskerReplyRefusal(pending.childName),
      ...(outcome === "uncertain" ? { outcomeUnknown: true as const } : {}),
    });
  }

  /** Multi-node S5: a send no local session resolved goes to the shared state once it is open. */
  private routeRemoteSend(request: RemoteSendRequest): void {
    if (this.multiNode !== undefined) {
      this.multiNode.routeSend(request);
      return;
    }
    // Off, or a send to a session on this broker: local delivery never depends on the shared database (spec §8).
    if (this.multiNodeStatus === "off" || (this.multiNodeStatus === "unavailable" && request.localTarget !== undefined)) {
      request.notFound();
      return;
    }
    if (this.multiNodeStatus === "starting") {
      if (request.localTarget === undefined) {
        if (this.activeStartingFallback !== undefined) {
          this.activeStartingFallback.entry.request = request;
          this.activeStartingFallback.entry.settled = false;
          this.activeStartingFallback.entry.bound = undefined;
          this.activeStartingFallback.replaced = true;
          return;
        }
        this.pendingMultiNodeSends.push({ request, settled: false });
        return;
      }
      // A send to a session on this broker waits for the first opening at most as long as the router's own retry
      // lookup would, then is delivered locally; whichever comes second does nothing, so it is answered once.
      const pending: { request: RemoteSendRequest; settled: boolean; bound?: NodeJS.Timeout } = {
        request,
        settled: false,
      };
      pending.bound = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        const fallback = { entry: pending, replaced: false };
        const previous = this.activeStartingFallback;
        this.activeStartingFallback = fallback;
        try {
          request.notFound();
        } finally {
          this.activeStartingFallback = previous;
        }
        if (!fallback.replaced) {
          const index = this.pendingMultiNodeSends.indexOf(pending);
          if (index !== -1) this.pendingMultiNodeSends.splice(index, 1);
        }
      }, LOCAL_RETRY_LOOKUP_BOUND_MS);
      pending.bound.unref?.();
      this.pendingMultiNodeSends.push(pending);
      return;
    }
    writeMessageIfOpen(request.socket, {
      type: "delivery_failed",
      messageId: request.message.id,
      ...(request.attemptId === undefined ? {} : { attemptId: request.attemptId }),
      reason: SHARED_STORAGE_UNAVAILABLE_REASON,
      ...(request.requirePendingReply ? { reasonCode: "session_not_found" as const } : {}),
    });
  }

  /** This broker's `broker_status` report: its storage selection's digest, multi-node state and live peers. */
  private async statusReport(): Promise<BrokerStatusReport> {
    const setting = this.sharedStorageSetting;
    const peers = this.multiNodeStatus === "on" ? await this.multiNode?.peerBrokers() : undefined;
    return {
      pid: process.pid,
      sessions: this.sessions.size,
      reservations: this.restoringRecipients.size,
      heldSends: this.restoringRecipients.heldSendCount + this.departedChildren.heldSendCount,
      droppedReleasedReplyRoutes: this.releasedAskerReplies.droppedRoutes,
      queuedBytes: this.departedChildren.queuedBytes,
      ...(setting === undefined
        ? {}
        : { storage: { digest: sharedStorageDigest(setting), source: sharedStorageSettingSource() } }),
      multiNode: {
        status: this.multiNodeStatus,
        ...(this.multiNodeReason === undefined ? {} : { reason: this.multiNodeReason }),
        ...(setting === undefined ? {} : describeSharedStorage(setting)),
        ...(peers === undefined ? {} : { peers }),
      },
      protocol: { ...BROKER_PROTOCOL },
    };
  }

  /**
   * The shared state is loaded lazily, so a single-node broker never loads the host storage layer. A database that
   * cannot be opened is retried with exponential backoff; meanwhile local delivery continues.
   */
  private startMultiNode(setting: Record<string, JsonWireValue>): void {
    this.multiNodeStatus = "starting";
    this.multiNodeReason = undefined;
    let settleFirstAttempt: () => void = () => {};
    this.multiNodeFirstAttempt = new Promise<void>((resolve) => {
      settleFirstAttempt = resolve;
    });
    const settle = (status: "on" | "off" | "unavailable"): void => {
      this.multiNodeStatus = status;
      const queued = this.pendingMultiNodeSends.splice(0);
      for (const pending of queued) {
        if (pending.settled) continue;
        pending.settled = true;
        if (pending.bound !== undefined) clearTimeout(pending.bound);
        this.routeRemoteSend(pending.request);
      }
      settleFirstAttempt();
    };
    const report = (error: unknown): void => {
      this.multiNodeReason = error instanceof Error ? error.message : String(error);
      console.error(`Intercom multi-node routing is unavailable: ${this.multiNodeReason}`);
    };
    void (async () => {
      const startup = await resolveMultiNodeStartup(setting, dirname(INTERCOM_DIR), async () => {
        const loaded = await loadOpenBrokerState();
        type Source = Parameters<typeof loaded.openIntercomBrokerState>[0];
        const opener: BrokerStateOpener<Source> = {
          resolveBrokerStateSource: (value, agentDir) =>
            loaded.resolveBrokerStateSource(value as Parameters<typeof loaded.resolveBrokerStateSource>[0], agentDir),
          openIntercomBrokerState: (source) => loaded.openIntercomBrokerState(source),
        };
        return opener;
      });
      if (startup.status === "off") {
        // A selection that does not resolve to a database, or an adapter that cannot load, leaves this broker
        // single-node, exactly as without a shared `storage`.
        this.multiNodeReason = startup.error === undefined ? (MULTI_NODE_OFF_REASONS[startup.reason] ?? startup.reason) : startup.reason;
        console.error(`Intercom multi-node routing is off: ${this.multiNodeReason}`);
        settle("off");
        return;
      }
      const { opener, source } = startup;
      for (let attempt = 0; !this.shuttingDown; attempt++) {
        try {
          // The files opened below with the delivered-message authority (the away store) are made ready off the event
          // loop first, as for the first registration: awaited here, before the router starts, so that the reservations
          // mirrored below and the router's installation still follow each other with no wait between them.
          await this.prepareStores();
          // #4997: open and verify the durable away-ask store before `MultiNodeRouter.start` so the router never
          // retires the previous broker's lease or advertises its home while durable away routes remain unread on disk.
          this.openDeliveredMessages();
          this.retryDurableAwayAsks();
          this.requireDurableAwayAsksReadable();
          const opened = await opener.openIntercomBrokerState(source);
          this.openSharedEndedQueue = opened.state.openEndedChildQueue;
          let router: MultiNodeRouter;
          try {
            router = await MultiNodeRouter.start({
              ...opened,
              pendingRouteSettlements: this.pendingRouteSettlements,
              // #4997: the same across this broker's restarts on this host, as its away-ask store is.
              home: createHash("sha256").update(`${hostname()}\0${INTERCOM_DIR}`).digest("hex").slice(0, 32),
              // #5038: a restarted broker serves the same socket; its previous instance's leases are retired at start.
              instanceKey: SOCKET_PATH,
              // A machine id saved for it goes into this broker's Intercom directory only, never a removed one again.
              hostIdentity: (await this.hostIdentity()) ?? null,
              // #5607: a hand-over presented after this broker restarted still takes back what it was given for. Kept
              // with the asks for away sessions, which the first registration opens, before any hand-over, and written
              // there only while that directory is still this broker's.
              handoffs: () => {
                const awayAsks = this.awayAsks;
                return awayAsks === undefined
                  ? undefined
                  : {
                      take: (holder, keepMs) => {
                        if (!this.holdsIntercomDirectory()) throw new Error("its Intercom directory was removed");
                        return awayAsks.takeIdHandoffs(holder, keepMs);
                      },
                      put: (holder, changes) => {
                        if (!this.holdsIntercomDirectory()) throw new Error("its Intercom directory was removed");
                        awayAsks.putIdHandoffs(holder, changes);
                      },
                    };
              },
              host: {
                sessions: this.sessions,
                write: (socket, frame) => this.writeFromRouter(socket, frame),
                writeConfirmed: writeMessageWithOutcome,
                supervisorCache: this.supervisorChannel,
                returnPaths: this.returnPathAuthority,
                pendingQuestions: this.pendingQuestions,
                // A remote send reaches only a session registered here, which has opened the authority (#4727).
                deliveredMessages: {
                  lookupForTarget: (...args) => this.deliveredMessages.lookupForTarget(...args),
                  lookupQuestionTarget: (...args) => this.deliveredMessages.lookupQuestionTarget(...args),
                  durable: () => this.deliveredMessages.durable(),
                  settled: () => this.deliveredMessages.settled(),
                },
                dispatch: (socket, clientMessage, senderId) => this.dispatchSend(socket, clientMessage, senderId),
                revokeReleasedReservation: (key, ownerSessionId) => this.revokeReleasedReservation(key, ownerSessionId),
                holdsReservation: (key, ownerSessionId) => this.restoringRecipients.holds(key, ownerSessionId),
                fence: (session, reason, handoff) => this.fenceSession(session, reason, handoff),
                releasedWakeBudget: this.releasedWakeBudget(),
                answerDeferred: (held, timeoutMs, pin) => this.answerDeferredSend(held, timeoutMs, pin),
                releasedWakeSent: (ownerSessionId, childName, depth) =>
                  this.restoringRecipients.noteWakeSent(ownerSessionId, childName, depth),
                dispatchHeld: (held, recipient) => {
                  this.routedAnswered.set(held.messageId, held);
                  if (recipient === undefined) this.dispatchHeldSends([held]);
                  else this.dispatchQueuedForWake(held, held.clientMessage.to.trim(), recipient);
                },
                failHeld: (held, childName, reason) => this.failQueuedForWake([{ held, childName, reason }]),
              },
            });
          } catch (error) {
            await opened.bus.close().catch(() => {});
            await opened.state.close().catch(() => {});
            throw error;
          }
          // Reservations acknowledged before routing started (or while an earlier opening failed) were kept only
          // here; mirror the ones still in force so other brokers hold sends for them too. Releases and owner
          // departures from now on reach the router behind these reserves.
          for (const reservation of this.restoringRecipients.active()) {
            router.restoringReserved(
              reservation.capability,
              reservation.ownerSessionId,
              reservation.childName,
              reservation.group,
              reservation.aliases,
              reservation.dormant,
              { wake: reservation.wake },
            );
            if (reservation.gone !== undefined) {
              router.restoringReleased(reservation.capability, reservation.ownerSessionId, reservation.gone);
            }
          }
          // #4997: also publish any asks that became dormant while routing was finishing startup.
          void router.publishAwayRoutes(this.pendingQuestions.movableDormant());
          if (this.shuttingDown) await router.close().catch(() => {});
          this.multiNode = router;
          this.multiNodeReason = undefined;
          const { adapter, prefix } = describeSharedStorage(setting);
          console.error(`Intercom multi-node routing is on (adapter ${adapter}, prefix ${prefix ?? "none"})`);
          settle("on");
          return;
        } catch (error) {
          report(error);
          settle("unavailable");
          await new Promise<void>((resolve) => {
            setTimeout(resolve, Math.min(1_000 * 2 ** attempt, OUTBOX_BACKUP_POLL_INTERVAL_MS)).unref();
          });
        }
      }
    })();
  }

  /**
   * #3760: a send to a subagent its owner is restoring is held, by whichever sender, instead of failing with
   * `Session not found`; a send to one its owner reported gone gets the gone refusal.
   */
  private readonly holdForRestoringRecipient: RestoringRecipientHold = ({ socket, from, clientMessage, target, messageId, attemptId, answersAsk, behindHeldOnly }) => {
    const held: HeldSend = {
      socket,
      senderId: from.info.id,
      messageId,
      clientMessage,
      ...(attemptId === undefined ? {} : { attemptId }),
      ...(from.registrationReturnAddress === undefined ? {} : { senderReturnAddress: from.registrationReturnAddress }),
    };
    const sender = holdSenderOf(from, answersAsk);
    if (behindHeldOnly === true) {
      // #4326: the recipient is live: only a send of this sender still held for it keeps this one behind, on the same
      // reservation. Nothing is woken, queued for a wake or held for a departed child.
      const behind = this.restoringRecipients.admitBehind(target, sender, held, clientMessage.awaitRestoringRecipient === true);
      if (behind === undefined) return false;
      this.answerRestoringAdmission(held, behind);
      return true;
    }
    // #5999: a send that asks to wake a subagent its owner resumes for a message is queued for it, before anything else
    // (the hold of a paused child, or of one starting) would hold its sender.
    const wakeSender = answersAsk === undefined && sendWakesEndedRecipient(clientMessage) ? wakeSenderOf(from) : undefined;
    if (wakeSender !== undefined && this.queueForEndedChildWake(held, target, wakeSender)) return true;
    const admission = this.restoringRecipients.admit(
      target,
      sender,
      held,
      clientMessage.awaitRestoringRecipient === true,
      wakeSenderOf(from).wakeKey,
    );
    if (admission.kind === "none")
      return this.holdForDepartedChild(held, target, sender, clientMessage.awaitRestoringRecipient === true, wakeSender);
    this.answerRestoringAdmission(held, admission);
    return true;
  };

  /** Tells the sender of `held` whether it is held for a restoring recipient, or refused, and asks for the wake due. */
  private answerRestoringAdmission(held: HeldSend, admission: Exclude<RestoringRecipientAdmission, { kind: "none" }>): void {
    const { socket, messageId, attemptId } = held;
    if (admission.kind === "refused" && admission.error !== undefined) this.failHeldSendWith(held, admission.error);
    else if (admission.kind === "refused") this.failHeldSend(held, admission.reason, admission.reasonCode);
    else if (admission.deferred === true) this.answerDeferredSend(held, admission.timeoutMs);
    else writeMessageIfOpen(socket, { type: "send_held", messageId, ...(attemptId === undefined ? {} : { attemptId }), timeoutMs: admission.timeoutMs });
    if (admission.kind === "held" && admission.wake !== undefined) this.wakeRestoringRecipientOwner(admission.wake);
  }

  /**
   * A send held for a released child whose wake the wake bounds deferred: its sender does not wait for that wake. It is
   * answered `queued` now, with how long the message is held, and is handled from here as a message queued for a wake:
   * delivered, in order, when the child comes back, and a failure reaches its sender later as a message.
   */
  /**
   * What multi-node routing tells a sender, except about a send held on another broker's reservation that was answered
   * `queued` and is routed now: its sender hears only that it failed, as a message, as for any message queued for a wake.
   */
  private writeFromRouter(socket: net.Socket, frame: BrokerOutboundFrame): boolean {
    const about = (frame as { readonly messageId?: unknown }).messageId;
    const held = typeof about === "string" ? this.routedAnswered.get(about) : undefined;
    if (held === undefined || held.socket !== socket) return writeMessageIfOpen(socket, frame);
    if (frame.type !== "delivered" && frame.type !== "delivery_failed" && frame.type !== "queued")
      return writeMessageIfOpen(socket, frame);
    this.routedAnswered.delete(held.messageId);
    if (frame.type === "delivery_failed")
      this.failQueuedForWake([{ held, childName: held.clientMessage.to.trim(), reason: frame.reason }]);
    // Durable wake queue: kept here as its origin, it is done once it reached the child. Reached while it is still being
    // kept, that is its sender's answer, and nothing is kept for it.
    if (frame.type === "delivered") {
      this.endedQueue.settleEarly(held.messageId, { kind: "delivered" });
      this.endedQueue.settled([held.messageId]);
    }
    // A subagent whose turn its user paused saved it: it keeps it until it is continued.
    if (frame.type === "queued" && frame.target === PAUSED_LIVE_RECIPIENT_TARGET) this.endedQueue.settled([held.messageId]);
    return true;
  }

  /**
   * `timeoutMs`: how long the hold lasts, when it has a deadline. `routed`: a send held here, its sender's broker, for a
   * released child another broker's owner reserves (multi-node routing); this broker keeps it then, and holds it again
   * for that reservation after a restart.
   */
  private answerDeferredSend(held: HeldSend, timeoutMs: number | undefined, routed?: HeldSendPin): void {
    // Accepted: it is delivered as its sender sent it, also once that sender left.
    detachSend(held.clientMessage);
    markQueuedForWake(held, "wake");
    const attempt = held.attemptId === undefined ? {} : { attemptId: held.attemptId };
    const queued = () =>
      writeMessageIfOpen(held.socket, {
        type: "queued",
        messageId: held.messageId,
        ...attempt,
        target: RELEASED_RECIPIENT_TARGET,
        position: 1,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
    const local = this.restoringRecipients.releasedChildOf(held);
    // Its group is the reservation's, on the owner's broker; its aliases are the child's ids the reservation names.
    const child =
      local ??
      (routed === undefined
        ? undefined
        : { ownerSessionId: routed.ownerSessionId, childName: routed.childName, group: "", aliases: routed.recipients });
    if (child === undefined || !this.endedQueue.durable) {
      queued();
      return;
    }
    // Durable wake queue: answered once the message is kept, within the send's deadline; an outcome that came first is
    // its answer instead. A refusal proven before the write ends the hold; an unknown commit keeps it and says so.
    const deadlineAt = performance.now() + ENDED_QUEUE_SEND_BUDGET_MS;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const pastDeadline = new Promise<ReleasedKeepOutcome>((resolve) => {
      deadlineTimer = setTimeout(() => resolve({ kind: "unknown" }), ENDED_QUEUE_SEND_BUDGET_MS);
      deadlineTimer.unref?.();
    });
    // An outcome that comes while the message is being kept (the child took it already) is its answer.
    this.endedQueue.awaitAnswer(held.messageId);
    const keeping = this.keepReleasedSend(held, child, deadlineAt, local === undefined ? routed : undefined);
    let answeredFirst = false;
    // A write that ends after the deadline answered leaves nothing waiting for its answer.
    void keeping.finally(() => {
      if (answeredFirst) this.endedQueue.takeEarly(held.messageId);
    });
    void Promise.race([keeping, pastDeadline]).then((outcome) => {
      clearTimeout(deadlineTimer);
      answeredFirst = outcome.kind === "unknown";
      const early = this.endedQueue.takeEarly(held.messageId);
      if (early !== undefined) {
        writeMessageIfOpen(
          held.socket,
          early.kind === "delivered"
            ? { type: "delivered", messageId: held.messageId, ...attempt }
            : { type: "delivery_failed", messageId: held.messageId, ...attempt, reason: early.reason },
        );
        return;
      }
      if (outcome.kind === "kept") {
        queued();
        return;
      }
      const dropped =
        outcome.kind === "refused" &&
        (local !== undefined ? this.restoringRecipients.drop(held) : this.multiNode?.dropAnsweredHold(held.messageId) === true);
      if (dropped) {
        writeMessageIfOpen(held.socket, {
          type: "delivery_failed",
          messageId: held.messageId,
          ...attempt,
          reason: outcome.reason,
        });
        return;
      }
      // Its row may have been written, and the hold goes on: it may still reach the child.
      writeMessageIfOpen(held.socket, {
        type: "delivery_failed",
        messageId: held.messageId,
        ...attempt,
        reason: DELIVERY_NOT_CONFIRMED_REASON,
        outcomeUnknown: true,
      });
    });
  }

  /**
   * Sends this broker kept as their sender's broker for another broker's reservation of a released child are held for it
   * again, one after another in order, while the same owner holds it; otherwise their senders are told they were not
   * delivered (see `MultiNodeRouter.holdKept`).
   */
  private async holdKeptAgain(routed: RestoredEndedQueues["routed"]): Promise<void> {
    for (const { held, childName, reservationKey, ownerSessionId, recipients, chain } of routed) {
      const router = this.multiNode;
      if (router === undefined) {
        this.failQueuedForWake([{ held, childName, reason: notHeldAgainReason(childName) }]);
        continue;
      }
      const remainingMs = chain === undefined ? 0 : this.wakeBudget.remainingMs(chain);
      await router
        .holdKept(held, {
          childName,
          reservationKey,
          ownerSessionId,
          recipients,
          ...(chain === undefined
            ? {}
            : { chain: chain.depth > 1 && remainingMs > 0 ? { depth: chain.depth, remainingMs } : { depth: 1, remainingMs: 0 } }),
        })
        .catch((error: unknown) => {
          console.error(
            `Intercom broker could not hold a kept message again: ${error instanceof Error ? error.message : String(error)}`,
          );
          this.failQueuedForWake([{ held, childName, reason: notHeldAgainReason(childName) }]);
        });
    }
  }

  /**
   * Durable wake queue: keep a send answered `queued` for a released child with the messages kept for subagents that
   * ended, so a broker restart loses none. It counts toward the same bounds, per child and in all.
   */
  private async keepReleasedSend(
    held: HeldSend,
    child: NonNullable<ReturnType<RestoringRecipients["releasedChildOf"]>>,
    deadlineAt: number,
    routed: HeldSendPin | undefined,
  ): Promise<ReleasedKeepOutcome> {
    const target = held.clientMessage.to.trim();
    const notKept = (why: string): ReleasedKeepOutcome => ({ kind: "refused", reason: notKeptReason(target, why) });
    await this.endedQueue.untilCounted(deadlineAt);
    // Settled already while the count was awaited (it reached the child, or failed): there is nothing left to keep.
    if (this.endedQueue.hasEarly(held.messageId)) return { kind: "kept" };
    // The sender's wake chain is kept with the message, so the child is woken within its bounds after a restart too: for a
    // routed send, the chain its held row was stamped with. One not known stays unknown.
    const chain =
      routed === undefined
        ? this.restoringRecipients.chainOf(held)
        : routed.chain === undefined
          ? undefined
          : this.wakeBudget.chainFrom(routed.chain.depth, routed.chain.remainingMs);
    if (chain !== undefined) setWakeChain(held, chain);
    const ownerHost =
      routed === undefined ? this.sessions.get(child.ownerSessionId)?.registrationReturnAddress : undefined;
    const departure: JournalDeparture = {
      ownerSessionId: child.ownerSessionId,
      ...(ownerHost === undefined ? {} : { ownerHost }),
      childKey: normalizeReservationTarget(child.childName),
      child: {
        childName: child.childName,
        group: child.group,
        aliases: child.aliases,
        outcome: "stopped",
        messages: "wake",
        released: true,
        ...(routed === undefined ? {} : { routed: { reservationKey: routed.reservationKey } }),
      },
    };
    const bytes = this.endedQueue.storedBytes(held);
    const stored = this.endedQueue.storedCounts(departure);
    if (bytes === undefined || stored === undefined) return notKept("its sender is not known");
    if (stored.counting) return notKept("Intercom is still counting the messages it keeps; send it again shortly");
    const full = releasedQueueFull(bytes, stored);
    if (full !== undefined) return notKept(full);
    try {
      const result = await this.endedQueue.journal.queued(held, departure, deadlineAt);
      // A row kept already, as for a message taken up again after a restart, is this one.
      return result === undefined || result === "added" || result === "duplicate" ? { kind: "kept" } : { kind: "unknown" };
    } catch (error) {
      return releasedKeepFailure(error, target);
    }
  }

  /**
   * Durable wake queue: the released child `childName`, which `ownerSessionId` reserves now, takes over the messages a
   * restarted broker kept for it: its reservation holds them first, in the order they were sent. Without a reservation
   * that can take them, they wait where they are.
   */
  private adoptRestoredReleased(ownerSessionId: string, childName: string): void {
    const sends = this.departedChildren.takeRestoredReleased(ownerSessionId, childName);
    if (sends.length === 0) return;
    const adopted = this.restoringRecipients.adoptQueued(
      childName,
      ownerSessionId,
      sends.map((held) => {
        const chain = wakeChainOf(held);
        return chain === undefined ? { held } : { held, chain };
      }),
    );
    if (adopted === undefined) {
      this.failQueuedForWake(
        sends.map((held) => ({
          held,
          childName,
          reason: notResumedReason(childName, "the session that launched it no longer keeps it for messages"),
        })),
      );
      return;
    }
    if (adopted.wake !== undefined) this.wakeRestoringRecipientOwner(adopted.wake);
  }

  /**
   * #4751: a reply to an ask of a released subagent whose call no longer waits for it is delivered like any other send
   * to the child: held for it, waking it, and its ask's route comes back with it. False when it cannot be held.
   */
  private deliverReplyToReleasedChild(pending: PendingReleasedReplyAck): boolean {
    const replier = this.sessions.get(pending.route.replierSessionId);
    if (replier === undefined || replier.socket !== pending.socket) {
      // A failed ask whose recipient ended: there is no sender to hold a send for, so the child gets the message when
      // its owner wakes it and it registers again.
      if (pending.message.replyError === undefined) return false;
      this.pendingQuestions.holdForReleasedChild(pending.childName, pending.ownerSessionId, {
        askerSessionId: pending.route.askerSessionId,
        from: pending.from,
        message: pending.message,
      });
      this.wakeReleasedChildForReply(pending.ownerSessionId, pending.childName);
      return true;
    }
    this.pendingQuestions.parkAsker(pending.childName, pending.ownerSessionId, {
      senderSessionId: pending.route.askerSessionId,
      targetSessionId: pending.route.replierSessionId,
      messageId: pending.questionId,
    });
    const held = this.holdForRestoringRecipient({
      socket: pending.socket,
      from: replier,
      clientMessage: {
        type: "send",
        to: pending.childName,
        message: pending.message,
        // The replier's client sent a `send`, which always waits for a held recipient.
        awaitRestoringRecipient: true,
        ...(pending.attemptId === undefined ? {} : { attemptId: pending.attemptId }),
      },
      target: pending.childName,
      messageId: pending.message.id,
      ...(pending.attemptId === undefined ? {} : { attemptId: pending.attemptId }),
      answersAsk: true,
    });
    // The route stays with the owner, so a reply whose held delivery fails (the child does not wake in time) can be
    // sent again and wake the child again; the child's inbox shows a reply once however often it arrives.
    if (held) this.releasedAskerReplies.restore(pending.route, pending.ownerSessionId);
    return held;
  }

  /**
   * #5999: a send that asks to wake an ended subagent its owner resumes for a message: queued for it, its sender told so
   * at once, and the owner asked to resume it when this is the first message queued. False when no such subagent is the
   * target: the send is decided as before.
   */
  /** Durable wake queue: sends that already waited for the store to count what it kept: decided as things stand. */
  private readonly countWaited = new WeakSet<HeldSend["clientMessage"]>();

  /**
   * Durable wake queue: a message that may not fit while the store still counts what it kept waits for the count, at
   * most the store's open wait, and is then decided again: queued if it fits, or refused with the cap's reason.
   */
  private decideOnceCounted(held: HeldSend): void {
    this.countWaited.add(held.clientMessage);
    const deadlineAt = this.deadlineOf(held.clientMessage as SendClientMessage);
    void this.endedQueue.untilCounted(deadlineAt).then(() => this.dispatchSend(held.socket, held.clientMessage, held.senderId));
  }

  private queueForEndedChildWake(held: HeldSend, target: string, sender: WakeSender): boolean {
    const clientMessage = held.clientMessage as SendClientMessage;
    const deadlineAt = this.deadlineOf(clientMessage);
    // Durable wake queue: while restoration is still running, defer wake sends in the unified FIFO queue under the
    // shared ENDED_QUEUE_LOAD_WAIT_MS bound (capped by this send's server deadline) without mutating pending.
    if (
      !this.restoreDeadlinePassed.has(clientMessage) &&
      this.endedQueue.deferForTarget(
        target,
        () => this.dispatchSend(held.socket, held.clientMessage, held.senderId),
        deadlineAt,
        () => {
          this.restoreDeadlinePassed.add(clientMessage);
          this.dispatchSend(held.socket, held.clientMessage, held.senderId);
        },
      )
    ) {
      return true;
    }
    // A child its owner reported gone keeps that answer; one its owner already holds (restoring, resuming or pausing it)
    // takes the message without another wake.
    const reserved = this.restoringRecipients.peek(target, sender);
    if (reserved === "gone") return false;
    const admission = this.departedChildren.admitWake(
      target,
      sender,
      held,
      reserved === "active",
      this.countWaited.has(held.clientMessage),
      deadlineAt,
    );
    if (admission.kind === "none") return false;
    if (admission.kind === "uncounted") {
      this.decideOnceCounted(held);
      return true;
    }
    if (admission.kind === "refused") {
      this.refuseHeldSends([{ held, error: admission.error, reason: admission.reason }]);
      return true;
    }
    if (admission.kind === "conflict") {
      this.failHeldSend(held, admission.reason, "message_id_conflict");
      return true;
    }
    if (admission.kind === "committing") {
      this.answerCommittingWake(held, admission.target, admission.kept, deadlineAt);
      return true;
    }
    if (admission.duplicate !== true) {
      // A retry of a message that already reached the subagent (its answer was lost with a broker) is answered so.
      const from = senderAtReceipt(held.clientMessage as SendClientMessage);
      if (from !== undefined && this.queuedMessageDelivered(held, from)) {
        this.departedChildren.unqueue(held);
        this.endedQueue.takeEarly(held.messageId);
        this.endedQueue.settled([held.messageId]);
        writeMessageIfOpen(held.socket, {
          type: "delivered",
          messageId: held.messageId,
          ...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
        });
        return true;
      }
    }
    this.answerQueuedForWake(held, admission.target, admission.kept);
    if (admission.wake !== undefined) this.wakeEndedChildOwner(admission.wake);
    return true;
  }

  /**
   * Durable wake queue: whether the delivered-message authority shows `held` reached its recipient: the recipient
   * confirmed saving it, possibly through an earlier broker.
   */
  private queuedMessageDelivered(held: HeldSend, sender: ConnectedSession): boolean {
    return this.queuedMessageKnown(held, sender) === "delivered";
  }

  /** Durable wake queue: what the delivered-message authority knows of a queued message an earlier broker kept. */
  private queuedMessageState(held: HeldSend): "delivered" | "uncertain" | "unknown" {
    try {
      const state = this.deliveredMessages.deliveryStateOf(held.messageId);
      return state === "accepted" ? "delivered" : state === "reserved" ? "uncertain" : "unknown";
    } catch {
      return "unknown";
    }
  }

  /** Durable wake queue: what the delivered-message authority knows of `held`, sent as `sender`. */
  private queuedMessageKnown(held: HeldSend, sender: ConnectedSession): "delivered" | "uncertain" | "unknown" {
    const message = held.clientMessage.message;
    if (!isMessage(message)) return "unknown";
    const logicalTarget = typeof held.clientMessage.logicalTarget === "string" ? held.clientMessage.logicalTarget : held.clientMessage.to;
    const signature = buildMessageSendSignature(logicalTarget, message, sender.registrationReturnAddress ?? sender.info.id);
    try {
      const known = this.deliveredMessages.lookup(message.id, signature);
      return known === "match" ? "delivered" : known === "uncertain" ? "uncertain" : "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Durable wake queue: which store keeps the messages for subagents that ended. By default the local file in the
   * Intercom directory; with a shared `storage`, the shared database once routing is on (memory when it is not).
   */
  private async openEndedQueueStore(): Promise<EndedChildQueueStore | undefined> {
    const marker = this.endedQueueRetiredMarker();
    const retire = existsSync(marker);
    const continuity = {
      servedSinceLastHolder: (storeId: string) => this.servedSinceLastHolder(storeId),
      // The store drops what it kept only while this broker still owns its directory's records.
      stillOwned: () => this.ownsEndedQueueRecords(),
      pid: String(process.pid),
    };
    let store: EndedChildQueueStore | undefined;
    if (this.sharedStorageSetting === undefined) {
      const { openLocalEndedChildQueueStore } = await loadEndedChildQueueStore();
      // Checked before the store creates its file, also once its storage code loaded: the directory may have gone meanwhile.
      const directory = this.intercomDirectory;
      if (directory === undefined || !this.holdsIntercomDirectory()) throw new Error("its Intercom directory was removed");
      store = await openLocalEndedChildQueueStore(getBrokerEndedChildQueuePath(), this.instanceId, retire, continuity, {
        path: directory.path,
        identity: directory.identity,
        held: () => this.holdsIntercomDirectory(),
      });
    } else {
      await this.multiNodeFirstAttempt;
      const router = this.multiNode;
      const open = this.openSharedEndedQueue;
      if (router === undefined || open === undefined) return undefined;
      store = await open({ home: router.durableHome, holder: router.brokerId, retire, ...continuity });
    }
    // Too late: this broker gave the store up while it opened, and told (or is telling) its sessions their messages are
    // kept in memory. Closed before it touches the marker or the holder record, so those still say what was decided. A
    // broker that no longer owns its directory's records (the directory is gone, or a newer broker took it over) does not
    // hold the store either: the next broker could not tell it held it.
    if (this.endedQueueGivenUp || !this.ownsEndedQueueRecords()) {
      await store.close().catch(() => {});
      return undefined;
    }
    if (retire) rmSync(marker, { force: true });
    // This broker holds the store now: recorded at once, without the store's write lock, so the next broker can tell it
    // replaced this one (a write to the store can wait on another process's lock, or fail).
    try {
      writeFileWholeSync(
        this.endedQueueHolderRecord(),
        JSON.stringify({
          storeId: store.id,
          pid: String(process.pid),
          start: this.startIdentity,
        }),
        {
        mode: 0o600,
      });
    } catch (error) {
      console.error(
        `Intercom broker could not record that it holds the store of messages for subagents that ended: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return store;
  }

  /** Durable wake queue: the store's identity and the pid of the broker holding it, next to the local store. */
  private endedQueueHolderRecord(): string {
    return `${getBrokerEndedChildQueuePath()}.holder`;
  }

  /**
   * Durable wake queue: whether a broker other than the store's last holder (its holder record names it) may have served
   * this agent directory since: an earlier version keeps no such queue, and told its sessions their messages were lost.
   * Proven not when the last holder crashed (the pid file is still the one it published: its pid and start identity),
   * or exited in order with nothing started since (its exit record names it and the socket lock generation it left is
   * the one before this broker's). Every broker writes the pid file as it starts, so a later one that got the holder's
   * pid replaced the identity; a broker that only tried to start, found one answering and left, wrote nothing.
   * A holder of an earlier version recorded no identity, so its crash proves nothing: a pid alone may be another
   * broker's. Unproven, it may have served.
   */
  private servedSinceLastHolder(storeId: string): boolean {
    let lastHolderPid: string | undefined;
    let lastHolderStart: string | undefined;
    try {
      const holder = JSON.parse(readFileSync(this.endedQueueHolderRecord()).toString("utf8")) as {
        storeId?: unknown;
        pid?: unknown;
        start?: unknown;
      };
      if (holder.storeId === storeId && typeof holder.pid === "string") {
        lastHolderPid = holder.pid;
        if (typeof holder.start === "string") lastHolderStart = holder.start;
      }
    } catch {
      // No record: nothing proves which broker held the store last.
    }
    if (lastHolderPid === undefined) return true;
    const { pid, identity, generationBefore } = this.predecessor;
    if (pid !== undefined) return lastHolderStart === undefined || pid !== lastHolderPid || identity !== lastHolderStart;
    try {
      const exit = JSON.parse(readFileSync(this.endedQueueCleanExitMarker()).toString("utf8")) as {
        readonly pid?: unknown;
        readonly generation?: unknown;
      };
      return !(exit.pid === lastHolderPid && generationBefore !== undefined && exit.generation === generationBefore);
    } catch {
      return true;
    }
  }

  /** Durable wake queue: written as this broker exits in order: its pid and the socket lock generation it leaves. */
  private endedQueueCleanExitMarker(): string {
    return `${getBrokerEndedChildQueuePath()}.exited`;
  }

  private recordCleanExit(): void {
    if (!this.endedQueue.durable || !this.holdsIntercomDirectory()) return;
    try {
      writeFileWholeSync(
        this.endedQueueCleanExitMarker(),
        JSON.stringify({ pid: String(process.pid), generation: latestSocketReplacementGeneration(SOCKET_REPLACEMENT_LOCK_PATH) }),
        { mode: 0o600 },
      );
    } catch {
      // Unrecorded, the next broker cannot prove nothing served in between, and retires what the store kept.
    }
  }

  /** Durable wake queue: where a broker that kept the queue in memory says what a store kept is to be dropped. */
  private endedQueueRetiredMarker(): string {
    const store = getBrokerEndedChildQueuePath();
    return this.sharedStorageSetting === undefined ? `${store}.retired` : `${store}.shared.retired`;
  }

  /**
   * Durable wake queue: this broker keeps the queue in memory and names itself as what keeps it, so its sessions are
   * told what an earlier broker's store kept was lost; the next broker that opens the store drops it. Written off the
   * broker's thread, while the sessions are told: until it is in place, or if it never is, the next broker drops what
   * the store kept all the same (see servedSinceLastHolder).
   */
  private async retireEndedQueueStore(): Promise<void> {
    // From here on a store that opens late is closed before it changes the marker or the holder record.
    this.endedQueueGivenUp = true;
    // A directory removed while this broker ran held nothing to retire, and one created since is another broker's.
    if (!this.ownsEndedQueueRecords()) return;
    const marker = this.endedQueueRetiredMarker();
    // Written off the broker's thread under a name no broker reads, then put in place on it only while the directory is
    // still this broker's and this broker still serves it: a directory replaced during the write, or one a newer broker
    // took over meanwhile, never gets a marker that would drop its store.
    const staged = `${marker}.${process.pid}.${randomUUID()}.staged`;
    try {
      await writeFile(staged, "retired\n", { mode: 0o600, flag: "wx" });
      if (!this.ownsEndedQueueRecords()) {
        await rm(staged, { force: true }).catch(() => {});
        return;
      }
      renameSync(staged, marker);
    } catch (error) {
      await rm(staged, { force: true }).catch(() => {});
      console.error(
        `Intercom broker could not mark its store of messages for subagents that ended as retired: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Set once this broker gave up the store of messages for subagents that ended and keeps that queue in memory. */
  private endedQueueGivenUp = false;

  /**
   * Whether this broker may still write the ended-child queue's marker and holder record: its Intercom directory is the
   * one it created, and its pid file still names it (no newer broker took the directory over).
   */
  private ownsEndedQueueRecords(): boolean {
    return this.holdsIntercomDirectory() && this.readPidFile() === process.pid;
  }

  /**
   * Durable wake queue: what an earlier broker kept is taken up again. Messages the delivered-message authority shows
   * reached their subagent are done; failures waiting for their sender wait on; the rest join their subagent's queue,
   * in order, under their owner (asked to wake it when it reports it again) or waiting for it to come back.
   */
  private restoreEndedQueue(restored: RestoredEndedQueues): void {
    this.wakeBudget.restore(restored.budget);
    const { queues, delivered, ownerless, routed } = restored;
    for (const { held } of delivered) {
      const sender = this.queuedSenderOf(held);
      if (sender !== undefined) writeMessageIfOpen(sender.socket, { type: "delivered", messageId: held.messageId });
    }
    this.endedQueue.settled(delivered.map(({ held }) => held.messageId));
    this.failQueuedForWake(
      ownerless.map(({ held, childName }) => ({
        held,
        childName,
        reason: notResumedReason(childName, "the session that launched it disconnected before it was resumed"),
      })),
    );
    const liveOwner = (host: string): string | undefined => {
      for (const session of this.sessions.values())
        if (session.registrationReturnAddress === host && session.hostedBy === undefined) return session.info.id;
      return undefined;
    };
    for (const wake of this.departedChildren.restore(queues, liveOwner)) this.wakeEndedChildOwner(wake);
    void this.holdKeptAgain(routed);
    // A released child its owner reserved again before its messages were loaded takes them over now.
    for (const { ownerSessionId, childName } of this.departedChildren.restoredReleased())
      if (this.restoringRecipients.releasedOwner(childName) === ownerSessionId)
        this.adoptRestoredReleased(ownerSessionId, childName);
    for (const session of [...this.sessions.values()]) {
      // A sender connected already is told what failed while it was away.
      for (const failure of this.endedQueue.takeFailures(session.registrationReturnAddress, session.info.id))
        this.tellKeptFailure(session, failure);
      // A subagent registered already takes what was kept for it.
      if (session.supervisorId === undefined || session.registrationName === undefined) continue;
      const sends = this.departedChildren.registered(
        session.registrationName,
        sessionGroups(session.info),
        session.supervisorId,
        session.info.id,
      );
      for (const send of sends.filter(isQueuedForWake))
        this.dispatchQueuedForWake(send, session.registrationName, session.info.id);
      this.dispatchHeldSends(sends.filter((send) => !isQueuedForWake(send)));
    }
  }

  /** Durable wake queue: tell a sender that its queued message failed while it was away. */
  private tellKeptFailure(sender: ConnectedSession, failure: KeptFailure): void {
    const from: SessionInfo = {
      id: failure.target,
      name: failure.childName,
      cwd: sender.info.cwd,
      model: "",
      pid: 0,
      startedAt: Date.now(),
      lastActivity: Date.now(),
    };
    writeMessageIfOpen(
      sender.socket,
      messageFrameFor(sender, from, {
        id: `wake-failed:${failure.messageId}`,
        timestamp: Date.now(),
        replyTo: failure.messageId,
        replyError: failure.reason,
        content: { text: failure.reason },
      }),
    );
    this.endedQueue.settled([failure.messageId]);
  }

  /**
   * #5999: tell the sender its message is queued for a subagent being resumed, or paused, and why (`target`); nothing it
   * waits on is held.
   */
  private answerQueuedForWake(held: HeldSend, target: string, kept?: Promise<unknown>): void {
    detachSend(held.clientMessage);
    const attempt = held.attemptId === undefined ? {} : { attemptId: held.attemptId };
    const queued = () =>
      writeMessageIfOpen(held.socket, { type: "queued", messageId: held.messageId, ...attempt, target, position: 1 });
    if (kept === undefined) {
      queued();
      return;
    }
    // Durable wake queue: answered once the message is kept; an outcome that came first is its answer instead.
    const answerEarly = (early: NonNullable<ReturnType<DurableEndedQueue["takeEarly"]>>) =>
      writeMessageIfOpen(
        held.socket,
        early.kind === "delivered"
          ? { type: "delivered", messageId: held.messageId, ...attempt }
          : { type: "delivery_failed", messageId: held.messageId, ...attempt, reason: early.reason },
      );
    void kept.then(
      () => {
        crashPoint(ENDED_QUEUE_KEPT);
        const early = this.endedQueue.takeEarly(held.messageId);
        if (early === undefined) queued();
        else answerEarly(early);
      },
      (error: unknown) => {
        const early = this.endedQueue.takeEarly(held.messageId);
        if (this.departedChildren.unqueue(held)) {
          const why = error instanceof Error ? error.message : String(error);
          writeMessageIfOpen(held.socket, {
            type: "delivery_failed",
            messageId: held.messageId,
            ...attempt,
            // The store had no room left for it: refused as for a full queue.
            reason:
              error instanceof EndedChildQueueFullError && error.reason !== undefined
                ? error.reason
                : `Intercom could not keep this message for ${held.clientMessage.to.trim()} until it is continued (${why}); it was not queued. Send it again.`,
          });
        } else if (early !== undefined) answerEarly(early);
        // Already on its way to the subagent: its outcome answers it.
      },
    );
  }

  /**
   * Durable deadline-bounded wake admission: row stays invisible in memory until SQLite commits.
   * - Pre-write deadline / lock failures prove non-commit and return the existing retryable failure.
   * - Mid-write / mid-commit deadlines or generic commit failures return `outcomeUnknown: true` (never retry-safe).
   * - Post-commit live delivery targets strictly `outcome.targetSessionId` (never re-resolving by bare selector).
   */
  private answerCommittingWake(
    held: HeldSend,
    target: string,
    kept: Promise<DurableWakeCommitOutcome>,
    deadlineAt: number,
  ): void {
    detachSend(held.clientMessage);
    const attempt = held.attemptId === undefined ? {} : { attemptId: held.attemptId };
    let answered = false;
    const remainingMs = Math.max(0, deadlineAt - performance.now());
    const deadlineTimer = setTimeout(() => {
      this.committingWakeTimers.delete(deadlineTimer);
      if (answered) return;
      answered = true;
      writeMessageIfOpen(held.socket, {
        type: "delivery_failed",
        messageId: held.messageId,
        ...attempt,
        reason: DELIVERY_NOT_CONFIRMED_REASON,
        outcomeUnknown: true,
      });
    }, remainingMs);
    deadlineTimer.unref?.();
    this.committingWakeTimers.add(deadlineTimer);
    const clearDeadlineTimer = (): void => {
      clearTimeout(deadlineTimer);
      this.committingWakeTimers.delete(deadlineTimer);
    };
    void kept.then(
      (outcome) => {
        const from = senderAtReceipt(held.clientMessage as SendClientMessage);
        const prior = from === undefined ? "unknown" : this.queuedMessageKnown(held, from);
        if (outcome.status === "gone") {
          this.endedQueue.takeEarly(held.messageId);
          // Honor matching prior accepted-delivery / uncertain evidence BEFORE reporting definitive `gone`
          // (deleting this retry's freshly inserted queue row does not undo an earlier delivery).
          if (prior === "delivered" || prior === "uncertain") {
            clearDeadlineTimer();
            this.endedQueue.settled([held.messageId]);
            if (!answered) {
              answered = true;
              writeMessageIfOpen(
                held.socket,
                prior === "delivered"
                  ? { type: "delivered", messageId: held.messageId, ...attempt }
                  : {
                      type: "delivery_failed",
                      messageId: held.messageId,
                      ...attempt,
                      reason: DELIVERY_NOT_CONFIRMED_REASON,
                      outcomeUnknown: true,
                    },
              );
            }
            return;
          }
          // Delete the committed row before reporting definitive failure; report definitive `gone` ONLY on `"deleted"`
          // or `"absent"`. On `"retained"` (or if deadlineTimer fires first), report `outcomeUnknown: true`.
          void this.endedQueue.settledConfirmed(held.messageId).then((removal) => {
            clearDeadlineTimer();
            if (answered) return;
            answered = true;
            if (removal === "deleted" || removal === "absent") {
              writeMessageIfOpen(held.socket, {
                type: "delivery_failed",
                messageId: held.messageId,
                ...attempt,
                reason: outcome.reason,
              });
            } else {
              writeMessageIfOpen(held.socket, {
                type: "delivery_failed",
                messageId: held.messageId,
                ...attempt,
                reason: DELIVERY_NOT_CONFIRMED_REASON,
                outcomeUnknown: true,
              });
            }
          });
          return;
        }
        clearDeadlineTimer();
        crashPoint(ENDED_QUEUE_KEPT);
        this.endedQueue.takeEarly(held.messageId);
        // A retry of a message that already reached the subagent (its answer was lost with a broker) is answered so.
        if (prior === "delivered") {
          this.departedChildren.unqueue(held);
          this.endedQueue.settled([held.messageId]);
          if (!answered) {
            answered = true;
            writeMessageIfOpen(held.socket, {
              type: "delivered",
              messageId: held.messageId,
              ...attempt,
            });
          }
          return;
        }
        if (!answered) {
          answered = true;
          writeMessageIfOpen(held.socket, { type: "queued", messageId: held.messageId, ...attempt, target, position: 1 });
        }
        if (outcome.status === "child_live") {
          this.dispatchQueuedForWake(held, outcome.childName, outcome.targetSessionId);
        } else if (outcome.wake !== undefined) {
          this.wakeEndedChildOwner(outcome.wake);
        }
      },
      (error: unknown) => {
        clearDeadlineTimer();
        this.endedQueue.takeEarly(held.messageId);
        if (answered) return;
        answered = true;
        // Fail closed by default: only explicit proven-non-commit errors report a retryable or full-queue refusal.
        // Any uncertain commit error or unexpected post-commit finalization exception reports `outcomeUnknown: true`.
        if (
          error instanceof EndedChildQueueDeadlineError ||
          error instanceof EndedChildQueueFullError ||
          error instanceof EndedChildQueuePreWriteError
        ) {
          const why = error.message;
          writeMessageIfOpen(held.socket, {
            type: "delivery_failed",
            messageId: held.messageId,
            ...attempt,
            reason:
              error instanceof EndedChildQueueFullError && error.reason !== undefined
                ? error.reason
                : `Intercom could not keep this message for ${held.clientMessage.to.trim()} until it is continued (${why}); it was not queued. Send it again.`,
          });
          return;
        }
        writeMessageIfOpen(held.socket, {
          type: "delivery_failed",
          messageId: held.messageId,
          ...attempt,
          reason: DELIVERY_NOT_CONFIRMED_REASON,
          outcomeUnknown: true,
        });
      },
    );
  }

  /** #5999: ask the owner to resume its ended child for the messages now queued for it. */
  private wakeEndedChildOwner(wake: EndedChildWakeRequest): void {
    const owner = this.sessions.get(wake.ownerSessionId);
    if (owner === undefined) return;
    writeMessageIfOpen(owner.socket, {
      type: "ended_child_wake",
      childName: wake.childName,
      ...(wake.childId === undefined ? {} : { childId: wake.childId }),
      wakeId: wake.wakeId,
      from: wake.waker,
      depth: wake.depth,
      ...(wake.messageText === undefined ? {} : { messageText: wake.messageText }),
    });
  }

  /**
   * #5999: messages queued for a wake that will not reach their subagent. Their senders were already answered, so each
   * is told as a delivery failure of that message, from the subagent it was for: an ask fails, a send shows the failure.
   * A sender that is gone has nobody left to tell.
   */
  private failQueuedForWake(failures: readonly EndedChildWakeFailure[]): void {
    for (const failure of failures) {
      const { held, childName } = failure;
      // Durable wake queue: one an earlier broker had handed over may have reached the subagent: its failure says so.
      const reason = isMaybeDelivered(held) ? mayHaveReachedReason(childName, failure.reason) : failure.reason;
      // Durable wake queue: a sender not answered `queued` yet gets the failure as its answer.
      if (this.endedQueue.settleEarly(held.messageId, { kind: "failed", reason })) {
        this.endedQueue.settled([held.messageId]);
        continue;
      }
      const sender = this.queuedSenderOf(held);
      if (sender === undefined) {
        // One that is away is told when it is back, if the queue outlives this broker.
        const addressed = held.clientMessage.logicalTarget;
        this.endedQueue.keepFailure(held, {
          messageId: held.messageId,
          reason,
          target: (typeof addressed === "string" ? addressed : held.clientMessage.to).trim(),
          childName,
        });
        continue;
      }
      this.endedQueue.settled([held.messageId]);
      const addressed = held.clientMessage.logicalTarget;
      const from: SessionInfo = {
        id: (typeof addressed === "string" ? addressed : held.clientMessage.to).trim(),
        name: childName,
        cwd: sender.info.cwd,
        model: "",
        pid: 0,
        startedAt: Date.now(),
        lastActivity: Date.now(),
      };
      writeMessageIfOpen(
        sender.socket,
        messageFrameFor(sender, from, {
          id: `wake-failed:${held.messageId}`,
          timestamp: Date.now(),
          replyTo: held.messageId,
          replyError: reason,
          content: { text: reason },
        }),
      );
    }
  }

  /**
   * #5999: the session to tell about a message queued for a subagent's wake: its sender on the connection that sent it,
   * or, once that connection is gone, the sender's session back under the same return address.
   */
  private queuedSenderOf(held: HeldSend): ConnectedSession | undefined {
    const sender = this.sessions.get(held.senderId);
    if (sender !== undefined && sender.socket === held.socket) return sender;
    // Durable wake queue: a send an earlier broker took is its sender's under the same id and return address.
    if (
      isRestoredSend(held) &&
      sender !== undefined &&
      sender.hostedBy === undefined &&
      sender.registrationReturnAddress === held.senderReturnAddress
    )
      return sender;
    if (held.senderReturnAddress === undefined) return undefined;
    for (const session of this.sessions.values())
      if (session.registrationReturnAddress === held.senderReturnAddress && session.hostedBy === undefined) return session;
    return undefined;
  }

  /** #4639: a subagent whose session is gone: hold the send for its return or its owner's verdict, or refuse it with why. */
  private holdForDepartedChild(
    held: HeldSend,
    target: string,
    sender: HoldSender,
    canHold: boolean,
    wakeSender?: WakeSender,
  ): boolean {
    const admission = this.departedChildren.admit(target, sender, held, canHold, wakeSender);
    if (admission.kind === "none") return false;
    if (admission.kind === "refused") this.refuseHeldSends([{ held, error: admission.error }]);
    else
      writeMessageIfOpen(held.socket, {
        type: "send_held",
        messageId: held.messageId,
        ...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
        timeoutMs: admission.timeoutMs,
      });
    return true;
  }

  private dispatchHeldSends(sends: readonly HeldSend[]): void {
    for (const send of sends) {
      if (isQueuedForWake(send)) this.dispatchQueuedForWake(send);
      else this.dispatchSend(send.socket, send.clientMessage, send.senderId);
    }
  }

  /**
   * #5999: deliver a message queued for a subagent's wake, now that the subagent `childName` registered again. Its sender
   * was answered `queued` and may be gone: it is delivered as its sender was when it was sent, and what the delivery
   * would tell the sender stays here, except a refusal, which the sender gets as that message's delivery failure. One
   * kept while the subagent was paused is marked so, so the subagent takes it after what it is continued with.
   */
  private dispatchQueuedForWake(
    send: HeldSend,
    childName: string = send.clientMessage.to.trim(),
    targetSessionId?: string,
  ): void {
    const clientMessage = send.clientMessage as HeldSend["clientMessage"] & { message: Message };
    const message: Message = isHeldWhilePaused(send)
      ? { ...clientMessage.message, heldWhilePaused: true }
      : clientMessage.message;
    const dispatchedMessage =
      targetSessionId !== undefined
        ? retargetSendToSessionId(clientMessage, targetSessionId, message)
        : (() => {
            if (isHeldWhilePaused(send)) clientMessage.message = message;
            return clientMessage;
          })();
    // An ask whose asker is away as it is dispatched: its route is kept for the asker as the subagent gets it. The
    // subagent may answer before the sender would be told it arrived, which waits for the delivery's record to be durable.
    const forgetAwayAsker =
      message.expectsReply === true && send.senderReturnAddress !== undefined && this.queuedSenderOf(send) === undefined
        ? this.pendingQuestions.keepForAwayAskerWhenRecorded(
            send.messageId,
            send.senderId,
            send.senderReturnAddress,
            () => this.queuedSenderOf(send) === undefined,
          )
        : undefined;
    const write = (socket: net.Socket, frame: BrokerMessage): boolean => {
      if (socket !== send.socket) return writeMessageIfOpen(socket, frame);
      const about = (frame as { readonly messageId?: unknown }).messageId;
      if (about !== send.messageId) return writeMessageIfOpen(socket, frame);
      if (frame.type === "delivered" || frame.type === "delivery_failed" || frame.type === "queued") {
        forgetAwayAsker?.();
        this.routedAnswered.delete(send.messageId);
      }
      if (frame.type === "delivery_failed")
        this.failQueuedForWake([{ held: send, childName, reason: frame.reason }]);
      // The sender stops keeping the message as queued: it reached the subagent.
      if (frame.type === "delivered") {
        crashPoint(ENDED_QUEUE_RECEIVED);
        const sender = this.queuedSenderOf(send);
        if (!this.endedQueue.settleEarly(send.messageId, { kind: "delivered" }) && sender !== undefined)
          writeMessageIfOpen(sender.socket, { type: "delivered", messageId: send.messageId });
        // An ask that reached its subagent while its asker is away: the reply is held for the asker, as for any ask
        // whose asker is away.
        if (sender === undefined && message.expectsReply === true && send.senderReturnAddress !== undefined)
          this.pendingQuestions.keepForAwayAsker(send.messageId, send.senderId, send.senderReturnAddress);
        this.endedQueue.settled([send.messageId]);
      }
      // A subagent whose turn its user paused saved it: it keeps it until it is continued.
      if (frame.type === "queued" && frame.target === PAUSED_LIVE_RECIPIENT_TARGET) this.endedQueue.settled([send.messageId]);
      return true;
    };
    handleBrokerSend(
      send.socket,
      dispatchedMessage,
      send.senderId,
      this.sessions,
      this.deliveredMessages,
      write,
      this.supervisorChannel,
      this.pendingQuestions,
      writeMessageWithOutcome,
      this.holdForRestoringRecipient,
      this.receipts,
      this.routeRemote,
      (sender, group) => this.canInspectSelectedGroup(sender, group),
      this.routeReleasedAskerReply,
      this.returnPathAuthority,
    );
    // Durable wake queue: written to the subagent, once its delivery record is durable; a restart before it confirms does
    // not wake it for this message. A record that could not be saved sent nothing, and its failure reached the sender.
    afterDurable(
      this.deliveredMessages,
      () => {
        if (!this.departedChildren.isQueued(send.messageId)) this.endedQueue.handedOver([send.messageId]);
        crashPoint(ENDED_QUEUE_HANDED_OVER);
      },
      () => undefined,
    );
  }

  /** #4639: refuse held sends with the typed error naming why their subagent is gone; its message is the reason. */
  private refuseHeldSends(refusals: readonly HeldSendRefusal[]): void {
    for (const { held, error, reason } of refusals) this.failHeldSendWith(held, error, reason);
  }

  private failHeldSendWith(held: HeldSend, error: IntercomRecipientGoneError, reason = error.message): void {
    writeMessageIfOpen(held.socket, {
      type: "delivery_failed",
      messageId: held.messageId,
      ...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
      reason,
      recipientError: serializeIntercomRecipientGoneError(error),
    });
  }

  /**
   * A reply or failure held for a released child's own ask wakes it within the same bounds as a message from a peer:
   * an ask brings one answer, but that answer still comes from another session. Over the rate, the wake goes out when
   * the bounds allow it; past the chain depth, it does not go out, and the answer waits for the child's next wake.
   * `chain` is the replier's; a failure Intercom gives starts none; `unknown`, for a reply whose replier's chain is not
   * known any more, wakes the child only with the chain kept for its answer, and otherwise waits for its next wake.
   */
  private wakeReleasedChildForReply(
    ownerSessionId: string,
    childName: string,
    chain?: WakeChainEvidence | "unknown",
  ): void {
    const shared = this.restoringRecipients.wakeForAnswer(ownerSessionId, childName, chain);
    if (shared !== "none") {
      if (shared !== undefined) this.wakeRestoringRecipientOwner(shared);
      return;
    }
    if (chain === "unknown") return;
    const key = departureKey(ownerSessionId, childName);
    if (this.deferredReplyWakes.has(key)) return;
    const evidence = chain ?? this.wakeBudget.captureChain(undefined);
    const verdict = this.wakeBudget.check(key, evidence);
    if (!verdict.ok) return;
    if (verdict.deferMs !== undefined && verdict.deferMs > 0) {
      // Due, it goes out only to the same connection of the owner: one that came back since asks again for itself.
      const owner = this.sessions.get(ownerSessionId);
      const timer = setTimeout(() => {
        if (this.deferredReplyWakes.get(key) !== timer) return;
        this.deferredReplyWakes.delete(key);
        if (owner === undefined || this.sessions.get(ownerSessionId) !== owner) return;
        this.wakeReleasedChildForReply(ownerSessionId, childName, evidence);
      }, Math.min(verdict.deferMs, 2 ** 31 - 1));
      timer.unref();
      this.deferredReplyWakes.set(key, timer);
      return;
    }
    this.wakeBudget.commit(key, verdict.depth);
    this.restoringRecipients.noteWakeSent(ownerSessionId, childName, verdict.depth);
    this.wakeRestoringRecipientOwner({ ownerSessionId, childName });
  }

  /** The wake bounds of ended children, for released ones, counted under the same keys. */
  private releasedWakeBudget(): ReleasedWakeBudget {
    return {
      captureChain: (senderKey) => this.wakeBudget.captureChain(senderKey),
      check: (owner, child, chain) => this.wakeBudget.check(departureKey(owner, child), chain),
      commit: (owner, child, depth) => this.wakeBudget.commit(departureKey(owner, child), depth),
      awoke: (owner, child, depth) => this.wakeBudget.awoke(departureKey(owner, child), depth),
      moved: (from, to, child) => this.wakeBudget.moveKey(departureKey(from, child), departureKey(to, child)),
      chainOfSender: (sender) =>
        this.wakeBudget.captureChain(
          sender.supervisorId !== undefined && sender.registrationName !== undefined
            ? departureKey(sender.supervisorId, sender.registrationName)
            : undefined,
        ),
      chainRemainingMs: (chain) => this.wakeBudget.remainingMs(chain),
      chainFrom: (depth, remainingMs) => this.wakeBudget.chainFrom(depth, remainingMs),
    };
  }

  /** #4326: the child is released; its owner rehydrates it, and it takes the held sends in order when it registers. */
  private wakeRestoringRecipientOwner(wake: RestoringRecipientWake): void {
    const owner = this.sessions.get(wake.ownerSessionId);
    if (owner === undefined) return;
    const written = writeMessageIfOpen(owner.socket, {
      type: "restoring_recipient_wake",
      childName: wake.childName,
      ...(wake.capability === undefined ? {} : { capability: wake.capability }),
    });
    // A released child's wake went out: a send held for it whose hold runs out waits for it, answered `queued`.
    if (written && wake.capability === undefined) this.restoringRecipients.wakeWentOut(wake.ownerSessionId, wake.childName);
  }

  private reserveRestoringRecipient(
    key: string,
    ownerSessionId: string,
    childName: string,
    group: string,
    aliases: readonly string[],
    options: { readonly dormant: boolean; readonly wake?: boolean; readonly replaceAliases?: true; readonly holdMs?: number; readonly releaseOrder?: number },
  ): Promise<boolean> {
    const wake = this.restoringRecipients.reserve(key, ownerSessionId, childName, group, aliases, options);
    const published = this.multiNode?.restoringReserved(key, ownerSessionId, childName, group, aliases, options.dormant, {
      wake: options.wake === true,
      ...(options.replaceAliases === true ? { replaceAliases: true } : {}),
    });
    if (wake !== undefined) this.wakeRestoringRecipientOwner(wake);
    return published ?? Promise.resolve(true);
  }

  /** Resolves true once senders on other brokers can find the reservation, false while its write is retried. */
  private reserveReleasedChild(ownerSessionId: string, ownerGroup: string | undefined, child: ParsedReleasedChild, releaseOrder?: number): Promise<boolean> {
    return this.reserveRestoringRecipient(
      releasedReservationKey(child.childName),
      ownerSessionId,
      child.childName,
      normalizeGroup(child.group ?? ownerGroup),
      child.aliases,
      { dormant: true, wake: child.wake, replaceAliases: true, releaseOrder },
    );
  }

  private releasedChildrenRefusal(
    owner: ConnectedSession,
    children: readonly ParsedReleasedChild[],
  ): ReleasedChildRefusal | undefined {
    for (const child of children) {
      const refusal = this.releasedChildOwnerRefusal(owner, child.childName);
      if (refusal !== undefined) return refusal;
    }
    return undefined;
  }

  private releasedChildOwnerRefusal(requester: ConnectedSession, childName: string): ReleasedChildRefusal | undefined {
    const reservedBy = this.restoringRecipients.releasedOwner(childName);
    if (reservedBy !== undefined) return reservedBy === requester.info.id ? undefined : { code: "not_owner", childName };
    const supervisor = this.supervisorChannel.supervisorOf(childName);
    if (
      supervisor === undefined ||
      supervisor.supervisorId === requester.info.id ||
      (requester.supervisorOwnerToken !== undefined && requester.supervisorOwnerToken === supervisor.ownerToken)
    ) {
      return undefined;
    }
    return { code: "not_owner", childName };
  }

  private revokeReleasedReservation(key: string, ownerSessionId: string): void {
    const revoked = this.restoringRecipients.release(key, ownerSessionId, undefined);
    this.dispatchHeldSends(revoked?.held ?? []);
  }

  private releaseReservation(key: string, ownerSessionId: string, gone: string | undefined, refusal: string | undefined): void {
    const bounded = boundedReleaseReasons(gone, refusal);
    const childName = this.restoringRecipients.childOf(key, ownerSessionId);
    const released = this.restoringRecipients.release(key, ownerSessionId, bounded.gone, bounded.refusal);
    if (released === undefined) return;
    // #5999: what was queued for the child fails with why its owner gave it up.
    if (childName !== undefined) this.departedChildren.holdEnded(ownerSessionId, childName, released);
    this.multiNode?.restoringReleased(key, ownerSessionId, released.gone, released.refusal);
    for (const send of released.held) {
      const failure = released.gone ?? released.refusal;
      if (failure === undefined) this.dispatchHeldSends([send]);
      else if (isQueuedForWake(send))
        this.failQueuedForWake([{ held: send, childName: childName ?? send.clientMessage.to.trim(), reason: failure }]);
      else this.failHeldSend(send, failure);
    }
  }

  private failHeldSend(held: HeldSend, reason: string, reasonCode?: DeliveryFailureReasonCode): void {
    writeMessageIfOpen(held.socket, {
      type: "delivery_failed",
      messageId: held.messageId,
      ...(held.attemptId === undefined ? {} : { attemptId: held.attemptId }),
      reason,
      ...(reasonCode === undefined ? {} : { reasonCode }),
    });
  }

  /** #4996: a released subagent's ask refused a reply route at capacity fails to the subagent, never silently. */
  private failRefusedReleasedRoute(route: RefusedReleasedAskerRoute): void {
    failRefusedReleasedAsk(route, {
      pendingQuestions: this.pendingQuestions,
      replier: this.sessions.get(route.replierSessionId)?.info,
      askerReturnAddress:
        this.sessions.get(route.askerSessionId)?.registrationReturnAddress ??
        this.sessionIdReclaim.retiredReturnAddress(route.askerSessionId),
      wake: (wake) => this.afterDeparture(() => this.wakeReleasedChildForReply(wake.ownerSessionId, wake.childName)),
    });
  }

  /** #4996: asks the away recipient's full queue could not keep fail at once to their connected askers, never silently. */
  private failAwayQueueFull(questions: readonly PendingQuestion[], recipient: SessionInfo): void {
    const reason = awayQueueFullReason(recipient.name ?? recipient.id);
    for (const question of questions) {
      const asker = this.sessions.get(question.senderSessionId);
      if (asker === undefined) continue;
      // #5004: held until the asker saved it, like a reply, and sent once this departure is saved.
      deliverAskFailure({
        asker,
        question,
        from: recipient,
        id: `away-queue-full:${question.messageId}`,
        reason,
        pending: this.pendingQuestions,
        write: this.writeAfterDeparture,
      });
    }
  }

  /** Whether `sessionId` is connected and proves the kept return address (an empty one proves nothing to match). */
  private isConnectedAs(sessionId: string, returnAddress: string): boolean {
    const session = this.sessions.get(sessionId);
    return session !== undefined && (returnAddress === "" || session.registrationReturnAddress === returnAddress);
  }

  /**
   * `peer`: the recipient that ended, when it is known; otherwise each question's recipient is named by `peerName` (a
   * released subagent's name), or by its id.
   */
  private failParkedQuestions(questions: readonly PendingQuestion[], peer?: SessionInfo, peerName?: string): void {
    for (const question of questions) {
      const asker = this.sessions.get(question.senderSessionId);
      if (asker === undefined) continue;
      const from: SessionInfo = peer ?? {
        id: question.targetSessionId, ...(peerName === undefined ? {} : { name: peerName }),
        cwd: "", model: "", pid: 0, startedAt: 0, lastActivity: Date.now(),
      };
      // #5004: held until the asker saved it, like a reply; a client that does not confirm saves gets the notice.
      deliverAskFailure({
        asker,
        question,
        from,
        id: `ended:${question.messageId}`,
        reason: `Session "${from.name ?? from.id}" ended before replying`,
        pending: this.pendingQuestions,
        write: this.writeAfterDeparture,
        legacy: {
          type: "peer_disconnected", replyTo: question.messageId, peerSessionId: question.targetSessionId,
          ...(from.name === undefined ? {} : { peerName: from.name }),
        },
      });
    }
  }

  /**
   * #4992: the asks to the owner's released subagents that wait kept (an away asker's, or any after a broker restart)
   * end with the owner, or with `childName` when it is dropped: each asker gets one failed-ask message, held until it
   * saves it, and written now when it is connected.
   */
  private failParkedKept(ownerSessionId: string, childName?: string): void {
    for (const held of this.pendingQuestions.failParkedKept(ownerSessionId, childName)) {
      const asker = [...this.sessions.values()].find(
        (session) => session.registrationReturnAddress === held.askerReturnAddress,
      );
      if (asker === undefined) continue;
      // #4996: told once the departure in progress, if any, is saved.
      this.writeAfterDeparture(asker.socket, { type: "message", from: held.from, message: held.message });
      if (!asker.acknowledgesReceipt) this.pendingQuestions.releaseHeld(held.message.id, held.askerReturnAddress);
    }
  }

  /** #4639: a session back after its connection closed takes over what its host session kept: released children and answers. */
  private adoptOrphans(ownerSessionId: string, owner: ConnectedSession): void {
    this.restoringRecipients.adoptOrphans(ownerSessionId, owner.registrationReturnAddress);
    this.dispatchHeldSends(this.departedChildren.adoptOrphans(ownerSessionId, owner.registrationReturnAddress));
  }

  private isTopLevel(session: ConnectedSession | undefined): boolean {
    return session !== undefined && session.supervisorId === undefined && session.hostedBy === undefined;
  }

  /**
   * #4751: asks wait here for their away peer. #4997: with multi-node routing that peer may come back on another
   * broker, so the asks between two top-level sessions also move to the shared state, which either broker answers.
   */
  private keepAwayRoutes(
    departed: ConnectedSession,
    questions: readonly PendingQuestion[],
    senderReturnAddress?: string,
    /** `recipient`: the departed session is their recipient, whose away queue is capped (#4996). */
    away: "asker" | "recipient" = "asker",
  ): PendingQuestion[] {
    // An ask whose other peer is away too, or is a subagent, stays this broker's alone, as before.
    const movable = new Set(
      this.multiNode === undefined || !this.isTopLevel(departed)
        ? []
        : questions.filter((question) =>
            [question.senderSessionId, question.targetSessionId].every(
              (id) => id === departed.info.id || this.isTopLevel(this.sessions.get(id)),
            ),
          ),
    );
    // Kept, and marked movable, in the write that removes their live routes, so a crash before the shared write
    // leaves them to move once this broker is back.
    const isMovable = (question: PendingQuestion) => movable.has(question);
    const refused =
      away === "recipient"
        ? this.pendingQuestions.keepDormantForRecipient(questions, isMovable)
        : (this.pendingQuestions.keepDormant(questions, senderReturnAddress, isMovable), []);
    // #4996: one the recipient's full away queue refused is failed to its asker, not moved.
    void this.multiNode?.publishAwayRoutes([...movable].filter((question) => !refused.includes(question)));
    return refused;
  }

  /** `ended`: the session said goodbye, so it is not coming back; otherwise its connection only dropped. */
  /**
   * #5607: another live registration of the same session owns this session's id across nodes: it leaves here as if its
   * connection dropped, and its client reconnects and gets a fresh id. A hosted session goes alone; its host stays.
   */
  private fenceSession(
    session: BrokerConnectedSession,
    reason: "lost" | "reclaimed" = "lost",
    handoff?: { readonly sessionId: string; readonly handoff: string },
  ): void {
    const id = session.info.id;
    if (this.sessions.get(id) !== session) return;
    console.error(
      reason === "lost"
        ? `Intercom session ${id} does not hold its id in shared storage, which gives it to another session or registration; this registration reconnects with a fresh id`
        : `Intercom session ${id} reconnects to take back the id it asked for, which its earlier registration no longer holds`,
    );
    this.disconnectSession(id);
    if (session.hostedBy === undefined) {
      // #5607: a session moved back to the id it awaited is given the hand-over that takes it, then disconnected.
      if (handoff !== undefined) {
        writeMessageIfOpen(session.socket, { type: "id_handoff", sessionId: handoff.sessionId, handoff: handoff.handoff });
        session.socket.end();
      } else session.socket.destroy();
    }
    this.scheduleShutdownCheck();
  }

  /**
   * `recipient` confirms no more saves: whoever waits for it to confirm one hears now, unless another registration of
   * the same identity that confirms saves is still here to confirm it.
   */
  private endReceiptWaitsOn(recipient: ConnectedSession, reason: string): void {
    const identity = deliveryTargetIdentity(recipient);
    const stillHere = [...this.sessions.values()].some(
      (session) =>
        session !== recipient &&
        session.acknowledgesReceipt === true &&
        session.leaving !== true &&
        deliveryTargetIdentity(session) === identity,
    );
    if (!stillHere) this.receipts.endSenderWaitsFor(identity, reason);
  }

  private disconnectSession(sessionId: string, ended = false): void {
    // A hosted session's departure joins its host's: its outcomes go out when the host's departure is saved.
    if (this.departureOutcomes !== undefined) {
      this.departSession(sessionId, ended);
      return;
    }
    // #4996: what a departure keeps, holds and forgets durably (possibly thousands of asks) is one transaction. What it
    // tells askers goes out only once that is saved: a crash before then undoes the decision, which the next broker
    // makes again, so an asker is never told of an outcome that did not happen.
    const outcomes: Array<() => void> = [];
    this.departureOutcomes = outcomes;
    try {
      this.pendingQuestions.batch(() => this.departSession(sessionId, ended));
    } finally {
      this.departureOutcomes = undefined;
    }
    for (const tell of outcomes) tell();
  }

  /** #4996: what a departure tells askers, collected while it is saved; undefined outside a departure. */
  private departureOutcomes: Array<() => void> | undefined;

  /** #4996: tell an asker now, or, during a departure, once the departure is saved. */
  private afterDeparture(tell: () => void): void {
    if (this.departureOutcomes === undefined) tell();
    else this.departureOutcomes.push(tell);
  }

  /** #4996: a frame to an asker, written once the departure in progress, if any, is saved. */
  private readonly writeAfterDeparture = (socket: net.Socket, frame: BrokerMessage): void => {
    this.afterDeparture(() => writeMessageIfOpen(socket, frame));
  };

  private departSession(sessionId: string, ended: boolean): void {
    const departed = this.sessions.get(sessionId);
    if (!departed) return;
    // #4642: the sessions a connection hosts leave with it, and a hosted session leaves its host's index.
    for (const hostedId of [...(this.hostedSessions.get(sessionId) ?? [])]) this.disconnectSession(hostedId);
    this.hostedSessions.delete(sessionId);
    if (departed.hostedBy !== undefined) this.hostedSessions.get(departed.hostedBy)?.delete(sessionId);

    this.restoringRecipients.dropSender(sessionId);
    this.departedChildren.dropSender(sessionId);
    // A session that ended for good takes its return paths with it, both ways: a later session given its id or name
    // inherits nothing, nor does a receipt that arrives later for what it sent. One that is only away keeps them for
    // when it registers again under the same identity. Paths belong to the identity, so while another registration of
    // it (a duplicate) is live, here or, with multi-node routing, on another broker, they stay with that one.
    const departedIdentity = returnPathParty(departed).identity;
    if (ended && departedIdentity !== undefined && !this.identityLiveHere(departed, departedIdentity)) {
      const multiNode = this.multiNode;
      if (multiNode === undefined) this.returnPaths.revoke(departedIdentity);
      else
        void multiNode.identityPresentElsewhere(departedIdentity).then((present) => {
          if (!present) this.returnPaths.revoke(departedIdentity);
        });
    }
    // #3760: a departed owner restores nothing more; what it held goes through ordinary routing once it is gone.
    // #4639: a session whose connection closes while it keeps released children keeps them: sends to them are held
    // until its host session connects again and reserves them.
    const unrestored = this.restoringRecipients.dropOwner(sessionId, departed.registrationReturnAddress);
    const unreserved = this.departedChildren.dropOwner(sessionId, departed.registrationReturnAddress, ended);
    this.failParkedQuestions(this.pendingQuestions.takeParkedForOwner(sessionId));
    this.failParkedKept(sessionId);

    // Each ask keeps its live record until what replaces it is written, so a crash in between loses none.
    const unanswered = this.pendingQuestions.takeForSender(sessionId, { keepLiveRecords: true });
    crashPoint(DEPARTURE_ASKS_TAKEN);
    if (departed.supervisorId !== undefined && departed.registrationName !== undefined) {
      // #4765: an ask kept while its recipient was away waits on the owner's route too, so the recipient's later end
      // fails it through the owner, which wakes the subagent. It stays kept under the subagent's own return address as
      // well, so a broker restart or a subagent back without its owner still gets the failure, held for it alone.
      this.releasedAskerReplies.keep(
        { sessionId, childName: departed.registrationName },
        [...unanswered, ...this.pendingQuestions.dormantForReleasedAsker(sessionId)],
        this.restoringRecipients.releasedOwner(departed.registrationName),
      );
      this.pendingQuestions.markAwayAsker(sessionId, departed.registrationReturnAddress);
      this.pendingQuestions.keepReleasedAsker(
        departed.registrationReturnAddress,
        this.restoringRecipients.releasedOwner(departed.registrationName) ?? departed.supervisorId,
        departed.registrationName,
      );
      // A kept route rewrote its ask's live record; one it did not keep has no record left to wait on.
      this.pendingQuestions.forgetLive(unanswered.filter((question) => !this.releasedAskerReplies.holds(question)));
    } else if (departed.supervisorId === undefined && !ended) {
      // #4751: an ask has no expiry and survives its asker's restart or release: the route waits for the asker.
      this.keepAwayRoutes(departed, unanswered, departed.registrationReturnAddress);
      this.pendingQuestions.markAwayAsker(sessionId, departed.registrationReturnAddress);
      this.pendingQuestions.forgetLive(unanswered);
    } else {
      this.pendingQuestions.forgetLive(unanswered);
    }
    this.releasedAskerReplies.dropOwner(sessionId);
    for (const [messageId, pending] of [...this.releasedReplyAcks]) {
      if (pending.ownerSessionId === sessionId || (departed.hostedBy === undefined && pending.socket === departed.socket)) {
        this.settleReleasedReply(messageId, "uncertain");
      }
    }
    const childName = departed.registrationName;
    const releasedOwner = childName === undefined ? undefined : this.restoringRecipients.releasedOwner(childName);
    const parked = childName !== undefined && releasedOwner !== undefined && releasedOwner === departed.supervisorId;
    if (parked) {
      this.pendingQuestions.parkTarget(sessionId, childName, releasedOwner);
    } else if (!ended && departed.supervisorId === undefined && departed.hostedBy === undefined) {
      // #4751: a recipient whose connection dropped without ending its session may restart; its asks stay pending.
      // Each ask keeps its live record until its away record is written, so a crash in between loses none. #4996: one
      // its recipient's full away queue refuses fails to its connected asker at once.
      const askedOfIt = this.pendingQuestions.takeForTarget(sessionId, { keepLiveRecords: true });
      crashPoint(DEPARTURE_ASKS_TO_IT_TAKEN);
      const refused = this.keepAwayRoutes(departed, askedOfIt, undefined, "recipient");
      this.pendingQuestions.forgetLive(askedOfIt);
      this.failAwayQueueFull(refused, departed.info);
    } else {
      if (ended) {
        // #4751: an away asker's ask to it fails with a message held until the asker is back; a session that ended
        // for good is waited for by nothing.
        const reason = `Session "${departed.info.name ?? sessionId}" ended before replying`;
        // #4997: with multi-node routing, an ask that moves to the shared state is failed there, once, on any broker.
        this.pendingQuestions.failDormantForTarget(
          departed.info,
          reason,
          "recipient-ended",
          departed.registrationReturnAddress,
          this.multiNode !== undefined,
        );
        this.failReleasedAsksTo(departed.info, departed.socket, reason, "recipient-ended");
        if (departed.supervisorId === undefined)
          this.pendingQuestions.dropAway(departed.registrationReturnAddress);
      }
      this.failParkedQuestions(this.pendingQuestions.takeForTarget(sessionId, { ended: departed.info }), departed.info);
      if (ended) crashPoint(DEPARTURE_ASKS_TO_IT_FAILED);
    }
    // #4639: a subagent that left without being released: hold sends to it until it is back or its owner says why. An
    // owner already away says so through its host session when it is back.
    const ownerAway = departed.supervisorId !== undefined && !this.sessions.has(departed.supervisorId);
    if (
      !parked &&
      childName !== undefined &&
      departed.supervisorId !== undefined &&
      (!ownerAway || departed.supervisorReturnAddress !== undefined)
    ) {
      const aliases = [sessionId, departed.registrationReturnAddress].filter((alias): alias is string => alias !== undefined);
      unreserved.push(...this.departedChildren.depart({
        ownerSessionId: departed.supervisorId,
        childName,
        group: normalizeGroup(departed.registrationGroup),
        aliases,
        ...(ownerAway && departed.supervisorReturnAddress !== undefined
          ? { ownerHostSession: departed.supervisorReturnAddress }
          : {}),
      }));
    }

	this.sessions.delete(sessionId);
	if (departed.hostedBy === undefined) this.presenceFanout.forget(departed.socket);
	this.multiNode?.sessionLeft(departed, parked ? { ownerSessionId: releasedOwner, childName } : undefined, ended);
	this.sessionIdReclaim.retire(sessionId, departed.registrationReturnAddress);
	if (isAgentRecipient(departed.info)) this.broadcastToMemberships({ type: "session_left", sessionId }, sessionGroups(departed.info), sessionId);
	this.dispatchHeldSends(unrestored);
	for (const send of unreserved) this.dispatchSend(send.socket, send.clientMessage, send.senderId);
	}
  private replaceReach(session: ConnectedSession, reach: IntercomReachPolicy): void {
    const reachedBefore = this.reachedSessionIds(session);
    replaceSessionReach(
      this.sessions,
      (target, message) => writeMessageIfOpen(target, message),
      session,
      reach,
      (peer, changed) => this.presenceFanout.queue(peer, changed.info.id),
    );
    const reachedAfter = this.reachedSessionIds(session);
    for (const id of reachedAfter) {
      const reached = this.sessions.get(id);
      if (!reachedBefore.has(id) && reached !== undefined)
        writeMessageIfOpen(session.socket, { type: "session_joined", session: reached.info });
    }
    for (const id of reachedBefore) {
      if (!reachedAfter.has(id)) writeMessageIfOpen(session.socket, { type: "session_left", sessionId: id });
    }
    this.multiNode?.sessionUpdated(session);
  }

  private reachedSessionIds(session: ConnectedSession): Set<string> {
    const reached = new Set<string>();
    for (const [id, peer] of this.sessions) {
      if (id !== session.info.id && isAgentRecipient(peer.info) && reachesSession(session, peer.info)) reached.add(id);
    }
    return reached;
  }

  /** Deliver a broadcast once to each session represented in any given group. */
  private broadcastToMemberships(msg: BrokerMessage, groups: ReadonlySet<string>, exclude?: string): void {
    for (const [id, session] of this.sessions) {
      // #4642: a hosted session shares its host's socket and needs no copy of its own.
      if (session.hostedBy !== undefined) continue;
      if (id !== exclude && reachesGroups(session, groups)) {
        writeMessageIfOpen(session.socket, msg);
      }
    }
  }

  /** The pid file as the broker before this one left it: the pid it names, and the start identity it carries. */
  private readPidRecord(): { readonly pid?: string; readonly identity?: string } {
    try {
      return readPidPublication(readFileSync(PID_PATH).toString("utf8"));
    } catch {
      return {};
    }
  }

  private readPidFile(): number | undefined {
    try {
      const pid = Number.parseInt(readFileSync(PID_PATH).toString("utf8").trim(), 10);
      return Number.isFinite(pid) ? pid : undefined;
    } catch {
      return undefined;
    }
  }

  /** Record that this broker has entered shutdown so concurrent clients classify drops during drain as retiring. */
  private markRetiringIfOwned(): void {
    if (!this.holdsIntercomDirectory() || this.readPidFile() !== process.pid) return;
    const start = processStart(process.pid);
    const line = start === undefined || start === "" ? `${process.pid}` : `${process.pid} ${start}`;
    try {
      writeFileWholeSync(RETIRING_PATH, `${line}\n${Date.now()}\n`, { mode: 0o600 });
    } catch {
      // Refusal frames and pid unlink remain authoritative if the marker cannot be written.
    }
  }

  /**
   * Refuse an unanswered registration with `RETIRING_REFUSAL`, end its socket synchronously so no later callback
   * writes a second outcome frame, and track its flush so `exitAfterShutdown` does not cut it short.
   */
  private refuseRetiring(socket: net.Socket): void {
    if (isHoldingWrites(socket)) discardHeldWrites(releaseHeldWrites(socket));
    if (socket.destroyed || socket.writableEnded) return;
    writeMessageIfOpen(socket, RETIRING_REFUSAL);
    if (socket.destroyed || socket.writableEnded) return;
    const flushed = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        socket.off("close", finish);
        socket.off("error", finish);
        resolve();
      };
      socket.once("close", finish);
      socket.once("error", finish);
      socket.end(finish);
    });
    this.retiringRefusals.add(flushed);
    void flushed.finally(() => this.retiringRefusals.delete(flushed));
  }

  /** Unlink the pid file and retiring marker only while this process still owns PID_PATH. */
  private unlinkRuntimeFilesIfOwned(): void {
    if (this.readPidFile() !== process.pid) return;
    try {
      unlinkSync(PID_PATH);
    } catch {
      // The PID file may already be gone if startup never completed.
    }
    try {
      unlinkSync(RETIRING_PATH);
    } catch {
      // No retiring marker was written or it was already removed.
    }
  }

  private shutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.markRetiringIfOwned();
    console.log("Broker shutting down");
    // Registrations held while the first one's files are made ready are refused now, as one arriving now is, so their
    // clients register with the replacement instead of waiting for this broker to exit.
    if (this.heldInput !== undefined) this.releaseHeldInput();

    for (const session of this.sessions.values()) {
      // A registration still waiting for its presence write has been taken but not answered, and its frames are held
      // behind the `registered` it is owed. It gets the same refusal a registration arriving now gets: the held
      // frames go (each confirmed write reports `false`, as for a session that is gone) and the refusal is written
      // before the socket ends, so its client registers with the replacement instead of finding the socket closed.
      if (isHoldingWrites(session.socket)) {
        this.refuseRetiring(session.socket);
      } else {
        session.socket.end();
      }
    }
    for (const socket of new Set([...this.claimingSessionIds, ...this.settlingRegistrations])) {
      this.refuseRetiring(socket);
    }
    this.claimingSessionIds.clear();
    this.settlingRegistrations.clear();
    this.sessions.clear();
    this.hostedSessions.clear();
    this.restoringRecipients.clear();
    this.releasedAskerReplies.clear();
    this.presenceFanout.dispose();
    for (const pending of this.releasedReplyAcks.values()) clearTimeout(pending.timer);
    this.releasedReplyAcks.clear();
    this.receipts.clear();
    this.returnPaths.clearPending();
	this.deliveredMessageCache?.close();
    // The watchdog thread ends while this broker's pipe still answers its probes. On Windows, process.exit waits for
    // that thread, and the thread for its probe's connection: one made after the pipe server closed, while a session's
    // connection still holds the pipe open, finds the pipe busy and waits up to 30 s for a free instance.
    const watchdogStopped = this.watchdog?.stop() ?? Promise.resolve();
    // Give this broker's leases up so other brokers see its sessions offline at once, within a bound.
    const leasesGivenUp = this.multiNode?.close().catch(() => {}) ?? Promise.resolve();
    // #5999 durable wake queue: what is being written is written; the rows stay for the next broker.
    for (const timer of this.committingWakeTimers) clearTimeout(timer);
    this.committingWakeTimers.clear();
    const queueClosed = this.endedQueue.close();
    const drainRefusals = (): Promise<void[]> => Promise.all([...this.retiringRefusals]);
    const bound = new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_CLOSE_BOUND_MS).unref());
    void Promise.race([
      Promise.all([watchdogStopped, leasesGivenUp, queueClosed]).then(drainRefusals),
      bound,
    ]).finally(() => this.exitAfterShutdown());
  }

  private async exitAfterShutdown(): Promise<never> {
    // Windows named pipes are not path-unlinked on close, so a successor's pipe is never at risk.
    if (process.platform === "win32") {
      this.unlinkRuntimeFilesIfOwned();
      this.server.close();
      this.recordCleanExit();
      process.exit(0);
    }
    // A broker whose Intercom directory was removed, or created again by a later broker, leaves it alone: it takes no
    // lock there, and process.exit closes its socket's fd without unlinking the path.
    if (!this.holdsIntercomDirectory()) process.exit(0);
    // Node unlinks a Unix socket path on server.close() even after a successor rebound that path. The close happens
    // only under the socket lock every starting broker holds until it listens, and only while the pid file and the
    // socket inode are still this broker's (#5040); otherwise process.exit closes the fd without unlinking the path.
    // The lock this broker took to start is handed on first, so it never waits for itself; within the shutdown bound, or
    // the broker exits without taking the lock again or unlinking anything, as one whose directory is gone does.
    const handedOn = await Promise.race([
      this.startupLockReleased.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), SHUTDOWN_CLOSE_BOUND_MS).unref()),
    ]);
    if (!handedOn) process.exit(0);
    const release = await acquireSocketLockWithin(SHUTDOWN_CLOSE_BOUND_MS);
    const ownsRuntime = this.readPidFile() === process.pid;
    this.unlinkRuntimeFilesIfOwned();
    if (release?.held() === true && ownsRuntime && this.ownsSocketPath()) this.server.close();
    release?.();
    this.recordCleanExit();
    process.exit(0);
  }
}

// The stderr cap is already in place: `./bounded-stderr-install.js` is this file's first import.
async function startUnlessLiveBrokerAnswers(): Promise<void> {
  if (await isSocketAnswering(SOCKET_PATH)) exitBecauseLiveBrokerOwnsSocket();
  await new IntercomBroker().start();
}

void startUnlessLiveBrokerAnswers();
