import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type net from "node:net";
import { AgentWakeDispatcher, type ExtensionContext } from "@bastani/atomic";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { AwayAsks } from "../../packages/intercom/broker/away-asks.js";
import { BROKER_CONNECT_TIMEOUT_MS } from "../../packages/intercom/broker/client.js";
import { UNAUTHORIZED_REPLY_REASON } from "../../packages/intercom/broker/delivery-failure-reason.js";
import { departureKey } from "../../packages/intercom/broker/departed-children.js";
import {
	ENDED_CHILD_OWNER_AWAY_MAX_MS,
	ENDED_CHILD_WAKE_CHAIN_MAX,
	EndedChildWakeBudget,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import {
	type HeldSendPin,
	LOCAL_RETRY_LOOKUP_BOUND_MS,
	MULTI_NODE_OUTCOME_POLL_INTERVAL_MS,
	MultiNodeRouter,
	type MultiNodeRouterOptions,
	PRESENCE_REGISTRATION_BOUND_MS,
	presenceBoundAfterClaim,
	RESERVED_ID_HOLD_MS,
	type ReservationOptions,
	registrationBoundAfterClaim,
	type SavedHandoff,
	type SavedHandoffStore,
	SESSION_ID_CLAIM_BOUND_MS,
	SESSION_ID_CLAIM_PROGRESS_CAP_MS,
	SESSION_ID_OWNER_SAFE_MS,
	type SessionIdClaim,
	type SessionIdGrant,
	SHARED_STORAGE_UNAVAILABLE_REASON,
	type UnansweredSessionIdClaim,
} from "../../packages/intercom/broker/multinode-router.js";
import {
	BROKER_LEASE_RENEW_INTERVAL_MS,
	BROKER_LEASE_STALE_AFTER_MS,
	type HeldSendRequest,
	type IntercomBrokerStateStore,
	KNOWN_SESSION_RETENTION_MS,
	MAINTENANCE_INTERVAL_MS,
	OUTBOX_BACKUP_POLL_INTERVAL_MS,
	OUTBOX_CLAIM_STALE_AFTER_MS,
	type RecipientPresenceSubject,
	reservationKeyFor,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { PendingQuestionIndex } from "../../packages/intercom/broker/pending-question-index.js";
import { REGISTRATION_CONNECT_HEADROOM_MS } from "../../packages/intercom/broker/registration-bounds.js";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import { notHeldAgainReason, ownerAwayReason } from "../../packages/intercom/broker/released-queue.js";
import {
	type HeldSend,
	notWokenReason,
	RESTORING_RECIPIENT_HOLD_MS,
	type ReleasedWakeBudget,
	restoringRecipientRetryReason,
} from "../../packages/intercom/broker/restoring-recipients.js";
import {
	type BrokerConnectedSession,
	deliveryTargetIdentity,
	type RemoteSendRequest,
	senderAtReceipt,
} from "../../packages/intercom/broker/send-handler.js";
import type { BrokerOutboundFrame } from "../../packages/intercom/broker/socket-writes.js";
import { SupervisorChannelCache } from "../../packages/intercom/broker/supervisor-channel.js";
import type { WakeUpBus, WakeUpHint } from "../../packages/intercom/broker/wake-up-bus.js";
import { normalizeGroup } from "../../packages/intercom/group.js";
import type { SessionInfo } from "../../packages/intercom/types.js";
import {
	handleReleasedChildWakes,
	subagentWakeKey,
} from "../../packages/subagents/src/runs/foreground/released-children.js";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	SUBAGENT_CHILD_RELEASED_STATUS,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { databaseAnswer, STALL_PAST_BOUND_MS, stallEventLoop } from "../helpers/event-loop-stall.js";
import {
	openMemoryHeldSendFixture,
	openMemoryKnownSessionFixture,
	openMemoryLeaseStoreFixture,
	openMemoryReleasedAskFixture,
	openMemoryReplyRouteFixtures,
	openMemoryRestoringReservationFixture,
	openMemorySentMessageFixture,
	openMemoryWakeUpBusFixture,
} from "../helpers/intercom-multinode-memory-reference.js";
import { failingStorageCall, type StorageFaultPlan } from "../helpers/intercom-storage-faults.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

type FakeSocket = net.Socket & { frames: BrokerOutboundFrame[] };

const CREW = normalizeGroup("crew");

function fakeSocket(): FakeSocket {
	return { destroyed: false, writableEnded: false, frames: [] } as unknown as FakeSocket;
}

function session(name: string, group: string = CREW): BrokerConnectedSession {
	const info: SessionInfo = {
		id: randomUUID(),
		name,
		cwd: "/work",
		model: "test/model",
		pid: 1,
		startedAt: 1,
		lastActivity: 1,
		status: "idle",
		group,
		groups: [group],
	};
	return {
		socket: fakeSocket(),
		info,
		registrationGroup: group,
		registrationName: name,
		registrationReturnAddress: randomUUID(),
		acknowledgesReceipt: true,
	};
}

async function flush(): Promise<void> {
	for (let turn = 0; turn < 12; turn++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const framesOf = (target: BrokerConnectedSession): BrokerOutboundFrame[] => (target.socket as FakeSocket).frames;

const wakeFramesOf = (target: BrokerConnectedSession): BrokerOutboundFrame[] =>
	framesOf(target).filter((frame) => frame.type === "restoring_recipient_wake");

interface Cluster {
	connectState(): Promise<IntercomBrokerStateStore>;
	connectBus(): Promise<WakeUpBus>;
}

interface Spied {
	readonly requestWakeCalls: string[];
	readonly takeWakeCalls: string[];
	heldListCalls: number;
}

interface Node {
	readonly router: MultiNodeRouter;
	readonly sessions: Map<string, BrokerConnectedSession>;
	readonly state: IntercomBrokerStateStore;
	readonly published: WakeUpHint[];
	readonly spied: Spied;
	/** The held sends this broker routed again as their sender. */
	readonly dispatched: string[];
	/** #5607: the sessions disconnected here because another registration owns their id. */
	readonly fenced: BrokerConnectedSession[];
	/** #5607: the hand-overs given to sessions moved back to the id they awaited. */
	readonly handoffs: { readonly sessionId: string; readonly handoff: string }[];
	/** This broker's own ask routes. */
	readonly pendingQuestions: PendingQuestionIndex;
	/** Held sends this broker answered `queued` because their wake was deferred, with how long each is held. */
	readonly answered: Array<{ readonly messageId: string; readonly timeoutMs?: number }>;
	/** Answered held sends this broker failed, with why. */
	readonly failedHeld: Array<{ readonly messageId: string; readonly reason: string }>;
	/** Wakes of released children this broker sent, as recorded on their owners' reservations. */
	readonly wakesSent: Array<{ readonly childName: string; readonly depth: number }>;
}

/** The wake bounds a broker keeps, as the broker's own counts them, over `budget`. */
function releasedWakeBudget(budget: EndedChildWakeBudget): ReleasedWakeBudget {
	return {
		captureChain: (senderKey) => budget.captureChain(senderKey),
		check: (owner, child, chain) => budget.check(departureKey(owner, child), chain),
		commit: (owner, child, depth) => budget.commit(departureKey(owner, child), depth),
		awoke: (owner, child, depth) => budget.awoke(departureKey(owner, child), depth),
		moved: (from, to, child) => budget.moveKey(departureKey(from, child), departureKey(to, child)),
		chainOfSender: (sender) =>
			budget.captureChain(
				sender.supervisorId !== undefined && sender.registrationName !== undefined
					? departureKey(sender.supervisorId, sender.registrationName)
					: undefined,
			),
		chainRemainingMs: (chain) => budget.remainingMs(chain),
		chainFrom: (depth, remainingMs) => budget.chainFrom(depth, remainingMs),
	};
}

const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
	vi.useRealTimers();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function cluster(): Promise<Cluster> {
	const leases = await openMemoryLeaseStoreFixture();
	const bus = await openMemoryWakeUpBusFixture();
	cleanups.push(() => bus.close());
	// #5607: the hint an enqueue for an offline recipient sends, as the SQL outbox writes it with the row.
	const wakes = await bus.connect();
	const replyRoutes = await openMemoryReplyRouteFixtures(leases.presenceHolder, (brokerId, version, targetIdentity) =>
		wakes.publish({ brokerId, reason: "outbox", version, targetIdentity }),
	);
	const outbox = replyRoutes.outbox;
	const heldSends = await openMemoryHeldSendFixture();
	const reservations = await openMemoryRestoringReservationFixture();
	const pendingAsks = replyRoutes.pendingAsks;
	const releasedAsks = await openMemoryReleasedAskFixture();
	const sentMessages = await openMemorySentMessageFixture();
	const knownSessions = await openMemoryKnownSessionFixture(leases.returnAddressHolders);
	return {
		async connectState() {
			return {
				leases: await leases.connect(),
				outbox: await outbox.connect(),
				heldSends: await heldSends.connect(),
				reservations: await reservations.connect(),
				pendingAsks: await pendingAsks.connect(),
				releasedAsks: await releasedAsks.connect(),
				sentMessages: await sentMessages.connect(),
				knownSessions: await knownSessions.connect(),
				close: async () => {},
			};
		},
		connectBus: () => bus.connect(),
	};
}

async function startNode(
	shared: Cluster,
	options: {
		readonly requestWakeStatus?: "not-wakeable";
		readonly takeInvalid?: boolean;
		/** Reservation renewals are lost on the way to the database: the broker keeps its mirrors, the rows age. */
		readonly loseReservationRenewals?: boolean;
		/** Held-send listings wait until this settles. */
		readonly heldListGate?: Promise<void>;
		readonly heldListInvalid?: boolean;
		readonly undeliveredListInvalid?: boolean;
		/** Presence lease acquisitions wait until this settles, as when the database is slow to answer. */
		readonly presenceAcquireGate?: Promise<void>;
		/** Outbox claims are handed back only once this settles, as when the database is slow to answer. */
		readonly releaseClaimGate?: Promise<void>;
		/** Outbox claims reach the database only once this settles, as when the database is slow to answer. */
		readonly claimGate?: Promise<void>;
		/** Presence leases are released only once this settles, as when the database is slow to answer. */
		readonly presenceReleaseGate?: Promise<void>;
		/** Held sends are written only once this settles, as when the database is slow to answer. */
		readonly holdGate?: Promise<void>;
		/** Outbox rows are written only once this settles, as when the database is slow to answer. */
		readonly enqueueGate?: Promise<void>;
		/** The first reservation consumes fail, as on a transient database error. */
		readonly consumeFailures?: number;
		/** A held send it hands on is routed again, as the broker's dispatch does, besides being recorded. */
		readonly routesDispatched?: boolean;
		/** #5607: sessions registered on this broker before its routing across nodes turned on. */
		readonly registeredBefore?: readonly BrokerConnectedSession[];
		readonly withoutOwners?: boolean;
		/** Wraps the broker's state store last, as a test injects faults into every call it makes. */
		readonly wrap?: (state: IntercomBrokerStateStore) => IntercomBrokerStateStore;
		/** This broker's local accepted deliveries, as its delivery-record cache answers for them. */
		readonly deliveredMessages?: MultiNodeRouterOptions["host"]["deliveredMessages"];
		/** The wake bounds the broker keeps for its owners' released children. */
		readonly releasedWakeBudget?: MultiNodeRouterOptions["host"]["releasedWakeBudget"];
		/** The broker answers a held send `queued` when its wake is deferred, as the broker does. */
		readonly answersDeferred?: boolean;
		/** Deferred wakes' due times are written only once this settles, as when the database is slow to answer. */
		readonly deferWakeGate?: Promise<void>;
		/** The first wake requests this broker takes are handed to it only once this settles, as when a take is slow. */
		readonly firstTakeGate?: Promise<void>;
		/** While `left` is above 0, ending a deferral fails, as on a transient database error, and counts down. */
		readonly wakeWentOutFailures?: { left: number };
		/** The next read of a reservation waits for `next` once it is set, and clears it, as one slow read would. */
		readonly slowRead?: { next?: Promise<void> };
		/** Writes to these sockets fail, as to a connection that just closed. */
		readonly unwritable?: ReadonlySet<net.Socket>;
		/** While `lost` is set, the hints other brokers send this one never reach it. */
		readonly hints?: { lost: boolean };
		/** Runs once each due time is written, before anyone is told of it. */
		readonly afterDeferWake?: () => void;
		/** Each due time written, with the wake generation it was for and what the database answered. */
		readonly deferWakes?: Array<{ readonly wakeGeneration: number; readonly status: string }>;
		/** #5607: the broker's host and process, as its membership records them. */
		readonly process?: Pick<
			MultiNodeRouterOptions,
			"hostIdentity" | "instanceKey" | "pid" | "isProcessAlive" | "home" | "handoffs"
		>;
	} = {},
): Promise<Node> {
	const inner = await shared.connectState();
	const { owners: _owners, ...ownerless } = inner.knownSessions;
	const spied: Spied = { requestWakeCalls: [], takeWakeCalls: [], heldListCalls: 0 };
	let consumeFailures = options.consumeFailures ?? 0;
	let tookFirst = false;
	const state: IntercomBrokerStateStore = (options.wrap ?? ((built: IntercomBrokerStateStore) => built))({
		...inner,
		...(options.withoutOwners === true ? { knownSessions: ownerless } : {}),
		leases: {
			...inner.leases,
			acquire: async (subject, holderId, staleAfterMs) => {
				if (subject.kind === "presence") await options.presenceAcquireGate;
				return inner.leases.acquire(subject, holderId, staleAfterMs);
			},
			release: async (lease) => {
				if (lease.key.kind === "presence") await options.presenceReleaseGate;
				return inner.leases.release(lease);
			},
		},
		heldSends: {
			...inner.heldSends,
			hold: async (send) => {
				await options.holdGate;
				return inner.heldSends.hold(send);
			},
			list: async (key) => {
				spied.heldListCalls++;
				await options.heldListGate;
				if (options.heldListInvalid === true) return { status: "invalid", reason: "empty-reservation-key" };
				return inner.heldSends.list(key);
			},
		},
		outbox: {
			...inner.outbox,
			enqueue: async (row) => {
				await options.enqueueGate;
				return inner.outbox.enqueue(row);
			},
			claim: async (request) => {
				await options.claimGate;
				return inner.outbox.claim(request);
			},
			releaseClaim: async (claim, releaseOptions) => {
				await options.releaseClaimGate;
				return inner.outbox.releaseClaim(claim, releaseOptions);
			},
			...(inner.outbox.releaseClaims === undefined
				? {}
				: {
						releaseClaims: async (claims, releaseOptions) => {
							await options.releaseClaimGate;
							return inner.outbox.releaseClaims!(claims, releaseOptions);
						},
					}),
			listUndelivered: async (identity) =>
				options.undeliveredListInvalid === true
					? { status: "invalid", reason: "empty-target-identity" }
					: inner.outbox.listUndelivered(identity),
		},
		reservations: {
			...inner.reservations,
			read: async (key) => {
				const slow = options.slowRead?.next;
				if (slow !== undefined) {
					options.slowRead!.next = undefined;
					await slow;
				}
				return inner.reservations.read(key);
			},
			requestWake: async (key, claim) => {
				spied.requestWakeCalls.push(key);
				if (options.requestWakeStatus !== undefined) return { status: options.requestWakeStatus };
				return inner.reservations.requestWake(key, claim);
			},
			takeWakeRequests: async (brokerId) => {
				spied.takeWakeCalls.push(brokerId);
				if (options.takeInvalid === true) return { status: "invalid", reason: "empty-broker-id" };
				const taken = await inner.reservations.takeWakeRequests(brokerId);
				if (!tookFirst && taken.status === "taken" && taken.requests.length > 0) {
					tookFirst = true;
					await options.firstTakeGate;
				}
				return taken;
			},
			renew: async (lease) =>
				options.loseReservationRenewals === true ? { status: "renewed" } : inner.reservations.renew(lease),
			consume: async (key, registered) => {
				if (consumeFailures-- > 0) throw new Error("consume failed: shared database is busy");
				return inner.reservations.consume(key, registered);
			},
			wakeWentOut: async (key, epoch) => {
				const failures = options.wakeWentOutFailures;
				if (failures !== undefined && failures.left > 0) {
					failures.left--;
					throw new Error("shared database is busy");
				}
				return inner.reservations.wakeWentOut!(key, epoch);
			},
			deferWake: async (key, epoch, deferMs) => {
				await options.deferWakeGate;
				const written = await inner.reservations.deferWake!(key, epoch, deferMs);
				options.deferWakes?.push({ wakeGeneration: epoch.wakeGeneration, status: written.status });
				options.afterDeferWake?.();
				return written;
			},
		},
	});
	const innerBus = await shared.connectBus();
	const published: WakeUpHint[] = [];
	const bus: WakeUpBus = {
		publish: (hint) => {
			published.push(hint);
			return innerBus.publish(hint);
		},
		subscribe: (brokerId, listener) =>
			innerBus.subscribe(brokerId, (event) => {
				if (options.hints?.lost !== true) listener(event);
			}),
		close: () => innerBus.close(),
	};
	const sessions = new Map<string, BrokerConnectedSession>(
		(options.registeredBefore ?? []).map((registered) => [registered.info.id, registered]),
	);
	const dispatched: string[] = [];
	const fenced: BrokerConnectedSession[] = [];
	const handoffs: { readonly sessionId: string; readonly handoff: string }[] = [];
	const pendingQuestions = new PendingQuestionIndex();
	const answered: Node["answered"] = [];
	const failedHeld: Node["failedHeld"] = [];
	const wakesSent: Node["wakesSent"] = [];
	const router: MultiNodeRouter = await MultiNodeRouter.start({
		...options.process,
		state,
		bus,
		host: {
			sessions,
			write: (socket, frame) => {
				(socket as FakeSocket).frames.push(frame);
				return options.unwritable?.has(socket) !== true;
			},
			writeConfirmed: (socket, frame, onSettled) => {
				(socket as FakeSocket).frames.push(frame);
				onSettled(true);
			},
			supervisorCache: new SupervisorChannelCache(),
			pendingQuestions,
			deliveredMessages: options.deliveredMessages ?? {
				lookupForTarget: () => "miss",
				lookupQuestionTarget: () => undefined,
			},
			dispatch: (socket, clientMessage, senderId) => {
				const { message } = clientMessage as unknown as HeldSendRequest;
				dispatched.push(message.id);
				const from = sessions.get(senderId);
				const { to } = clientMessage;
				if (options.routesDispatched !== true || from === undefined || typeof to !== "string") return;
				router.routeSend({
					socket,
					from,
					// The same object, as the broker routes it: a handed-on send is known by it.
					clientMessage: clientMessage as typeof clientMessage & { readonly to: string },
					message,
					target: to,
					signature: `${to}:${message.id}`,
					...(typeof clientMessage.attemptId === "string" ? { attemptId: clientMessage.attemptId } : {}),
					supervisorSend: false,
					requirePendingReply: false,
					resolveReplyTarget: false,
					awaitRestoringRecipient: true,
					notFound: () => {},
				});
			},
			revokeReleasedReservation: () => {},
			holdsReservation: () => true,
			...(options.releasedWakeBudget === undefined ? {} : { releasedWakeBudget: options.releasedWakeBudget }),
			releasedWakeSent: (_owner, childName, depth) => wakesSent.push({ childName, depth }),
			...(options.answersDeferred === true
				? {
						answerDeferred: (held, timeoutMs) => answered.push({ messageId: held.messageId, timeoutMs }),
						dispatchHeld: (held, recipient) =>
							dispatched.push(recipient === undefined ? held.messageId : `${held.messageId} to ${recipient}`),
						failHeld: (held, _childName, reason) => failedHeld.push({ messageId: held.messageId, reason }),
					}
				: {}),
			// #5607: as the broker does: the session leaves here, as if its connection dropped.
			fence: (session, _reason, handoff) => {
				fenced.push(session);
				if (handoff !== undefined) handoffs.push(handoff);
				if (sessions.get(session.info.id) === session) sessions.delete(session.info.id);
				router.sessionLeft(session, undefined, false);
			},
		},
	});
	cleanups.push(() => router.close());
	await flush();
	return {
		router,
		sessions,
		state,
		published,
		spied,
		dispatched,
		fenced,
		handoffs,
		pendingQuestions,
		answered,
		failedHeld,
		wakesSent,
	};
}

function reserve(
	node: Node,
	capability: string,
	owner: BrokerConnectedSession,
	wake: boolean,
	options?: ReservationOptions,
) {
	node.router.restoringReserved(capability, owner.info.id, "child", CREW, [], false, {
		...(wake ? { wake: true } : {}),
		...options,
	});
}

/** A send held by a broker of this version (`chain` from its sender, root by default), or by an older one (`null`). */
async function seedHeldSend(
	node: Node,
	reservationKey: string,
	sender: BrokerConnectedSession,
	chain: { readonly depth: number; readonly remainingMs: number } | null = { depth: 1, remainingMs: 0 },
): Promise<void> {
	const id = randomUUID();
	const held = await node.state.heldSends.hold({
		reservationKey,
		originBrokerId: "other-origin",
		senderSessionId: sender.info.id,
		request: {
			type: "send",
			to: "child",
			message: { id, timestamp: 1, content: { text: "hi" } },
		} as HeldSendRequest,
		...(chain === null ? {} : { chain }),
	});
	assert.equal(held.status, "held");
}

function remoteSend(
	from: BrokerConnectedSession,
	target: string,
	awaitRestoringRecipient: boolean,
): { readonly request: RemoteSendRequest; readonly id: string; readonly attemptId: string } {
	const id = randomUUID();
	const attemptId = randomUUID();
	const message = { id, timestamp: 1, content: { text: "hi" } };
	return {
		id,
		attemptId,
		request: {
			socket: from.socket,
			from,
			clientMessage: { type: "send", to: target, message, attemptId },
			message,
			target,
			signature: `${target}:${id}`,
			attemptId,
			supervisorSend: false,
			requirePendingReply: false,
			resolveReplyTarget: false,
			awaitRestoringRecipient,
			notFound: () => {},
		},
	};
}

describe("router reservation wake (#4326)", () => {
	test("restoringReserved stores the wake flag only when asked (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		node.sessions.set(owner.info.id, owner);
		const woken = `${randomUUID()}.capability`;
		const plain = `${randomUUID()}.capability`;
		node.router.restoringReserved(woken, owner.info.id, "woken", CREW, [], false, { wake: true });
		node.router.restoringReserved(plain, owner.info.id, "plain", CREW, [], false);
		await flush();
		const wokenRead = await node.state.reservations.read(reservationKeyFor(woken));
		const plainRead = await node.state.reservations.read(reservationKeyFor(plain));
		assert.equal(wokenRead.status === "active" && wokenRead.reservation.wake, true);
		assert.equal(plainRead.status === "active" && plainRead.reservation.wake, false);
	});

	test("restoringReserved replaces aliases only when replaceAliases is set (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		node.sessions.set(owner.info.id, owner);
		const merged = `${randomUUID()}.capability`;
		const replaced = `${randomUUID()}.capability`;
		for (const [capability, childName, options] of [
			[merged, "merged", undefined],
			[replaced, "replaced", { replaceAliases: true }],
		] as const) {
			node.router.restoringReserved(capability, owner.info.id, childName, CREW, ["old"], false);
			await flush();
			node.router.restoringReserved(capability, owner.info.id, childName, CREW, ["fresh"], false, options);
			await flush();
		}
		const mergedRead = await node.state.reservations.read(reservationKeyFor(merged));
		const replacedRead = await node.state.reservations.read(reservationKeyFor(replaced));
		assert.deepEqual(mergedRead.status === "active" ? mergedRead.reservation.targets : undefined, [
			"merged",
			"old",
			"fresh",
		]);
		assert.deepEqual(replacedRead.status === "active" ? replacedRead.reservation.targets : undefined, [
			"replaced",
			"fresh",
		]);
	});

	test("a wake reservation made while sends are already held wakes its owner once, with its capability (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		const sender = session("sender");
		node.sessions.set(owner.info.id, owner);
		const capability = `${randomUUID()}.capability`;
		await seedHeldSend(node, reservationKeyFor(capability), sender);
		reserve(node, capability, owner, true);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child", capability }]);
		assert.deepEqual(node.spied.requestWakeCalls, [reservationKeyFor(capability)]);
		reserve(node, capability, owner, true);
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1, "already wakeable: no second wake");
		assert.equal(node.spied.requestWakeCalls.length, 1);
	});

	test("wakes that held sends ask for keep to the wake bounds on the owner's broker, and a deferred one goes out later", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
		try {
			const budget = new EndedChildWakeBudget();
			const node = await startNode(await cluster(), { releasedWakeBudget: releasedWakeBudget(budget) });
			const owner = session("owner");
			const sender = session("sender");
			node.sessions.set(owner.info.id, owner);
			// Three releases of the same child, each with a send held for it, within one minute.
			let capability = "";
			for (let round = 0; round < 3; round++) {
				capability = `${randomUUID()}.capability`;
				await seedHeldSend(node, reservationKeyFor(capability), sender);
				reserve(node, capability, owner, true);
				await flush();
			}
			assert.equal(wakeFramesOf(owner).length, 2, "the third wake waits for the rate");
			// Reserving the child again replays its wake from the shared state; the replay waits for the same turn.
			reserve(node, capability, owner, true);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 2, "a replayed wake does not get around the bounds");
			vi.advanceTimersByTime(60_000);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 3, "the deferred wake goes out once");
		} finally {
			vi.useRealTimers();
		}
	});

	describe("wakes asked for by sends on other brokers", () => {
		const FAKED: Parameters<typeof vi.useFakeTimers>[0] = {
			toFake: ["setTimeout", "clearTimeout", "Date", "performance"],
		};

		/** An owner's broker that used up its child's minute of wakes, and a broker holding sends from another session. */
		async function overTheRate(
			originBudget = new EndedChildWakeBudget(),
			ownerOptions: {
				readonly afterDeferWake?: () => void;
				readonly unwritable?: ReadonlySet<net.Socket>;
				readonly wakeWentOutFailures?: { left: number };
				readonly slowRead?: { next?: Promise<void> };
			} = {},
			hints: { lost: boolean } = { lost: false },
		) {
			const shared = await cluster();
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				...ownerOptions,
			});
			const origin = await startNode(shared, {
				hints,
				releasedWakeBudget: releasedWakeBudget(originBudget),
				answersDeferred: true,
			});
			const owner = session("owner");
			const sender = { ...session("sender"), supervisorId: "sender-owner" };
			ownerNode.sessions.set(owner.info.id, owner);
			origin.sessions.set(sender.info.id, sender);
			for (let round = 0; round < 2; round++) {
				const capability = `${randomUUID()}.capability`;
				await seedHeldSend(ownerNode, reservationKeyFor(capability), sender);
				reserve(ownerNode, capability, owner, true);
				await flush();
			}
			assert.equal(wakeFramesOf(owner).length, 2);
			const key = releasedReservationKey("child");
			reserve(ownerNode, key, owner, true);
			await flush();
			return { ownerNode, origin, owner, sender, key, shared };
		}

		test("a send over the child's wake rate is answered queued at once where it was sent, and held past 20 s until the deferred wake", async () => {
			vi.useFakeTimers(FAKED);
			const { origin, owner, sender } = await overTheRate();
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 2, "no wake over the rate");
			assert.deepEqual(
				origin.answered.map((answer) => answer.messageId),
				[id],
			);
			assert.ok((origin.answered[0]?.timeoutMs ?? 0) > RESTORING_RECIPIENT_HOLD_MS, "held past the deferred wake");
			vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 5_000);
			await flush();
			assert.deepEqual(origin.failedHeld, []);
			assert.equal(
				framesOf(sender).filter((frame) => frame.type === "delivery_failed").length,
				0,
				"the hold does not expire before the wake",
			);
			vi.advanceTimersByTime(60_000 - (RESTORING_RECIPIENT_HOLD_MS + 5_000));
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 3, "the deferred wake goes out");
			assert.deepEqual(origin.failedHeld, []);
		});

		test("a send held for a deferred wake outlives a jump of the database's clock before the wake, and is held the usual hold after it", async () => {
			vi.useFakeTimers(FAKED);
			// The database's clock jumps 30 s forward right after the owner's broker writes the due time: the wake looks
			// due 30 s sooner than it is.
			const { origin, owner, sender } = await overTheRate(undefined, {
				afterDeferWake: () => vi.setSystemTime(Date.now() + 30_000),
			});
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 1);
			// Past the hold the jumped clock gave it, but before the wake: still held.
			for (let second = 0; second < 55; second++) {
				vi.advanceTimersByTime(1_000);
				await flush();
			}
			assert.deepEqual(origin.failedHeld, [], "held on while the wake it waits for has not gone out");
			assert.equal(wakeFramesOf(owner).length, 2);
			for (let second = 55; second < 61; second++) {
				vi.advanceTimersByTime(1_000);
				await flush();
			}
			assert.equal(wakeFramesOf(owner).length, 3, "the deferred wake went out");
			// The usual hold from the wake, not from the jumped due time.
			for (let second = 61; second < 75; second++) {
				vi.advanceTimersByTime(1_000);
				await flush();
			}
			assert.deepEqual(origin.failedHeld, [], "the child has the usual hold after the wake to come for it");
		});

		/** Lets `seconds` pass, a second at a time, as the brokers' timers and hints run. */
		async function passSeconds(seconds: number): Promise<void> {
			for (let second = 0; second < seconds; second++) {
				vi.advanceTimersByTime(1_000);
				await flush();
			}
		}

		test("a hold that runs out after its reservation ended, before this broker was told, ends: an accepted send is never handed on by name", async () => {
			vi.useFakeTimers(FAKED);
			const hints = { lost: false };
			const { ownerNode, origin, owner, sender, key } = await overTheRate(undefined, {}, hints);
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 1);
			// The owner gives the release up, as when the child comes back elsewhere; the hint never reaches this broker.
			hints.lost = true;
			ownerNode.router.restoringReleased(key, owner.info.id);
			await flush();
			await passSeconds(85);
			assert.deepEqual(origin.dispatched, [], "no child registered for it: it is not handed on by its name");
			assert.deepEqual(origin.failedHeld, [{ messageId: id, reason: notHeldAgainReason("child") }]);
		});

		test("a hold that runs out just after the deferred wake went out, before this broker was told, gives the child the usual hold, then waits once told", async () => {
			vi.useFakeTimers(FAKED);
			const { ownerNode, origin, sender, key } = await overTheRate();
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 1);
			const read = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(read.status === "active" && read.reservation.wakeDeferred === true);
			// The wake goes out, and this broker is not told (as when the hint is lost).
			const epoch = { fencingToken: read.reservation.fencingToken, wakeGeneration: read.reservation.wakeGeneration };
			assert.equal(
				(await ownerNode.state.reservations.wakeWentOut?.(reservationKeyFor(key), epoch))?.status,
				"deferred",
			);
			await passSeconds(85);
			assert.deepEqual(origin.failedHeld, [], "at the end of its hold, it gets the usual hold after the wake");
			await passSeconds(20);
			assert.deepEqual(
				origin.failedHeld,
				[],
				"and once its wake is written to the owner (its deferral's timer sends it), it waits for the child with no deadline",
			);
		});

		test("a deferred wake its owner could not be written stays deferred and is tried again, until it is written", async () => {
			vi.useFakeTimers(FAKED);
			const unwritable = new Set<net.Socket>();
			const { ownerNode, origin, owner, sender, key } = await overTheRate(undefined, { unwritable });
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 1);
			unwritable.add(owner.socket);
			await passSeconds(63);
			const deferred = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(deferred.status === "active");
			assert.equal(deferred.reservation.wakeDeferred, true, "a wake not written to its owner did not go out");
			const tries = wakeFramesOf(owner).length;
			assert.ok(tries > 3, "it is tried again while its owner is connected");
			unwritable.delete(owner.socket);
			await passSeconds(2);
			assert.equal(wakeFramesOf(owner).length, tries + 1, "written once its owner can be written");
			const sent = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(sent.status === "active" && sent.reservation.wakeDeferred === undefined, "and the deferral is over");
			assert.deepEqual(origin.failedHeld, []);
		});

		test("a deferred wake whose owner left ends the deferral, so the brokers holding sends hold them no longer than usual", async () => {
			vi.useFakeTimers(FAKED);
			const { ownerNode, origin, owner, sender, key } = await overTheRate();
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			ownerNode.sessions.delete(owner.info.id);
			await passSeconds(61);
			const read = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(read.status === "active" && read.reservation.wakeDeferred === undefined);
			await passSeconds(25);
			assert.equal(origin.failedHeld.length, 1, "the send fails once the usual hold after the deferral runs out");
		});

		test("a deferred wake that another request for the same generation sent while its own read was slow still ends the deferral", async () => {
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
			});
			const slowRead: { next?: Promise<void> } = {};
			const { ownerNode, origin, owner, sender, key, shared } = await overTheRate(undefined, { slowRead });
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			await passSeconds(58);
			const before = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(before.status === "active" && before.reservation.wakeDeferred === true);
			// The due timer's own read of the reservation is slow.
			let finishRead: () => void = () => {};
			slowRead.next = new Promise<void>((resolve) => {
				finishRead = resolve;
			});
			await passSeconds(3);
			// Meanwhile a request for the same wake generation is taken and sent, as at an outcome poll.
			const { fencingToken, wakeGeneration } = before.reservation;
			assert.equal(
				(
					await ownerNode.state.reservations.requestWake(reservationKeyFor(key), {
						fencingToken,
						wakeGeneration,
						messageId: randomUUID(),
					})
				).status,
				"requested",
			);
			await (await shared.connectBus()).publish({
				brokerId: ownerNode.router.brokerId,
				reason: "outcome",
				version: 0,
			});
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 3, "the other request sent the wake");
			finishRead();
			await flush();
			await flush();
			const after = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(after.status === "active" && after.reservation.wakeDeferred === undefined, "the deferral is over");
		});

		test("a deferral whose end could not be written is ended at a later outcome poll", async () => {
			vi.useFakeTimers({
				toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"],
			});
			const failures = { left: 1 };
			const { ownerNode, origin, owner, sender, key } = await overTheRate(undefined, {
				wakeWentOutFailures: failures,
			});
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			await passSeconds(61);
			assert.equal(wakeFramesOf(owner).length, 3);
			assert.equal(failures.left, 0, "ending the deferral failed once");
			await passSeconds(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS / 1_000 + 1);
			const read = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(read.status === "active" && read.reservation.wakeDeferred === undefined, "a later poll ended it");
		});

		/**
		 * An owner's broker that reserved its released child wakeable, and a broker holding a send from another session for
		 * it, within the child's wake rate.
		 */
		async function wakeable(
			ownerOptions: (owner: BrokerConnectedSession) => Parameters<typeof startNode>[1] = () => ({}),
		) {
			const shared = await cluster();
			const owner = session("owner");
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				...ownerOptions(owner),
			});
			const origin = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				answersDeferred: true,
			});
			const sender = session("sender");
			ownerNode.sessions.set(owner.info.id, owner);
			origin.sessions.set(sender.info.id, sender);
			reserve(ownerNode, releasedReservationKey("child"), owner, true);
			await flush();
			return { shared, ownerNode, origin, owner, sender };
		}

		const failuresOf = (target: BrokerConnectedSession) =>
			framesOf(target).filter((frame) => frame.type === "delivery_failed");

		test("a send to the child is answered queued once its wake went out to the owner, and waits for the child past any fixed hold", async () => {
			vi.useFakeTimers(FAKED);
			const { origin, owner, sender } = await wakeable();
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1, "the wake goes out at once");
			await flush();
			assert.deepEqual(
				origin.answered.map((answer) => answer),
				[{ messageId: id, timeoutMs: undefined }],
				"answered with no deadline",
			);
			vi.advanceTimersByTime(10 * RESTORING_RECIPIENT_HOLD_MS);
			await flush();
			assert.deepEqual(origin.failedHeld, []);
			assert.deepEqual(failuresOf(sender), [], "no deadline fails it");
		});

		test("a send whose wake could not be written to the owner is not answered queued, and ends after the usual hold", async () => {
			vi.useFakeTimers(FAKED);
			const { origin, owner, sender } = await wakeable((owner) => ({ unwritable: new Set([owner.socket]) }));
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1, "the wake was tried");
			assert.deepEqual(origin.answered, []);
			await vi.advanceTimersByTimeAsync(RESTORING_RECIPIENT_HOLD_MS + 1_000);
			await flush();
			assert.deepEqual(
				failuresOf(sender).map((frame) => (frame as { readonly messageId?: string }).messageId),
				[id],
				"its sender is told, not left waiting",
			);
		});

		test("an expiry already waiting for its read when the wake goes out does not fail the send answered queued meanwhile", async () => {
			vi.useFakeTimers(FAKED);
			const markLater = Promise.withResolvers<void>();
			const { ownerNode, origin, sender } = await wakeable();
			const reservations = ownerNode.state.reservations;
			const markWakeSent = reservations.wakeSent?.bind(reservations);
			assert.ok(markWakeSent !== undefined);
			vi.spyOn(reservations, "wakeSent").mockImplementation(async (key, epoch) => {
				await markLater.promise;
				return markWakeSent(key, epoch);
			});
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 0, "held while its wake is not marked as gone out");
			// The hold runs out, and its expiry waits for its read of the reservation.
			const originReservations = origin.state.reservations;
			const read = originReservations.read.bind(originReservations);
			const expiryRead = Promise.withResolvers<void>();
			let first = true;
			vi.spyOn(originReservations, "read").mockImplementation(async (key) => {
				if (first) {
					first = false;
					await expiryRead.promise;
				}
				return read(key);
			});
			await vi.advanceTimersByTimeAsync(RESTORING_RECIPIENT_HOLD_MS + 1_000);
			// Meanwhile the wake is marked as gone out, and a check of the holds answers the send queued.
			markLater.resolve();
			await flush();
			await flush();
			assert.deepEqual(
				origin.answered.map((answer) => answer.messageId),
				[id],
			);
			expiryRead.resolve();
			await flush();
			await flush();
			assert.deepEqual(origin.failedHeld, []);
			assert.deepEqual(failuresOf(sender), [], "the stale expiry fails nothing");
		});

		test("a send answered queued fails when its reservation ends without the child registering, also with another session of the name in its group", async () => {
			vi.useFakeTimers(FAKED);
			const { shared, ownerNode, origin, owner, sender } = await wakeable();
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			await flush();
			assert.deepEqual(
				origin.answered.map((answer) => answer.messageId),
				[id],
			);
			// Another session of the child's name, in its group, registers; the owner gives the child up.
			const named = session("child");
			origin.sessions.set(named.info.id, named);
			await origin.router.sessionRegistered(named);
			ownerNode.router.restoringReleased(releasedReservationKey("child"), owner.info.id);
			await flush();
			const hints = await shared.connectBus();
			cleanups.push(() => hints.close());
			await hints.publish({ brokerId: origin.router.brokerId, reason: "outcome", version: 0 });
			await flush();
			await flush();
			assert.deepEqual(origin.dispatched, [], "never handed on by its name");
			assert.deepEqual(origin.failedHeld, [{ messageId: id, reason: notHeldAgainReason("child") }]);
		});

		test("a send answered queued fails once its owner's broker has not renewed the child's reservation for as long as an owner may be away", async () => {
			vi.useFakeTimers(FAKED);
			const { shared, origin, owner, sender } = await wakeable(() => ({ loseReservationRenewals: true }));
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1);
			assert.deepEqual(
				origin.answered.map((answer) => answer.messageId),
				[id],
			);
			const hints = await shared.connectBus();
			cleanups.push(() => hints.close());
			vi.setSystemTime(Date.now() + ENDED_CHILD_OWNER_AWAY_MAX_MS - 60_000);
			await hints.publish({ brokerId: origin.router.brokerId, reason: "outcome", version: 0 });
			await flush();
			await flush();
			assert.deepEqual(origin.failedHeld, [], "an owner away for less is waited for");
			vi.setSystemTime(Date.now() + 120_000);
			await hints.publish({ brokerId: origin.router.brokerId, reason: "outcome", version: 1 });
			await flush();
			await flush();
			assert.deepEqual(origin.failedHeld, [{ messageId: id, reason: ownerAwayReason("child") }]);
		});

		test("a later send to the child while its wake is deferred is answered queued at once, and a sender that leaves keeps it held", async () => {
			vi.useFakeTimers(FAKED);
			const { origin, sender } = await overTheRate();
			const first = remoteSend(sender, "child", true);
			origin.router.routeSend(first.request);
			await flush();
			await flush();
			const second = remoteSend(sender, "child", true);
			origin.router.routeSend(second.request);
			await flush();
			assert.deepEqual(
				origin.answered.map((answer) => answer.messageId),
				[first.id, second.id],
			);
			origin.router.sessionLeft(sender, undefined, false);
			origin.sessions.delete(sender.info.id);
			await flush();
			const held = await origin.state.heldSends.list(releasedReservationKey("child"));
			assert.ok(held.status === "listed");
			vi.advanceTimersByTime(RESTORING_RECIPIENT_HOLD_MS + 5_000);
			await flush();
			assert.deepEqual(origin.failedHeld, [], "both stay held for the child after their sender left");
		});

		test(`a send from a chain of ${ENDED_CHILD_WAKE_CHAIN_MAX + 1} wakes asking another broker to wake a released child is refused there with the reason`, async () => {
			const originBudget = new EndedChildWakeBudget();
			originBudget.awoke(departureKey("sender-owner", "sender"), ENDED_CHILD_WAKE_CHAIN_MAX);
			const { origin, owner, sender } = await overTheRate(originBudget);
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			const failed = framesOf(sender).find((frame) => frame.type === "delivery_failed" && frame.messageId === id);
			const reason = failed !== undefined && "reason" in failed ? String(failed.reason) : "";
			assert.ok(
				reason.startsWith(notWokenReason("child", "the message came from a chain of 4 subagents").slice(0, -40)),
				reason,
			);
			assert.match(reason, /the message came from a chain of 4 subagents each woken by the one before/);
			assert.equal(wakeFramesOf(owner).length, 2);
			const held = await origin.state.heldSends.list(releasedReservationKey("child"));
			assert.deepEqual(held.status === "listed" ? held.sends : undefined, [], "nothing stays held for it");
		});

		test(`the owner's broker does not wake a child for a wake request stamped ${ENDED_CHILD_WAKE_CHAIN_MAX + 1} wakes down a chain`, async () => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
			const node = await startNode(await cluster(), {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const owner = session("owner");
			node.sessions.set(owner.info.id, owner);
			const key = releasedReservationKey("child");
			reserve(node, key, owner, true);
			await flush();
			const read = await node.state.reservations.read(key);
			assert.ok(read.status === "active");
			const { fencingToken, wakeGeneration } = read.reservation;
			const claim = {
				fencingToken,
				wakeGeneration,
				messageId: randomUUID(),
				chain: { depth: ENDED_CHILD_WAKE_CHAIN_MAX + 1, remainingMs: 60_000 },
			};
			assert.equal((await node.state.reservations.requestWake(key, claim)).status, "requested");
			await vi.advanceTimersByTimeAsync(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 0, "past the chain limit, nobody is woken");
		});

		test("a due time written after the wake generation changed changes nothing, and the later generation is woken once for its sends", async () => {
			vi.useFakeTimers(FAKED);
			let open: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const shared = await cluster();
			const deferWakes: Array<{ readonly wakeGeneration: number; readonly status: string }> = [];
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				deferWakeGate: gate,
				deferWakes,
			});
			const owner = session("owner");
			const sender = session("sender");
			ownerNode.sessions.set(owner.info.id, owner);
			for (let round = 0; round < 2; round++) {
				const capability = `${randomUUID()}.capability`;
				await seedHeldSend(ownerNode, reservationKeyFor(capability), sender);
				reserve(ownerNode, capability, owner, true);
				await flush();
			}
			const key = releasedReservationKey("child");
			await seedHeldSend(ownerNode, reservationKeyFor(key), sender);
			reserve(ownerNode, key, owner, true);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 2, "the third wake is deferred");
			// Before the due time is written, the child is parked and made wakeable again: a new wake generation.
			reserve(ownerNode, key, owner, false);
			await flush();
			reserve(ownerNode, key, owner, true);
			await flush();
			open();
			await flush();
			const read = await ownerNode.state.reservations.read(reservationKeyFor(key));
			assert.ok(read.status === "active");
			const later = read.reservation.wakeGeneration;
			// The earlier generation's deferral writes nothing; the later one's own deferral writes its due time.
			assert.deepEqual(
				[...deferWakes].sort((a, b) => a.wakeGeneration - b.wakeGeneration),
				[
					{ wakeGeneration: later - 1, status: "stale" },
					{ wakeGeneration: later, status: "deferred" },
				],
			);
			vi.advanceTimersByTime(60_000);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 3, "the send still waiting is woken for once");
		});

		test("a wake that goes out for a send from another broker is recorded on the owner's reservation with the sender's chain", async () => {
			const shared = await cluster();
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const originBudget = new EndedChildWakeBudget();
			// The sender came back from a wake 2 down a chain: its messages wake 3 down.
			originBudget.awoke(departureKey("sender-owner", "sender"), 2);
			const origin = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(originBudget),
				answersDeferred: true,
			});
			const owner = session("owner");
			const sender = { ...session("sender"), supervisorId: "sender-owner" };
			ownerNode.sessions.set(owner.info.id, owner);
			origin.sessions.set(sender.info.id, sender);
			reserve(ownerNode, releasedReservationKey("child"), owner, true);
			await flush();
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1);
			assert.deepEqual(ownerNode.wakesSent, [{ childName: "child", depth: 3 }]);
		});

		test(`a send from a chain of ${ENDED_CHILD_WAKE_CHAIN_MAX + 1} wakes is refused while the child is parked, when no send held before it may wake the child`, async () => {
			const shared = await cluster();
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const originBudget = new EndedChildWakeBudget();
			originBudget.awoke(departureKey("sender-owner", "sender"), ENDED_CHILD_WAKE_CHAIN_MAX);
			const origin = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(originBudget),
				answersDeferred: true,
			});
			const owner = session("owner");
			const sender = { ...session("sender"), supervisorId: "sender-owner" };
			ownerNode.sessions.set(owner.info.id, owner);
			origin.sessions.set(sender.info.id, sender);
			const key = releasedReservationKey("child");
			reserve(ownerNode, key, owner, false);
			await flush();
			const { request, id } = remoteSend(sender, "child", true);
			origin.router.routeSend(request);
			await flush();
			await flush();
			const failed = framesOf(sender).find((frame) => frame.type === "delivery_failed" && frame.messageId === id);
			assert.match(
				failed !== undefined && "reason" in failed ? String(failed.reason) : "",
				/was not woken for this message: the message came from a chain of 4 subagents/,
			);
			const held = await origin.state.heldSends.list(reservationKeyFor(key));
			assert.deepEqual(held.status === "listed" ? held.sends : undefined, []);
		});

		test("a send held first from a chain past the limit does not keep a later send that may wake the child from waking it", async () => {
			const shared = await cluster();
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const origin = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				answersDeferred: true,
			});
			const owner = session("owner");
			const deep = session("deep-sender");
			const sender = { ...session("sender"), supervisorId: "sender-owner" };
			ownerNode.sessions.set(owner.info.id, owner);
			origin.sessions.set(sender.info.id, sender);
			const key = releasedReservationKey("child");
			reserve(ownerNode, key, owner, false);
			await flush();
			// Held first while the child was parked, as by a broker that let it through, from a chain past the limit.
			await seedHeldSend(ownerNode, reservationKeyFor(key), deep, {
				depth: ENDED_CHILD_WAKE_CHAIN_MAX + 1,
				remainingMs: 60_000,
			});
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(
				framesOf(sender).filter((frame) => frame.type === "delivery_failed").length,
				0,
				"the send from a sender that starts no chain is held",
			);
			// Made wakeable: the deep send is passed over, and the one behind it wakes the child.
			reserve(ownerNode, key, owner, true);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1);
			assert.deepEqual(ownerNode.wakesSent, [{ childName: "child", depth: 1 }]);
		});

		test("a send an older broker held, whose chain is not known, is not woken for again when the child becomes wakeable", async () => {
			const node = await startNode(await cluster(), {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const owner = session("owner");
			node.sessions.set(owner.info.id, owner);
			const key = releasedReservationKey("child");
			await seedHeldSend(node, reservationKeyFor(key), session("old-sender"), null);
			reserve(node, key, owner, true);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 0, "it waits for a wake another send asks for");
			await seedHeldSend(node, reservationKeyFor(key), session("sender"));
			reserve(node, key, owner, false);
			await flush();
			reserve(node, key, owner, true);
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1, "a send whose chain is known wakes the child");
		});

		test("a wake request taken for a wake generation that changed before it was handled does not wake the child again", async () => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
			let open: () => void = () => {};
			const gate = new Promise<void>((resolve) => {
				open = resolve;
			});
			const node = await startNode(await cluster(), {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				firstTakeGate: gate,
			});
			const owner = session("owner");
			node.sessions.set(owner.info.id, owner);
			const key = releasedReservationKey("child");
			reserve(node, key, owner, true);
			await flush();
			// A send held on another broker asks for the wake of this wake generation; the owner's broker takes the request
			// at its outcome poll, and handles it late.
			await seedHeldSend(node, reservationKeyFor(key), session("sender"));
			const read = await node.state.reservations.read(reservationKeyFor(key));
			assert.ok(read.status === "active");
			const { fencingToken, wakeGeneration } = read.reservation;
			assert.equal(
				(
					await node.state.reservations.requestWake(reservationKeyFor(key), {
						fencingToken,
						wakeGeneration,
						messageId: "m",
					})
				).status,
				"requested",
			);
			await vi.advanceTimersByTimeAsync(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS);
			assert.equal(wakeFramesOf(owner).length, 0);
			// Meanwhile the child is parked and made wakeable again, and that generation's own request wakes it.
			reserve(node, key, owner, false);
			await flush();
			reserve(node, key, owner, true);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1);
			open();
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 1, "the earlier generation's request goes nowhere");
		});

		test("a deferred wake whose reservation ended before it was due does not wake a later release of the child", async () => {
			vi.useFakeTimers(FAKED);
			const { ownerNode, origin, owner, sender, key } = await overTheRate();
			origin.router.routeSend(remoteSend(sender, "child", true).request);
			await flush();
			await flush();
			assert.equal(origin.answered.length, 1, "the wake was deferred");
			// The owner gives the release up, and releases the child again with nothing waiting for it.
			ownerNode.router.restoringReleased(key, owner.info.id);
			await flush();
			reserve(ownerNode, key, owner, true);
			await flush();
			vi.advanceTimersByTime(60_000);
			await flush();
			await flush();
			assert.equal(wakeFramesOf(owner).length, 2, "the earlier release's timer wakes nobody");
		});
	});

	test("a released child's wake frame carries no capability (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		const sender = session("sender");
		node.sessions.set(owner.info.id, owner);
		const key = releasedReservationKey("child");
		await seedHeldSend(node, key, sender);
		reserve(node, key, owner, true);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child" }]);
	});

	test("a wake reservation re-made after a non-wake one wakes the held sends (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		const sender = session("sender");
		node.sessions.set(owner.info.id, owner);
		const capability = `${randomUUID()}.capability`;
		await seedHeldSend(node, reservationKeyFor(capability), sender);
		reserve(node, capability, owner, false);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.equal(wakeFramesOf(owner).length, 0);
		reserve(node, capability, owner, true);
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1);
	});

	test("a wake reservation with nothing held asks for no wake (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		node.sessions.set(owner.info.id, owner);
		reserve(node, `${randomUUID()}.capability`, owner, true);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.equal(wakeFramesOf(owner).length, 0);
	});

	test("the outcome poll delivers a wake requested without a hint only while a reservation is mirrored (#4326)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const idle = await startNode(shared);
		const idleTakes = idle.spied.takeWakeCalls.length;
		await vi.advanceTimersByTimeAsync(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS);
		assert.equal(idle.spied.takeWakeCalls.length, idleTakes, "nothing mirrored: no wake read");

		const node = await startNode(shared);
		const owner = session("owner");
		node.sessions.set(owner.info.id, owner);
		const capability = `${randomUUID()}.capability`;
		reserve(node, capability, owner, true);
		await flush();
		const takesBefore = node.spied.takeWakeCalls.length;
		assert.deepEqual((await node.state.reservations.requestWake(reservationKeyFor(capability))).status, "requested");
		await vi.advanceTimersByTimeAsync(MULTI_NODE_OUTCOME_POLL_INTERVAL_MS);
		await flush();
		assert.equal(node.spied.takeWakeCalls.length, takesBefore + 1);
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child", capability }]);
	});
});

describe("router answers from a delivery made on this broker", () => {
	test("a retry of a send delivered here, whose recipient moved to another broker, hears delivered only once its record is durable, and outcome unknown when it never is", async () => {
		const shared = await cluster();
		let durable: Promise<void> | undefined;
		const here = await startNode(shared, {
			deliveredMessages: {
				lookupForTarget: () => "match",
				lookupQuestionTarget: () => undefined,
				durable: () => durable,
			},
		});
		const there = await startNode(shared);
		const sender = session("sender");
		here.sessions.set(sender.info.id, sender);
		const recipient = session("recipient");
		there.sessions.set(recipient.info.id, recipient);
		await there.router.sessionRegistered(recipient, { groups: new Set([CREW]) });
		await flush();
		const answersTo = (id: string) =>
			framesOf(sender).filter((frame) => "messageId" in frame && frame.messageId === id);
		const waitingRecord = () => {
			let settle: { resolve(): void; reject(error: Error): void } = { resolve: () => {}, reject: () => {} };
			durable = new Promise<void>((resolve, reject) => {
				settle = { resolve, reject };
			});
			durable.catch(() => {});
			return settle;
		};

		const synced = waitingRecord();
		const first = remoteSend(sender, "recipient", false);
		here.router.routeSend(first.request);
		await flush();
		assert.deepEqual(answersTo(first.id), [], "no answer while the record it would be answered from can be lost");
		synced.resolve();
		await flush();
		assert.deepEqual(
			answersTo(first.id).map((frame) => frame.type),
			["delivered"],
		);

		const lost = waitingRecord();
		const second = remoteSend(sender, "recipient", false);
		here.router.routeSend(second.request);
		await flush();
		assert.deepEqual(answersTo(second.id), []);
		lost.reject(new Error("disk I/O error"));
		await flush();
		const [answer] = answersTo(second.id);
		assert.equal(answer?.type, "delivery_failed");
		assert.equal(
			answer?.type === "delivery_failed" ? answer.outcomeUnknown : undefined,
			true,
			"a record that never became durable answers nothing as delivered: the outcome is unknown",
		);
	});
});

describe("router remote reservation hold (#4326)", () => {
	test("the first send held for a wake reservation wakes the owner's broker through a hint, the second does not (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared);
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		const key = releasedReservationKey("child");
		reserve(ownerNode, key, owner, true);
		await flush();

		const first = remoteSend(sender, "child", true);
		senderNode.router.routeSend(first.request);
		await flush();
		assert.deepEqual(framesOf(sender), [
			{
				type: "send_held",
				messageId: first.id,
				attemptId: first.attemptId,
				timeoutMs: RESTORING_RECIPIENT_HOLD_MS,
			},
		]);
		assert.deepEqual(senderNode.spied.requestWakeCalls, [key]);
		assert.deepEqual(senderNode.published, [{ brokerId: ownerNode.router.brokerId, reason: "outcome", version: 0 }]);
		assert.deepEqual(wakeFramesOf(sender), []);
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child" }]);

		const second = remoteSend(sender, "child", true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(senderNode.spied.requestWakeCalls, [key]);
		assert.equal(senderNode.published.length, 1);
		assert.equal(wakeFramesOf(owner).length, 1);
	});

	test("the owner's own broker wakes its child directly, with no hint (#4326)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		const sender = session("sender");
		node.sessions.set(owner.info.id, owner);
		node.sessions.set(sender.info.id, sender);
		const capability = `${randomUUID()}.capability`;
		reserve(node, capability, owner, true);
		await flush();
		node.router.routeSend(remoteSend(sender, "child", true).request);
		await flush();
		assert.deepEqual(node.published, []);
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child", capability }]);
	});

	test("a send held for a reservation without wake asks for no wake (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared);
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		reserve(ownerNode, `${randomUUID()}.capability`, owner, false);
		await flush();
		const held = remoteSend(sender, "child", true);
		senderNode.router.routeSend(held.request);
		await flush();
		assert.equal(framesOf(sender)[0]?.type, "send_held");
		assert.deepEqual(senderNode.spied.requestWakeCalls, []);
		assert.deepEqual(senderNode.published, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a wake the store reports as not wakeable sends no hint (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared, { requestWakeStatus: "not-wakeable" });
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		reserve(ownerNode, releasedReservationKey("child"), owner, true);
		await flush();
		senderNode.router.routeSend(remoteSend(sender, "child", true).request);
		await flush();
		assert.equal(framesOf(sender)[0]?.type, "send_held");
		assert.equal(senderNode.spied.requestWakeCalls.length, 1);
		assert.deepEqual(senderNode.published, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a send that does not wait is refused with the reason code of its reservation (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared);
		const owner = session("owner");
		ownerNode.sessions.set(owner.info.id, owner);
		const sender = session("sender");
		senderNode.sessions.set(sender.info.id, sender);
		reserve(ownerNode, releasedReservationKey("child"), owner, false);
		await flush();
		const parked = remoteSend(sender, "child", false);
		senderNode.router.routeSend(parked.request);
		await flush();
		assert.deepEqual(framesOf(sender), [
			{
				type: "delivery_failed",
				messageId: parked.id,
				attemptId: parked.attemptId,
				reason: restoringRecipientRetryReason("child"),
				reasonCode: "recipient_parked",
			},
		]);

		reserve(ownerNode, releasedReservationKey("child"), owner, true);
		await flush();
		const waking = remoteSend(sender, "child", false);
		senderNode.router.routeSend(waking.request);
		await flush();
		assert.deepEqual(framesOf(sender).slice(1), [
			{
				type: "delivery_failed",
				messageId: waking.id,
				attemptId: waking.attemptId,
				reason: restoringRecipientRetryReason("child"),
				reasonCode: "recipient_not_restored",
			},
		]);
		assert.deepEqual(senderNode.spied.requestWakeCalls, []);
	});

	test("a held send whose row another broker dropped still fails with its reason code when the hold expires (#4326)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared);
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		reserve(ownerNode, releasedReservationKey("child"), owner, false);
		await flush();
		const held = remoteSend(sender, "child", true);
		senderNode.router.routeSend(held.request);
		await flush();
		assert.equal(framesOf(sender).length, 1);
		// Another broker took the sender's broker for gone and dropped the send's held row; the child stays reserved.
		assert.equal((await ownerNode.state.heldSends.drop(held.id)).status, "dropped");
		await vi.advanceTimersByTimeAsync(RESTORING_RECIPIENT_HOLD_MS);
		await flush();
		assert.deepEqual(framesOf(sender).slice(1), [
			{
				type: "delivery_failed",
				messageId: held.id,
				attemptId: held.attemptId,
				reason: restoringRecipientRetryReason("child"),
				reasonCode: "recipient_parked",
			},
		]);
	});

	test("a held send nobody restores fails with its reason code when the hold expires (#4326)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared);
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		reserve(ownerNode, releasedReservationKey("child"), owner, false);
		await flush();
		const held = remoteSend(sender, "child", true);
		senderNode.router.routeSend(held.request);
		await flush();
		assert.equal(framesOf(sender).length, 1);
		await vi.advanceTimersByTimeAsync(RESTORING_RECIPIENT_HOLD_MS);
		await flush();
		assert.deepEqual(framesOf(sender).slice(1), [
			{
				type: "delivery_failed",
				messageId: held.id,
				attemptId: held.attemptId,
				reason: restoringRecipientRetryReason("child"),
				reasonCode: "recipient_parked",
			},
		]);
	});
});

describe("router reservation consumption (#4326)", () => {
	async function reserveRaw(
		node: Node,
		reservationKey: string,
		dormant: boolean,
		options: { readonly group?: string; readonly owner?: string } = {},
	): Promise<void> {
		const reserved = await node.state.reservations.reserve({
			reservationKey,
			ownerSessionId: options.owner ?? `owner-${dormant ? "dormant" : "live"}-${reservationKey.slice(-6)}`,
			ownerBrokerId: "other-broker",
			childName: "child",
			childTarget: "child",
			aliases: [],
			group: options.group ?? CREW,
			dormant,
			wake: true,
		});
		assert.equal(reserved.status, "reserved");
	}

	const statusOf = async (node: Node, key: string): Promise<string> => {
		const read = await node.state.reservations.read(key);
		return read.status === "ended" ? read.end.outcome : read.status;
	};

	test("a child registering under its owner's capability consumes its released reservation in its groups and leaves dormant capability ones (#4326)", async () => {
		const node = await startNode(await cluster());
		const releasedKey = releasedReservationKey("child");
		const dormantKey = reservationKeyFor(`${randomUUID()}.capability`);
		const otherGroupKey = releasedReservationKey("other");
		await reserveRaw(node, releasedKey, false, { owner: "the-owner" });
		await reserveRaw(node, dormantKey, true);
		await reserveRaw(node, otherGroupKey, false, { group: normalizeGroup("elsewhere"), owner: "the-other-owner" });
		await node.router.sessionRegistered(session("child"), {
			childName: "Child",
			groups: new Set([CREW]),
			authorizedBy: "the-owner",
		});
		assert.equal(await statusOf(node, releasedKey), "consumed");
		assert.equal(await statusOf(node, dormantKey), "active");
		assert.equal(await statusOf(node, otherGroupKey), "active");
	});

	test("a session that shares a released child's name and group, with no capability or another session's, leaves its reservation (#4326)", async () => {
		const node = await startNode(await cluster());
		const releasedKey = releasedReservationKey("child");
		await reserveRaw(node, releasedKey, false, { owner: "the-owner" });
		await node.router.sessionRegistered(session("squatter"), { childName: "child", groups: new Set([CREW]) });
		assert.equal(await statusOf(node, releasedKey), "active");
		await node.router.sessionRegistered(session("impostor"), {
			childName: "child",
			groups: new Set([CREW]),
			authorizedBy: "another-owner",
		});
		assert.equal(await statusOf(node, releasedKey), "active");
	});

	test("a released reservation outside the registering groups stays (#4326)", async () => {
		const node = await startNode(await cluster());
		const key = releasedReservationKey("child");
		await reserveRaw(node, key, false, { group: normalizeGroup("elsewhere") });
		await node.router.sessionRegistered(session("child"), { childName: "child", groups: new Set([CREW]) });
		assert.equal(await statusOf(node, key), "active");
	});

	test("a child registering with its capability consumes it and its dormant siblings (#4326)", async () => {
		const node = await startNode(await cluster());
		const capability = `${randomUUID()}.capability`;
		const ownKey = reservationKeyFor(capability);
		const siblingKey = reservationKeyFor(`${randomUUID()}.capability`);
		await reserveRaw(node, ownKey, false);
		await reserveRaw(node, siblingKey, true);
		await node.router.sessionRegistered(session("child"), {
			capability,
			childName: "child",
			groups: new Set([CREW]),
		});
		assert.equal(await statusOf(node, ownKey), "consumed");
		assert.equal(await statusOf(node, siblingKey), "consumed");
	});

	test("a capability without a child name consumes only its own reservation (#4326)", async () => {
		const node = await startNode(await cluster());
		const capability = `${randomUUID()}.capability`;
		const ownKey = reservationKeyFor(capability);
		const siblingKey = reservationKeyFor(`${randomUUID()}.capability`);
		await reserveRaw(node, ownKey, false);
		await reserveRaw(node, siblingKey, true);
		await node.router.sessionRegistered(session("child"), { capability, groups: new Set([CREW]) });
		assert.equal(await statusOf(node, ownKey), "consumed");
		assert.equal(await statusOf(node, siblingKey), "active");
	});

	test("a child that leaves while its registration still takes its presence over leaves the released reservation its owner made after it left, and ends its own (#4488)", async () => {
		let answer!: () => void;
		const node = await startNode(await cluster(), {
			presenceAcquireGate: new Promise<void>((resolve) => {
				answer = resolve;
			}),
		});
		const capability = `${randomUUID()}.capability`;
		const ownKey = reservationKeyFor(capability);
		const releasedKey = releasedReservationKey("child");
		await reserveRaw(node, ownKey, false);
		const child = session("child");
		const registered = node.router.sessionRegistered(child, {
			capability,
			childName: "child",
			groups: new Set([CREW]),
			authorizedBy: "the-owner",
		});
		await flush();
		// The child is released while its broker is still taking its presence over: it leaves, and its owner reserves
		// it as released, before the registration gets to the reservations it consumes.
		node.router.sessionLeft(child);
		await reserveRaw(node, releasedKey, true, { owner: "the-owner" });
		answer();
		await registered;
		await flush();
		assert.equal(
			await statusOf(node, releasedKey),
			"active",
			"the released child stays reserved, so a send wakes it",
		);
		assert.equal(await statusOf(node, ownKey), "consumed");
	});

	test("a registration still taking its presence over leaves a released reservation its owner made after it began, before the broker sees the child leave (#4488)", async () => {
		let answer!: () => void;
		const node = await startNode(await cluster(), {
			presenceAcquireGate: new Promise<void>((resolve) => {
				answer = resolve;
			}),
		});
		const capability = `${randomUUID()}.capability`;
		const ownKey = reservationKeyFor(capability);
		const releasedKey = releasedReservationKey("child");
		await reserveRaw(node, ownKey, false);
		const registered = node.router.sessionRegistered(session("child"), {
			capability,
			childName: "child",
			groups: new Set([CREW]),
			authorizedBy: "the-owner",
		});
		await flush();
		// The child is released while the broker still takes its presence over; its leave has not reached the broker.
		await reserveRaw(node, releasedKey, true, { owner: "the-owner" });
		answer();
		await registered;
		await flush();
		assert.equal(
			await statusOf(node, releasedKey),
			"active",
			"the released child stays reserved, so a send wakes it",
		);
		assert.equal(await statusOf(node, ownKey), "consumed");
	});

	test("a consume retried after a store error ends the reservations the registration found, and leaves a released one its owner made after it began (#5138)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const node = await startNode(await cluster(), { consumeFailures: 1 });
			const capability = `${randomUUID()}.capability`;
			const ownKey = reservationKeyFor(capability);
			const releasedKey = releasedReservationKey("child");
			await reserveRaw(node, ownKey, false);
			await node.router.sessionRegistered(session("child"), {
				capability,
				childName: "child",
				groups: new Set([CREW]),
				authorizedBy: "the-owner",
			});
			await flush();
			assert.equal(await statusOf(node, ownKey), "active", "the failed consume ended nothing");
			// The child is released again before the store recovers: its owner's new reservation is newer than the registration.
			await reserveRaw(node, releasedKey, true, { owner: "the-owner" });
			vi.advanceTimersByTime(BROKER_LEASE_RENEW_INTERVAL_MS);
			await vi.waitFor(async () => assert.equal(await statusOf(node, ownKey), "consumed"), {
				timeout: 2_000,
				interval: 5,
			});
			assert.equal(await statusOf(node, releasedKey), "active", "the released child stays reserved");
			assert.ok(vi.mocked(console.error).mock.calls.some(([text]) => String(text).includes("consume failed")));
		} finally {
			vi.useRealTimers();
		}
	});

	test("a registration naming neither a capability nor a child consumes nothing and reports no error (#4326)", async () => {
		const node = await startNode(await cluster());
		const key = releasedReservationKey("child");
		await reserveRaw(node, key, false);
		await node.router.sessionRegistered(session("child"), { groups: new Set([CREW]) });
		await flush();
		assert.equal(await statusOf(node, key), "active");
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});
});

describe("router wake delivery edge cases (#4326)", () => {
	async function hint(shared: Cluster, node: Node): Promise<void> {
		const bus = await shared.connectBus();
		await bus.publish({ brokerId: node.router.brokerId, reason: "outcome", version: 0 });
		await flush();
	}

	test("a wake request the store cannot read is skipped without an error (#4326)", async () => {
		const shared = await cluster();
		const node = await startNode(shared, { takeInvalid: true });
		const before = node.spied.takeWakeCalls.length;
		await hint(shared, node);
		assert.ok(node.spied.takeWakeCalls.length > before);
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("a wake request for an owner not connected here is consumed and skipped without an error (#4326)", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const reserved = await node.state.reservations.reserve({
			reservationKey: "absent-owner",
			ownerSessionId: "gone-session",
			ownerBrokerId: node.router.brokerId,
			childName: "child",
			childTarget: "child",
			aliases: [],
			group: CREW,
			dormant: false,
			wake: true,
		});
		assert.equal(reserved.status, "reserved");
		assert.deepEqual(await node.state.reservations.requestWake("absent-owner"), { status: "requested" });
		await hint(shared, node);
		assert.deepEqual(await node.state.reservations.takeWakeRequests(node.router.brokerId), {
			status: "taken",
			requests: [],
		});
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("a wake request for a reservation this broker does not mirror still wakes its owner, without a capability (#4326)", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const owner = session("owner");
		node.sessions.set(owner.info.id, owner);
		await node.state.reservations.reserve({
			reservationKey: "unmirrored",
			ownerSessionId: owner.info.id,
			ownerBrokerId: node.router.brokerId,
			childName: "child",
			childTarget: "child",
			aliases: [],
			group: CREW,
			dormant: false,
			wake: true,
		});
		await node.state.reservations.requestWake("unmirrored");
		await hint(shared, node);
		assert.deepEqual(wakeFramesOf(owner), [{ type: "restoring_recipient_wake", childName: "child" }]);
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});
});

describe("released child sends queued across faults (#4401)", () => {
	const CHILD = "child";
	const WAKE = { type: "restoring_recipient_wake", childName: CHILD };

	function useFakeClock(): void {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
	}

	async function register(node: Node, target: BrokerConnectedSession): Promise<void> {
		node.sessions.set(target.info.id, target);
		await node.router.sessionRegistered(target);
		await flush();
	}

	function leave(node: Node, target: BrokerConnectedSession): void {
		node.sessions.delete(target.info.id);
		node.router.sessionLeft(target);
	}

	/** A subagent that registered on `node` and was released: it left, and stays known. */
	async function releasedChild(node: Node, name = CHILD): Promise<BrokerConnectedSession> {
		const child = session(name);
		await register(node, child);
		leave(node, child);
		await flush();
		return child;
	}

	/** The ids Subagents reserves for a released child besides its name. */
	const aliasesOf = (child: BrokerConnectedSession): string[] => [
		child.registrationReturnAddress ?? "",
		child.info.id,
	];

	function reserveReleased(
		node: Node,
		owner: BrokerConnectedSession,
		child: BrokerConnectedSession,
		options: { readonly wake?: boolean; readonly aliases?: readonly string[] } = {},
	): void {
		node.router.restoringReserved(
			releasedReservationKey(CHILD),
			owner.info.id,
			CHILD,
			CREW,
			options.aliases ?? aliasesOf(child),
			true,
			{ wake: options.wake ?? true, replaceAliases: true },
		);
	}

	/** The same session reconnecting through a new socket: a restarted owner, or a woken child. */
	const reconnected = (target: BrokerConnectedSession): BrokerConnectedSession => ({
		...target,
		socket: fakeSocket(),
	});

	async function wakeAndRegister(
		node: Node,
		owner: BrokerConnectedSession,
		child: BrokerConnectedSession,
	): Promise<BrokerConnectedSession> {
		const back = reconnected(child);
		node.sessions.set(back.info.id, back);
		await node.router.sessionRegistered(back, {
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		await flush();
		return back;
	}

	const messageIdsOf = (target: BrokerConnectedSession): string[] =>
		framesOf(target).flatMap((frame) => (frame.type === "message" ? [frame.message.id] : []));

	/** Sends from `sender` that its broker reports as queued for the offline child. */
	async function queueSends(senderNode: Node, sender: BrokerConnectedSession, count: number): Promise<string[]> {
		const ids: string[] = [];
		for (let index = 0; index < count; index++) {
			const send = remoteSend(sender, CHILD, true);
			senderNode.router.routeSend(send.request);
			await flush();
			ids.push(send.id);
		}
		assert.deepEqual(
			framesOf(sender)
				.slice(-count)
				.map((frame) => (frame.type === "queued" ? [frame.messageId, frame.target] : frame.type)),
			ids.map((id) => [id, "offline session"]),
		);
		return ids;
	}

	/** Rows another node's broker queued for `target` in the shared outbox. */
	async function enqueueFor(node: Node, target: BrokerConnectedSession, count = 1): Promise<string[]> {
		const from = session("remote-sender").info;
		const ids: string[] = [];
		for (let index = 0; index < count; index++) {
			const id = randomUUID();
			const enqueued = await node.state.outbox.enqueue({
				targetIdentity: deliveryTargetIdentity(target),
				originBrokerId: "other-origin",
				digest: id,
				frame: { type: "message", from, message: { id, timestamp: 1, content: { text: "queued" } } },
			});
			assert.equal(enqueued.status, "inserted");
			ids.push(id);
		}
		return ids;
	}

	async function receiveAll(node: Node, child: BrokerConnectedSession, ids: readonly string[]): Promise<void> {
		for (const id of ids) assert.equal(node.router.received(child, id), true);
		await flush();
	}

	async function rowStates(node: Node, ids: readonly string[]): Promise<string[]> {
		return Promise.all(
			ids.map(async (id) => {
				const read = await node.state.outbox.read(id);
				return read.status === "found" ? read.row.state : read.status;
			}),
		);
	}

	async function ownerSenderAndChild(
		shared: Cluster,
		ownerNode: Node,
		senderOptions: Parameters<typeof startNode>[1] = {},
	) {
		const senderNode = await startNode(shared, senderOptions);
		const owner = session("owner");
		const sender = session("sender");
		await register(ownerNode, owner);
		await register(senderNode, sender);
		const child = await releasedChild(ownerNode);
		reserveReleased(ownerNode, owner, child);
		await flush();
		return { senderNode, owner, sender, child };
	}

	test("sends queued while the owner's broker is down wake the child once the owner reserves it through a restarted broker, and arrive once each, in order (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		await ownerNode.router.close();
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS + 1_000);
		const ids = await queueSends(senderNode, sender, 3);

		const restarted = await startNode(shared);
		const reconnectedOwner = reconnected(owner);
		restarted.sessions.set(owner.info.id, reconnectedOwner);
		reserveReleased(restarted, reconnectedOwner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(reconnectedOwner), [WAKE]);

		const back = await wakeAndRegister(restarted, reconnectedOwner, child);
		assert.deepEqual(messageIdsOf(back), ids);
		await receiveAll(restarted, back, ids);
		assert.deepEqual(await rowStates(restarted, ids), ["delivered", "delivered", "delivered"]);
		await vi.advanceTimersByTimeAsync(OUTBOX_CLAIM_STALE_AFTER_MS + OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(messageIdsOf(back), ids, "nothing is delivered again");
		assert.equal(wakeFramesOf(reconnectedOwner).length, 1);
	});

	test("sends queued for a released child still wake it and arrive once each, in order, when its owner returns after the brokers forgot the child (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		await ownerNode.router.close();
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS + 1_000);
		const ids = await queueSends(senderNode, sender, 3);
		// The owner stays away past the known-session retention; the swarm's maintainer prunes the child's record meanwhile.
		vi.setSystemTime(Date.now() + KNOWN_SESSION_RETENTION_MS);
		await vi.advanceTimersByTimeAsync(MAINTENANCE_INTERVAL_MS);
		await flush();
		const forgotten = await senderNode.state.knownSessions.lookup(child.info.id, Number.MAX_SAFE_INTEGER);
		assert.deepEqual(forgotten, { status: "found", sessions: [] });

		const restarted = await startNode(shared);
		const reconnectedOwner = reconnected(owner);
		restarted.sessions.set(owner.info.id, reconnectedOwner);
		reserveReleased(restarted, reconnectedOwner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(reconnectedOwner), [WAKE]);

		const back = await wakeAndRegister(restarted, reconnectedOwner, child);
		assert.deepEqual(messageIdsOf(back), ids);
		await receiveAll(restarted, back, ids);
		assert.deepEqual(await rowStates(restarted, ids), ["delivered", "delivered", "delivered"]);
		await vi.advanceTimersByTimeAsync(OUTBOX_CLAIM_STALE_AFTER_MS + OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(messageIdsOf(back), ids, "nothing is delivered again");
		assert.equal(wakeFramesOf(reconnectedOwner).length, 1);
	});

	test("sends still queued when the owner's process is killed, before and after it woke the child, reach the child once each, in order, through the next owner process (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		leave(ownerNode, owner);
		await flush();
		const ids = await queueSends(senderNode, sender, 3);

		const secondOwner = reconnected(owner);
		await register(ownerNode, secondOwner);
		reserveReleased(ownerNode, secondOwner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(secondOwner), [WAKE]);
		assert.deepEqual(await rowStates(ownerNode, ids), ["queued", "queued", "queued"]);
		leave(ownerNode, secondOwner);
		await flush();

		const thirdOwner = reconnected(owner);
		await register(ownerNode, thirdOwner);
		reserveReleased(ownerNode, thirdOwner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(thirdOwner), [WAKE]);
		assert.deepEqual(wakeFramesOf(owner), []);

		const back = await wakeAndRegister(ownerNode, thirdOwner, child);
		assert.deepEqual(messageIdsOf(back), ids);
		await receiveAll(ownerNode, back, ids);
		assert.deepEqual(await rowStates(ownerNode, ids), ["delivered", "delivered", "delivered"]);
		await vi.advanceTimersByTimeAsync(OUTBOX_CLAIM_STALE_AFTER_MS + OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(messageIdsOf(back), ids, "nothing is delivered again");
		assert.equal(wakeFramesOf(secondOwner).length, 1);
		assert.equal(wakeFramesOf(thirdOwner).length, 1);
	});

	test("sends queued while the owner's broker cannot renew its reservation wake the child at that broker's next backup poll, once (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const ownerNode = await startNode(shared, { loseReservationRenewals: true });
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS + 1_000);
		const ids = await queueSends(senderNode, sender, 2);
		assert.deepEqual(wakeFramesOf(owner), []);

		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1, "the backup poll wakes a reservation once");

		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(messageIdsOf(back), ids);
	});

	test("sends held for a released child are handed on in the order they were held, also when a check of the holds read its reservation just before the child registered (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[first.id, second.id],
		);

		// A check of the holds starts while the child is away. Its first read of the reservation answers that it is
		// still reserved, but only after the child has registered and taken the reservation.
		const reservations = senderNode.state.reservations;
		const read = reservations.read.bind(reservations);
		const registered = Promise.withResolvers<void>();
		let late = true;
		vi.spyOn(reservations, "read").mockImplementation(async (key) => {
			const answer = await read(key);
			if (late) {
				late = false;
				await registered.promise;
			}
			return answer;
		});
		const hints = await shared.connectBus();
		cleanups.push(() => hints.close());
		await hints.publish({ brokerId: senderNode.router.brokerId, reason: "outcome", version: 0 });
		await flush();
		assert.deepEqual(senderNode.dispatched, [], "held while the check waits for its read");

		await wakeAndRegister(ownerNode, owner, child);
		registered.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
	});

	test("sends held for a released child before and after its wake's capability took the reservation over are handed on in the order they were held, also when a check of the holds read that capability's reservation just before the child registered (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		// The owner restores the child under a capability of its own, which takes the released reservation over.
		const capability = `${randomUUID()}.capability`;
		ownerNode.router.restoringReserved(capability, owner.info.id, CHILD, CREW, aliasesOf(child), false);
		await flush();
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[first.id, second.id],
		);
		assert.deepEqual(senderNode.dispatched, [], "both held while the child is being restored");

		// A check of the holds starts while the child is away. Its first read of the capability's reservation answers
		// that it is still reserved, but only after the child has registered with it and taken it.
		const reservations = senderNode.state.reservations;
		const read = reservations.read.bind(reservations);
		const registered = Promise.withResolvers<void>();
		let late = true;
		vi.spyOn(reservations, "read").mockImplementation(async (key) => {
			const answer = await read(key);
			if (late && key === reservationKeyFor(capability)) {
				late = false;
				await registered.promise;
			}
			return answer;
		});
		const hints = await shared.connectBus();
		cleanups.push(() => hints.close());
		await hints.publish({ brokerId: senderNode.router.brokerId, reason: "outcome", version: 0 });
		await flush();
		assert.deepEqual(senderNode.dispatched, [], "held while the check waits for its read");

		const back = reconnected(child);
		ownerNode.sessions.set(back.info.id, back);
		await ownerNode.router.sessionRegistered(back, {
			capability,
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		registered.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
	});

	test("a send that arrives once a released child is back waits behind the sends its sender still holds for it (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[first.id],
		);

		// The child registers, but the sender's broker has not handed the held send on yet: its check of the holds waits
		// for a read of the reservation.
		const reservations = senderNode.state.reservations;
		const read = reservations.read.bind(reservations);
		const checked = Promise.withResolvers<void>();
		vi.spyOn(reservations, "read").mockImplementation(async (key) => {
			await checked.promise;
			return read(key);
		});
		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(senderNode.dispatched, [], "the first send is still held");

		// The sender's next send to the child finds it back.
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child before the held send");

		checked.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
		assert.deepEqual(messageIdsOf(back), [], "the second send is handed on after the first, not delivered past it");
	});

	test("a send that finds a released child back waits behind its sender's send held for the reservation that took over, also when an earlier send's held row is gone (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		// The owner restores the child under a capability of its own, which takes the released reservation over, and the
		// first send's held row is gone from the shared store while this broker still holds the send.
		const capability = `${randomUUID()}.capability`;
		ownerNode.router.restoringReserved(capability, owner.info.id, CHILD, CREW, aliasesOf(child), false);
		await flush();
		assert.equal((await senderNode.state.heldSends.drop(first.id)).status, "dropped");
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[first.id, second.id],
		);

		// The child registers with the capability, but the sender's broker has not handed the second send on yet: its
		// check of the holds waits for a read of the reservation.
		const reservations = senderNode.state.reservations;
		const read = reservations.read.bind(reservations);
		const checked = Promise.withResolvers<void>();
		vi.spyOn(reservations, "read").mockImplementation(async (key) => {
			await checked.promise;
			return read(key);
		});
		const back = reconnected(child);
		ownerNode.sessions.set(back.info.id, back);
		await ownerNode.router.sessionRegistered(back, {
			capability,
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		await flush();

		// The sender's next send finds the child back. Its earliest earlier hold has no row any more, but the second send
		// is still held: the third waits behind it.
		const third = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(third.request);
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child before the held send");

		checked.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id, third.id]);
	});

	test("a send whose held row another broker dropped is still handed on by the broker that holds it, and a later send waits behind it (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		// Another broker took the sender's broker for gone and dropped the first send's held row.
		assert.equal((await senderNode.state.heldSends.drop(first.id)).status, "dropped");
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[first.id, second.id],
		);

		await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(senderNode.dispatched, [first.id, second.id], "both are handed on, in the order they were sent");
	});

	test("a send that finds no reservation waits behind its sender's earlier send still held here, also when another broker dropped that send's row (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		assert.equal((await senderNode.state.heldSends.drop(first.id)).status, "dropped");
		// The next send's reservation lookup misses, as one made while the child's reservation is being taken over can.
		const lookup = senderNode.state.reservations.lookup.bind(senderNode.state.reservations);
		vi.spyOn(senderNode.state.reservations, "lookup").mockImplementationOnce(async () => ({ status: "none" }));
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		vi.mocked(senderNode.state.reservations.lookup).mockImplementation(lookup);
		assert.deepEqual(
			framesOf(sender).flatMap((frame) =>
				(frame.type === "send_held" || frame.type === "queued" || frame.type === "delivered") &&
				frame.messageId === second.id
					? [frame.type]
					: [],
			),
			["send_held"],
			"the second send is held behind the first, not sent on ahead of it",
		);

		await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
	});

	test("a released child coming back has the broker holding sends for it hand them on at once, also when the owner's broker took that broker for gone (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		// The sender's broker is missing from the live brokers the owner's broker reads, as one that just restarted can be.
		const lease = (await senderNode.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS)).find(
			(live) => live.holderId === senderNode.router.brokerId,
		);
		assert.ok(lease !== undefined);
		await senderNode.state.leases.release(lease);

		await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(
			senderNode.dispatched,
			[first.id, second.id],
			"both are handed on as the child comes back, in order, not at the sender's broker's next poll",
		);
	});

	for (const ownerListed of [true, false])
		test(`a released child coming back has its owner's broker drop only the held rows of brokers that are gone${ownerListed ? "" : ", also while the owner's broker is missing from the live brokers"} (#4326)`, async () => {
			const shared = await cluster();
			const ownerNode = await startNode(shared);
			const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
			const first = remoteSend(sender, CHILD, true);
			senderNode.router.routeSend(first.request);
			await flush();
			const key = releasedReservationKey(CHILD);
			const listed = await senderNode.state.heldSends.list(key);
			assert.ok(listed.status === "listed" && listed.sends.length === 1);
			const [row] = listed.sends;
			// A row of a broker that is gone, and one of the owner's own broker, held for the same child.
			const heldBy = async (originBrokerId: string): Promise<string> => {
				const id = randomUUID();
				const held = await senderNode.state.heldSends.hold({
					...row!,
					originBrokerId,
					senderSessionId: `sender-of-${originBrokerId}`,
					request: { ...row!.request, message: { ...row!.request.message, id } },
				});
				assert.equal(held.status, "held");
				return id;
			};
			const gone = await heldBy("gone-broker");
			const owners = await heldBy(ownerNode.router.brokerId);
			if (!ownerListed) {
				const lease = (await ownerNode.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS)).find(
					(live) => live.holderId === ownerNode.router.brokerId,
				);
				assert.ok(lease !== undefined);
				await ownerNode.state.leases.release(lease);
			}
			// The sender's broker, which is live, has not looked at its holds yet when the child comes back.
			const reservations = senderNode.state.reservations;
			const read = reservations.read.bind(reservations);
			const checked = Promise.withResolvers<void>();
			vi.spyOn(reservations, "read").mockImplementation(async (reservationKey) => {
				await checked.promise;
				return read(reservationKey);
			});

			await wakeAndRegister(ownerNode, owner, child);
			const remaining = await senderNode.state.heldSends.list(key);
			assert.ok(remaining.status === "listed");
			assert.deepEqual(
				new Set(remaining.sends.map((send) => send.request.message.id)),
				new Set([first.id, owners]),
				"the live sender's row and the owner's own row stay; only the gone broker's row is dropped",
			);
			assert.ok(!remaining.sends.some((send) => send.request.message.id === gone));
			checked.resolve();
			await flush();
			assert.deepEqual(senderNode.dispatched, [first.id]);
		});

	test("a send to a released child that is back on the sender's own broker waits behind the sender's send still held for it (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();

		// The child comes back on the sender's broker, which has not handed the first send on yet: its check of the holds
		// waits for a read of the reservation.
		const reservations = senderNode.state.reservations;
		const read = reservations.read.bind(reservations);
		const checked = Promise.withResolvers<void>();
		vi.spyOn(reservations, "read").mockImplementation(async (key) => {
			await checked.promise;
			return read(key);
		});
		const back = reconnected(child);
		senderNode.sessions.set(back.info.id, back);
		await senderNode.router.sessionRegistered(back, {
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		await flush();

		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child before the held send");
		assert.deepEqual(senderNode.dispatched, []);

		checked.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
	});

	test("a send from a client that cannot wait is refused, not held behind its sender's send held for the released child (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, sender } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		const second = remoteSend(sender, CHILD, false);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).map((frame) => ("messageId" in frame ? [frame.type, frame.messageId] : [frame.type])),
			[
				["send_held", first.id],
				["delivery_failed", second.id],
			],
		);
	});

	test("a send behind its sender's held send is refused when that send's reservation already holds as many sends as it may (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, sender } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		const key = releasedReservationKey(CHILD);
		const listed = await senderNode.state.heldSends.list(key);
		assert.ok(listed.status === "listed" && listed.sends.length === 1);
		const [row] = listed.sends;
		// Other sessions' sends fill the reservation up to its limit of 256.
		for (let index = 1; index < 256; index++) {
			const id = randomUUID();
			const filled = await senderNode.state.heldSends.hold({
				...row!,
				senderSessionId: `other-${index}`,
				request: { ...row!.request, message: { ...row!.request.message, id } },
			});
			assert.equal(filled.status, "held");
		}
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		const answer = framesOf(sender).find((frame) => "messageId" in frame && frame.messageId === second.id);
		assert.equal(answer?.type, "delivery_failed", JSON.stringify(answer));
		assert.equal(
			answer?.type === "delivery_failed" ? answer.reason : undefined,
			restoringRecipientRetryReason(CHILD),
		);
	});

	test("a send that arrives while its sender's held send is being handed on to the released child that is back waits behind it (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();

		// The sender's broker finds the child back and hands the held send on, but removing its row from the shared
		// store takes a while.
		const heldSends = senderNode.state.heldSends;
		const drop = heldSends.drop.bind(heldSends);
		const dropping = Promise.withResolvers<void>();
		const dropped = Promise.withResolvers<void>();
		vi.spyOn(heldSends, "drop").mockImplementation(async (messageId) => {
			if (messageId === first.id) {
				dropping.resolve();
				await dropped.promise;
			}
			return drop(messageId);
		});
		const back = await wakeAndRegister(ownerNode, owner, child);
		await dropping.promise;
		assert.deepEqual(senderNode.dispatched, [], "the first send is not handed on before its row is removed");

		// The sender's next send to the child arrives meanwhile.
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child before the send being handed on");

		dropped.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
		assert.deepEqual(messageIdsOf(back), [], "the second send is handed on after the first, not delivered past it");
	});

	test("a send that arrived while its sender's held send was being handed on waits behind it until that send is routed again, and the child gets both in order (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode, {
			routesDispatched: true,
		});
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();

		// Removing the held send's row, and then writing it for the child, take a while.
		const { heldSends, outbox } = senderNode.state;
		const drop = heldSends.drop.bind(heldSends);
		const dropping = Promise.withResolvers<void>();
		const dropped = Promise.withResolvers<void>();
		vi.spyOn(heldSends, "drop").mockImplementation(async (messageId) => {
			if (messageId === first.id) {
				dropping.resolve();
				await dropped.promise;
			}
			return drop(messageId);
		});
		const enqueue = outbox.enqueue.bind(outbox);
		const writing = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		vi.spyOn(outbox, "enqueue").mockImplementation(async (request) => {
			if (request.frame.message.id === first.id) {
				writing.resolve();
				await written.promise;
			}
			return enqueue(request);
		});
		const back = await wakeAndRegister(ownerNode, owner, child);
		await dropping.promise;

		// The sender's next send arrives while the first is being handed on, and looks at the held sends only once the
		// first is being routed again.
		const list = heldSends.list.bind(heldSends);
		const listed = Promise.withResolvers<void>();
		vi.spyOn(heldSends, "list").mockImplementation(async (key) => {
			await listed.promise;
			return list(key);
		});
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		dropped.resolve();
		await flush();
		listed.resolve();
		await writing.promise;
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child while the first send is being written");

		written.resolve();
		await flush();
		assert.deepEqual(messageIdsOf(back), [first.id, second.id]);
	});

	test("a send that finds a released child back waits behind its sender's earlier send that is still being held for it (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);

		// The sender's first send finds the child away, and writing its hold takes a while.
		const { heldSends } = senderNode.state;
		const hold = heldSends.hold.bind(heldSends);
		const holding = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		vi.spyOn(heldSends, "hold").mockImplementation(async (send) => {
			holding.resolve();
			await written.promise;
			return hold(send);
		});
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await holding.promise;

		// Meanwhile the child comes back, and the sender's next send finds it.
		const back = await wakeAndRegister(ownerNode, owner, child);
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(messageIdsOf(back), [], "nothing reaches the child before the send being held");

		written.resolve();
		await flush();
		assert.deepEqual(senderNode.dispatched, [first.id, second.id]);
	});

	test("a send held for a released child before the shared storage stopped answering is told its outcome is unknown, and reaches the child when it is back", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);

		// The hold is saved, and the database stops answering as the broker asks the owner to wake the child.
		vi.spyOn(senderNode.state.reservations, "requestWake").mockRejectedValueOnce(
			new Error("Connection terminated unexpectedly"),
		);
		const sent = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(sent.request);
		await flush();
		const answer = framesOf(sender).find(
			(frame) => frame.type === "delivery_failed" && frame.messageId === sent.id,
		) as { reason?: string; outcomeUnknown?: true } | undefined;
		assert.ok(answer, "the sender is answered");
		assert.notEqual(answer.reason, SHARED_STORAGE_UNAVAILABLE_REASON, "not told that nothing was sent");
		assert.equal(answer.outcomeUnknown, true);

		await wakeAndRegister(ownerNode, owner, child);
		await flush();
		assert.deepEqual(senderNode.dispatched, [sent.id], "the held message is handed on to the child after all");
	});

	/**
	 * Holds one send for the released child, behind an earlier held send when `behindEarlier`, with the `failAt`th storage
	 * call on the sender's broker failing. A send its sender is told was not delivered is never handed to the child, and no
	 * send is handed to it twice. False once no call failed, as there were fewer than `failAt`.
	 */
	async function heldSendWithFailure(failAt: number, afterEffect: boolean, behindEarlier: boolean): Promise<boolean> {
		const plan: StorageFaultPlan = { armed: false, calls: 0, failAt, afterEffect };
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode, {
			wrap: (state) => failingStorageCall(state, plan),
		});
		if (behindEarlier) {
			const earlier = remoteSend(sender, CHILD, true);
			senderNode.router.routeSend(earlier.request);
			await flush();
		}
		const sent = remoteSend(sender, CHILD, true);
		plan.armed = true;
		senderNode.router.routeSend(sent.request);
		const answersOf = () =>
			framesOf(sender).filter(
				(frame) =>
					(frame.type === "send_held" ||
						frame.type === "queued" ||
						frame.type === "delivery_failed" ||
						frame.type === "delivered") &&
					frame.messageId === sent.id,
			);
		await vi.waitFor(() => assert.ok(answersOf().length > 0), { timeout: 2_000, interval: 5 });
		await flush();
		plan.armed = false;
		const listed = await (await shared.connectState()).heldSends.list(releasedReservationKey(CHILD));
		const heldRow = listed.status === "listed" && listed.sends.some((held) => held.request.message.id === sent.id);
		await wakeAndRegister(ownerNode, owner, child);
		await flush();
		const label = `call ${failAt} failing ${afterEffect ? "after" : "before"} its effect, ${behindEarlier ? "behind an earlier hold" : "first hold"}`;
		const handedOn = senderNode.dispatched.filter((id) => id === sent.id).length;
		const refusal = answersOf().find((frame) => frame.type === "delivery_failed" && frame.outcomeUnknown !== true);
		if (refusal?.type === "delivery_failed") {
			assert.ok(!heldRow, `${label}: told not delivered, but its held row stays to deliver it: ${refusal.reason}`);
			assert.equal(handedOn, 0, `${label}: told not delivered, but handed to the child: ${refusal.reason}`);
		}
		assert.ok(handedOn <= 1, `${label}: handed to the child ${handedOn} times`);
		return plan.calls >= failAt;
	}

	for (const behindEarlier of [false, true]) {
		for (const afterEffect of [false, true]) {
			test(`a send held for a released child ${behindEarlier ? "behind an earlier hold " : ""}is never handed to it after its sender was told it was not delivered, with each storage call failing ${afterEffect ? "after" : "before"} its effect in turn`, async () => {
				let failAt = 1;
				while (await heldSendWithFailure(failAt, afterEffect, behindEarlier)) failAt++;
				assert.ok(failAt > 2, `the send made storage calls: ${failAt - 1}`);
			}, 60_000);
		}
	}

	test("a held send handed on waits behind its sender's earlier send still held for the child's next restore (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode, {
			routesDispatched: true,
		});
		// Looking up the child's presence waits at a gate set before the send that should wait there.
		const { leases } = senderNode.state;
		const method = leases.listLiveFor === undefined ? "listLive" : "listLiveFor";
		const lookUp = (leases[method] as (...args: unknown[]) => Promise<never>).bind(leases);
		let gate: Promise<void> | undefined;
		vi.spyOn(leases, method).mockImplementation(async (...args: unknown[]) => {
			const waitFor = gate;
			gate = undefined;
			await waitFor;
			return lookUp(...args);
		});

		// The sender's first send is slow to look for the child; its second finds the released child's reservation and
		// waits for the first.
		const firstLooks = Promise.withResolvers<void>();
		gate = firstLooks.promise;
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await flush();
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();

		// Meanwhile the child is woken, comes back, leaves, and its owner restores it under a capability of its own.
		const back = await wakeAndRegister(ownerNode, owner, child);
		leave(ownerNode, back);
		const capability = `${randomUUID()}.capability`;
		ownerNode.router.restoringReserved(capability, owner.info.id, CHILD, CREW, aliasesOf(child), false);
		await flush();

		// The first send is held for that restore; the second for the released reservation the child took, so a check of
		// the holds hands the second on while the first stays held.
		const secondLooks = Promise.withResolvers<void>();
		gate = secondLooks.promise;
		firstLooks.resolve();
		await flush();
		// The sender's broker checks its holds again (the store's hint, or its backup poll).
		const hints = await shared.connectBus();
		cleanups.push(() => hints.close());
		await hints.publish({ brokerId: senderNode.router.brokerId, reason: "outcome", version: 0 });
		await flush();
		assert.deepEqual(senderNode.dispatched, [second.id]);

		// The child comes back under the capability before the second send finds it.
		const again = reconnected(back);
		ownerNode.sessions.set(again.info.id, again);
		await ownerNode.router.sessionRegistered(again, {
			capability,
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		await flush();
		secondLooks.resolve();
		await flush();
		assert.deepEqual(messageIdsOf(again), [first.id, second.id]);
	});

	test("a send for an expected recipient does not wait for its sender's earlier send on its way to be held (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const { heldSends } = senderNode.state;
		const hold = heldSends.hold.bind(heldSends);
		const holding = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		vi.spyOn(heldSends, "hold").mockImplementation(async (send) => {
			holding.resolve();
			await written.promise;
			return hold(send);
		});
		const first = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(first.request);
		await holding.promise;
		const back = await wakeAndRegister(ownerNode, owner, child);

		// A send that names the session it must reach is not one of the sends kept in order behind held ones.
		const addressed = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend({ ...addressed.request, expectedRecipientId: back.info.id });
		await flush();
		assert.deepEqual(messageIdsOf(back), [addressed.id], "it is delivered while the first send's hold is written");
		written.resolve();
		await flush();
	});

	test("a send on its way to a released child that is back is not held behind its sender's later send held after the child left again (#4326)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode, {
			routesDispatched: true,
		});
		const back = await wakeAndRegister(ownerNode, owner, child);

		// The sender's first send finds the child back, and reading the outbox for it takes a while.
		const { outbox } = senderNode.state;
		const read = outbox.read.bind(outbox);
		const reading = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const first = remoteSend(sender, CHILD, true);
		vi.spyOn(outbox, "read").mockImplementation(async (messageId) => {
			if (messageId === first.id) {
				reading.resolve();
				await answered.promise;
			}
			return read(messageId);
		});
		senderNode.router.routeSend(first.request);
		await reading.promise;

		// Meanwhile the child is released again, and the sender's second send is held for it.
		leave(ownerNode, back);
		reserveReleased(ownerNode, owner, back);
		await flush();
		const second = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(second.request);
		await flush();
		assert.deepEqual(
			framesOf(sender).flatMap((frame) => (frame.type === "send_held" ? [frame.messageId] : [])),
			[second.id],
		);

		answered.resolve();
		await flush();
		const again = await wakeAndRegister(ownerNode, owner, back);
		await flush();
		assert.deepEqual(senderNode.dispatched, [second.id], "the first send is not held behind the second");
		assert.deepEqual(messageIdsOf(again), [first.id, second.id]);
	});

	test("a send held for a released child waits while its wake restores it, and is handed on as soon as the child registers with that wake's capability, not at its broker's next outcome poll (#4488)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		const send = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(send.request);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);

		// The owner restores the child under a capability of its own, which takes the released reservation over.
		const capability = `${randomUUID()}.capability`;
		ownerNode.router.restoringReserved(capability, owner.info.id, CHILD, CREW, aliasesOf(child), false);
		await flush();
		assert.deepEqual(senderNode.dispatched, [], "held while the child is being restored");

		const back = reconnected(child);
		ownerNode.sessions.set(back.info.id, back);
		await ownerNode.router.sessionRegistered(back, {
			capability,
			childName: CHILD,
			groups: new Set([CREW]),
			authorizedBy: owner.info.id,
		});
		await flush();
		assert.deepEqual(senderNode.dispatched, [send.id]);
	});

	test("a send held while its owner makes a released child wakeable again wakes it once, also when the owner's broker looked for held sends before the send was written (#4488)", async () => {
		const shared = await cluster();
		const holdWritten = Promise.withResolvers<void>();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared, { holdGate: holdWritten.promise });
		const owner = session("owner");
		const sender = session("sender");
		await register(ownerNode, owner);
		await register(senderNode, sender);
		const child = await releasedChild(ownerNode);
		// The owner parks the child while it releases it: a send that finds it so is held without asking for a wake.
		reserveReleased(ownerNode, owner, child, { wake: false });
		await flush();
		const send = remoteSend(sender, CHILD, true);
		senderNode.router.routeSend(send.request);
		await flush();
		// Released, it is made wakeable while the held send is still being written.
		reserveReleased(ownerNode, owner, child);
		await flush();
		holdWritten.resolve();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "send_held");
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("a message a released child never confirmed wakes it again and reaches it once, also when its owner made it wakeable before the broker handled its departure (#4488)", async () => {
		const shared = await cluster();
		const departureHandled = Promise.withResolvers<void>();
		const ownerNode = await startNode(shared, { releaseClaimGate: departureHandled.promise });
		const owner = session("owner");
		await register(ownerNode, owner);
		const child = session(CHILD);
		const ids = await enqueueFor(ownerNode, child);
		await register(ownerNode, child);
		assert.deepEqual(messageIdsOf(child), ids, "written to the child, which is released before it confirms it");
		leave(ownerNode, child);
		reserveReleased(ownerNode, owner, child);
		await flush();
		departureHandled.resolve();
		await flush();
		assert.deepEqual(await rowStates(ownerNode, ids), ["queued"]);
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);

		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(messageIdsOf(back), ids);
		await receiveAll(ownerNode, back, ids);
		assert.deepEqual(await rowStates(ownerNode, ids), ["delivered"]);
		assert.equal(wakeFramesOf(owner).length, 1);
	});

	test("a released child that a broker still hosts is not woken for the sends being delivered to it (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		const child = session(CHILD);
		await register(node, owner);
		await register(node, child);
		await enqueueFor(node, child);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a released child whose broker crashed is woken once the presence lease it left behind is stale (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const node = await startNode(shared);
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		const crashed = await shared.connectState();
		const presence = {
			kind: "presence" as const,
			targetIdentity: deliveryTargetIdentity(child),
			session: child.info,
		};
		const acquired = await crashed.leases.acquire(presence, "crashed-broker", BROKER_LEASE_STALE_AFTER_MS);
		assert.equal(acquired.status, "acquired");
		const ids = await enqueueFor(node, child, 2);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [], "hosted while its presence lease is live");

		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		await vi.advanceTimersByTimeAsync(1);
		const back = await wakeAndRegister(node, owner, child);
		assert.deepEqual(messageIdsOf(back), ids);
	});

	test("reserving a woken child again neither wakes it again nor reads the store for it (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		await enqueueFor(node, child);
		reserveReleased(node, owner, child);
		await flush();
		const readsAfterWake = node.spied.heldListCalls;
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		assert.deepEqual(node.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		assert.equal(node.spied.heldListCalls, readsAfterWake);
	});

	test("a woken child that was parked and released again is woken again for the sends still waiting (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		await enqueueFor(node, child);
		reserveReleased(node, owner, child);
		await flush();
		reserveReleased(node, owner, child, { wake: false });
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE, WAKE]);
	});

	test("a child that registered through another broker and was released again is woken again by its owner's broker (#4401)", async () => {
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const otherNode = await startNode(shared);
		const owner = session("owner");
		await register(ownerNode, owner);
		const child = await releasedChild(ownerNode);
		const ids = await enqueueFor(ownerNode, child);
		reserveReleased(ownerNode, owner, child);
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1);

		const back = await wakeAndRegister(otherNode, owner, child);
		assert.deepEqual(messageIdsOf(back), ids);
		leave(otherNode, back);
		await flush();
		reserveReleased(ownerNode, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE, WAKE], "the earlier wake belonged to the reservation it ended");
	});

	test("sends queued for another session that shares the child's name do not wake the child (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		await register(node, owner);
		const namesake = await releasedChild(node);
		const child = await releasedChild(node);
		await enqueueFor(node, namesake);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	for (const [alias, aliasesOf] of [
		["Intercom session id", (child: BrokerConnectedSession) => [child.info.id]],
		["Atomic session id", (child: BrokerConnectedSession) => [child.registrationReturnAddress ?? ""]],
	] as const) {
		test(`a released child reserved under its ${alias} alone is woken for its queued sends (#4401)`, async () => {
			const node = await startNode(await cluster());
			const owner = session("owner");
			await register(node, owner);
			const child = await releasedChild(node);
			await enqueueFor(node, child);
			reserveReleased(node, owner, child, { aliases: aliasesOf(child) });
			await flush();
			assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		});
	}

	test("a released child whose queued sends were all delivered is not woken (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		const ids = await enqueueFor(node, child, 2);
		const back = await wakeAndRegister(node, owner, child);
		await receiveAll(node, back, ids);
		leave(node, back);
		await flush();
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a wake the owner's broker delivered for a held send is not repeated by its backup poll for the child's queued sends (#4401)", async () => {
		useFakeClock();
		const shared = await cluster();
		const ownerNode = await startNode(shared);
		const { senderNode, owner, sender, child } = await ownerSenderAndChild(shared, ownerNode);
		senderNode.router.routeSend(remoteSend(sender, CHILD, true).request);
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "send_held");
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		await enqueueFor(ownerNode, child);
		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	function closedGate(): { readonly gate: Promise<void>; open(): void } {
		const { promise, resolve } = Promise.withResolvers<void>();
		return { gate: promise, open: () => resolve() };
	}

	async function ownerAndChildWithQueuedSends(node: Node) {
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		await enqueueFor(node, child);
		return { owner, child };
	}

	test("a backup poll waits behind a reserve of the same child that is still checking, so the owner is asked once (#4401)", async () => {
		useFakeClock();
		const listing = closedGate();
		const node = await startNode(await cluster(), { heldListGate: listing.gate });
		const { owner, child } = await ownerAndChildWithQueuedSends(node);
		reserveReleased(node, owner, child);
		await flush();
		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		listing.open();
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("a backup poll queued behind a reserve whose owner left meanwhile asks for nothing and reports no error (#4401)", async () => {
		useFakeClock();
		const listing = closedGate();
		const node = await startNode(await cluster(), { heldListGate: listing.gate });
		const { owner, child } = await ownerAndChildWithQueuedSends(node);
		reserveReleased(node, owner, child);
		await flush();
		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		leave(node, owner);
		await flush();
		listing.open();
		await flush();
		assert.deepEqual(wakeFramesOf(owner), []);
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("a held-send listing the store cannot read still lets queued sends wake the child (#4401)", async () => {
		const node = await startNode(await cluster(), { heldListInvalid: true });
		const { owner, child } = await ownerAndChildWithQueuedSends(node);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("an outbox listing the store cannot read wakes nothing and reports no error (#4401)", async () => {
		const node = await startNode(await cluster(), { undeliveredListInvalid: true });
		const { owner, child } = await ownerAndChildWithQueuedSends(node);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("an empty alias is skipped and the child's other ids still wake it (#4401)", async () => {
		const node = await startNode(await cluster());
		const { owner, child } = await ownerAndChildWithQueuedSends(node);
		reserveReleased(node, owner, child, { aliases: ["", child.info.id] });
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("sends queued for a session named after the child's id do not wake the child (#4401)", async () => {
		const node = await startNode(await cluster());
		const owner = session("owner");
		await register(node, owner);
		const child = await releasedChild(node);
		const impostor = await releasedChild(node, child.info.id);
		await enqueueFor(node, impostor);
		reserveReleased(node, owner, child);
		await flush();
		assert.deepEqual(node.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a wake the hold path delivered while the reserve's own check was reading is not asked for again (#4401)", async () => {
		const listing = closedGate();
		const shared = await cluster();
		const ownerNode = await startNode(shared, { heldListGate: listing.gate });
		const { senderNode, owner, sender } = await ownerSenderAndChild(shared, ownerNode);
		senderNode.router.routeSend(remoteSend(sender, CHILD, true).request);
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "send_held");
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		listing.open();
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		assert.deepEqual(ownerNode.spied.requestWakeCalls, []);
	});

	test("a store stalled across backup polls gets one wake check per reservation, not one per poll (#4401)", async () => {
		useFakeClock();
		const listing = closedGate();
		const node = await startNode(await cluster(), { heldListGate: listing.gate });
		const owner = session("owner");
		await register(node, owner);
		const children = ["first", "second", "third"];
		for (const name of children) {
			node.router.restoringReserved(releasedReservationKey(name), owner.info.id, name, CREW, [], true, {
				wake: true,
			});
		}
		await flush();
		assert.equal(node.spied.heldListCalls, children.length, "each reserve's check is stalled in the store");

		const stalledPolls = 4;
		await vi.advanceTimersByTimeAsync(stalledPolls * OUTBOX_BACKUP_POLL_INTERVAL_MS);
		listing.open();
		await flush();
		assert.equal(node.spied.heldListCalls, 2 * children.length, "one queued poll check per reservation");

		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.equal(node.spied.heldListCalls, 3 * children.length, "the next poll checks each reservation again");
	});

	test("overlapping owner and sender checks wake one held send once, and a later send after re-release wakes again (#4488)", async () => {
		const heldWrite = closedGate();
		const ownerListing = closedGate();
		const senderRead = closedGate();
		const shared = await cluster();
		const ownerNode = await startNode(shared, { heldListGate: ownerListing.gate });
		const senderNode = await startNode(shared, { holdGate: heldWrite.gate });
		const owner = session("owner");
		const sender = session("sender");
		ownerNode.sessions.set(owner.info.id, owner);
		senderNode.sessions.set(sender.info.id, sender);
		const manager = SessionManager.inMemory("/work");
		owner.info.id = manager.getSessionId();
		ownerNode.sessions.clear();
		ownerNode.sessions.set(owner.info.id, owner);
		await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "run:0",
			runId: "run",
			index: 0,
			agent: "worker",
			cwd: "/work",
			state: "terminal",
			terminalStatus: SUBAGENT_CHILD_RELEASED_STATUS,
			owner: { kind: "session", sessionId: owner.info.id },
			intercomTarget: "child",
		});
		const dispatcher = new AgentWakeDispatcher();
		const restoring = closedGate();
		let restores = 0;
		const stop = handleReleasedChildWakes(
			{ sessionManager: manager } as unknown as ExtensionContext,
			{
				wake: async () => {
					restores++;
					await restoring.gate;
				},
				hold: async () => {},
			},
			dispatcher,
		);
		cleanups.push(async () => {
			restoring.open();
			stop();
		});
		const deliveries: Promise<void>[] = [];
		const frames = framesOf(owner);
		const push = frames.push.bind(frames);
		vi.spyOn(frames, "push").mockImplementation((...notices) => {
			for (const notice of notices)
				if (notice.type === "restoring_recipient_wake") {
					deliveries.push(
						dispatcher.deliver(subagentWakeKey(owner.info.id, "run:0"), {
							id: `intercom:${randomUUID()}`,
							kind: "intercom",
						}),
					);
				}
			return push(...notices);
		});
		const key = releasedReservationKey("child");
		reserve(ownerNode, key, owner, false);
		await flush();
		const first = remoteSend(sender, "child", true);
		senderNode.router.routeSend(first.request);
		await flush();
		reserve(ownerNode, key, owner, true);
		await flush();
		const read = senderNode.state.reservations.read;
		vi.spyOn(senderNode.state.reservations, "read").mockImplementationOnce(async (reservationKey) => {
			const answer = await read(reservationKey);
			assert.equal(answer.status === "active" && answer.reservation.wake, true);
			await senderRead.gate;
			return answer;
		});
		heldWrite.open();
		await flush();
		ownerListing.open();
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1, "owner found the held send first");
		senderRead.open();
		await flush();
		assert.equal(wakeFramesOf(owner).length, 1, "the sender's delayed answer must not restore it twice");
		assert.equal(restores, 1, "only one restore starts while its run is pending");
		restoring.open();
		await Promise.all(deliveries);
		assert.equal(restores, 1, "no duplicate restore runs after the first re-releases");

		await senderNode.state.heldSends.drop(first.id);
		reserve(ownerNode, key, owner, false);
		await flush();
		reserve(ownerNode, key, owner, true);
		await flush();
		senderNode.router.routeSend(remoteSend(sender, "child", true).request);
		await flush();
		assert.equal(wakeFramesOf(owner).length, 2, "a new send after re-release must still wake");
		await Promise.all(deliveries);
		assert.equal(restores, 2, "the later send restores the re-released child");
	});

	/** A send its broker routed to the child's live presence; the broker writes its row only once `written` opens. */
	function routeToPresence(senderNode: Node, sender: BrokerConnectedSession, target = CHILD): string {
		const send = remoteSend(sender, target, true);
		senderNode.router.routeSend(send.request);
		return send.id;
	}

	/**
	 * An owner and a sender on brokers of their own, and a live child its owner reserved as released on the owner's
	 * broker: the sender's broker writes outbox rows only once `written` opens.
	 */
	async function liveReleasedChild(options: { readonly wake?: boolean; readonly aliases?: readonly string[] } = {}) {
		const shared = await cluster();
		const written = closedGate();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared, { enqueueGate: written.gate });
		const owner = session("owner");
		const sender = session("sender");
		const child = session(CHILD);
		await register(ownerNode, owner);
		await register(senderNode, sender);
		await register(ownerNode, child);
		reserveReleased(ownerNode, owner, child, options);
		await flush();
		return { shared, written, ownerNode, senderNode, owner, sender, child };
	}

	test("a send routed to a released child's presence but written only after its departure looked for waiting sends wakes the child at once, not at the next backup poll, and reaches it once (#4512)", async () => {
		useFakeClock();
		const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
		const id = routeToPresence(senderNode, sender);
		await flush();
		leave(ownerNode, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [], "the departure looked before the send was written");

		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		assert.deepEqual(senderNode.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE], "the owner's backup poll does not wake it again");

		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(messageIdsOf(back), [id]);
		await receiveAll(ownerNode, back, [id]);
		assert.deepEqual(await rowStates(ownerNode, [id]), ["delivered"]);
		assert.equal(framesOf(sender).at(-1)?.type, "delivered");
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("a send written after a released child left another broker wakes it at once when the sender's broker is its owner's (#4512)", async () => {
		useFakeClock();
		const shared = await cluster();
		const written = closedGate();
		const ownerNode = await startNode(shared, { enqueueGate: written.gate });
		const childNode = await startNode(shared);
		const owner = session("owner");
		const sender = session("sender");
		const child = session(CHILD);
		await register(ownerNode, owner);
		await register(ownerNode, sender);
		await register(childNode, child);
		reserveReleased(ownerNode, owner, child);
		await flush();
		const id = routeToPresence(ownerNode, sender);
		await flush();
		leave(childNode, child);
		await flush();
		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		assert.deepEqual(ownerNode.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);

		const back = await wakeAndRegister(childNode, owner, child);
		assert.deepEqual(messageIdsOf(back), [id]);
	});

	for (const [kind, aliasesOf] of [
		["Intercom session id", (child: BrokerConnectedSession) => [child.info.id]],
		["Atomic session id", (child: BrokerConnectedSession) => [child.registrationReturnAddress ?? ""]],
	] as const) {
		test(`a send written after its departure wakes a released child reserved under its ${kind} alone (#4512)`, async () => {
			const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
			reserveReleased(ownerNode, owner, child, { aliases: aliasesOf(child) });
			await flush();
			routeToPresence(senderNode, sender);
			await flush();
			leave(ownerNode, child);
			await flush();
			written.open();
			await flush();
			assert.deepEqual(wakeFramesOf(owner), [WAKE]);
			assert.deepEqual(senderNode.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		});
	}

	test("a send written after its departure wakes a released child that registered without a return address (#4512)", async () => {
		const shared = await cluster();
		const written = closedGate();
		const ownerNode = await startNode(shared);
		const senderNode = await startNode(shared, { enqueueGate: written.gate });
		const owner = session("owner");
		const sender = session("sender");
		const child: BrokerConnectedSession = { ...session(CHILD), registrationReturnAddress: undefined };
		await register(ownerNode, owner);
		await register(senderNode, sender);
		await register(ownerNode, child);
		reserveReleased(ownerNode, owner, child, { aliases: [child.info.id] });
		await flush();
		routeToPresence(senderNode, sender);
		await flush();
		leave(ownerNode, child);
		await flush();
		written.open();
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("a send written after its departure does not wake a parked child; making it wakeable does, once (#4512)", async () => {
		const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild({ wake: false });
		routeToPresence(senderNode, sender);
		await flush();
		leave(ownerNode, child);
		await flush();
		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(senderNode.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);

		reserveReleased(ownerNode, owner, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	test("sends from two brokers written after the departure wake the child once, and reach it once each, in order (#4512)", async () => {
		const { shared, written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
		const secondWritten = closedGate();
		const secondNode = await startNode(shared, { enqueueGate: secondWritten.gate });
		const secondSender = session("second-sender");
		await register(secondNode, secondSender);
		const first = routeToPresence(senderNode, sender);
		const second = routeToPresence(secondNode, secondSender);
		await flush();
		leave(ownerNode, child);
		await flush();
		written.open();
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
		secondWritten.open();
		await flush();
		assert.equal(framesOf(secondSender).at(-1)?.type, "queued");
		assert.deepEqual(secondNode.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		assert.deepEqual(wakeFramesOf(owner), [WAKE], "the second sender's broker claims the send the first woke it for");

		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(messageIdsOf(back), [first, second]);
		await receiveAll(ownerNode, back, [first, second]);
		assert.deepEqual(await rowStates(ownerNode, [first, second]), ["delivered", "delivered"]);
	});

	test("a send written after its departure does not wake a child its owner's broker already woke, and matches it only by the ids its owner reserved (#4512)", async () => {
		const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
		const impostor = session("impostor");
		impostor.info.id = CHILD;
		await register(senderNode, impostor);
		leave(senderNode, impostor);
		await flush();
		await enqueueFor(ownerNode, impostor);
		const earlier = await enqueueFor(ownerNode, child);
		const id = routeToPresence(senderNode, sender);
		await flush();
		leave(ownerNode, child);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE], "the departure found the message written to the child earlier");
		written.open();
		await flush();
		assert.deepEqual(senderNode.spied.requestWakeCalls, [releasedReservationKey(CHILD)]);
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);

		const back = await wakeAndRegister(ownerNode, owner, child);
		assert.deepEqual(messageIdsOf(back), [...earlier, id]);
	});

	test("a send to a session whose id is a released child's name, written after that session left, does not wake the child (#4512)", async () => {
		const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
		leave(ownerNode, child);
		await flush();
		const namesake = session("namesake");
		namesake.info.id = CHILD;
		await register(ownerNode, namesake);
		routeToPresence(senderNode, sender, CHILD);
		await flush();
		leave(ownerNode, namesake);
		await flush();
		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(senderNode.spied.requestWakeCalls, []);
		assert.deepEqual(wakeFramesOf(owner), []);
	});

	test("a send written after an unreserved recipient without a return address left is queued without asking for a wake (#4512)", async () => {
		const shared = await cluster();
		const written = closedGate();
		const recipientNode = await startNode(shared);
		const senderNode = await startNode(shared, { enqueueGate: written.gate });
		const sender = session("sender");
		const recipient: BrokerConnectedSession = { ...session(CHILD), registrationReturnAddress: undefined };
		await register(senderNode, sender);
		await register(recipientNode, recipient);
		routeToPresence(senderNode, sender);
		await flush();
		leave(recipientNode, recipient);
		await flush();
		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(senderNode.spied.requestWakeCalls, []);
		assert.equal(vi.mocked(console.error).mock.calls.length, 0);
	});

	test("a reservation read that fails on the sender's broker is reported, and the send stays queued for the owner's backup poll (#4512)", async () => {
		useFakeClock();
		const { written, ownerNode, senderNode, owner, sender, child } = await liveReleasedChild();
		vi.spyOn(senderNode.state.reservations, "lookup").mockRejectedValueOnce(new Error("reservations unreadable"));
		routeToPresence(senderNode, sender);
		await flush();
		leave(ownerNode, child);
		await flush();
		written.open();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(wakeFramesOf(owner), []);
		assert.deepEqual(vi.mocked(console.error).mock.calls, [["Intercom multi-node routing: reservations unreadable"]]);

		await vi.advanceTimersByTimeAsync(OUTBOX_BACKUP_POLL_INTERVAL_MS);
		await flush();
		assert.deepEqual(wakeFramesOf(owner), [WAKE]);
	});

	describe("a send its sender's broker kept, held again after that broker restarts", () => {
		/** A send a broker answered `queued` for the released child, as the broker that restarted takes it up again. */
		function keptSend(sender: BrokerConnectedSession, to = CHILD): HeldSend {
			const id = randomUUID();
			return {
				socket: fakeSocket(),
				senderId: sender.info.id,
				messageId: id,
				clientMessage: {
					type: "send",
					to,
					wakeEndedRecipient: true,
					awaitRestoringRecipient: true,
					message: { id, timestamp: 1, content: { text: "kept" } },
				},
			};
		}

		const pinOf = (
			owner: BrokerConnectedSession,
			child: BrokerConnectedSession,
			chain?: { readonly depth: number; readonly remainingMs: number },
			recipients: readonly string[] = aliasesOf(child),
		): HeldSendPin => ({
			childName: CHILD,
			reservationKey: reservationKeyFor(releasedReservationKey(CHILD)),
			ownerSessionId: owner.info.id,
			recipients,
			...(chain === undefined ? {} : { chain }),
		});

		async function heldRows(node: Node) {
			const listed = await node.state.heldSends.list(reservationKeyFor(releasedReservationKey(CHILD)));
			assert.equal(listed.status, "listed");
			return listed.status === "listed" ? listed.sends : [];
		}

		/** An owner's broker that reserved a released child, and the restarted broker of a sender, both bounding wakes. */
		async function restarted() {
			const shared = await cluster();
			const ownerNode = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
			});
			const origin = await startNode(shared, {
				releasedWakeBudget: releasedWakeBudget(new EndedChildWakeBudget()),
				answersDeferred: true,
			});
			const owner = session("owner");
			await register(ownerNode, owner);
			const child = await releasedChild(ownerNode);
			return { shared, ownerNode, origin, owner, child };
		}

		/** The sender's broker checks its holds, as a hint from the owner's broker makes it. */
		async function checkHolds(shared: Cluster, node: Node): Promise<void> {
			const hints = await shared.connectBus();
			cleanups.push(() => hints.close());
			await hints.publish({ brokerId: node.router.brokerId, reason: "outcome", version: 0 });
			await flush();
			await flush();
		}

		test("is held for the same owner's reservation with the chain its row was stamped with, which its wake carries", async () => {
			const { ownerNode, origin, owner, child } = await restarted();
			reserveReleased(ownerNode, owner, child);
			await flush();
			// Its sender, as restored, starts no chain now: the chain kept with the send is what counts.
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 3, remainingMs: 60_000 }));
			await flush();
			await flush();
			const rows = await heldRows(origin);
			assert.deepEqual(
				rows.map((row) => ({ id: row.request.message.id, depth: row.chain?.depth })),
				[{ id: held.messageId, depth: 3 }],
			);
			assert.ok((rows[0]?.chain?.remainingMs ?? 0) > 50_000, "it still counts for as long as it did");
			assert.deepEqual(wakeFramesOf(owner), [WAKE]);
			assert.deepEqual(ownerNode.wakesSent, [{ childName: CHILD, depth: 3 }]);
			assert.deepEqual(origin.failedHeld, []);
			assert.deepEqual(origin.answered, [], "its sender was answered before the restart");
		});

		test("whose chain is not known is held without one, and asks for no wake", async () => {
			const { ownerNode, origin, owner, child } = await restarted();
			reserveReleased(ownerNode, owner, child);
			await flush();
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child));
			await flush();
			await flush();
			assert.deepEqual(
				(await heldRows(origin)).map((row) => ({ id: row.request.message.id, chain: row.chain })),
				[{ id: held.messageId, chain: undefined }],
			);
			assert.deepEqual(wakeFramesOf(owner), []);
			assert.deepEqual(origin.failedHeld, []);
		});

		test("is not held without its owner's reservation of the same child: none, another owner's, or one for another child of the name", async () => {
			const { ownerNode, origin, owner, child } = await restarted();
			const otherOwner = session("other-owner");
			await register(ownerNode, otherOwner);
			const reason = notHeldAgainReason(CHILD);
			const notHeldAgain = async (): Promise<string> => {
				const send = keptSend(session("sender"));
				await origin.router.holdKept(send, pinOf(owner, child));
				await flush();
				return send.messageId;
			};
			const none = await notHeldAgain();
			assert.deepEqual(origin.failedHeld, [{ messageId: none, reason }]);
			reserveReleased(ownerNode, otherOwner, child);
			await flush();
			const another = await notHeldAgain();
			assert.deepEqual(origin.failedHeld.at(-1), { messageId: another, reason }, "another owner's reservation");
			assert.deepEqual(await heldRows(origin), []);
			ownerNode.router.restoringReleased(releasedReservationKey(CHILD), otherOwner.info.id);
			await flush();
			// The owner gave the name to another child since: its reservation names that child's ids.
			reserveReleased(ownerNode, owner, session(CHILD));
			await flush();
			const renamed = await notHeldAgain();
			assert.deepEqual(origin.failedHeld.at(-1), { messageId: renamed, reason }, "a reservation of another child");
			assert.equal(origin.failedHeld.length, 3);
			assert.deepEqual(await heldRows(origin), []);
		});

		test("goes, when its child comes back, only to the session that registered as it: never to another the reservation lists, nor one that took the name after it was held again", async () => {
			const { shared, ownerNode, origin, owner, child } = await restarted();
			// The owner listed an unrelated session's id with the child's: it is live, and is not the child.
			const unrelated = session("unrelated");
			await register(origin, unrelated);
			const listed = [unrelated.info.id, ...aliasesOf(child)];
			reserveReleased(ownerNode, owner, child, { aliases: listed });
			await flush();
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 1, remainingMs: 0 }, listed));
			await flush();
			assert.equal((await heldRows(origin)).length, 1);
			await register(origin, session(CHILD));

			const back = await wakeAndRegister(ownerNode, owner, child);
			await checkHolds(shared, origin);
			assert.deepEqual(origin.dispatched, [`${held.messageId} to ${back.info.id}`]);
			assert.deepEqual(origin.failedHeld, []);
		});

		test("handed on to the child's id, reaches only a session live with that id, never one named by it", async () => {
			const { ownerNode, origin, child } = await restarted();
			// Another session took the child's id as its name; the child itself is away.
			const named = session(child.info.id);
			await register(ownerNode, named);
			const sender = session("sender");
			await register(origin, sender);
			const { request } = remoteSend(sender, child.info.id, false);
			let notFound = 0;
			origin.router.routeSend({ ...request, exactTarget: true, notFound: () => notFound++ });
			await flush();
			await flush();
			assert.equal(notFound, 1);
			assert.deepEqual(
				framesOf(named).filter((frame) => frame.type === "message"),
				[],
			);
		});

		test("fails when its owner ends the reservation without the child registering: never to a listed id or the name", async () => {
			const { shared, ownerNode, origin, owner, child } = await restarted();
			const unrelated = session("unrelated");
			await register(origin, unrelated);
			const listed = [unrelated.info.id, ...aliasesOf(child)];
			reserveReleased(ownerNode, owner, child, { aliases: listed });
			await flush();
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 1, remainingMs: 0 }, listed));
			await flush();
			await register(origin, session(CHILD));

			ownerNode.router.restoringReleased(releasedReservationKey(CHILD), owner.info.id);
			await flush();
			await checkHolds(shared, origin);
			assert.deepEqual(origin.dispatched, []);
			assert.deepEqual(origin.failedHeld, [{ messageId: held.messageId, reason: notHeldAgainReason(CHILD) }]);
		});

		test("fails when it was sent to a listed id the child did not register with", async () => {
			const { shared, ownerNode, origin, owner, child } = await restarted();
			const unrelated = session("unrelated");
			const listed = [unrelated.info.id, ...aliasesOf(child)];
			reserveReleased(ownerNode, owner, child, { aliases: listed });
			await flush();
			const held = keptSend(session("sender"), unrelated.info.id);
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 1, remainingMs: 0 }, listed));
			await flush();
			await wakeAndRegister(ownerNode, owner, child);
			await checkHolds(shared, origin);
			assert.deepEqual(origin.dispatched, []);
			assert.deepEqual(origin.failedHeld, [{ messageId: held.messageId, reason: notHeldAgainReason(CHILD) }]);
		});

		test("fails when another owner took its reservation's key over after it was held again, even when that owner's child registers by the same ids", async () => {
			const { shared, ownerNode, origin, owner, child } = await restarted();
			reserveReleased(ownerNode, owner, child);
			await flush();
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 1, remainingMs: 0 }));
			await flush();
			assert.equal((await heldRows(origin)).length, 1);
			// The sender's broker reads the reservation only once all of this happened.
			const reservations = origin.state.reservations;
			const read = reservations.read.bind(reservations);
			const later = Promise.withResolvers<void>();
			vi.spyOn(reservations, "read").mockImplementation(async (key) => {
				await later.promise;
				return read(key);
			});
			ownerNode.router.restoringReleased(releasedReservationKey(CHILD), owner.info.id);
			await flush();
			const otherOwner = session("other-owner");
			await register(ownerNode, otherOwner);
			reserveReleased(ownerNode, otherOwner, child);
			await flush();
			await wakeAndRegister(ownerNode, otherOwner, child);
			later.resolve();
			await checkHolds(shared, origin);
			assert.deepEqual(origin.dispatched, []);
			assert.deepEqual(origin.failedHeld, [{ messageId: held.messageId, reason: notHeldAgainReason(CHILD) }]);
		});

		test("fails when the session that registers as the child is not the child it was kept for", async () => {
			const { shared, ownerNode, origin, owner, child } = await restarted();
			reserveReleased(ownerNode, owner, child);
			await flush();
			const held = keptSend(session("sender"));
			await origin.router.holdKept(held, pinOf(owner, child, { depth: 1, remainingMs: 0 }));
			await flush();
			// The owner gave the name to another child, which registers under the owner's authority.
			const other = session(CHILD);
			reserveReleased(ownerNode, owner, other);
			await flush();
			await wakeAndRegister(ownerNode, owner, other);
			await checkHolds(shared, origin);
			assert.deepEqual(origin.dispatched, []);
			assert.deepEqual(origin.failedHeld, [{ messageId: held.messageId, reason: notHeldAgainReason(CHILD) }]);
		});
	});
});

const granted = (claim: SessionIdClaim): boolean => claim.status === "granted";

/**
 * Registers the returning session as the broker does for an unanswered claim: under a fresh id, not yet shown on this
 * broker, until the binding write settles it once under the claimed id or the fresh one.
 */
function registerUnanswered(node: Node, claim: UnansweredSessionIdClaim, returnAddress: string, answered = false) {
	const freshId = randomUUID();
	const base = session("returning");
	const target: BrokerConnectedSession = {
		...base,
		info: { ...base.info, id: freshId },
		registrationReturnAddress: returnAddress,
	};
	const settles: boolean[] = [];
	let settled = answered;
	if (answered) node.sessions.set(freshId, target);
	const registered = node.router.sessionRegistered(target, undefined, {
		...claim,
		settle: (keep) => {
			if (settled) return false;
			settled = true;
			settles.push(keep);
			const kept = keep && !node.sessions.has(claim.sessionId);
			if (kept) target.info.id = claim.sessionId;
			node.sessions.set(target.info.id, target);
			return kept;
		},
		unsettled: () => !settled,
	});
	return { target, freshId, settles, registered };
}

/**
 * A claim of `id` that gives up before the database has run its binding write: the write runs once `land` is called,
 * as a pooled database's connection runs a statement it got late. `identity` and `handoff`: a hand-over it presents.
 */
async function claimLandingLate(node: Node, id: string, returnAddress: string, identity?: string, handoff?: string) {
	const knownSessions = node.state.knownSessions;
	const bind = knownSessions.bind.bind(knownSessions);
	const landing = Promise.withResolvers<void>();
	const written = Promise.withResolvers<void>();
	vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
		await landing.promise;
		try {
			return await bind(...args);
		} finally {
			written.resolve();
		}
	});
	const pending = node.router.claimSessionId(id, returnAddress, identity, handoff);
	await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
	const claim = await pending;
	assert.equal(claim.status, "unanswered", JSON.stringify(claim));
	vi.mocked(knownSessions.bind).mockRestore();
	return {
		claim: (claim as Extract<SessionIdClaim, { status: "unanswered" }>).unanswered,
		async land() {
			landing.resolve();
			await written.promise;
			await vi.advanceTimersByTimeAsync(0);
		},
		/** The write runs, and what it settles runs too, within this turn of the event loop. */
		async landWithinTurn() {
			landing.resolve();
			await written.promise;
			for (let microtask = 0; microtask < 200; microtask++) await Promise.resolve();
		},
	};
}

describe("an Intercom id bound to the return address that registered it", () => {
	/** A claim of `id` granted to `returnAddress`, whose registration then left again, giving the id up (#5607). */
	async function claimedAndLeft(node: Node, id: string, returnAddress: string): Promise<void> {
		const claimed = await node.router.claimSessionId(id, returnAddress);
		assert.ok(claimed.status === "granted", "granted");
		await node.router.releaseOwner({ intercomSessionId: id, token: claimed.grant.token });
	}

	/** A session on another broker registering under `original`'s id with a return address of its own. */
	function underTheSameId(original: BrokerConnectedSession): BrokerConnectedSession {
		const other = session("other");
		return { ...other, info: { ...other.info, id: original.info.id } };
	}

	/** `original` registered on `node` and is away; a sender on a second broker. */
	async function awaySessionAndSender(shared: Cluster) {
		const home = await startNode(shared);
		const original = session("original");
		home.sessions.set(original.info.id, original);
		await home.router.sessionRegistered(original);
		home.sessions.delete(original.info.id);
		home.router.sessionLeft(original, undefined, false);
		await flush();
		const senderNode = await startNode(shared);
		const sender = session("sender");
		senderNode.sessions.set(sender.info.id, sender);
		await senderNode.router.sessionRegistered(sender);
		return { home, original, senderNode, sender };
	}

	async function queuedFor(node: Node, target: BrokerConnectedSession): Promise<string[]> {
		const rows = await node.state.outbox.listUndelivered(deliveryTargetIdentity(target));
		if (rows.status !== "listed") throw new Error(`the outbox did not list: ${rows.reason}`);
		return rows.rows.map((row) => row.messageId);
	}

	test("a session registered under an id bound to another return address is not routed to by that id", async () => {
		const shared = await cluster();
		const { original, senderNode, sender } = await awaySessionAndSender(shared);
		const elsewhere = await startNode(shared);
		const other = underTheSameId(original);
		elsewhere.sessions.set(other.info.id, other);
		await elsewhere.router.sessionRegistered(other);

		const send = remoteSend(sender, original.info.id, false);
		senderNode.router.routeSend(send.request);
		await flush();
		assert.deepEqual(await queuedFor(senderNode, other), []);
		assert.deepEqual(await queuedFor(senderNode, original), [send.id]);
	});

	test.each(["keeps id owners", "keeps no id owners"] as const)(
		"a session registered while routing was opening, under an id bound to another return address, is disconnected once routing is on, on a store that %s (#7004)",
		async (store) => {
			const shared = await cluster();
			const { original } = await awaySessionAndSender(shared);
			const early = underTheSameId(original);

			const opening = await startNode(shared, {
				registeredBefore: [early],
				withoutOwners: store === "keeps no id owners",
			});

			await vi.waitFor(() => assert.deepEqual(opening.fenced, [early]), { timeout: 5_000, interval: 10 });
			assert.equal(opening.sessions.has(original.info.id), false);
		},
	);

	/** What a broker that grants ids without binding them shares for `other`: its presence and known-session record. */
	async function sharedByAnUnbindingBroker(node: Node, other: BrokerConnectedSession): Promise<void> {
		const taken = await node.state.leases.acquire(
			{ kind: "presence", targetIdentity: deliveryTargetIdentity(other), session: other.info },
			"unbinding-broker",
			BROKER_LEASE_STALE_AFTER_MS,
		);
		assert.equal(taken.status, "acquired");
		await node.state.knownSessions.record({
			targetIdentity: deliveryTargetIdentity(other),
			intercomSessionId: other.info.id,
			name: other.info.name,
			atomicSessionId: other.registrationReturnAddress,
			group: CREW,
			groups: [CREW],
		});
	}

	test("a session refused its id holds no presence and no record under it, also once it updates and its broker renews", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const { original, senderNode } = await awaySessionAndSender(shared);
		const elsewhere = await startNode(shared);
		const other = underTheSameId(original);
		elsewhere.sessions.set(other.info.id, other);
		await elsewhere.router.sessionRegistered(other);
		elsewhere.router.sessionUpdated(other);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		await flush();

		const present = await senderNode.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS);
		const presentIdentities = present.map((lease) => (lease.subject as RecipientPresenceSubject).targetIdentity);
		assert.equal(presentIdentities.includes(deliveryTargetIdentity(other)), false);
		const known = await senderNode.state.knownSessions.lookup(original.info.id, KNOWN_SESSION_RETENTION_MS);
		assert.deepEqual(known.status === "found" ? known.sessions.map((record) => record.targetIdentity) : known, [
			deliveryTargetIdentity(original),
		]);
	});

	test("a session refused its id leaving does not end the asks of the session the id is bound to", async () => {
		const shared = await cluster();
		const { original, senderNode, sender } = await awaySessionAndSender(shared);
		const askId = randomUUID();
		await senderNode.state.pendingAsks.record({
			senderSessionId: original.info.id,
			targetSessionId: sender.info.id,
			messageId: askId,
		});
		const elsewhere = await startNode(shared);
		const other = underTheSameId(original);
		elsewhere.sessions.set(other.info.id, other);
		await elsewhere.router.sessionRegistered(other);
		elsewhere.sessions.delete(other.info.id);
		elsewhere.router.sessionLeft(other, undefined, true);
		await flush();

		const route = { replySenderSessionId: sender.info.id, replyTargetSessionId: original.info.id, replyTo: askId };
		assert.equal((await senderNode.state.pendingAsks.matchesReply(route)).status, "match");
	});

	test("an ask's failure goes to the session its asker's id is bound to, not a presence taken under that id", async () => {
		const shared = await cluster();
		const { original, senderNode, sender } = await awaySessionAndSender(shared);
		const askId = randomUUID();
		await senderNode.state.pendingAsks.record({
			senderSessionId: original.info.id,
			targetSessionId: sender.info.id,
			messageId: askId,
		});
		const other = underTheSameId(original);
		await sharedByAnUnbindingBroker(senderNode, other);
		senderNode.sessions.delete(sender.info.id);
		senderNode.router.sessionLeft(sender, undefined, true);
		await flush();

		assert.deepEqual(await queuedFor(senderNode, other), []);
		assert.deepEqual(await queuedFor(senderNode, original), [`ended:${askId}`]);
	});

	test("a record under an id bound to another return address is not resolved by its name either", async () => {
		const shared = await cluster();
		const { original, senderNode, sender } = await awaySessionAndSender(shared);
		const other = underTheSameId(original);
		await sharedByAnUnbindingBroker(senderNode, other);
		await senderNode.state.leases.release(
			(await senderNode.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS)).find(
				(lease) => (lease.subject as RecipientPresenceSubject).targetIdentity === deliveryTargetIdentity(other),
			)!,
		);

		const send = remoteSend(sender, "other", false);
		senderNode.router.routeSend(send.request);
		await flush();
		assert.deepEqual(await queuedFor(senderNode, other), []);
	});

	test("a broker grants a requested id only after binding it to the same return address, and never unchecked", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		await claimedAndLeft(node, id, "return-1");
		assert.equal(granted(await node.router.claimSessionId(id, "return-2")), false);
		await claimedAndLeft(node, id, "return-1");

		const bind = vi.spyOn(node.state.knownSessions, "bind");
		bind.mockRejectedValueOnce(new Error("the shared database is down"));
		assert.equal(granted(await node.router.claimSessionId(id, "return-1")), false, "a failed binding grants nothing");
		bind.mockReturnValueOnce(new Promise(() => {}));
		const claim = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await claim), false, "a binding that does not answer in time grants nothing");

		await node.router.close();
		assert.equal(granted(await node.router.claimSessionId(id, "return-1")), false, "a closed router grants nothing");
	});

	test("an expired claim does not bind an unused id while its confirmation is pending (#5607)", async () => {
		const node = await startNode(await cluster());
		const id = randomUUID();
		await claimedAndLeft(node, id, "return-1");
		const knownSessions = node.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		const requests = vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
			await databaseAnswer();
			return bind(...args);
		});

		const claim = node.router.claimSessionId(id, "return-1");
		// The database answers at once, but this broker does not run for longer than the claim may wait.
		stallEventLoop(SESSION_ID_CLAIM_BOUND_MS + STALL_PAST_BOUND_MS);

		await claim;
		assert.deepEqual(
			requests.mock.calls.map(([sessionId]) => sessionId),
			[id],
		);
	});

	test("a returning session keeps its id when its binding is confirmed just before the deadline (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		await claimedAndLeft(node, id, "return-1");
		const knownSessions = node.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		let answer!: () => void;
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
			const binding = await bind(...args);
			await answered;
			return binding;
		});

		const claim = node.router.claimSessionId(id, "return-1");
		let grantedId: boolean | undefined;
		void claim.then((result) => {
			grantedId = granted(result);
		});
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS - 1);
		assert.equal(grantedId, undefined);
		answer();
		assert.equal(granted(await claim), true);
	});

	test("an ended session's unanswered presence check expires on the first turn after its wall-clock deadline (#5607)", async () => {
		const node = await startNode(await cluster());
		vi.spyOn(node.state.leases, "read").mockReturnValueOnce(new Promise(() => {}));
		const present = node.router.identityPresentElsewhere(deliveryTargetIdentity(session("ended")));
		// The broker can't dispatch the two-second remote-session deadline during the stall.
		stallEventLoop(2_200);
		assert.equal(
			await Promise.race([present, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 30))]),
			false,
		);
	});

	/** `session` registered live on `node` under its id and return address. */
	async function registeredLive(node: Node, target: BrokerConnectedSession): Promise<void> {
		node.sessions.set(target.info.id, target);
		await node.router.sessionRegistered(target);
		await flush();
	}

	test("a session that registers again while another live registration of it holds its id gets a fresh id (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const [first, second] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredLive(first, live);

		const claim = second.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);

		assert.equal(granted(await claim), false, "one live registration per id");
	});

	test("a session gets its id back on another broker at once once its registration there left (#5607)", async () => {
		const shared = await cluster();
		const [first, second] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredLive(first, live);
		first.sessions.delete(live.info.id);
		first.router.sessionLeft(live, undefined, false);
		await flush();

		assert.equal(granted(await second.router.claimSessionId(live.info.id, live.registrationReturnAddress!)), true);
	});

	test("a session gets its id back while its earlier registration's broker is still giving it up, within the claim's wait (#5607)", async () => {
		const shared = await cluster();
		const [first, second] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredLive(first, live);
		const owners = first.state.knownSessions.owners!;
		const release = owners.release.bind(owners);
		const released = Promise.withResolvers<void>();
		vi.spyOn(owners, "release").mockImplementationOnce(async (ownership) => {
			await released.promise;
			return release(ownership);
		});
		first.sessions.delete(live.info.id);
		first.router.sessionLeft(live, undefined, false);
		await flush();

		const claim = second.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		await new Promise((resolve) => setTimeout(resolve, 120));
		released.resolve();

		assert.equal(granted(await claim), true);
	});

	test("an id whose owning broker stopped renewing it is free once its owner went stale, not before (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
		const shared = await cluster();
		const [first, second] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredLive(first, live);
		// Its broker stops, as a crashed one does: nothing renews or releases what it owned.
		vi.spyOn(first.state.knownSessions.owners!, "renew").mockReturnValue(new Promise(() => {}));

		const early = second.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await early), false);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS);
		const late = second.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await late), true);
	});

	test("an owner kept renewed by its live registration's broker keeps its id past the stale age (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
		const shared = await cluster();
		const [first, second] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredLive(first, live);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS * 2);

		const claim = second.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await claim), false);
	});

	/**
	 * A claim of `id` whose binding the database writes but whose answer the broker never reads in time: the broker stalled
	 * past the claim's deadline.
	 */
	async function unansweredClaim(node: Node, id: string, returnAddress: string): Promise<UnansweredSessionIdClaim> {
		const knownSessions = node.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
			await bind(...args);
			return new Promise<never>(() => {});
		});
		const pending = node.router.claimSessionId(id, returnAddress);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await pending;
		assert.equal(claim.status, "unanswered");
		vi.mocked(knownSessions.bind).mockRestore();
		return (claim as Extract<SessionIdClaim, { status: "unanswered" }>).unanswered;
	}

	test("an id an unanswered claim took is given back when its registration does not keep it (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");

		// Answered meanwhile: the session keeps the fresh id its registration was answered with.
		const back = registerUnanswered(node, claim, "return-1", true);
		await back.registered;

		assert.equal(back.target.info.id, back.freshId);
		const again = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("an id an unanswered claim's binding write takes after its registration settled on a fresh id is given back (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const late = await claimLandingLate(node, id, "return-1");

		// Its presence wait ended first: the session is answered under its fresh id, and the claimed id is given back.
		const back = registerUnanswered(node, late.claim, "return-1", true);
		await back.registered;
		assert.equal(back.target.info.id, back.freshId);
		await late.land();

		const again = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("an id an unanswered claim's binding write takes after its registration's own write chose the fresh id is given back (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const late = await claimLandingLate(node, id, "return-1");

		// The registration's write finds the id not bound by its claim yet, and binds the fresh id.
		const back = registerUnanswered(node, late.claim, "return-1");
		await back.registered;
		assert.deepEqual(back.settles, [false]);
		await late.land();

		const again = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("an id an unanswered claim's binding write takes just after its registration's own write chose the fresh id, answered first, is given back (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const late = await claimLandingLate(node, id, "return-1");
		const knownSessions = node.state.knownSessions;
		const reclaim = knownSessions.reclaim!.bind(knownSessions);
		// The registration's write finds the id not bound yet; the claim's write binds it next, and its answer arrives first.
		vi.spyOn(knownSessions, "reclaim").mockImplementationOnce(async (request) => {
			const reclaimed = await reclaim(request);
			await late.land();
			return reclaimed;
		});

		const back = registerUnanswered(node, late.claim, "return-1");
		await back.registered;
		assert.deepEqual(back.settles, [false]);
		await vi.advanceTimersByTimeAsync(0);

		const again = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("an id an unanswered claim's binding write takes after its registration's own write failed is given back (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const late = await claimLandingLate(node, id, "return-1");
		const knownSessions = node.state.knownSessions;
		assert.ok(knownSessions.reclaim !== undefined);
		vi.spyOn(knownSessions, "reclaim").mockRejectedValueOnce(new Error("the shared database is down"));

		const back = registerUnanswered(node, late.claim, "return-1");
		await back.registered;
		assert.deepEqual(back.settles, [false]);
		vi.mocked(knownSessions.reclaim).mockRestore();
		await late.land();

		const again = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("a returning session that kept the id its unanswered claim wrote still owns it once the claim's answer arrives (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const knownSessions = node.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		const answer = Promise.withResolvers<void>();
		vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
			const binding = await bind(...args);
			await answer.promise;
			return binding;
		});
		const pending = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await pending;
		assert.equal(claim.status, "unanswered");
		vi.mocked(knownSessions.bind).mockRestore();

		const back = registerUnanswered(
			node,
			(claim as Extract<SessionIdClaim, { status: "unanswered" }>).unanswered,
			"return-1",
		);
		await back.registered;
		assert.equal(back.target.info.id, id);
		answer.resolve();
		await vi.advanceTimersByTimeAsync(0);

		const other = node.router.claimSessionId(id, "return-1");
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await other), false, "the returning session owns it");
	});

	test("a returning session whose claim went unanswered keeps the id when the binding is still the one its claim wrote (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");

		const back = registerUnanswered(node, claim, "return-1");
		await back.registered;

		assert.deepEqual(back.settles, [true]);
		assert.equal(back.target.info.id, id);
		const known = await node.state.knownSessions.lookup(id, KNOWN_SESSION_RETENTION_MS);
		assert.deepEqual(known.status === "found" ? known.sessions.map((record) => record.intercomSessionId) : known, [
			id,
		]);
		assert.deepEqual(await node.state.knownSessions.binding(back.freshId, KNOWN_SESSION_RETENTION_MS), {
			status: "unbound",
		});
	});

	test("a returning session whose claim went unanswered gets its fresh id, bound, when another registration of it claimed the id since (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");
		await node.state.knownSessions.bind(id, "return-1", KNOWN_SESSION_RETENTION_MS, randomUUID());

		const back = registerUnanswered(node, claim, "return-1");
		await back.registered;

		assert.deepEqual(back.settles, [false]);
		assert.equal(back.target.info.id, back.freshId);
		assert.deepEqual(await node.state.knownSessions.binding(back.freshId, KNOWN_SESSION_RETENTION_MS), {
			status: "bound",
			returnAddress: "return-1",
		});
	});

	test("a returning session whose claim went unanswered gets its fresh id when a session here holds the claimed id (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");
		const holder = session("holder");
		node.sessions.set(id, { ...holder, info: { ...holder.info, id } });

		const back = registerUnanswered(node, claim, "return-1");
		await back.registered;

		assert.deepEqual(back.settles, [true], "the write kept it, but the broker cannot give it");
		assert.equal(back.target.info.id, back.freshId);
		assert.deepEqual(await node.state.knownSessions.binding(back.freshId, KNOWN_SESSION_RETENTION_MS), {
			status: "bound",
			returnAddress: "return-1",
		});
	});

	test("a returning session answered before its binding write decided stays under its fresh id, bound as before (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");
		const reclaim = vi.spyOn(node.state.knownSessions, "reclaim");

		const back = registerUnanswered(node, claim, "return-1", true);
		await back.registered;

		assert.deepEqual(back.settles, []);
		assert.equal(reclaim.mock.calls.length, 0, "no write tries to keep an id it can no longer give");
		assert.deepEqual(await node.state.knownSessions.binding(back.freshId, KNOWN_SESSION_RETENTION_MS), {
			status: "bound",
			returnAddress: "return-1",
		});
	});

	test("a store that cannot reclaim registers a session whose claim went unanswered under its fresh id, bound as before (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		const claim = await unansweredClaim(node, id, "return-1");
		Reflect.deleteProperty(node.state.knownSessions, "reclaim");

		const back = registerUnanswered(node, claim, "return-1");
		await back.registered;

		assert.deepEqual(back.settles, [false]);
		assert.equal(back.target.info.id, back.freshId);
		assert.deepEqual(await node.state.knownSessions.binding(back.freshId, KNOWN_SESSION_RETENTION_MS), {
			status: "bound",
			returnAddress: "return-1",
		});
	});

	test("a database that does not answer still ends the claim of a broker that keeps running late, with a fresh id (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const node = await startNode(await cluster());
		const id = randomUUID();
		await claimedAndLeft(node, id, "return-1");
		vi.spyOn(node.state.knownSessions, "bind").mockReturnValueOnce(new Promise(() => {}));

		const claim = node.router.claimSessionId(id, "return-1");
		let grantedId: boolean | undefined;
		void claim.then((result) => {
			grantedId = granted(result);
		});
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS - 100);
		// From here every tick of the broker comes late: it is slow, not stalled once, and the claim must not wait for good.
		for (let tick = 0; tick < 2 && grantedId === undefined; tick++) {
			stallEventLoop(STALL_PAST_BOUND_MS / 5);
			await vi.advanceTimersByTimeAsync(100);
		}

		assert.equal(grantedId, false, "a late broker still ends an unanswered claim");
	});

	test("a presence taken under an id bound to another return address is not routed to by that id", async () => {
		const shared = await cluster();
		const { original, senderNode, sender } = await awaySessionAndSender(shared);
		// A broker that grants ids without binding them took a presence under the id.
		const other = underTheSameId(original);
		const taken = await senderNode.state.leases.acquire(
			{ kind: "presence", targetIdentity: deliveryTargetIdentity(other), session: other.info },
			"unbinding-broker",
			BROKER_LEASE_STALE_AFTER_MS,
		);
		assert.equal(taken.status, "acquired");

		const send = remoteSend(sender, original.info.id, false);
		senderNode.router.routeSend(send.request);
		await flush();
		assert.deepEqual(await queuedFor(senderNode, other), []);
		assert.deepEqual(await queuedFor(senderNode, original), [send.id]);
	});
});

describe("a send racing its recipient's clean quit", () => {
	test("a claim that reaches the database only after its recipient quit is handed back as never claimed, so the send is queued for the recipient's return at once and delivered to it once", async () => {
		const shared = await cluster();
		const claimLands = Promise.withResolvers<void>();
		const presenceReleased = Promise.withResolvers<void>();
		const senderNode = await startNode(shared);
		const recipientNode = await startNode(shared, {
			claimGate: claimLands.promise,
			presenceReleaseGate: presenceReleased.promise,
		});
		const sender = session("sender");
		senderNode.sessions.set(sender.info.id, sender);
		await senderNode.router.sessionRegistered(sender);
		const recipient = session("recipient");
		recipientNode.sessions.set(recipient.info.id, recipient);
		// Its broker looks for rows to deliver to it as it registers; that claim is still on its way to the database.
		await recipientNode.router.sessionRegistered(recipient);
		await flush();

		// It quits cleanly. Its presence is still live while its broker cleans up after it.
		recipientNode.sessions.delete(recipient.info.id);
		recipientNode.router.sessionLeft(recipient);
		await flush();
		const send = remoteSend(sender, "recipient", false);
		senderNode.router.routeSend(send.request);
		await flush();
		assert.equal(await queuedRowCount(senderNode, recipient), 1, "routed to its live presence and written");

		// The claim lands after the row was written, for a recipient its broker no longer has; then its presence goes.
		claimLands.resolve();
		await flush();
		presenceReleased.resolve();
		const outcomes = () =>
			framesOf(sender).flatMap((frame) =>
				frame.type === "queued"
					? [["queued", frame.messageId, frame.target]]
					: frame.type === "delivery_failed"
						? [["failed", frame.messageId, frame.reason]]
						: [],
			);
		// Well within the receipt wait, which would otherwise end with the outcome reported uncertain.
		await vi.waitFor(() => assert.deepEqual(outcomes(), [["queued", send.id, "offline session"]]), {
			timeout: 2_000,
			interval: 10,
		});

		const back: BrokerConnectedSession = { ...recipient, info: { ...recipient.info }, socket: fakeSocket() };
		recipientNode.sessions.set(back.info.id, back);
		await recipientNode.router.sessionRegistered(back);
		await vi.waitFor(() =>
			assert.deepEqual(
				framesOf(back).flatMap((frame) => (frame.type === "message" ? [frame.message.id] : [])),
				[send.id],
			),
		);
	});
});

async function queuedRowCount(node: Node, target: BrokerConnectedSession): Promise<number> {
	const listed = await node.state.outbox.listUndelivered(deliveryTargetIdentity(target));
	return listed.status === "listed" ? listed.rows.length : 0;
}

describe("a send to another node reported not delivered never reaches its recipient, whichever storage call fails", () => {
	/**
	 * Sends one message to a recipient on another broker with the `failAt`th storage call on the sender's broker failing. A
	 * send its sender is told was not delivered leaves no row that delivers it and never reaches the recipient, and no
	 * send reaches it twice. False once no call failed, as there were fewer than `failAt`.
	 */
	async function remoteSendWithFailure(failAt: number, afterEffect: boolean): Promise<boolean> {
		const plan: StorageFaultPlan = { armed: false, calls: 0, failAt, afterEffect };
		const shared = await cluster();
		const senderNode = await startNode(shared, { wrap: (state) => failingStorageCall(state, plan) });
		const recipientNode = await startNode(shared);
		const sender = session("sender");
		senderNode.sessions.set(sender.info.id, sender);
		await senderNode.router.sessionRegistered(sender);
		const recipient = session("recipient");
		recipientNode.sessions.set(recipient.info.id, recipient);
		await recipientNode.router.sessionRegistered(recipient);
		await flush();
		const send = remoteSend(sender, "recipient", false);
		const arrivals = () =>
			framesOf(recipient).filter((frame) => frame.type === "message" && frame.message.id === send.id).length;
		const answers = () =>
			framesOf(sender).filter(
				(frame) =>
					(frame.type === "delivered" || frame.type === "delivery_failed" || frame.type === "queued") &&
					frame.messageId === send.id,
			);
		plan.armed = true;
		senderNode.router.routeSend(send.request);
		await vi.waitFor(() => assert.ok(answers().length > 0 || arrivals() > 0), { timeout: 2_000, interval: 5 });
		await flush();
		plan.armed = false;
		if (arrivals() > 0) recipientNode.router.received(recipient, send.id);
		await flush();
		const label = `call ${failAt} failing ${afterEffect ? "after" : "before"} its effect`;
		const stored = await (await shared.connectState()).outbox.read(send.id);
		const rowDelivers = stored.status === "found" && stored.row.state !== "failed";
		const refusal = answers().find((frame) => frame.type === "delivery_failed" && frame.outcomeUnknown !== true);
		if (refusal?.type === "delivery_failed") {
			assert.ok(!rowDelivers, `${label}: told not delivered, but a row delivers it: ${refusal.reason}`);
			assert.equal(arrivals(), 0, `${label}: told not delivered, but it reached its recipient: ${refusal.reason}`);
		}
		assert.ok(arrivals() <= 1, `${label}: reached its recipient ${arrivals()} times`);
		return plan.calls >= failAt;
	}

	for (const afterEffect of [false, true]) {
		test(`with each storage call failing ${afterEffect ? "after" : "before"} its effect in turn`, async () => {
			let failAt = 1;
			while (await remoteSendWithFailure(failAt, afterEffect)) failAt++;
			assert.ok(failAt > 2, `the send made storage calls: ${failAt - 1}`);
		}, 60_000);
	}
});

describe("a row queued for an offline session that registered meanwhile (#5607)", () => {
	/** `original` registered on `home` and is away; a sender on a broker whose outbox writes wait for `written`. */
	async function awayRecipientAndGatedSender(shared: Cluster) {
		const written = Promise.withResolvers<void>();
		const home = await startNode(shared);
		const original = session("original");
		home.sessions.set(original.info.id, original);
		await home.router.sessionRegistered(original);
		home.sessions.delete(original.info.id);
		home.router.sessionLeft(original, undefined, false);
		await flush();
		const senderNode = await startNode(shared, { enqueueGate: written.promise });
		const sender = session("sender");
		senderNode.sessions.set(sender.info.id, sender);
		await senderNode.router.sessionRegistered(sender);
		await flush();
		return { home, original, senderNode, sender, written };
	}

	/** `original` registers again on `node`; its broker looks for what was queued for it as it registers. */
	async function comesBack(node: Node, original: BrokerConnectedSession): Promise<BrokerConnectedSession> {
		const back: BrokerConnectedSession = { ...original, info: { ...original.info }, socket: fakeSocket() };
		node.sessions.set(back.info.id, back);
		await node.router.sessionRegistered(back);
		await flush();
		return back;
	}

	const messageIds = (target: BrokerConnectedSession): string[] =>
		framesOf(target).flatMap((frame) => (frame.type === "message" ? [frame.message.id] : []));

	beforeEach(() => {
		// The backup poll would deliver the row eventually; these rows must not wait for it.
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
	});

	test("a send to an offline session reaches it at once when it registered on another broker before the row was written (#5607)", async () => {
		const { home, original, senderNode, sender, written } = await awayRecipientAndGatedSender(await cluster());
		const send = remoteSend(sender, original.info.id, false);
		senderNode.router.routeSend(send.request);
		await flush();
		const back = await comesBack(home, original);
		assert.deepEqual(messageIds(back), [], "its registration looked before the row was written");

		written.resolve();
		await flush();
		assert.equal(framesOf(sender).at(-1)?.type, "queued");
		assert.deepEqual(messageIds(back), [send.id]);
	});

	test("an ask's failure reaches its offline asker at once when it registered on another broker before the failure was written (#5607)", async () => {
		const { home, original, senderNode, sender, written } = await awayRecipientAndGatedSender(await cluster());
		const askId = randomUUID();
		await senderNode.state.pendingAsks.record({
			senderSessionId: original.info.id,
			targetSessionId: sender.info.id,
			messageId: askId,
		});
		senderNode.sessions.delete(sender.info.id);
		senderNode.router.sessionLeft(sender, undefined, true);
		await flush();
		const back = await comesBack(home, original);
		assert.deepEqual(messageIds(back), [], "its registration looked before the failure was written");

		written.resolve();
		await flush();
		assert.deepEqual(messageIds(back), [`ended:${askId}`]);
	});

	test("a send to an offline session reaches it at once when it registered on the sender's own broker before the row was written (#5607)", async () => {
		const { original, senderNode, sender, written } = await awayRecipientAndGatedSender(await cluster());
		const send = remoteSend(sender, original.info.id, false);
		senderNode.router.routeSend(send.request);
		await flush();
		const back = await comesBack(senderNode, original);
		assert.deepEqual(messageIds(back), []);

		written.resolve();
		await flush();
		assert.deepEqual(messageIds(back), [send.id]);
	});
});

describe("one live registration per Intercom id across brokers (#5607)", () => {
	// The wall clock alone moves a session's id window on: its elapsed time is the larger of the two clocks'.
	const ADVANCE = ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] as const;
	/** A remote shared database's round trip, as the slow-store integration suites take it: four of them pass the claim's bound. */
	const SLOW_DATABASE_ANSWER_MS = 700;

	/** Another registration of `original`'s session: the same id and return address, a connection of its own. */
	function twinOf(original: BrokerConnectedSession, name = "twin"): BrokerConnectedSession {
		const twin = session(name);
		return {
			...twin,
			info: { ...twin.info, id: original.info.id },
			registrationReturnAddress: original.registrationReturnAddress!,
		};
	}

	/** `session`, as it registers again under `id`. */
	function registeringAs(session: BrokerConnectedSession, id: string): BrokerConnectedSession {
		return { ...session, socket: fakeSocket(), info: { ...session.info, id } };
	}

	async function registeredOn(node: Node, target: BrokerConnectedSession, grant?: SessionIdGrant): Promise<void> {
		node.sessions.set(target.info.id, target);
		await node.router.sessionRegistered(target, undefined, undefined, grant);
		await flush();
	}

	/**
	 * `target` registered as the broker registers a named session without a supervisor: its name is offered as a
	 * reservation it may consume (`broker.ts`).
	 */
	function registeredAsNamed(
		node: Node,
		target: BrokerConnectedSession,
		grant?: SessionIdGrant,
		awaits?: string,
		recovery?: string,
	): Promise<void> {
		node.sessions.set(target.info.id, target);
		return node.router.sessionRegistered(
			target,
			{ childName: target.info.name!, groups: new Set([CREW]) },
			undefined,
			grant,
			awaits,
			recovery,
		);
	}

	/** A send from `from` to the session `to` registered on the same broker; `local` counts its local-path answers. */
	function localSend(from: BrokerConnectedSession, to: BrokerConnectedSession) {
		const send = remoteSend(from, to.info.id, false);
		const local = { answers: 0 };
		return { request: { ...send.request, localTarget: to, notFound: () => void local.answers++ }, local };
	}

	/**
	 * `live` registered on `paused`, none of whose renewals then reach the store for longer than the stale age (its
	 * broker is paused), and the same session registered again on `other`, which took the id. Returns the paused broker's
	 * id renewal spy, still failing every renewal, and `resume`, after which its renewals reach the store again.
	 */
	async function tookOverWhilePaused() {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const [paused, other] = [await startNode(shared), await startNode(shared)];
		const live = session("live");
		await registeredOn(paused, live);
		const owners = paused.state.knownSessions.owners!;
		const renew = owners.renew.bind(owners);
		const stopped = new Error("the broker is paused");
		const held = vi.spyOn(owners, "renew").mockRejectedValue(stopped);
		const leases = vi.spyOn(paused.state.leases, "renew").mockRejectedValue(stopped);
		const resume = () => leases.mockRestore();
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const twin = twinOf(live);
		const claimed = other.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(0);
		const claim = await claimed;
		assert.ok(claim.status === "granted", "the id went stale, so the other registration takes it");
		const registered = registeredOn(other, twin, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		return { paused, other, live, twin, held, renew, resume };
	}

	/**
	 * `live` registered on `stopped`, whose broker then stops (nothing it owns is renewed any more), and the same session,
	 * registered again on `here` under a fresh id while it awaits the one it asked for.
	 */
	/** `homes`: each broker keeps its durable state under a home of its own, as installed brokers do (#4997). */
	async function awaitingWhileStopped(homes = false, handoffs?: () => SavedHandoffStore) {
		vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
		const shared = await cluster();
		const [stopped, here] = [
			await startNode(shared, homes ? { process: { home: "stopped-home" } } : {}),
			await startNode(shared, {
				process: { ...(homes ? { home: "here-home" } : {}), ...(handoffs === undefined ? {} : { handoffs }) },
			}),
		];
		const live = session("live");
		await registeredOn(stopped, live);
		const halted = new Error("the broker stopped");
		vi.spyOn(stopped.state.knownSessions.owners!, "renew").mockRejectedValue(halted);
		vi.spyOn(stopped.state.leases, "renew").mockRejectedValue(halted);
		const fresh: BrokerConnectedSession = {
			...twinOf(live, "fresh"),
			info: { ...twinOf(live, "fresh").info, id: randomUUID() },
		};
		here.sessions.set(fresh.info.id, fresh);
		const registered = here.router.sessionRegistered(fresh, undefined, undefined, undefined, live.info.id);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		return { shared, stopped, here, live, fresh };
	}

	/**
	 * Time passes, a second at a time, until `node` has taken back the id `session` awaited and disconnected it to register
	 * again: once the stopped broker's ownership lapsed, within a renewal.
	 */
	async function untilMovedBack(node: Node, session: BrokerConnectedSession): Promise<void> {
		for (let waited = 0; !node.fenced.includes(session); waited += 1_000) {
			assert.ok(waited <= BROKER_LEASE_STALE_AFTER_MS + 2 * BROKER_LEASE_RENEW_INTERVAL_MS, "the id was taken back");
			await vi.advanceTimersByTimeAsync(1_000);
		}
	}

	test("a session that got a fresh id while a stopped broker still owned the one it asked for takes that id back once that ownership lapses, and keeps the fresh one as an alias (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped();
		const id = live.info.id;
		const known = await here.state.knownSessions.lookup(id, KNOWN_SESSION_RETENTION_MS);
		assert.deepEqual(
			known.status === "found"
				? known.sessions.map((record) => [record.intercomSessionId, record.aliasSessionId])
				: known,
			[[fresh.info.id, id]],
			"its record names the fresh id and the one it awaits",
		);
		assert.deepEqual(here.fenced, []);

		await untilMovedBack(here, fresh);
		assert.deepEqual(here.fenced, [fresh], "it registers again to take the id back");

		// It registers again with the hand-over it was given: it gets the id it awaited, and keeps the fresh one too.
		const claim = await here.router.claimSessionId(
			id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs[0]!.handoff,
		);
		assert.ok(claim.status === "granted");
		assert.equal(claim.grant.sessionId, id);
		assert.equal(claim.grant.alias, fresh.info.id);
		const back: BrokerConnectedSession = { ...fresh, socket: fakeSocket(), info: { ...fresh.info, id } };
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;
		assert.equal(here.router.aliasTarget(fresh.info.id), back);

		const elsewhere = await startNode(shared);
		const twin = twinOf(back, "twin");
		const taken = elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await taken).status, "held", "the id is the session's again, on one registration");
	});

	/**
	 * A session that awaited its id while a stopped broker held it, asked twice under its fresh id by a session on a third
	 * broker, and back under its id on `here` with the fresh one as its alias. `reply` sends its reply to one of those
	 * asks, as the reply tool does; `outcomeOf` is the answer its sender gets.
	 */
	async function backWithAsksToItsFreshId() {
		const { shared, here, live, fresh } = await awaitingWhileStopped();
		const third = await startNode(shared);
		const asker = session("asker");
		await registeredOn(third, asker);
		const asks = [randomUUID(), randomUUID()];
		for (const messageId of asks)
			await third.state.pendingAsks.record({
				senderSessionId: asker.info.id,
				targetSessionId: fresh.info.id,
				messageId,
			});
		await untilMovedBack(here, fresh);
		const claim = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs[0]!.handoff,
		);
		assert.ok(claim.status === "granted" && claim.grant.aliasToken !== undefined);
		const back: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: live.info.id },
		};
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;
		const reply = (replyTo: string) => {
			const send = remoteSend(back, asker.info.id, false);
			const message = { ...send.request.message, replyTo };
			here.router.routeSend({
				...send.request,
				message,
				clientMessage: { ...send.request.clientMessage, message },
				requirePendingReply: true,
				expectedRecipientId: asker.info.id,
			});
			return send.id;
		};
		const outcomeOf = (id: string) =>
			framesOf(back).find(
				(frame) => (frame.type === "delivered" || frame.type === "delivery_failed") && frame.messageId === id,
			);
		const answers = () =>
			framesOf(asker).flatMap((frame) =>
				frame.type === "message" ? [[frame.from.id, frame.message.id, frame.message.replyTo]] : [],
			);
		return { here, fresh, back, asks, aliasToken: claim.grant.aliasToken, reply, outcomeOf, answers };
	}

	test("a session back under its id answers an ask its fresh id received, as that id, and only that ask (#5607)", async () => {
		const { here, fresh, asks, reply, outcomeOf, answers } = await backWithAsksToItsFreshId();
		const answered = reply(asks[0]!);
		const unasked = reply(randomUUID());
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			assert.deepEqual(answers(), [[fresh.info.id, answered, asks[0]]], "from the id its asker asked");
			assert.equal(outcomeOf(unasked)?.type, "delivery_failed", "a reply to an ask it never got");
		});

		// The fresh id's renewals go unanswered past the safe window, and so does the one check a reply makes: whether it is
		// still its own is not known, so a reply only an ask to that id would authorize is refused as retryable, not for
		// good. Once the store answers, the same reply goes out.
		const owners = here.state.knownSessions.owners!;
		const renew = owners.renew.bind(owners);
		const renewals = vi.spyOn(owners, "renew").mockImplementation(async (ownerships) => {
			if (ownerships.some((ownership) => ownership.intercomSessionId === fresh.info.id))
				throw new Error("the database does not answer");
			return renew(ownerships);
		});
		await vi.advanceTimersByTimeAsync(SESSION_ID_OWNER_SAFE_MS + 1_000);
		const uncertain = reply(asks[1]!);
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			const outcome = outcomeOf(uncertain);
			assert.ok(outcome?.type === "delivery_failed" && outcome.routeUnavailable === true, JSON.stringify(outcome));
		});
		assert.equal(answers().length, 1, "nothing else reached the asker");
		renewals.mockRestore();
		const retried = reply(asks[1]!);
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			assert.deepEqual(answers()[1], [fresh.info.id, retried, asks[1]]);
		});
	});

	test("a reply this broker's routes say answers an ask to the sender's alias goes out as the alias when the database fails at once, and is refused as retryable while the alias is unconfirmed (#5607)", async () => {
		const { here, fresh, back } = await backWithAsksToItsFreshId();
		const near = session("near");
		await registeredOn(here, near);
		const asks = [randomUUID(), randomUUID()];
		for (const ask of asks) here.pendingQuestions.record(near.info.id, fresh.info.id, ask);
		vi.spyOn(here.state.outbox, "read").mockRejectedValue(new Error("the database failed"));
		const reply = (replyTo: string) => {
			const send = localSend(back, near);
			const message = { ...send.request.message, replyTo };
			const clientMessage = { ...send.request.clientMessage, message };
			const local = { as: [] as (string | undefined)[] };
			here.router.routeSend({
				...send.request,
				message,
				clientMessage,
				requirePendingReply: true,
				expectedRecipientId: near.info.id,
				notFound: () => void local.as.push(senderAtReceipt(clientMessage)?.info.id),
			});
			return { id: message.id, local };
		};
		const confirmed = reply(asks[0]!);
		await vi.advanceTimersByTimeAsync(LOCAL_RETRY_LOOKUP_BOUND_MS);
		assert.deepEqual(confirmed.local.as, [fresh.info.id], "delivered here, from the id its asker asked");

		const owners = here.state.knownSessions.owners!;
		const renew = owners.renew.bind(owners);
		vi.spyOn(owners, "renew").mockImplementation(async (ownerships) => {
			if (ownerships.some((ownership) => ownership.intercomSessionId === fresh.info.id))
				throw new Error("the database does not answer");
			return renew(ownerships);
		});
		await vi.advanceTimersByTimeAsync(SESSION_ID_OWNER_SAFE_MS + 1_000);
		const unconfirmed = reply(asks[1]!);
		await vi.advanceTimersByTimeAsync(LOCAL_RETRY_LOOKUP_BOUND_MS);
		assert.deepEqual(unconfirmed.local.as, [], "not delivered as the session's own id, nor as the alias");
		const outcome = framesOf(back).find(
			(frame) => frame.type === "delivery_failed" && frame.messageId === unconfirmed.id,
		);
		assert.ok(outcome?.type === "delivery_failed" && outcome.routeUnavailable === true, JSON.stringify(outcome));
	});

	test("a plain send from this broker to an alias is delivered here while the store does not answer its check, and looked for elsewhere once the store says the alias is another's (#5607)", async () => {
		const { here, fresh, back, aliasToken } = await backWithAsksToItsFreshId();
		const sender = session("sender");
		await registeredOn(here, sender);
		const toAlias = () => {
			const send = localSend(sender, back);
			const local = { answers: 0, aliased: [] as (BrokerConnectedSession | undefined)[] };
			here.router.routeSend({
				...send.request,
				target: fresh.info.id,
				clientMessage: { ...send.request.clientMessage, to: fresh.info.id },
				notFound: () => {
					local.answers++;
					local.aliased.push(here.router.localAliasTarget(fresh.info.id));
				},
			});
			return local;
		};
		const owners = here.state.knownSessions.owners!;
		const renewals = vi.spyOn(owners, "renew").mockRejectedValue(new Error("the database does not answer"));
		await vi.advanceTimersByTimeAsync(SESSION_ID_OWNER_SAFE_MS + 1_000);
		assert.equal(here.router.aliasTarget(fresh.info.id), undefined, "not confirmed within the safe window");
		assert.equal(here.router.localAliasTarget(fresh.info.id), back, "still the session's here");
		const unknown = toAlias();
		await vi.advanceTimersByTimeAsync(LOCAL_RETRY_LOOKUP_BOUND_MS);
		assert.deepEqual(unknown.aliased, [back], "delivered here: local delivery does not wait for the shared database");

		// The store answers again, and says the alias is no longer this session's: it is revoked, and the send is looked
		// for elsewhere.
		renewals.mockRestore();
		await owners.release({ intercomSessionId: fresh.info.id, token: aliasToken });
		const lost = toAlias();
		await vi.advanceTimersByTimeAsync(LOCAL_RETRY_LOOKUP_BOUND_MS);
		assert.deepEqual(lost.aliased, [undefined], "the alias is revoked before the send is looked for again");
		assert.equal(here.router.localAliasTarget(fresh.info.id), undefined);
		assert.deepEqual(here.fenced, [fresh], "only the move back disconnected it: the session keeps its own id");
	});

	test("a reply does not go out as the fresh id once the session lost it while the reply's ask was being looked up (#5607)", async () => {
		const { here, fresh, asks, aliasToken, reply, outcomeOf, answers } = await backWithAsksToItsFreshId();
		const pendingAsks = here.state.pendingAsks;
		const matchesReply = pendingAsks.matchesReply.bind(pendingAsks);
		const lookedUp = Promise.withResolvers<void>();
		const answer = Promise.withResolvers<void>();
		vi.spyOn(pendingAsks, "matchesReply").mockImplementation(async (route) => {
			if (route.replySenderSessionId === fresh.info.id) {
				lookedUp.resolve();
				await answer.promise;
			}
			return matchesReply(route);
		});
		const sent = reply(asks[0]!);
		await lookedUp.promise;
		// The fresh id passes to another registration, and the session's next renewal finds it is no longer its own.
		await here.state.knownSessions.owners!.release({ intercomSessionId: fresh.info.id, token: aliasToken });
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		assert.equal(here.router.aliasTarget(fresh.info.id), undefined);
		answer.resolve();
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			assert.equal(outcomeOf(sent)?.type, "delivery_failed");
		});
		assert.deepEqual(answers(), []);
	});

	test("a hand-over presented after its hold lapsed takes the id as any registration does, and the fresh id back as an alias (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		// The session comes back only after its hold lapsed and its ids were given back.
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.sessionId, live.info.id);
		const back: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: live.info.id },
		};
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;
		assert.equal(here.router.aliasTarget(fresh.info.id), back, "the id its asks were sent to still reaches it");
	});

	test("an id a hand-over's unanswered claim binds after its client left and its hold lapsed is given back (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const late = await claimLandingLate(
			here,
			id,
			returnAddress,
			deliveryTargetIdentity(fresh),
			here.handoffs[0]!.handoff,
		);
		// The session's connection closed before its registration completed: its broker gives the id back.
		await here.router.releaseOwner({ intercomSessionId: id, token: late.claim.token }, late.claim.claim);
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		await late.land();

		const again = here.router.claimSessionId(id, returnAddress);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal(granted(await again), true, "nothing still owns it");
	});

	test("a session that took its id with its hand-over keeps it when an earlier registration's claim write lands late (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const identity = deliveryTargetIdentity(fresh);
		const handoff = here.handoffs[0]!.handoff;
		const late = await claimLandingLate(here, id, returnAddress, identity, handoff);
		const first = registerUnanswered(here, late.claim, returnAddress, true);
		await first.registered;
		// The session presents the hand-over again, still held for it, and takes the id with the hold's token, before the
		// first claim's write lands.
		const claim = await here.router.claimSessionId(id, returnAddress, identity, handoff);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.token, late.claim.token);
		const back: BrokerConnectedSession = {
			...first.target,
			socket: fakeSocket(),
			info: { ...first.target.info, id },
		};
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;
		await late.land();

		await vi.advanceTimersByTimeAsync(2 * BROKER_LEASE_RENEW_INTERVAL_MS);
		assert.ok(!here.fenced.includes(back), "it keeps the id");
		assert.equal((await here.state.knownSessions.owners!.ownerOf(id))?.token, claim.grant.token);
	});

	test("a session that took its id with its hand-over keeps it when an earlier registration's claim write lands before it is registered (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const identity = deliveryTargetIdentity(fresh);
		const handoff = here.handoffs[0]!.handoff;
		const late = await claimLandingLate(here, id, returnAddress, identity, handoff);
		const first = registerUnanswered(here, late.claim, returnAddress, true);
		await first.registered;
		const claim = await here.router.claimSessionId(id, returnAddress, identity, handoff);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		// The first claim's write lands between the hand-over's grant and its registration here, as the broker reads the
		// grant: the id stays the grant's.
		await late.landWithinTurn();
		assert.equal((await here.state.knownSessions.owners!.ownerOf(id))?.token, claim.grant.token);
	});

	test("a session that keeps its id with its hand-over's second unanswered claim still owns it when the first registration's write chose a fresh id meanwhile and the hold ends (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const identity = deliveryTargetIdentity(fresh);
		// Handed the id again once (its registration took a fresh id; its claim's late write keeps the hold's id owned), the
		// session is not handed it a third time.
		const earlier = await claimLandingLate(here, id, returnAddress, identity, here.handoffs[0]!.handoff);
		const rehanded = registerUnanswered(here, earlier.claim, returnAddress, true);
		await rehanded.registered;
		await earlier.land();
		await untilMovedBack(here, rehanded.target);
		const handoff = here.handoffs.at(-1)!.handoff;
		const knownSessions = here.state.knownSessions;
		const reclaim = knownSessions.reclaim!.bind(knownSessions);
		const bind = knownSessions.bind.bind(knownSessions);
		// Each registration's binding write is answered only when the test says so.
		const answers = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		vi.spyOn(knownSessions, "reclaim")
			.mockImplementationOnce(async (request) => {
				const reclaimed = await reclaim(request);
				await answers[0]!.promise;
				return reclaimed;
			})
			.mockImplementationOnce(async (request) => {
				const reclaimed = await reclaim(request);
				await answers[1]!.promise;
				return reclaimed;
			});
		// A registration presents the hand-over; its claim's write never lands, so its own write chooses a fresh id.
		const late = await claimLandingLate(here, id, returnAddress, identity, handoff);
		const first = registerUnanswered(here, late.claim, returnAddress);
		await vi.advanceTimersByTimeAsync(1_000);
		// Another presents it again: its claim's write lands, its answer does not, and its own write keeps the id.
		vi.spyOn(knownSessions, "bind").mockImplementationOnce(async (...args) => {
			await bind(...args);
			return new Promise<never>(() => {});
		});
		const pending = here.router.claimSessionId(id, returnAddress, identity, handoff);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claimed = await pending;
		assert.equal(claimed.status, "unanswered", JSON.stringify(claimed));
		const unanswered = (claimed as Extract<SessionIdClaim, { status: "unanswered" }>).unanswered;
		const second = registerUnanswered(here, unanswered, returnAddress);
		await vi.advanceTimersByTimeAsync(500);
		// The first registration's write is answered: fresh. The hold then ends while the second's answer is on its way.
		answers[0]!.resolve();
		await first.registered;
		// Past the hold (handed again at most a second before the first claim), within the second's presence wait.
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + 500 - (2 * SESSION_ID_CLAIM_BOUND_MS + 1_500));
		answers[1]!.resolve();
		await second.registered;

		assert.deepEqual(second.settles, [true]);
		assert.equal(
			(await knownSessions.owners!.ownerOf(id))?.token,
			unanswered.token,
			"the second registration owns the id",
		);
	});

	test("a session that takes its id with its hand-over again keeps it when the first registration's claim, which gave the id up, writes it late (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const identity = deliveryTargetIdentity(fresh);
		const handoff = here.handoffs[0]!.handoff;
		const knownSessions = here.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		const landing = Promise.withResolvers<void>();
		const written = Promise.withResolvers<void>();
		vi.spyOn(knownSessions, "bind")
			.mockImplementationOnce(async (...args) => {
				await landing.promise;
				try {
					return await bind(...args);
				} finally {
					written.resolve();
				}
			})
			// The second claim's write is answered a turn of the event loop after it is sent.
			.mockImplementationOnce(async (...args) => {
				await new Promise<void>((resolve) => setImmediate(resolve));
				return bind(...args);
			});
		const first = here.router.claimSessionId(id, returnAddress, identity, handoff);
		vi.advanceTimersByTime(SESSION_ID_CLAIM_BOUND_MS);
		const claimed = await first;
		assert.equal(claimed.status, "unanswered", JSON.stringify(claimed));
		const unanswered = (claimed as Extract<SessionIdClaim, { status: "unanswered" }>).unanswered;
		// In the same turn, its connection closes (the id is given back) and the session presents the hand-over again.
		void here.router.releaseOwner({ intercomSessionId: id, token: unanswered.token }, unanswered.claim);
		const again = await here.router.claimSessionId(id, returnAddress, identity, handoff);
		assert.ok(again.status === "granted", JSON.stringify(again));
		// The first claim's write lands before the second registration is registered here.
		landing.resolve();
		await written.promise;
		for (let microtask = 0; microtask < 200; microtask++) await Promise.resolve();

		assert.equal(
			(await knownSessions.owners!.ownerOf(id))?.token,
			again.grant.token,
			"the id stays the second claim's",
		);
	});

	test("a session handed its id again gets it back once the hold ends, though its unanswered claim's late write bound it with the hold's token (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const id = live.info.id;
		const returnAddress = fresh.registrationReturnAddress!;
		const identity = deliveryTargetIdentity(fresh);
		/** The session presents its hand-over; its claim's write lands only after its registration took a fresh id. */
		const presentLate = async (handoff: string) => {
			const late = await claimLandingLate(here, id, returnAddress, identity, handoff);
			const back = registerUnanswered(here, late.claim, returnAddress, true);
			await back.registered;
			assert.equal(back.target.info.id, back.freshId);
			await late.land();
			return back;
		};
		// Handed the id again once, it presents the hand-over a second time, with the same outcome; it is not handed the id
		// again, and awaits it with the fresh id its registration owns with the hold's token.
		const first = await presentLate(here.handoffs[0]!.handoff);
		await untilMovedBack(here, first.target);
		const second = await presentLate(here.handoffs.at(-1)!.handoff);

		// Its hold ends within a renewal of the hand-over; the id is then free for the session to take back at once.
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + 2 * BROKER_LEASE_RENEW_INTERVAL_MS);
		assert.ok(here.fenced.includes(second.target), "it is moved back to its id");
	});

	test("a hand-over presented after its hold lapsed while the database fails leaves the session awaiting its id, and the move back keeps the fresh id as its alias (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const knownSessions = here.state.knownSessions;
		const failing = vi.spyOn(knownSessions, "bind").mockRejectedValue(new Error("the database failed"));
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const held = await claimed;
		assert.ok(
			held.status === "held" && held.recovery !== undefined,
			"it keeps awaiting its id, not a fresh one for good",
		);
		failing.mockRestore();

		// It registers under another fresh id meanwhile, awaiting its id; once the database answers, it is moved back.
		const again: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: randomUUID() },
		};
		here.sessions.set(again.info.id, again);
		const registered = here.router.sessionRegistered(
			again,
			undefined,
			undefined,
			undefined,
			live.info.id,
			held.recovery,
		);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		await untilMovedBack(here, again);
		const claim = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, fresh.info.id, "the id its asks were sent to, not the one it had meanwhile");
		const back: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: live.info.id },
		};
		const registeredBack = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registeredBack;
		assert.equal(here.router.aliasTarget(fresh.info.id), back);
		assert.equal(
			await knownSessions.owners!.ownerOf(again.info.id),
			undefined,
			"the id it had meanwhile is given back",
		);
	});

	test("a registration that owns the id after a hand-over lapsed, without presenting it, does not get the fresh id; the session that presents it does (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		// Another registration of the session takes the id, as any may once the hold lapsed: it is its own, not the alias.
		const other = twinOf(registeringAs(fresh, live.info.id), "other");
		const otherClaim = here.router.claimSessionId(
			live.info.id,
			other.registrationReturnAddress!,
			deliveryTargetIdentity(other),
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const otherGrant = await otherClaim;
		assert.ok(otherGrant.status === "granted", JSON.stringify(otherGrant));
		assert.equal(otherGrant.grant.alias, undefined);
		const otherRegistered = registeredOn(here, other, otherGrant.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await otherRegistered;
		assert.equal(here.router.localAliasTarget(fresh.info.id), undefined, "owning the id is not the hand-over");

		// The session presents its hand-over: it awaits the id that registration owns, and gets it, with the fresh id, once
		// that registration leaves.
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const held = await claimed;
		assert.ok(held.status === "held" && held.recovery !== undefined, JSON.stringify(held));
		const again: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: randomUUID() },
		};
		here.sessions.set(again.info.id, again);
		const registered = here.router.sessionRegistered(
			again,
			undefined,
			undefined,
			undefined,
			live.info.id,
			held.recovery,
		);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		here.sessions.delete(other.info.id);
		here.router.sessionLeft(other, undefined, false);
		await untilMovedBack(here, again);
		const claim = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, fresh.info.id);
	});

	test("a registration that cannot take back the fresh id a lapsed hand-over kept is refused for good when it answers an ask to that id, while a broker is down; the one that presented the hand-over is told to retry (#5607)", async () => {
		// Brokers have homes of their own, so the stopped broker counts as one that may keep routes and is down.
		const { shared, here, live, fresh } = await awaitingWhileStopped(true);
		const third = await startNode(shared, { process: { home: "third-home" } });
		const asker = session("asker");
		await registeredOn(third, asker);
		const ask = randomUUID();
		await third.state.pendingAsks.record({
			senderSessionId: asker.info.id,
			targetSessionId: fresh.info.id,
			messageId: ask,
		});
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		// The session does not come back within the hold: the hand-over lapses, keeping the fresh id for whoever presents it.
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		// A registration of the session that never had the hand-over takes the id, as any may once the hold lapsed.
		const other = twinOf(registeringAs(fresh, live.info.id), "other");
		const otherClaim = here.router.claimSessionId(
			live.info.id,
			other.registrationReturnAddress!,
			deliveryTargetIdentity(other),
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const otherGrant = await otherClaim;
		assert.ok(otherGrant.status === "granted" && otherGrant.grant.alias === undefined, JSON.stringify(otherGrant));
		const otherRegistered = registeredAsNamed(here, other, otherGrant.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await otherRegistered;
		const reply = (from: BrokerConnectedSession) => {
			const send = remoteSend(from, asker.info.id, false);
			const message = { ...send.request.message, replyTo: ask };
			here.router.routeSend({
				...send.request,
				message,
				clientMessage: { ...send.request.clientMessage, message },
				requirePendingReply: true,
				expectedRecipientId: asker.info.id,
			});
			return send.id;
		};
		const outcome = async (from: BrokerConnectedSession, id: string) =>
			vi.waitFor(async () => {
				await vi.advanceTimersByTimeAsync(100);
				const found = framesOf(from).find((frame) => frame.type === "delivery_failed" && frame.messageId === id);
				assert.ok(found?.type === "delivery_failed", "no outcome yet");
				return found;
			});

		// Only the hand-over gives the fresh id back, and this registration never had it: its answer can never go out, so it
		// is refused for good rather than as retryable while the stopped broker is down.
		const refused = await outcome(other, reply(other));
		assert.equal(refused.routeUnavailable, undefined, JSON.stringify(refused));
		assert.equal(refused.reason, UNAUTHORIZED_REPLY_REASON);
		// Only an ask whose route is to the fresh id is answered so: a reply to an ask this broker cannot place is still told
		// to retry while the stopped broker may keep its route.
		const unplaced = remoteSend(other, asker.info.id, false);
		const unplacedMessage = { ...unplaced.request.message, replyTo: randomUUID() };
		here.router.routeSend({
			...unplaced.request,
			message: unplacedMessage,
			clientMessage: { ...unplaced.request.clientMessage, message: unplacedMessage },
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const unplacedRefusal = await outcome(other, unplaced.id);
		assert.equal(unplacedRefusal.routeUnavailable, true, JSON.stringify(unplacedRefusal));

		// The registration that presents the hand-over awaits the id with it, and takes the fresh id back once it has the id:
		// its answer meanwhile is still refused as retryable.
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const held = await claimed;
		assert.ok(held.status === "held" && held.recovery !== undefined, JSON.stringify(held));
		const again: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: randomUUID() },
		};
		here.sessions.set(again.info.id, again);
		const registered = registeredAsNamed(here, again, undefined, live.info.id, held.recovery);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		const retry = await outcome(again, reply(again));
		assert.equal(retry.routeUnavailable, true, JSON.stringify(retry));
	});

	test("a registration that presented a lapsed hand-over and whose own binding write is still on its way is told to retry its answer to an ask to the fresh id, which goes out once the write answers (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped(true);
		const third = await startNode(shared, { process: { home: "third-home" } });
		const asker = session("asker");
		await registeredOn(third, asker);
		const ask = randomUUID();
		await third.state.pendingAsks.record({
			senderSessionId: asker.info.id,
			targetSessionId: fresh.info.id,
			messageId: ask,
		});
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		// The claim's write answers; the registration's own binding write of the id is slow (answers after the 5 s bound).
		const knownSessions = here.state.knownSessions;
		const realBind = knownSessions.bind.bind(knownSessions);
		let idWrites = 0;
		let release: (() => void) | undefined;
		vi.spyOn(knownSessions, "bind").mockImplementation((...args: Parameters<typeof realBind>) => {
			if (args[0] === live.info.id && ++idWrites === 2)
				return new Promise((resolve, reject) => {
					release = () => realBind(...args).then(resolve, reject);
				});
			return realBind(...args);
		});
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "granted" && claim.grant.alias === fresh.info.id, JSON.stringify(claim));
		const back = registeringAs(fresh, live.info.id);
		const registered = registeredAsNamed(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		assert.ok(release !== undefined, "the registration's binding write is on its way");

		const reply = () => {
			const send = remoteSend(back, asker.info.id, false);
			const message = { ...send.request.message, replyTo: ask };
			here.router.routeSend({
				...send.request,
				message,
				clientMessage: { ...send.request.clientMessage, message },
				requirePendingReply: true,
				expectedRecipientId: asker.info.id,
			});
			return send.id;
		};
		const outcome = async (id: string) =>
			vi.waitFor(async () => {
				await vi.advanceTimersByTimeAsync(100);
				const found = framesOf(back).find(
					(frame) => (frame.type === "delivery_failed" || frame.type === "delivered") && frame.messageId === id,
				);
				assert.ok(found !== undefined, "no outcome yet");
				return found;
			});
		const first = await outcome(reply());
		assert.ok(first.type === "delivery_failed" && first.routeUnavailable === true, JSON.stringify(first));
		// The binding write answers: the registration takes the fresh id back, and a retry of the answer goes out.
		release!();
		await vi.advanceTimersByTimeAsync(1_000);
		const retried = reply();
		const answers = () =>
			framesOf(asker).flatMap((frame) =>
				frame.type === "message" ? [[frame.from.id, frame.message.id, frame.message.replyTo]] : [],
			);
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			assert.ok(
				answers().some((answer) => answer[1] === retried),
				JSON.stringify(framesOf(back)),
			);
		});
	});
	test("a released subagent registering again without the hand-over, whose parked asks to the fresh id are rebound to it once its rebind write answers, is told to retry its answer meanwhile (#5607, #4386)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped(true);
		const third = await startNode(shared, { process: { home: "third-home" } });
		const asker = session("asker");
		await registeredOn(third, asker);
		const ask = randomUUID();
		await third.state.pendingAsks.record({
			senderSessionId: asker.info.id,
			targetSessionId: fresh.info.id,
			messageId: ask,
		});
		const parent = randomUUID();
		const childName = "child";
		const parked = await third.state.pendingAsks.parkForTarget(fresh.info.id, {
			ownerSessionId: parent,
			reservationKey: releasedReservationKey(childName),
		});
		assert.ok(parked.status === "parked" && parked.parked === 1, JSON.stringify(parked));
		await untilMovedBack(here, fresh);
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		const other = twinOf(registeringAs(fresh, live.info.id), "other");
		const otherClaim = here.router.claimSessionId(
			live.info.id,
			other.registrationReturnAddress!,
			deliveryTargetIdentity(other),
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const otherGrant = await otherClaim;
		assert.ok(otherGrant.status === "granted" && otherGrant.grant.alias === undefined, JSON.stringify(otherGrant));
		const pendingAsks = here.state.pendingAsks;
		const realRebind = pendingAsks.rebindParked.bind(pendingAsks);
		let rebindFails = true;
		vi.spyOn(pendingAsks, "rebindParked").mockImplementation((...args: Parameters<typeof realRebind>) => {
			if (rebindFails) {
				rebindFails = false;
				return Promise.reject(new Error("the database failed"));
			}
			return realRebind(...args);
		});
		here.sessions.set(other.info.id, other);
		const registered = here.router.sessionRegistered(
			other,
			{ childName, authorizedBy: parent, groups: new Set([CREW]) },
			undefined,
			otherGrant.grant,
		);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		assert.equal(rebindFails, false, "the rebind write failed once");

		const reply = () => {
			const send = remoteSend(other, asker.info.id, false);
			const message = { ...send.request.message, replyTo: ask };
			here.router.routeSend({
				...send.request,
				message,
				clientMessage: { ...send.request.clientMessage, message },
				requirePendingReply: true,
				expectedRecipientId: asker.info.id,
			});
			return send.id;
		};
		const firstId = reply();
		const first = await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			const found = framesOf(other).find(
				(frame) => (frame.type === "delivery_failed" || frame.type === "delivered") && frame.messageId === firstId,
			);
			assert.ok(found !== undefined, "no outcome yet");
			return found;
		});
		assert.ok(first.type === "delivery_failed" && first.routeUnavailable === true, JSON.stringify(first));
		// A renewal runs the rebind again: the parked ask now names this registration's id.
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS + 1_000);
		const rebound = await here.state.pendingAsks.matchesReply({
			replySenderSessionId: other.info.id,
			replyTargetSessionId: asker.info.id,
			replyTo: ask,
		});
		assert.equal(rebound.status, "match", "the parked ask names this registration");
		const retried = reply();
		const answers = () =>
			framesOf(asker).flatMap((frame) =>
				frame.type === "message" ? [[frame.from.id, frame.message.id, frame.message.replyTo]] : [],
			);
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			assert.ok(
				answers().some((answer) => answer[1] === retried),
				JSON.stringify(framesOf(other)),
			);
		});
	});

	test("a registration that presented a lapsed hand-over but could not take the fresh id back yet is told to retry its answer to an ask to that id, while a broker is down (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped(true);
		const third = await startNode(shared, { process: { home: "third-home" } });
		const asker = session("asker");
		await registeredOn(third, asker);
		const ask = randomUUID();
		await third.state.pendingAsks.record({
			senderSessionId: asker.info.id,
			targetSessionId: fresh.info.id,
			messageId: ask,
		});
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		// It presents the hand-over late: it gets its id and the fresh id back, but the write taking the fresh id fails, so
		// the fresh id stays pending until a later renewal takes it.
		const knownSessions = here.state.knownSessions;
		const realBind = knownSessions.bind.bind(knownSessions);
		let aliasWriteFails = true;
		vi.spyOn(knownSessions, "bind").mockImplementation((...args: Parameters<typeof realBind>) => {
			if (aliasWriteFails && args[0] === fresh.info.id) {
				aliasWriteFails = false;
				return Promise.reject(new Error("the database failed"));
			}
			return realBind(...args);
		});
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "granted" && claim.grant.alias === fresh.info.id, JSON.stringify(claim));
		const back = registeringAs(fresh, live.info.id);
		const registered = registeredAsNamed(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		assert.equal(aliasWriteFails, false, "the write taking the fresh id failed");

		const send = remoteSend(back, asker.info.id, false);
		const message = { ...send.request.message, replyTo: ask };
		here.router.routeSend({
			...send.request,
			message,
			clientMessage: { ...send.request.clientMessage, message },
			requirePendingReply: true,
			expectedRecipientId: asker.info.id,
		});
		const outcome = await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			const found = framesOf(back).find((frame) => frame.type === "delivery_failed" && frame.messageId === send.id);
			assert.ok(found?.type === "delivery_failed", "no outcome yet");
			return found;
		});
		assert.equal(outcome.routeUnavailable, true, JSON.stringify(outcome));
	});

	/** The away-ask store of one broker directory, which every broker of it keeps its hand-overs in. */
	function directoryStore(away = new AwayAsks()): {
		readonly away: AwayAsks;
		readonly handoffs: () => SavedHandoffStore;
	} {
		return {
			away,
			handoffs: () => ({
				take: (holder, keepMs) => away.takeIdHandoffs(holder, keepMs),
				put: (holder, changes) => away.putIdHandoffs(holder, changes),
			}),
		};
	}

	/** A hand-over an earlier broker kept in `store` for `live`'s session, `at` the given time. */
	function keptBefore(store: ReturnType<typeof directoryStore>, live: BrokerConnectedSession, at: number) {
		const kept = {
			identity: deliveryTargetIdentity(live),
			handoff: randomUUID(),
			id: live.info.id,
			alias: randomUUID(),
			recovery: randomUUID(),
			at,
		};
		store.away.takeIdHandoffs("earlier-broker", KNOWN_SESSION_RETENTION_MS);
		store.away.putIdHandoffs("earlier-broker", [[kept.identity, kept]]);
		return kept;
	}

	test.each([
		["after its hold lapsed", RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS],
		["while its id was still held", 0],
	])(
		"a hand-over presented after its broker restarted %s takes the fresh id back as an alias, as it does without the restart (#5607)",
		async (_when, wait) => {
			vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
			const store = directoryStore();
			const { shared, here, live, fresh } = await awaitingWhileStopped(false, store.handoffs);
			await untilMovedBack(here, fresh);
			const handoff = here.handoffs[0]!.handoff;
			await vi.advanceTimersByTimeAsync(wait);

			// The broker restarts before the session presents its hand-over: what it kept in memory went with it, and it gave
			// its ids up as it closed.
			await here.router.close();
			const restarted = await startNode(shared, { process: { handoffs: store.handoffs } });
			const claim = await restarted.router.claimSessionId(
				live.info.id,
				fresh.registrationReturnAddress!,
				deliveryTargetIdentity(fresh),
				handoff,
			);

			assert.ok(claim.status === "granted", JSON.stringify(claim));
			assert.equal(claim.grant.alias, fresh.info.id, "the fresh id comes back as its alias");
			assert.notEqual(claim.grant.recovery, undefined);
		},
	);

	test("a session's hand-over is written once its broker gives it, and never dropped while its hold lapses (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
		const store = directoryStore();
		const written: (readonly [string, SavedHandoff | undefined])[] = [];
		const recording = (): SavedHandoffStore => {
			const inner = store.handoffs();
			return {
				take: (holder, keepMs) => inner.take(holder, keepMs),
				put: (holder, changes) => {
					written.push(...changes);
					inner.put(holder, changes);
				},
			};
		};
		const { here, fresh } = await awaitingWhileStopped(false, recording);
		await untilMovedBack(here, fresh);
		const identity = deliveryTargetIdentity(fresh);
		assert.equal(written.at(-1)?.[0], identity);
		assert.equal(written.at(-1)?.[1]?.handoff, here.handoffs[0]!.handoff, "written as it is given");

		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);

		const forIdentity = written.filter(([key]) => key === identity);
		assert.ok(forIdentity.length >= 2, "written again as it lapsed");
		assert.ok(
			forIdentity.every(([, kept]) => kept?.handoff === here.handoffs[0]!.handoff),
			"never written without it",
		);
	});

	test("a hand-over a broker that stopped while a registration presenting it was taking the held id kept is still honoured by the next broker (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
		const store = directoryStore();
		const { shared, here, live, fresh } = await awaitingWhileStopped(false, store.handoffs);
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;

		// The broker stops while the shared database has not answered the registration's claim of the held id.
		vi.spyOn(here.state.knownSessions, "bind").mockReturnValue(new Promise(() => {}));
		void here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(0);
		await here.router.close();
		const restarted = await startNode(shared, { process: { handoffs: store.handoffs } });
		const claim = await restarted.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);

		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, fresh.info.id);
	});

	test("a kept hand-over older than a lapsed hand-over is kept gives nothing back after a restart (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
		const shared = await cluster();
		const live = session("live");
		const store = directoryStore();
		const kept = keptBefore(store, live, Date.now() - KNOWN_SESSION_RETENTION_MS - 1);
		const restarted = await startNode(shared, { process: { handoffs: store.handoffs } });

		const claim = await restarted.router.claimSessionId(
			live.info.id,
			live.registrationReturnAddress!,
			kept.identity,
			kept.handoff,
		);

		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, undefined);
	});

	test("a kept hand-over whose time is ahead of the clock ages from when a broker took it, across restarts (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE, "performance"] });
		const shared = await cluster();
		const live = session("live");
		const store = directoryStore();
		const kept = keptBefore(store, live, Date.now() + 2 * KNOWN_SESSION_RETENTION_MS);
		// A broker takes it over, and stops.
		const first = await startNode(shared, { process: { handoffs: store.handoffs } });
		await first.router.claimSessionId(randomUUID(), "another-session", "another-identity", randomUUID());
		await first.router.close();
		vi.setSystemTime(Date.now() + KNOWN_SESSION_RETENTION_MS + 1);

		const next = await startNode(shared, { process: { handoffs: store.handoffs } });
		const claim = await next.router.claimSessionId(
			live.info.id,
			live.registrationReturnAddress!,
			kept.identity,
			kept.handoff,
		);

		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, undefined, "kept no longer than a lapsed hand-over is");
	});

	test("a hand-over presented after its hold lapsed whose claim goes unanswered and is not kept leaves the session awaiting its id, and the move back keeps the fresh id (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		// The claim's write never answers.
		vi.spyOn(here.state.knownSessions, "bind").mockImplementationOnce(() => new Promise(() => {}));
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "unanswered" && claim.unanswered.recovery !== undefined, JSON.stringify(claim));

		// Its registration's binding write finds no write of that claim, so it does not keep the id: the session awaits it.
		const again = registeringAs(fresh, randomUUID());
		const freshId = again.info.id;
		let settled = false;
		const registered = here.router.sessionRegistered(again, undefined, {
			...claim.unanswered,
			settle: (keep) => {
				if (settled) return false;
				settled = true;
				const kept = keep && !here.sessions.has(claim.unanswered.sessionId);
				if (kept) again.info.id = claim.unanswered.sessionId;
				here.sessions.set(again.info.id, again);
				return kept;
			},
			unsettled: () => !settled,
		});
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		assert.equal(again.info.id, freshId);
		await untilMovedBack(here, again);
		const back = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(back.status === "granted", JSON.stringify(back));
		assert.equal(back.grant.alias, fresh.info.id, "the id its asks were sent to");
	});

	test("a registration that awaits the id without the lapsed hand-over is moved back with its own fresh id, not the one the hand-over kept (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const stranger = registeringAs(fresh, randomUUID());
		here.sessions.set(stranger.info.id, stranger);
		const registered = here.router.sessionRegistered(stranger, undefined, undefined, undefined, live.info.id);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		await untilMovedBack(here, stranger);
		const claim = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(
			claim.grant.alias,
			stranger.info.id,
			"the kept id stays for the registration that presents its hand-over",
		);
	});

	test("a hand-over presented after its hold lapsed whose claim goes unanswered and whose binding write then fails leaves the session awaiting its id with the fresh id kept (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const knownSessions = here.state.knownSessions;
		vi.spyOn(knownSessions, "bind").mockImplementationOnce(() => new Promise(() => {}));
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "unanswered" && claim.unanswered.recovery !== undefined, JSON.stringify(claim));

		// Its registration's binding write fails: the session keeps the fresh id it was answered with, awaiting its id.
		vi.spyOn(knownSessions, "reclaim").mockRejectedValueOnce(new Error("the database failed"));
		const again = registeringAs(fresh, randomUUID());
		let settled = false;
		const registered = here.router.sessionRegistered(again, undefined, {
			...claim.unanswered,
			settle: (keep) => {
				if (settled) return false;
				settled = true;
				const kept = keep && !here.sessions.has(claim.unanswered.sessionId);
				if (kept) again.info.id = claim.unanswered.sessionId;
				here.sessions.set(again.info.id, again);
				return kept;
			},
			unsettled: () => !settled,
		});
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered.catch(() => {});
		assert.notEqual(again.info.id, live.info.id);
		await untilMovedBack(here, again);
		const back = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(back.status === "granted", JSON.stringify(back));
		assert.equal(back.grant.alias, fresh.info.id, "the id its asks were sent to");
	});

	test("a hand-over presented after its hold lapsed does not take the fresh id from a registration that took it once it went stale (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const handoff = here.handoffs[0]!.handoff;
		await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_STALE_AFTER_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
		const elsewhere = await startNode(shared);
		const taken = elsewhere.router.claimSessionId(fresh.info.id, fresh.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await taken).status, "granted", "nobody renewed the fresh id after the hold lapsed");

		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		const back: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: live.info.id },
		};
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;
		assert.equal(here.router.localAliasTarget(fresh.info.id), undefined, "the other registration keeps it");
	});

	test("a reply only the shared database could authorize is refused as retryable when it fails, from a session holding an alias (#5607)", async () => {
		const { here, fresh, back } = await backWithAsksToItsFreshId();
		const near = session("near");
		await registeredOn(here, near);
		const ask = randomUUID();
		await here.state.pendingAsks.record({
			senderSessionId: near.info.id,
			targetSessionId: fresh.info.id,
			messageId: ask,
		});
		vi.spyOn(here.state.pendingAsks, "matchesReply").mockRejectedValue(new Error("the database failed"));
		const send = localSend(back, near);
		const message = { ...send.request.message, replyTo: ask };
		let notFound = 0;
		here.router.routeSend({
			...send.request,
			message,
			clientMessage: { ...send.request.clientMessage, message },
			requirePendingReply: true,
			expectedRecipientId: near.info.id,
			notFound: () => void notFound++,
		});
		await vi.waitFor(async () => {
			await vi.advanceTimersByTimeAsync(100);
			const outcome = framesOf(back).find(
				(frame) => frame.type === "delivery_failed" && frame.messageId === message.id,
			);
			assert.ok(outcome?.type === "delivery_failed" && outcome.routeUnavailable === true, JSON.stringify(outcome));
		});
		assert.equal(notFound, 0, "not refused for good by the local path");
	});

	for (const where of ["another broker", "the same broker"] as const)
		test(`a send from another broker to an alias another registration on ${where} took meanwhile does not reach the session that held it (#5607)`, async () => {
			const { shared, here, live, fresh } = await awaitingWhileStopped();
			await untilMovedBack(here, fresh);
			const claim = await here.router.claimSessionId(
				live.info.id,
				fresh.registrationReturnAddress!,
				deliveryTargetIdentity(fresh),
				here.handoffs[0]!.handoff,
			);
			assert.ok(claim.status === "granted" && claim.grant.aliasToken !== undefined);
			const back: BrokerConnectedSession = {
				...fresh,
				socket: fakeSocket(),
				info: { ...fresh.info, id: claim.grant.sessionId },
			};
			const again = registeredOn(here, back, claim.grant);
			await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
			await again;
			assert.equal(here.router.aliasTarget(fresh.info.id), back);
			// The alias's ownership passes to another registration of the session before this broker learns of it: its
			// renewals, which would tell it, do not reach the store meanwhile.
			const owners = here.state.knownSessions.owners!;
			await owners.release({ intercomSessionId: fresh.info.id, token: claim.grant.aliasToken });
			vi.spyOn(owners, "renew").mockRejectedValue(new Error("the database does not answer"));
			// On the same broker, its presence still names the alias and the store names that broker as the owner's: only
			// the owner's token tells the two registrations apart.
			const taker = where === "the same broker" ? here : await startNode(shared);
			const taken = taker.router.claimSessionId(fresh.info.id, fresh.registrationReturnAddress!);
			await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
			assert.equal((await taken).status, "granted");
			assert.equal(here.router.localAliasTarget(fresh.info.id), back, "this broker has not learned it yet");

			const third = await startNode(shared);
			const sender = session("sender");
			await registeredOn(third, sender);
			let notFound = 0;
			const send = remoteSend(sender, fresh.info.id, false);
			third.router.routeSend({ ...send.request, notFound: () => void notFound++ });
			await vi.advanceTimersByTimeAsync(0);
			await flush();

			assert.equal(notFound, 1, "an alias the store no longer gives this session does not route to it");
			assert.deepEqual(
				(back.socket as FakeSocket).frames.filter((frame) => frame.type === "message"),
				[],
			);
		});

	test("an answer of an earlier attempt that arrives after the session came back under the awaited id leaves that id its own (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped();
		const id = live.info.id;
		const knownSessions = here.state.knownSessions;
		const bind = knownSessions.bind.bind(knownSessions);
		const late = Promise.withResolvers<void>();
		let delayed = 1;
		vi.spyOn(knownSessions, "bind").mockImplementation(async (...args) => {
			const binding = await bind(...args);
			// The first attempt that takes the awaited id is written, but its answer comes only much later.
			if (args[0] === id && binding.status === "bound" && delayed-- > 0) await late.promise;
			return binding;
		});
		await untilMovedBack(here, fresh);
		assert.deepEqual(here.fenced, [fresh], "a later attempt took the id back");
		const claim = await here.router.claimSessionId(
			id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs[0]!.handoff,
		);
		assert.ok(claim.status === "granted");
		const back: BrokerConnectedSession = { ...fresh, socket: fakeSocket(), info: { ...fresh.info, id } };
		const again = registeredOn(here, back, claim.grant);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await again;

		late.resolve();
		await flush();
		const elsewhere = await startNode(shared);
		const twin = twinOf(back, "twin");
		const taken = elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await taken).status, "held", "the session that came back still owns the id");
	});

	test("an id taken back for an awaiting session is not taken by another registration of the same identity without its hand-over (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		assert.deepEqual(here.fenced, [fresh]);
		const { handoff } = here.handoffs[0]!;

		// Another restore of the same session, in the same group, asks for the id before the moved session comes back.
		const twin = twinOf(live, "twin");
		for (const presented of [undefined, randomUUID()]) {
			const other = here.router.claimSessionId(
				live.info.id,
				twin.registrationReturnAddress!,
				deliveryTargetIdentity(twin),
				presented,
			);
			await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
			assert.notEqual((await other).status, "granted");
		}
		const claim = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		assert.ok(claim.status === "granted", "the moved session still takes it with its hand-over");
		assert.equal(claim.grant.alias, fresh.info.id);
	});

	test("a hand-over whose registration could not take the id is handed over once more, keeping the same alias (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const { handoff } = here.handoffs[0]!;
		const returnAddress = fresh.registrationReturnAddress!;
		const bind = vi
			.spyOn(here.state.knownSessions, "bind")
			.mockRejectedValueOnce(new Error("the shared database is busy"));
		const failed = await here.router.claimSessionId(
			live.info.id,
			returnAddress,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		assert.ok(failed.status === "held" && failed.recovery !== undefined, "it still awaits the id");
		bind.mockRestore();

		// It registers under a fresh id meanwhile, awaiting the id: it is handed the same hand-over again.
		const interim: BrokerConnectedSession = {
			...fresh,
			socket: fakeSocket(),
			info: { ...fresh.info, id: randomUUID() },
		};
		here.sessions.set(interim.info.id, interim);
		const registered = here.router.sessionRegistered(
			interim,
			undefined,
			undefined,
			undefined,
			live.info.id,
			failed.recovery,
		);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		await untilMovedBack(here, interim);
		assert.equal(here.handoffs.at(-1)?.handoff, handoff);

		const claim = await here.router.claimSessionId(
			live.info.id,
			returnAddress,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		assert.ok(claim.status === "granted");
		assert.equal(claim.grant.alias, fresh.info.id, "the alias is still the id it had first");
	});

	test("a hand-over presented in time whose claim goes unanswered and is not kept leaves the session awaiting its id, and the move back keeps the fresh id (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const { handoff } = here.handoffs[0]!;
		vi.spyOn(here.state.knownSessions, "bind").mockImplementationOnce(() => new Promise(() => {}));
		const claimed = here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claim = await claimed;
		assert.ok(claim.status === "unanswered" && claim.unanswered.recovery !== undefined, JSON.stringify(claim));

		const again = registeringAs(fresh, randomUUID());
		const freshId = again.info.id;
		let settled = false;
		const registered = here.router.sessionRegistered(again, undefined, {
			...claim.unanswered,
			settle: (keep) => {
				if (settled) return false;
				settled = true;
				const kept = keep && !here.sessions.has(claim.unanswered.sessionId);
				if (kept) again.info.id = claim.unanswered.sessionId;
				here.sessions.set(again.info.id, again);
				return kept;
			},
			unsettled: () => !settled,
		});
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		assert.equal(again.info.id, freshId, "its binding write did not keep the id");
		await untilMovedBack(here, again);
		const back = await here.router.claimSessionId(
			live.info.id,
			fresh.registrationReturnAddress!,
			deliveryTargetIdentity(fresh),
			here.handoffs.at(-1)!.handoff,
		);
		assert.ok(back.status === "granted", JSON.stringify(back));
		assert.equal(back.grant.alias, fresh.info.id, "the id its asks were sent to");
	});

	/**
	 * Every combination of when the session presents its hand-over (or a registration of it does without one), what the
	 * claim's binding write does, and when the shared database fails: a registration that presents the hand-over gets
	 * the id or awaits it, never a fresh id for good, and once the session holds the id again the fresh id is its alias;
	 * one that never presents it never gets that alias.
	 */
	describe("a hand-over, whatever its claim and the database do (#5607)", () => {
		const timings = ["immediate", "within the hold", "after the hold lapsed", "absent"] as const;
		const results = ["committed", "rejected", "timed out uncommitted", "timed out committed later"] as const;
		const storages = [
			"ok",
			"outage during",
			"alias write fails",
			"outage during, then the alias write fails",
			"outage after",
		] as const;
		for (const timing of timings)
			for (const result of results)
				for (const storage of storages)
					test(`${timing}; claim ${result}; storage ${storage}`, async () => {
						const { here, live, fresh } = await awaitingWhileStopped();
						await untilMovedBack(here, fresh);
						const id = live.info.id;
						const returnAddress = fresh.registrationReturnAddress!;
						const identity = deliveryTargetIdentity(fresh);
						let handoff: string | undefined = here.handoffs[0]!.handoff;
						if (timing === "within the hold") await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS / 2);
						if (timing === "after the hold lapsed")
							await vi.advanceTimersByTimeAsync(RESERVED_ID_HOLD_MS + BROKER_LEASE_RENEW_INTERVAL_MS);
						if (timing === "absent") handoff = undefined;
						const knownSessions = here.state.knownSessions;
						const realBind = knownSessions.bind.bind(knownSessions);
						const bind = vi.spyOn(knownSessions, "bind");
						// The first write that takes the fresh id back as an alias fails.
						let aliasWriteFails =
							storage === "alias write fails" || storage === "outage during, then the alias write fails";
						const bindAlias = (...args: Parameters<typeof realBind>) => {
							if (aliasWriteFails && args[0] === fresh.info.id) {
								aliasWriteFails = false;
								return Promise.reject(new Error("the database failed"));
							}
							return realBind(...args);
						};
						bind.mockImplementation(bindAlias);
						if (result === "rejected") bind.mockRejectedValueOnce(new Error("the database failed"));
						if (result === "timed out uncommitted") bind.mockImplementationOnce(() => new Promise(() => {}));
						if (result === "timed out committed later")
							bind.mockImplementationOnce(async (...args) => {
								await new Promise((resolve) => setTimeout(resolve, SESSION_ID_CLAIM_BOUND_MS + 500));
								return realBind(...args);
							});
						// The registration's own binding write fails once too.
						const failRegistration = () => {
							if (storage !== "outage during" && storage !== "outage during, then the alias write fails") return;
							bind.mockRejectedValueOnce(new Error("the database failed"));
							vi.spyOn(knownSessions, "reclaim").mockRejectedValueOnce(new Error("the database failed"));
						};

						/** Registers the session as the broker does for `claim`; returns the registration. */
						const register = async (claim: SessionIdClaim): Promise<BrokerConnectedSession> => {
							if (claim.status === "granted") {
								const session = registeringAs(fresh, claim.grant.sessionId);
								failRegistration();
								here.sessions.set(session.info.id, session);
								const registered = here.router.sessionRegistered(session, undefined, undefined, claim.grant);
								await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
								await registered.catch(() => {});
								return session;
							}
							const session = registeringAs(fresh, randomUUID());
							failRegistration();
							if (claim.status === "unanswered") {
								let settled = false;
								const registered = here.router.sessionRegistered(session, undefined, {
									...claim.unanswered,
									settle: (keep) => {
										if (settled) return false;
										settled = true;
										const kept = keep && !here.sessions.has(claim.unanswered.sessionId);
										if (kept) session.info.id = claim.unanswered.sessionId;
										here.sessions.set(session.info.id, session);
										return kept;
									},
									unsettled: () => !settled,
								});
								await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
								await registered.catch(() => {});
								return session;
							}
							here.sessions.set(session.info.id, session);
							const registered = here.router.sessionRegistered(
								session,
								undefined,
								undefined,
								undefined,
								claim.status === "held" ? id : undefined,
								claim.status === "held" ? claim.recovery : undefined,
							);
							await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
							await registered.catch(() => {});
							return session;
						};

						const claimed = here.router.claimSessionId(id, returnAddress, identity, handoff);
						await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
						const first = await claimed;
						let session = await register(first);
						if (storage === "outage after") {
							const owners = vi
								.spyOn(knownSessions.owners!, "renew")
								.mockRejectedValue(new Error("the database failed"));
							bind.mockRejectedValue(new Error("the database failed"));
							await vi.advanceTimersByTimeAsync(2 * BROKER_LEASE_RENEW_INTERVAL_MS);
							owners.mockRestore();
							bind.mockImplementation(bindAlias);
						}
						// Without the hand-over, a registration that does not get the id awaits it only when another holds it.
						if (timing === "absent" && first.status !== "held" && first.status !== "granted") {
							await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
							assert.notEqual(
								here.router.localAliasTarget(fresh.info.id),
								session,
								"never the alias it did not present",
							);
							return;
						}
						// It moves back as often as it is handed over, presenting each hand-over at once.
						for (let move = 0; session.info.id !== id && move < 3; move++) {
							await untilMovedBack(here, session);
							const next = here.router.claimSessionId(
								id,
								returnAddress,
								identity,
								here.handoffs.at(-1)!.handoff,
							);
							await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
							session = await register(await next);
						}
						assert.equal(session.info.id, id, "it holds its id again");
						// A write that failed is tried again at the next renewals: its id's, then its alias's.
						for (let renewal = 0; renewal < 3 && here.router.aliasTarget(fresh.info.id) !== session; renewal++)
							await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
						if (timing === "absent")
							assert.notEqual(
								here.router.localAliasTarget(fresh.info.id),
								session,
								"never the alias it did not present",
							);
						else assert.equal(here.router.aliasTarget(fresh.info.id), session, "the fresh id is its alias");
					});
	});

	test("a registration awaiting the id without having presented its hand-over is never handed that hand-over (#5607)", async () => {
		const { here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		const { handoff } = here.handoffs[0]!;
		const returnAddress = fresh.registrationReturnAddress!;
		const bind = vi
			.spyOn(here.state.knownSessions, "bind")
			.mockRejectedValueOnce(new Error("the shared database is busy"));
		const failed = await here.router.claimSessionId(
			live.info.id,
			returnAddress,
			deliveryTargetIdentity(fresh),
			handoff,
		);
		assert.equal(failed.status, "held");
		bind.mockRestore();

		// Another registration of the same session awaits the id: it is moved back with an id of its own at most.
		const stranger = registeringAs(fresh, randomUUID());
		here.sessions.set(stranger.info.id, stranger);
		const registered = here.router.sessionRegistered(stranger, undefined, undefined, undefined, live.info.id);
		await vi.advanceTimersByTimeAsync(PRESENCE_REGISTRATION_BOUND_MS);
		await registered;
		await untilMovedBack(here, stranger);
		const last = here.handoffs.at(-1)!.handoff;
		assert.notEqual(last, handoff, "not the hand-over it never presented");
		const claim = await here.router.claimSessionId(live.info.id, returnAddress, deliveryTargetIdentity(fresh), last);
		assert.ok(claim.status === "granted", JSON.stringify(claim));
		assert.equal(claim.grant.alias, stranger.info.id, "its own id, not the one the session had");
	});

	test("an id taken back for an awaiting session is not taken by a registration of another identity, and is given back unused after a while (#5607)", async () => {
		const { shared, here, live, fresh } = await awaitingWhileStopped();
		await untilMovedBack(here, fresh);
		assert.deepEqual(here.fenced, [fresh]);

		// Another registration of the same session, in another group, does not take what was held for this one.
		const otherGroup = { ...twinOf(live, "other"), registrationGroup: "another group" };
		const other = here.router.claimSessionId(
			live.info.id,
			otherGroup.registrationReturnAddress!,
			deliveryTargetIdentity(otherGroup),
		);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await other).status, "held");

		// Nobody registers again to take it: it is given back.
		await vi.advanceTimersByTimeAsync(3 * BROKER_LEASE_RENEW_INTERVAL_MS);
		const elsewhere = await startNode(shared);
		const twin = twinOf(live, "twin");
		const taken = elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await taken).status, "granted");
	});

	test("a session registered while routing was opening is disconnected once routing is on, when another broker's live registration owns its id (#5607)", async () => {
		const shared = await cluster();
		const elsewhere = await startNode(shared);
		const live = session("live");
		await registeredOn(elsewhere, live);
		const early = twinOf(live, "early");

		const opening = await startNode(shared, { registeredBefore: [early] });

		await vi.waitFor(() => assert.deepEqual(opening.fenced, [early]), { timeout: 5_000, interval: 10 });
		assert.equal(opening.sessions.has(live.info.id), false);
		assert.deepEqual(elsewhere.fenced, [], "the registration that owns the id keeps it");
		const again = await opening.router.claimSessionId(live.info.id, live.registrationReturnAddress!);
		assert.equal(again.status, "held", "while it is live, the id stays the other registration's");
	});

	test("a session registered while routing was opening keeps its id once routing is on when no other registration owns it (#5607)", async () => {
		const shared = await cluster();
		const early = session("early");

		const opening = await startNode(shared, { registeredBefore: [early] });
		await flush();

		assert.deepEqual(opening.fenced, []);
		const elsewhere = await startNode(shared);
		const twin = twinOf(early);
		const claimed = elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		assert.equal((await claimed).status, "held", "the adopted session owns its id now");
	});

	test("a session whose first binding write failed as routing turned on takes its id at the next renewal, or is disconnected (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const elsewhere = await startNode(shared);
		const live = session("live");
		await registeredOn(elsewhere, live);
		const early = twinOf(live, "early");
		// The broker that opens next fails its first binding write, then the store answers again.
		const opening = await startNode(
			{
				...shared,
				async connectState() {
					const state = await shared.connectState();
					const bind = state.knownSessions.bind.bind(state.knownSessions);
					let failures = 1;
					state.knownSessions.bind = async (...args) => {
						if (failures-- > 0) throw new Error("the shared database is busy");
						return bind(...args);
					};
					return state;
				},
			},
			{ registeredBefore: [early] },
		);
		assert.deepEqual(opening.fenced, [], "a failed write proves nothing");
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		assert.deepEqual(opening.fenced, [early]);
		assert.deepEqual(elsewhere.fenced, []);
	});

	test("a session whose first binding write as routing turned on never answers takes its id with a later one, and its registration completes (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const early = session("early");
		const opening = await startNode(
			{
				...shared,
				async connectState() {
					const state = await shared.connectState();
					const bind = state.knownSessions.bind.bind(state.knownSessions);
					let lost = 1;
					state.knownSessions.bind = async (...args) =>
						lost-- > 0 ? new Promise<never>(() => {}) : bind(...args);
					return state;
				},
			},
			{ registeredBefore: [early] },
		);
		await vi.advanceTimersByTimeAsync(2 * BROKER_LEASE_RENEW_INTERVAL_MS);

		assert.deepEqual(opening.fenced, []);
		const presence = await opening.state.leases.read({
			kind: "presence",
			targetIdentity: deliveryTargetIdentity(early),
		});
		assert.equal(presence.status, "found", "its registration went on to present it across nodes");
		const elsewhere = await startNode(shared);
		const twin = twinOf(early);
		const claimed = elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.notEqual((await claimed).status, "granted", "the id is the adopted session's");
	});

	test("a session that leaves while its adoption write is on its way gives back the id that write took (#5607)", async () => {
		const shared = await cluster();
		const early = session("early");
		const written = Promise.withResolvers<void>();
		const opening = await startNode(
			{
				...shared,
				async connectState() {
					const state = await shared.connectState();
					const bind = state.knownSessions.bind.bind(state.knownSessions);
					let held = 1;
					state.knownSessions.bind = async (...args) => {
						if (held-- > 0) await written.promise;
						return bind(...args);
					};
					return state;
				},
			},
			{ registeredBefore: [early] },
		);
		opening.sessions.delete(early.info.id);
		opening.router.sessionLeft(early, undefined, false);
		written.resolve();
		await flush();

		const elsewhere = await startNode(shared);
		const twin = twinOf(early);
		const claim = await elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		assert.equal(claim.status, "granted", "nothing live owns the id");
	});

	test("a session whose first binding write failed takes its id at the next renewal, and is disconnected if another registration took it meanwhile (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const failing = await startNode({
			...shared,
			async connectState() {
				const state = await shared.connectState();
				const bind = state.knownSessions.bind.bind(state.knownSessions);
				let failures = 1;
				state.knownSessions.bind = async (...args) => {
					if (failures-- > 0) throw new Error("the shared database is busy");
					return bind(...args);
				};
				return state;
			},
		});
		const fresh = session("fresh");
		await registeredOn(failing, fresh);
		// Its id was answered to it, but nothing shared names it the owner: another registration of it takes the id.
		const elsewhere = await startNode(shared);
		const twin = twinOf(fresh);
		const claimed = await elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		assert.equal(claimed.status, "granted");

		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);

		assert.deepEqual(failing.fenced, [fresh]);
	});

	test("a session whose broker on this host stopped running keeps its id there: a pid that names a process never counts as exited (#5607)", async () => {
		const shared = await cluster();
		// The broker's pid names a process: the broker itself, paused, or a later process the host gave the pid to.
		const named = await startNode(shared, {
			process: {
				hostIdentity: "this-host",
				instanceKey: "first-socket",
				pid: 2_000_000_002,
				isProcessAlive: () => true,
			},
		});
		const live = session("live");
		await registeredOn(named, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive: () => true },
		});
		const twin = twinOf(live);

		const claim = await here.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);

		assert.notEqual(claim.status, "granted");
	});

	test("a claim whose look at an exited owner's broker answers after the claim's bound binds nothing more (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
		const shared = await cluster();
		const EXITED = 2_000_000_003;
		const isProcessAlive = (pid: number) => pid !== EXITED;
		const exited = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "first-socket", pid: EXITED, isProcessAlive },
		});
		const live = session("live");
		await registeredOn(exited, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive },
		});
		const read = here.state.leases.read.bind(here.state.leases);
		const answered = Promise.withResolvers<void>();
		vi.spyOn(here.state.leases, "read").mockImplementationOnce(async (key) => {
			await answered.promise;
			return read(key);
		});
		const binds = vi.spyOn(here.state.knownSessions, "bind");
		const twin = twinOf(live);

		const claim = here.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		assert.equal((await claim).status, "unanswered");
		const sent = binds.mock.calls.length;
		answered.resolve();
		await flush();

		assert.equal(binds.mock.calls.length, sent, "nothing is bound once the claim has given up");
	});

	test("a session whose broker on this host exited gets its id back on another broker of this host at once (#5607)", async () => {
		const shared = await cluster();
		const EXITED = 2_000_000_001;
		const isProcessAlive = (pid: number) => pid !== EXITED;
		const exited = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "first-socket", pid: EXITED, isProcessAlive },
		});
		const live = session("live");
		await registeredOn(exited, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive },
		});
		const elsewhere = await startNode(shared, {
			process: { hostIdentity: "another-host", instanceKey: "first-socket", isProcessAlive },
		});
		const twin = twinOf(live);

		const fromElsewhere = await elsewhere.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		assert.notEqual(fromElsewhere.status, "granted", "a broker on another host cannot tell its process has exited");
		const fromHere = await here.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
		assert.equal(fromHere.status, "granted");
	});

	const FAKE_TIMERS = ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] as const;
	/** Which clocks fake timers move with them: `performance`, `Date`, both, or neither. */
	const FAKE_CLOCKS = {
		performance: ["performance"],
		date: ["Date"],
		both: ["performance", "Date"],
		neither: [],
	} as const;
	type FakeClocks = keyof typeof FAKE_CLOCKS;

	/**
	 * `live` registered on a broker of this host that then exited (its pid names no process), and another broker of this
	 * host whose shared database answers each of the claim's calls after `latencies(call)` ms, in the order they are made.
	 */
	async function claimAfterExitWithSlowDatabase(
		latencies: (call: "bind" | "read" | "retireBroker", nth: number) => number,
		/** A broker on another host, running, registers the session and takes its id once the exited broker's are given up. */
		contended = false,
		/** The clocks the fake timers move besides themselves: a test may fake either, both or neither. */
		clocks: FakeClocks = "performance",
		/**
		 * With neither clock faked: both read as when the claim started, but the wall clock reads one millisecond on from
		 * when the exited broker's membership is read, as a real clock can tick between two steps and not the next.
		 */
		wallTicksOnRead = false,
	) {
		vi.useFakeTimers({ toFake: [...FAKE_TIMERS, ...FAKE_CLOCKS[clocks]] });
		const shared = await cluster();
		const EXITED = 2_000_000_004;
		const isProcessAlive = (pid: number) => pid !== EXITED;
		const exited = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "first-socket", pid: EXITED, isProcessAlive },
		});
		const live = session("live");
		await registeredOn(exited, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive },
		});
		const calls = { bind: 0, read: 0, retireBroker: 0 };
		let wallTick = 0;
		const slowly =
			<A extends unknown[], R>(call: keyof typeof calls, answer: (...args: A) => Promise<R>) =>
			(...args: A): Promise<R> =>
				new Promise<R>((resolve, reject) => {
					setTimeout(
						() => {
							if (call === "read" && wallTicksOnRead) wallTick = 1;
							answer(...args).then(resolve, reject);
						},
						latencies(call, calls[call]++),
					);
				});
		const knownSessions = here.state.knownSessions;
		const owners = knownSessions.owners!;
		const twin = twinOf(live);
		const contender = contended
			? await startNode(shared, {
					process: { hostIdentity: "another-host", instanceKey: "first-socket", isProcessAlive: () => true },
				})
			: undefined;
		const realRetire = owners.retireBroker.bind(owners);
		const [bind, read, retireBroker] = [
			slowly("bind", knownSessions.bind.bind(knownSessions)),
			slowly("read", here.state.leases.read.bind(here.state.leases)),
			slowly("retireBroker", async (brokerId: string) => {
				await realRetire(brokerId);
				const taken = await contender?.router.claimSessionId(twin.info.id, twin.registrationReturnAddress!);
				assert.ok(taken === undefined || taken.status === "granted", JSON.stringify(taken));
			}),
		];
		vi.spyOn(knownSessions, "bind").mockImplementation(bind);
		vi.spyOn(here.state.leases, "read").mockImplementation(read);
		vi.spyOn(owners, "retireBroker").mockImplementation(retireBroker);
		let answered: SessionIdClaim | undefined;
		const progress = { extendedMs: 0 };
		if (wallTicksOnRead) {
			const wall = Date.now();
			const monotonic = performance.now();
			vi.spyOn(Date, "now").mockImplementation(() => wall + wallTick);
			vi.spyOn(performance, "now").mockReturnValue(monotonic);
		}
		void here.router
			.claimSessionId(twin.info.id, twin.registrationReturnAddress!, undefined, undefined, progress)
			.then((claim) => {
				answered = claim;
			});
		return { calls, progress, answer: () => answered };
	}

	test.each(["performance", "date", "both"] as const)(
		"a session whose broker on this host exited gets its id back on another broker of this host while each answer of the shared database takes 700 ms, timed by %s (#5607)",
		async (clocks) => {
			// Binding the id (held by the exited broker), reading that broker's membership, giving its ids up and binding again
			// take four round trips, more than the claim's bound in all.
			const { answer, progress } = await claimAfterExitWithSlowDatabase(
				() => SLOW_DATABASE_ANSWER_MS,
				false,
				clocks,
			);

			await vi.advanceTimersByTimeAsync(4 * SLOW_DATABASE_ANSWER_MS + 100);

			assert.equal(answer()?.status, "granted", JSON.stringify(answer()));
			// The registration's presence wait gives back what the claim took past its bound: four round trips less the bound.
			assert.equal(progress.extendedMs, 4 * SLOW_DATABASE_ANSWER_MS - SESSION_ID_CLAIM_BOUND_MS);
		},
	);

	test.each(["performance", "date", "both", "neither"] as const)(
		"a claim that keeps giving an exited broker's ids up answers within its cap in all, and binds nothing more, timed by %s (#5607)",
		async (clocks) => {
			// Each step answers just inside the bound the step before it earned, so only the cap ends the claim.
			const step = SESSION_ID_CLAIM_BOUND_MS - 100;
			const { calls, answer, progress } = await claimAfterExitWithSlowDatabase(
				(call, nth) => (call === "bind" && nth === 0 ? 0 : step),
				false,
				clocks,
			);

			await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_PROGRESS_CAP_MS);

			assert.equal(answer()?.status, "unanswered", JSON.stringify(answer()));
			assert.equal(
				progress.extendedMs,
				SESSION_ID_CLAIM_PROGRESS_CAP_MS - SESSION_ID_CLAIM_BOUND_MS,
				"the presence wait gives back what the claim took past its bound",
			);
			await vi.advanceTimersByTimeAsync(4 * step);
			assert.equal(calls.bind, 2, "the second bind went out before the cap, and nothing after it");
		},
	);

	test("a claim timed by neither clock keeps to its cap when the wall clock ticks once between two of its steps and not after (#5607)", async () => {
		const step = SESSION_ID_CLAIM_BOUND_MS - 100;
		const { calls, answer, progress } = await claimAfterExitWithSlowDatabase(
			(call, nth) => (call === "bind" && nth === 0 ? 0 : step),
			false,
			"neither",
			true,
		);

		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_PROGRESS_CAP_MS - 1);
		assert.equal(answer(), undefined, "giving the exited broker's ids up earned the claim a bound of its own");
		await vi.advanceTimersByTimeAsync(1);

		assert.equal(answer()?.status, "unanswered", JSON.stringify(answer()));
		assert.equal(progress.extendedMs, SESSION_ID_CLAIM_PROGRESS_CAP_MS - SESSION_ID_CLAIM_BOUND_MS);
		await vi.advanceTimersByTimeAsync(4 * step);
		assert.equal(calls.bind, 2, "the second bind went out before the cap, and nothing after it");
	});

	test.each(["performance", "date", "both"] as const)(
		"a claim whose id a live broker took once the exited broker's ids were given up is answered held at once, not tried again past its bound, timed by %s (#5607)",
		async (clocks) => {
			const { calls, answer } = await claimAfterExitWithSlowDatabase(() => SLOW_DATABASE_ANSWER_MS, true, clocks);

			await vi.advanceTimersByTimeAsync(4 * SLOW_DATABASE_ANSWER_MS + 100);

			assert.equal(answer()?.status, "held", JSON.stringify(answer()));
			await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_PROGRESS_CAP_MS);
			assert.equal(calls.bind, 2, "no bind after the one the exited broker's ids were given up for");
		},
	);

	test("a claim whose id a live broker took early once the exited broker's ids were given up is waited for within its own bound, not the one it had earned (#5607)", async () => {
		// The exited broker's ids are given up 2.2 s in; the live broker took the id meanwhile, and the bind after the first
		// retry never answers.
		const { calls, answer, progress } = await claimAfterExitWithSlowDatabase(
			(call, nth) => (call === "bind" ? [100, 100, 60_000][nth]! : call === "read" ? 1_000 : 1_000),
			true,
		);

		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);

		assert.equal(answer()?.status, "unanswered", JSON.stringify(answer()));
		assert.equal(calls.bind, 3);
		assert.equal(progress.extendedMs, 0, "nothing past the bound");
	});

	test("a broker that stalls past the claim's bound while it reads an exited owner's membership moves the claim on no more (#5607)", async () => {
		const shared = await cluster();
		const EXITED = 2_000_000_005;
		const isProcessAlive = (pid: number) => pid !== EXITED;
		const exited = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "first-socket", pid: EXITED, isProcessAlive },
		});
		const live = session("live");
		await registeredOn(exited, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive },
		});
		const leases = here.state.leases;
		const realRead = leases.read.bind(leases);
		vi.spyOn(leases, "read").mockImplementation(async (...args: Parameters<typeof realRead>) => {
			stallEventLoop(SESSION_ID_CLAIM_BOUND_MS + STALL_PAST_BOUND_MS);
			return realRead(...args);
		});
		const bind = vi.spyOn(here.state.knownSessions, "bind");
		const twin = twinOf(live);
		const progress = { extendedMs: 0 };

		const claim = await here.router.claimSessionId(
			twin.info.id,
			twin.registrationReturnAddress!,
			undefined,
			undefined,
			progress,
		);

		assert.notEqual(claim.status, "granted", JSON.stringify(claim));
		assert.equal(bind.mock.calls.length, 1, "no bind after the stall");
		assert.equal(progress.extendedMs, 0, "a stalled broker takes nothing off the presence wait");
	});

	test("a claim answered within its bound after giving an exited broker's ids up takes nothing off the presence wait (#5607)", async () => {
		// Four round trips of 600 ms fit in the bound.
		const { answer, progress } = await claimAfterExitWithSlowDatabase(() => 600);

		await vi.advanceTimersByTimeAsync(4 * 600 + 100);

		assert.equal(answer()?.status, "granted", JSON.stringify(answer()));
		assert.equal(progress.extendedMs, 0);
	});

	test("a live owner's id is still answered within the claim's bound while each answer of the shared database takes 700 ms (#5607)", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"] });
		const shared = await cluster();
		// The broker that owns the id runs, on another host: no step of the claim can give its ids up.
		const owner = await startNode(shared, {
			process: { hostIdentity: "another-host", instanceKey: "first-socket", isProcessAlive: () => true },
		});
		const live = session("live");
		await registeredOn(owner, live);
		const here = await startNode(shared, {
			process: { hostIdentity: "this-host", instanceKey: "second-socket", isProcessAlive: () => true },
		});
		const knownSessions = here.state.knownSessions;
		const realBind = knownSessions.bind.bind(knownSessions);
		vi.spyOn(knownSessions, "bind").mockImplementation(
			(...args: Parameters<typeof realBind>) =>
				new Promise((resolve, reject) => {
					setTimeout(() => realBind(...args).then(resolve, reject), SLOW_DATABASE_ANSWER_MS);
				}),
		);
		const twin = twinOf(live);
		let answered: SessionIdClaim | undefined;
		const progress = { extendedMs: 0 };
		void here.router
			.claimSessionId(twin.info.id, twin.registrationReturnAddress!, undefined, undefined, progress)
			.then((claim) => {
				answered = claim;
			});

		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);

		assert.ok(answered !== undefined && answered.status !== "granted", JSON.stringify(answered));
		assert.equal(progress.extendedMs, 0, "the registration keeps its whole presence wait");
	});

	test("the presence wait gives back only what an id claim gave itself past its bound, so both stay within the client's wait", () => {
		assert.equal(presenceBoundAfterClaim(0), 5_000);
		assert.equal(presenceBoundAfterClaim(1_100), 3_900);
		assert.equal(presenceBoundAfterClaim(2_500), 2_500);
		assert.equal(presenceBoundAfterClaim(6_500), 2_500);
	});

	test("a broker paused past the stale age disconnects its session once the store answers it again, and the registration that took the id keeps it (#5607)", async () => {
		const { paused, other, live, held, renew, resume } = await tookOverWhilePaused();
		assert.deepEqual(paused.fenced, [], "nothing is known while the store does not answer");

		resume();
		held.mockImplementation(renew);
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);

		assert.deepEqual(paused.fenced, [live]);
		assert.deepEqual(other.fenced, []);
	});

	test("a send to a session whose id may have passed to another registration is answered locally while its check is unanswered, and the session is disconnected once the check answers (#5607)", async () => {
		const { paused, live, held, renew, resume } = await tookOverWhilePaused();
		resume();
		const sender = session("sender");
		await registeredOn(paused, sender);
		const answered = Promise.withResolvers<void>();
		held.mockImplementation(async (ownerships) => {
			await answered.promise;
			return renew(ownerships);
		});

		const first = localSend(sender, live);
		paused.router.routeSend(first.request);
		await vi.advanceTimersByTimeAsync(LOCAL_RETRY_LOOKUP_BOUND_MS);
		assert.equal(first.local.answers, 1, "local delivery does not wait for the shared database past its bound");
		assert.deepEqual(paused.fenced, []);

		answered.resolve();
		await vi.advanceTimersByTimeAsync(0);
		await flush();
		assert.deepEqual(paused.fenced, [live], "the check still answers, and the session is disconnected then");
	});

	test("a send to a session whose id passed to another registration is not delivered to it once the store says so (#5607)", async () => {
		const { paused, live, held, renew, resume } = await tookOverWhilePaused();
		resume();
		const sender = session("sender");
		await registeredOn(paused, sender);
		held.mockImplementation(renew);
		let fencedAtAnswer: readonly BrokerConnectedSession[] | undefined;
		const send = localSend(sender, live);
		paused.router.routeSend({
			...send.request,
			notFound: () => {
				fencedAtAnswer = [...paused.fenced];
			},
		});
		await vi.advanceTimersByTimeAsync(0);
		await flush();

		assert.deepEqual(fencedAtAnswer, [live], "the send is looked for again only once the session is gone here");
	});

	test("a broker that renews on time routes without checking its sessions' ids (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const node = await startNode(await cluster());
		const [sender, recipient] = [session("sender"), session("recipient")];
		await registeredOn(node, sender);
		await registeredOn(node, recipient);
		const renew = vi.spyOn(node.state.knownSessions.owners!, "renew");
		for (let round = 0; round < 3; round++) {
			await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
			const calls = renew.mock.calls.length;
			const send = localSend(sender, recipient);
			node.router.routeSend(send.request);
			await vi.advanceTimersByTimeAsync(0);
			await flush();
			assert.equal(send.local.answers, 1);
			assert.equal(renew.mock.calls.length, calls, "no statement beyond the renewal itself");
		}
		assert.ok(SESSION_ID_OWNER_SAFE_MS > BROKER_LEASE_RENEW_INTERVAL_MS);
		assert.deepEqual(node.fenced, []);
	});

	test("a send from a session whose id cannot be checked fails as the shared database being unavailable when it goes to another node (#5607)", async () => {
		const { paused, live, held, resume } = await tookOverWhilePaused();
		resume();
		held.mockReturnValue(new Promise(() => {}));
		const send = remoteSend(live, "someone-elsewhere", false);
		paused.router.routeSend(send.request);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		await flush();

		const failure = (live.socket as FakeSocket).frames.find(
			(frame) => frame.type === "delivery_failed" && frame.messageId === send.id,
		);
		assert.ok(failure !== undefined && failure.type === "delivery_failed");
		assert.match(failure.reason, /could not reach the shared storage/);
	});

	test("renew issues membership and all live presence lease renewals concurrently so SQLite group-commits them without clobbering newer leases", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const node = await startNode(await cluster());
		const sessions = [session("s1"), session("s2"), session("s3"), session("s4"), session("s5")];
		for (const s of sessions) await registeredOn(node, s);

		const realRenew = node.state.leases.renew.bind(node.state.leases);
		let inFlight = 0;
		let maxInFlight = 0;
		const gates: Array<ReturnType<typeof Promise.withResolvers<void>>> = [];
		vi.spyOn(node.state.leases, "renew").mockImplementation(async (lease, subject) => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			const gate = Promise.withResolvers<void>();
			gates.push(gate);
			await gate.promise;
			inFlight--;
			return realRenew(lease, subject);
		});

		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		await flush();
		assert.equal(
			maxInFlight,
			1 + sessions.length,
			"membership and all 5 presence lease renewals are issued together so a single group commit serves them",
		);
		for (const gate of gates) gate.resolve();
		await flush();
	});

	test("renew returning stale for an earlier lease never clears a newer lease acquired while the renewal was in flight", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const node = await startNode(shared);
		const s = session("s-reacquire");
		await registeredOn(node, s);

		const firstRenew = Promise.withResolvers<void>();
		const realRenew = node.state.leases.renew.bind(node.state.leases);
		let intercepted = false;
		const renewSpy = vi.spyOn(node.state.leases, "renew").mockImplementation(async (lease, subject) => {
			if (!intercepted && lease.key.kind === "presence") {
				intercepted = true;
				await firstRenew.promise;
				return { status: "stale", currentFencingToken: lease.fencingToken + 1 };
			}
			return realRenew(lease, subject);
		});

		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		await flush();
		assert.equal(intercepted, true);

		// Simulate the lease being replaced while the stale renewal is in flight: releasing and re-registering gives a
		// fresh lease, or renewing after re-acquisition succeeds only if the entry kept its newer lease.
		node.sessions.delete(s.info.id);
		node.router.sessionLeft(s);
		await flush();
		const s2: BrokerConnectedSession = {
			...session("s-reacquire"),
			info: { ...s.info },
			registrationReturnAddress: s.registrationReturnAddress,
		};
		await registeredOn(node, s2);

		firstRenew.resolve();
		await flush();
		renewSpy.mockRestore();

		const nextRenew = vi.spyOn(node.state.leases, "renew");
		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		await flush();
		assert.ok(
			nextRenew.mock.calls.some(([lease]) => lease.key.kind === "presence"),
			"the newer presence lease stays intact and is renewed on the next interval",
		);
	});

	test("renew batches membership and all live presence leases into one renewMany call when the store supports it", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const node = await startNode(await cluster());
		const sessions = [session("b1"), session("b2"), session("b3"), session("b4")];
		for (const s of sessions) await registeredOn(node, s);

		const batches: number[] = [];
		const realRenew = node.state.leases.renew.bind(node.state.leases);
		node.state.leases.renewMany = async (requests) => {
			batches.push(requests.length);
			return Promise.all(requests.map((req) => realRenew(req.lease, req.subject)));
		};

		await vi.advanceTimersByTimeAsync(BROKER_LEASE_RENEW_INTERVAL_MS);
		await flush();
		assert.deepEqual(
			batches,
			[1 + sessions.length],
			"one batched renewMany call covers membership + all 4 presences",
		);
	});

	test("BROKER_CONNECT_TIMEOUT_MS is derived from claim, presence, and headroom bounds (#5607)", () => {
		assert.equal(
			BROKER_CONNECT_TIMEOUT_MS,
			SESSION_ID_CLAIM_BOUND_MS + PRESENCE_REGISTRATION_BOUND_MS + REGISTRATION_CONNECT_HEADROOM_MS,
		);
		assert.ok(SESSION_ID_CLAIM_BOUND_MS + PRESENCE_REGISTRATION_BOUND_MS < BROKER_CONNECT_TIMEOUT_MS);
		assert.ok(
			SESSION_ID_CLAIM_PROGRESS_CAP_MS + presenceBoundAfterClaim(SESSION_ID_CLAIM_BOUND_MS) <
				BROKER_CONNECT_TIMEOUT_MS,
		);
	});

	test("a stalled id-claim never blocks an unrelated session's claim or registration (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const node = await startNode(shared);
		const stalled = session("stalled-a");
		const unrelated = session("unrelated-b");
		const stallGate = Promise.withResolvers<void>();
		const realBind = node.state.knownSessions.bind.bind(node.state.knownSessions);
		vi.spyOn(node.state.knownSessions, "bind").mockImplementation(async (id, ra, retention, claim, owner) => {
			if (ra === stalled.registrationReturnAddress) {
				await stallGate.promise;
			}
			return realBind(id, ra, retention, claim, owner);
		});
		try {
			// Start A's id-claim, which parks indefinitely inside the store until the claim bound expires.
			let stalledDone = false;
			const stalledClaim = node.router
				.claimSessionId(stalled.info.id, stalled.registrationReturnAddress!)
				.then((ans) => {
					stalledDone = true;
					return ans;
				});

			// While A's claim is stalled, unrelated session B claims and registers immediately without waiting for A.
			const bClaim = await node.router.claimSessionId(unrelated.info.id, unrelated.registrationReturnAddress!);
			assert.equal(bClaim.status, "granted");
			assert.equal(stalledDone, false, "A's claim is still stalled while B already succeeded");
			node.sessions.set(unrelated.info.id, unrelated);
			await node.router.sessionRegistered(unrelated, undefined, undefined, bClaim.grant);
			assert.equal(stalledDone, false, "B finished full registration while A's claim remained stalled");

			// Advancing to SESSION_ID_CLAIM_BOUND_MS resolves A's stalled claim cleanly as unanswered.
			await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
			const aResult = await stalledClaim;
			assert.equal(aResult.status, "unanswered");
		} finally {
			stallGate.resolve();
		}
	});

	test("registrationBoundAfterClaim derives wait from the client's real remaining deadline while preserving healthy and exited-broker bounds (#5607)", () => {
		// Healthy claim (elapsed <= 2.5 s, remaining >= 7.5 s): identical to main (5000 ms).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 10 }), 5_000);
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 2_500 }), 5_000);
		// Exited-host-broker takeover (#6369): identical to main.
		assert.equal(registrationBoundAfterClaim({ extendedMs: 1_100, elapsedMs: 3_600 }), 3_900);
		// 5.5 s stall (4.5 s left on 10 s timeout): 4,000 ms bound (> 2.5 s slow known write).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 5_500 }), 4_000);
		// 8 s stall (2 s left on 10 s timeout): 1,500 ms bound (fast DB publishes presence, parked DB finishes at 9.5 s).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 8_000 }), 1_500);
		assert.ok(8_000 + registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 8_000 }) < BROKER_CONNECT_TIMEOUT_MS);
		// 9.6 s stall on 10 s timeout (400 ms left): positive 200 ms bound (never 0 while time remains!).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 9_600 }), 200);
		assert.ok(9_600 + registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 9_600 }) < BROKER_CONNECT_TIMEOUT_MS);
		// Custom 15 s connectTimeoutMs after 9.6 s stall (5,400 ms left): honours custom deadline (4,900 ms).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 9_600 }, 5_400), 4_900);
		// Late accept (2.6 s before read + 2.6 s stall = 4,800 ms remaining on 10 s timeout): 4,300 ms (< 4,800 ms).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 2_600 }, 4_800), 4_300);
		// Short custom 2 s timeout (1,900 ms remaining): honours custom deadline (1,400 ms).
		assert.equal(registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 100 }, 1_900), 1_400);
	});

	test("sessionRegistered keeps the claimed id and finishes within the client's remaining deadline when recordKnown is parked, completing presence in the background (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const node = await startNode(shared);
		const original = session("returning");
		await registeredOn(node, original);
		node.sessions.delete(original.info.id);
		node.router.sessionLeft(original);
		await vi.advanceTimersByTimeAsync(0);
		await flush();

		const realBind = node.state.knownSessions.bind.bind(node.state.knownSessions);
		vi.spyOn(node.state.knownSessions, "bind").mockImplementationOnce(async (...args) => {
			const bound = await realBind(...args);
			assert.equal(bound.status, "bound");
			return new Promise(() => {});
		});
		const claimPromise = node.router.claimSessionId(original.info.id, original.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claimed = await claimPromise;
		assert.equal(claimed.status, "unanswered");

		// 8 s stall -> 2,000 ms left -> 1,500 ms registration bound (finishes at 9.5 s < 10 s if recordKnown is parked).
		const boundMs = registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 8_000 });
		assert.equal(boundMs, 1_500);

		const reclaimGate = Promise.withResolvers<void>();
		const recordGate = Promise.withResolvers<void>();
		try {
			const realReclaim = node.state.knownSessions.reclaim!.bind(node.state.knownSessions);
			vi.spyOn(node.state.knownSessions, "reclaim").mockImplementationOnce(async (req) => {
				await reclaimGate.promise;
				return realReclaim(req);
			});
			let recordStarted = false;
			let recordFinished = false;
			const realRecord = node.state.knownSessions.record.bind(node.state.knownSessions);
			vi.spyOn(node.state.knownSessions, "record").mockImplementationOnce(async (rec) => {
				recordStarted = true;
				await recordGate.promise;
				const ans = await realRecord(rec);
				recordFinished = true;
				return ans;
			});

			const returning: BrokerConnectedSession = {
				...session("returning"),
				registrationReturnAddress: original.registrationReturnAddress,
			};
			let settledId: string | undefined;
			let registrationResolved = false;
			const reg = node.router.sessionRegistered(
				returning,
				undefined,
				{
					...claimed.unanswered,
					settle: (keep) => {
						if (settledId !== undefined) return false;
						settledId = keep ? claimed.unanswered.sessionId : returning.info.id;
						returning.info.id = settledId;
						return keep;
					},
					unsettled: () => settledId === undefined,
				},
				undefined,
				undefined,
				undefined,
				boundMs,
			);
			void reg.then(() => {
				registrationResolved = true;
			});

			// Reclaim takes 100 ms: keeps the claimed id and waits within boundMs for recordKnown + acquirePresence.
			await vi.advanceTimersByTimeAsync(100);
			reclaimGate.resolve();
			await vi.advanceTimersByTimeAsync(0);
			await flush();
			assert.equal(settledId, original.info.id, "kept the claimed id");
			assert.equal(recordStarted, true, "recordKnown started");
			assert.equal(
				registrationResolved,
				false,
				"waits within remaining client budget for presence instead of cutting off prematurely",
			);

			// If recordKnown stays parked past boundMs (1,500 ms -> 9.5 s total), registration resolves before 10 s.
			await vi.advanceTimersByTimeAsync(boundMs - 100);
			await flush();
			assert.equal(registrationResolved, true, "resolved at boundMs (500 ms before 10 s client deadline)");
			assert.equal(recordFinished, false);

			// Unpark recordKnown -> background recordKnown + acquirePresence still finish cleanly.
			recordGate.resolve();
			await vi.advanceTimersByTimeAsync(0);
			await flush();
			assert.equal(recordFinished, true, "background recordKnown completed");
			const live = await node.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS);
			assert.ok(
				live.some((lease) => (lease.subject as RecipientPresenceSubject).session.id === original.info.id),
				"background acquirePresence still published the kept id",
			);
		} finally {
			reclaimGate.resolve();
			recordGate.resolve();
		}
	});

	test("sessionRegistered falls back before the client deadline when a stalled claim meets a hung database (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const node = await startNode(shared);
		const original = session("returning-hung");
		await registeredOn(node, original);
		node.sessions.delete(original.info.id);
		node.router.sessionLeft(original);
		await vi.advanceTimersByTimeAsync(0);
		await flush();

		vi.spyOn(node.state.knownSessions, "bind").mockReturnValueOnce(new Promise(() => {}));
		const claimPromise = node.router.claimSessionId(original.info.id, original.registrationReturnAddress!);
		await vi.advanceTimersByTimeAsync(SESSION_ID_CLAIM_BOUND_MS);
		const claimed = await claimPromise;
		assert.equal(claimed.status, "unanswered");

		// 6 s stall + hung reclaim: remaining = 4 s -> bound = 3.5 s (6 s + 3.5 s = 9.5 s < 10 s, instead of 6 s + 5 s = 11 s).
		const boundMs = registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 6_000 });
		assert.equal(boundMs, 3_500);

		const reclaimGate = Promise.withResolvers<void>();
		const realReclaim = node.state.knownSessions.reclaim!.bind(node.state.knownSessions);
		vi.spyOn(node.state.knownSessions, "reclaim").mockImplementationOnce(async (req) => {
			await reclaimGate.promise;
			return realReclaim(req);
		});
		try {
			const returning: BrokerConnectedSession = {
				...session("returning-hung"),
				registrationReturnAddress: original.registrationReturnAddress,
			};
			let settledId: string | undefined;
			let resolved = false;
			void node.router
				.sessionRegistered(
					returning,
					undefined,
					{
						...claimed.unanswered,
						settle: (keep) => {
							if (settledId !== undefined) return false;
							settledId = keep ? claimed.unanswered.sessionId : returning.info.id;
							returning.info.id = settledId;
							return keep;
						},
						unsettled: () => settledId === undefined,
					},
					undefined,
					undefined,
					undefined,
					boundMs,
				)
				.then(() => {
					resolved = true;
				});

			await vi.advanceTimersByTimeAsync(boundMs - 1);
			await flush();
			assert.equal(resolved, false);
			await vi.advanceTimersByTimeAsync(1);
			await flush();
			assert.equal(resolved, true, "falls back within the remaining client budget (500 ms before 10 s deadline)");
		} finally {
			reclaimGate.resolve();
		}
	});

	test("renew still retries entry.unfinished registration steps when presence renewal returns stale (#5138)", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const s = session("stale-unfinished");
		await registeredOn(node, s);

		let listForTargetCalls = 0;
		const origList = node.state.pendingAsks.listForTarget.bind(node.state.pendingAsks);
		vi.spyOn(node.state.pendingAsks, "listForTarget").mockImplementation(async (tid) => {
			listForTargetCalls++;
			if (listForTargetCalls === 1) throw new Error("transient store error");
			return origList(tid);
		});
		s.info.replyCapability = "terminal";
		node.router.sessionUpdated(s);
		await flush();
		assert.equal(listForTargetCalls, 1, "first failTerminalAsks attempt ran and recorded entry.unfinished");

		const pKey = { kind: "presence" as const, targetIdentity: deliveryTargetIdentity(s) };
		const found = await node.state.leases.read(pKey);
		assert.equal(found.status, "found");
		await node.state.leases.release(found.lease);

		await (node.router as unknown as { renew(): Promise<void> }).renew();
		await flush();
		assert.ok(listForTargetCalls >= 2, "entry.unfinished retried even though presence renewal returned stale");
	});

	test("fallback renew without renewMany still records storeAnswered and reacquires stale membership when a presence renewal throws", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		assert.equal(node.state.leases.renewMany, undefined);
		const s = session("fallback-err");
		await registeredOn(node, s);

		const brokerLease = await node.state.leases.listLive("broker", BROKER_LEASE_STALE_AFTER_MS);
		assert.equal(brokerLease.length, 1);
		const mKey = brokerLease[0]!.key;
		const found = await node.state.leases.read(mKey);
		assert.equal(found.status, "found");
		await node.state.leases.release(found.lease);

		const routerAny = node.router as unknown as { storeAnsweredAt: number; renew(): Promise<void> };
		const answeredBefore = routerAny.storeAnsweredAt;
		const origRenew = node.state.leases.renew.bind(node.state.leases);
		vi.spyOn(node.state.leases, "renew").mockImplementation(async (lease, subject) => {
			if (lease.key.kind === "presence") throw new Error("injected presence renew error");
			return origRenew(lease, subject);
		});

		await assert.rejects(() => routerAny.renew(), /injected presence renew error/);
		assert.ok(routerAny.storeAnsweredAt > answeredBefore, "fulfilled membership renewal still updated storeAnswered");
		const mAfter = await node.state.leases.read(mKey);
		assert.equal(mAfter.status, "found", "stale membership lease was reacquired despite presence renewal error");
	});

	test("reclaim after a 9.6 s stall on a 10 s timeout keeps a positive bound derived from remaining time instead of forfeiting the claimed id at 0 ms (#5607)", async () => {
		vi.useFakeTimers({ toFake: [...ADVANCE] });
		const shared = await cluster();
		const node = await startNode(shared);
		const original = session("ret-96s");
		await registeredOn(node, original);
		node.sessions.delete(original.info.id);
		node.router.sessionLeft(original);
		await vi.advanceTimersByTimeAsync(0);
		await flush();

		const claimId = randomUUID();
		const owner = { token: randomUUID(), brokerId: "b", staleAfterMs: BROKER_LEASE_STALE_AFTER_MS };
		const boundRes = await node.state.knownSessions.bind(
			original.info.id,
			original.registrationReturnAddress!,
			KNOWN_SESSION_RETENTION_MS,
			claimId,
			owner,
		);
		assert.equal(boundRes.status, "bound");

		const realReclaim = node.state.knownSessions.reclaim!.bind(node.state.knownSessions);
		vi.spyOn(node.state.knownSessions, "reclaim").mockImplementationOnce(async (req) => {
			await new Promise((r) => setTimeout(r, 20));
			return realReclaim(req);
		});

		const boundMs = registrationBoundAfterClaim({ extendedMs: 0, elapsedMs: 9_600 });
		assert.ok(boundMs > 0 && boundMs < 400, `expected positive bound within 400 ms remaining, got ${boundMs}`);

		const returning: BrokerConnectedSession = {
			...session("ret-96s"),
			registrationReturnAddress: original.registrationReturnAddress,
		};
		let settledId: string | undefined;
		const settle = (keep: boolean) => {
			if (settledId !== undefined) return false;
			settledId = keep ? original.info.id : returning.info.id;
			returning.info.id = settledId;
			node.sessions.set(settledId, returning);
			return keep;
		};
		const reg = node.router.sessionRegistered(
			returning,
			undefined,
			{
				sessionId: original.info.id,
				claim: claimId,
				token: owner.token,
				settle,
				unsettled: () => settledId === undefined,
			},
			undefined,
			undefined,
			undefined,
			boundMs,
		);
		await vi.advanceTimersByTimeAsync(30);
		await reg;
		settle(false);
		assert.equal(
			settledId,
			original.info.id,
			"kept claimed id when 20 ms async reclaim fits inside remaining 400 ms",
		);
	});

	test("sessionRegistered resolves before starting acquirePresence when recordKnown already ran past boundMs (#5607)", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const s = session("overdue-before-presence");
		node.sessions.set(s.info.id, s);

		let resolvedBeforeAcquire = false;
		let registrationResolved = false;
		const realRecord = node.state.knownSessions.record.bind(node.state.knownSessions);
		vi.spyOn(node.state.knownSessions, "record").mockImplementationOnce(async (rec) => {
			const res = await realRecord(rec);
			// Block the event loop past boundMs so the bound timer is overdue when recordKnown's microtask resumes.
			stallEventLoop(150);
			return res;
		});
		const realAcquire = node.state.leases.acquire.bind(node.state.leases);
		vi.spyOn(node.state.leases, "acquire").mockImplementationOnce(async (subject, holderId, staleAfterMs) => {
			resolvedBeforeAcquire = registrationResolved;
			return realAcquire(subject, holderId, staleAfterMs);
		});

		await node.router.sessionRegistered(s, undefined, undefined, undefined, undefined, undefined, 100).then(() => {
			registrationResolved = true;
		});
		await new Promise((r) => setTimeout(r, 30));
		assert.equal(
			resolvedBeforeAcquire,
			true,
			"registration resolves and lets `registered` flush before starting acquirePresence once boundMs has elapsed",
		);
		const live = await node.state.leases.listLive("presence", BROKER_LEASE_STALE_AFTER_MS);
		assert.ok(
			live.some((lease) => (lease.subject as RecipientPresenceSubject).session.id === s.info.id),
			"background acquirePresence still completes after registration resolved",
		);
	});

	test("a forward wall-clock jump during recordKnown never triggers yieldIfOverdue prematurely while monotonic time remains (#5607)", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const s = session("wall-jump-session");
		node.sessions.set(s.info.id, s);

		const realDateNow = Date.now;
		let wallOffset = 0;
		Date.now = () => realDateNow() + wallOffset;
		let acquireCompletedBeforeResolve = false;
		try {
			const realRecord = node.state.knownSessions.record.bind(node.state.knownSessions);
			vi.spyOn(node.state.knownSessions, "record").mockImplementationOnce(async (rec) => {
				const res = await realRecord(rec);
				// Simulate a +10 s NTP forward wall-clock jump while monotonic time barely moved.
				wallOffset = 10_000;
				return res;
			});
			const realAcquire = node.state.leases.acquire.bind(node.state.leases);
			vi.spyOn(node.state.leases, "acquire").mockImplementationOnce(async (subject, holderId, staleAfterMs) => {
				const ans = await realAcquire(subject, holderId, staleAfterMs);
				acquireCompletedBeforeResolve = true;
				return ans;
			});

			await node.router.sessionRegistered(s, undefined, undefined, undefined, undefined, undefined, 500);
			assert.equal(
				acquireCompletedBeforeResolve,
				true,
				"forward Date.now() jump must not resolve sessionRegistered before acquirePresence completes while monotonic time remains",
			);
		} finally {
			Date.now = realDateNow;
		}
	});
});

describe("router wake-up hints that name their recipient", () => {
	test("a hint naming a recipient reads that recipient's queue alone; one naming none reads every hosted recipient's", async () => {
		const shared = await cluster();
		const node = await startNode(shared);
		const alice = session("alice");
		const bob = session("bob");
		for (const hosted of [alice, bob]) {
			node.sessions.set(hosted.info.id, hosted);
			await node.router.sessionRegistered(hosted);
		}
		await flush();
		const claimed: string[] = [];
		const claim = node.state.outbox.claim.bind(node.state.outbox);
		vi.spyOn(node.state.outbox, "claim").mockImplementation(async (request) => {
			claimed.push(request.targetIdentity);
			return claim(request);
		});
		const publisher = await shared.connectBus();
		cleanups.push(() => publisher.close());
		const brokerId = node.router.brokerId;
		const aliceIdentity = deliveryTargetIdentity(alice);
		await publisher.publish({ brokerId, reason: "outbox", version: 1, targetIdentity: aliceIdentity });
		await vi.waitFor(() => assert.deepEqual(claimed, [aliceIdentity]));
		await flush();
		assert.deepEqual(claimed, [aliceIdentity], "bob's queue is not read");
		await publisher.publish({
			brokerId,
			reason: "outbox",
			version: 2,
			targetIdentity: deliveryTargetIdentity(session("elsewhere")),
		});
		await flush();
		assert.deepEqual(claimed, [aliceIdentity], "a recipient hosted elsewhere reads nothing here");
		claimed.length = 0;
		await publisher.publish({ brokerId, reason: "outbox", version: 3 });
		await vi.waitFor(() => assert.equal(claimed.length, 2));
		assert.deepEqual(
			new Set(claimed),
			new Set([aliceIdentity, deliveryTargetIdentity(bob)]),
			"an earlier release's hint",
		);
	});
});
