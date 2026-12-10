import { randomUUID } from "node:crypto";
import { reservationAdmitsSender } from "../../packages/intercom/broker/group-membership.js";
import type {
	BrokerLeaseStore,
	HeldSend,
	HeldSendStore,
	InvalidStateInput,
	KnownSession,
	KnownSessionOwnership,
	KnownSessionStore,
	Lease,
	LeaseKey,
	LeaseStaleResult,
	LeaseState,
	LeaseSubject,
	OutboxClaim,
	OutboxClaimWriteRejection,
	OutboxRow,
	OutboxRowState,
	OutboxStore,
	PendingAsk,
	PendingAskPark,
	PendingAskStore,
	RecipientPresenceSubject,
	ReleasedAsk,
	ReleasedAskClaim,
	ReleasedAskRecord,
	ReleasedAskState,
	ReleasedAskStore,
	ReplyRoute,
	ReplyRouteClaimRequest,
	RestoringReservation,
	RestoringReservationEnd,
	RestoringReservationLease,
	RestoringReservationStore,
	SentMessageAuthority,
	SentMessageState,
	SentQuestionRoute,
	StateStoreInvalidReason,
} from "../../packages/intercom/broker/multinode-state-store.js";
import { consumedEnd, replyClaimValue, returnAddressOf } from "../../packages/intercom/broker/multinode-state-store.js";
import { isReleasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import type { WakeUpBus, WakeUpEvent, WakeUpListener } from "../../packages/intercom/broker/wake-up-bus.js";
import type { SharedStoreFixture, WakeUpBusFixture } from "./intercom-multinode-contract.js";

/**
 * Test-only reference for the multi-node contract suite. It exists to prove the suite runs green; it is not a
 * product implementation. Every `connect()` returns another view of one shared in-memory state, standing in for
 * brokers on different hosts that share one database.
 */

const invalid = (reason: StateStoreInvalidReason): InvalidStateInput => ({ status: "invalid", reason });
const ageOf = (since: number): number => Math.max(0, Date.now() - since);
const isLive = (since: number, staleAfterMs: number): boolean => ageOf(since) <= staleAfterMs;

/**
 * #5607: the broker holding the live presence lease of a delivery identity, read from a memory lease fixture, as the
 * SQL stores read the lease table in the same transaction.
 */
export type MemoryPresenceHolder = (targetIdentity: string, staleAfterMs: number) => string | undefined;

/** #5607: the brokers holding a live presence lease of any delivery identity of a return address, in any group. */
export type MemoryReturnAddressHolders = (returnAddress: string, staleAfterMs: number) => string[];

function subjectId(subject: LeaseSubject): string {
	return keyId(keyOf(subject));
}

function keyId(key: LeaseKey): string {
	return key.kind === "broker" ? key.brokerId : key.kind === "maintenance" ? key.task : key.targetIdentity;
}

function keyOf(subject: LeaseSubject): LeaseKey {
	if (subject.kind === "broker") return { kind: "broker", brokerId: subject.brokerId };
	if (subject.kind === "maintenance") return { kind: "maintenance", task: subject.task };
	return { kind: "presence", targetIdentity: subject.targetIdentity };
}

/** A copy of `subject` with every string well formed, as a shared database stores it (#6560). */
function stored<Subject extends LeaseSubject>(subject: Subject): Subject {
	return JSON.parse(JSON.stringify(subject), (_key, value: unknown) =>
		typeof value === "string" ? value.toWellFormed() : value,
	);
}

/** Whether a send to `named` may resolve to the presence `subject`: what `listLiveFor` lists, exactly. */
function mayName(subject: RecipientPresenceSubject, named: string): boolean {
	const target = named.toWellFormed();
	const trimmed = target.trim();
	const { id, name } = subject.session;
	return (
		id === target ||
		id === trimmed ||
		(name !== undefined && [target, trimmed].some((each) => name.toLowerCase() === each.toLowerCase())) ||
		(/^[0-9a-f]{8}$/i.test(trimmed) && id.toLowerCase().startsWith(trimmed.toLowerCase())) ||
		returnAddressOf(subject.targetIdentity)?.toWellFormed() === trimmed ||
		subject.aliases?.some((alias) => alias.id === target) === true
	);
}

function invalidKey(kind: LeaseKey["kind"], id: string): InvalidStateInput | undefined {
	if (id.length > 0) return undefined;
	return invalid(
		kind === "broker" ? "empty-broker-id" : kind === "maintenance" ? "empty-task" : "empty-target-identity",
	);
}

interface LeaseHolder {
	readonly holderId: string;
	readonly fencingToken: number;
	subject: LeaseSubject;
	renewedAt: number;
}

interface LeaseRecord {
	readonly order: number;
	lastToken: number;
	holder?: LeaseHolder;
}

function leaseStore(records: Map<string, LeaseRecord>, nextOrder: { value: number }): BrokerLeaseStore {
	const storageKey = (kind: LeaseKey["kind"], id: string): string => JSON.stringify([kind, id]);
	const lease = (holder: LeaseHolder): Lease => ({
		key: keyOf(holder.subject),
		holderId: holder.holderId,
		fencingToken: holder.fencingToken,
	});
	const state = (holder: LeaseHolder): LeaseState => ({
		...lease(holder),
		subject: structuredClone(holder.subject),
		ageMs: ageOf(holder.renewedAt),
	});
	const current = (candidate: Lease): LeaseRecord | InvalidStateInput | undefined => {
		const bad = invalidKey(candidate.key.kind, keyId(candidate.key));
		if (bad !== undefined) return bad;
		if (candidate.holderId.length === 0) return invalid("empty-holder-id");
		return records.get(storageKey(candidate.key.kind, keyId(candidate.key)));
	};
	const owns = (record: LeaseRecord | undefined, candidate: Lease): boolean =>
		record?.holder !== undefined &&
		record.holder.holderId === candidate.holderId &&
		record.holder.fencingToken === candidate.fencingToken;
	const stale = (record: LeaseRecord | undefined) =>
		record?.holder === undefined
			? ({ status: "stale" } as const)
			: ({ status: "stale", currentFencingToken: record.holder.fencingToken } as const);
	return {
		async acquire(subject, holderId, staleAfterMs) {
			const bad = invalidKey(subject.kind, subjectId(subject));
			if (bad !== undefined) return bad;
			if (holderId.length === 0) return invalid("empty-holder-id");
			const key = storageKey(subject.kind, subjectId(subject));
			let record = records.get(key);
			if (record === undefined) {
				record = { order: nextOrder.value++, lastToken: 0 };
				records.set(key, record);
			}
			const holder = record.holder;
			if (holder !== undefined && holder.holderId === holderId) {
				holder.subject = stored(subject);
				holder.renewedAt = Date.now();
				return { status: "acquired", lease: lease(holder) };
			}
			if (holder !== undefined && isLive(holder.renewedAt, staleAfterMs)) {
				return { status: "held", holderId: holder.holderId, fencingToken: holder.fencingToken };
			}
			record.lastToken += 1;
			record.holder = {
				holderId,
				fencingToken: record.lastToken,
				subject: stored(subject),
				renewedAt: Date.now(),
			};
			return { status: "acquired", lease: lease(record.holder) };
		},
		async renew(candidate, subject) {
			const record = current(candidate);
			if (record !== undefined && "status" in record) return record;
			if (
				subject !== undefined &&
				(subject.kind !== candidate.key.kind || subjectId(subject) !== keyId(candidate.key))
			) {
				return invalid("subject-key-mismatch");
			}
			if (!owns(record, candidate)) return stale(record);
			const holder = record!.holder!;
			if (subject !== undefined) holder.subject = stored(subject);
			holder.renewedAt = Date.now();
			return { status: "renewed" };
		},
		async release(candidate) {
			const record = current(candidate);
			if (record !== undefined && "status" in record) return record;
			if (!owns(record, candidate)) return stale(record);
			record!.holder = undefined;
			return { status: "released" };
		},
		async read(key) {
			const bad = invalidKey(key.kind, keyId(key));
			if (bad !== undefined) return bad;
			const holder = records.get(storageKey(key.kind, keyId(key)))?.holder;
			return holder === undefined ? { status: "missing" } : { status: "found", lease: state(holder) };
		},
		async listLive(kind, staleAfterMs) {
			return [...records.values()]
				.sort((left, right) => left.order - right.order)
				.flatMap((record) =>
					record.holder !== undefined &&
					record.holder.subject.kind === kind &&
					isLive(record.holder.renewedAt, staleAfterMs)
						? [state(record.holder)]
						: [],
				);
		},
		async listLiveFor(target, staleAfterMs) {
			return (await this.listLive("presence", staleAfterMs)).filter(
				(lease) => lease.subject.kind === "presence" && mayName(lease.subject, target),
			);
		},
		async listAged(kind, minAgeMs) {
			return [...records.values()]
				.sort((left, right) => left.order - right.order)
				.flatMap((record) =>
					record.holder !== undefined &&
					record.holder.subject.kind === kind &&
					ageOf(record.holder.renewedAt) >= minAgeMs
						? [state(record.holder)]
						: [],
				);
		},
		async retireHolder(holderId) {
			let retired = 0;
			for (const record of records.values()) {
				if (holderId.length === 0 || record.holder?.holderId !== holderId) continue;
				record.holder = undefined;
				retired++;
			}
			return retired;
		},
	};
}

interface OutboxRecord {
	readonly sequence: number;
	readonly messageId: string;
	readonly targetIdentity: string;
	readonly originBrokerId: string;
	readonly digest: string;
	readonly frame: OutboxRow["frame"];
	state: OutboxRowState;
	claimAttempts: number;
	failureReason?: string;
	claim?: { readonly claimantId: string; readonly token: string; readonly attempt: number; renewedAt: number };
	settledAt?: number;
}

interface OutboxState {
	readonly rows: Map<string, OutboxRecord>;
	nextSequence: number;
}

/** #5607: how the memory outbox sends the wake-up hint the SQL outbox writes with an offline recipient's row. */
export type MemoryOutboxWake = (brokerId: string, version: number, targetIdentity: string) => Promise<unknown>;

function outboxStore(
	shared: OutboxState,
	presence: MemoryPresenceHolder | undefined,
	wake: MemoryOutboxWake | undefined,
	/** the routes a reply's `routeClaim` claims, in the same step that queues its row. */
	routes?: PendingAskEntry[],
): OutboxStore {
	const row = (record: OutboxRecord): OutboxRow => ({
		sequence: record.sequence,
		messageId: record.messageId,
		targetIdentity: record.targetIdentity,
		originBrokerId: record.originBrokerId,
		digest: record.digest,
		frame: structuredClone(record.frame),
		state: record.state,
		claimAttempts: record.claimAttempts,
		...(record.failureReason === undefined ? {} : { failureReason: record.failureReason }),
	});
	const settled = (record: OutboxRecord): boolean => record.state === "delivered" || record.state === "failed";
	const undelivered = (targetIdentity: string): OutboxRecord[] =>
		[...shared.rows.values()]
			.filter((record) => record.targetIdentity === targetIdentity && !settled(record))
			.sort((left, right) => left.sequence - right.sequence);
	const heldClaim = (claim: OutboxClaim): OutboxRecord | OutboxClaimWriteRejection => {
		if (claim.messageId.length === 0) return invalid("empty-message-id");
		if (claim.claimantId.length === 0) return invalid("empty-claimant-id");
		const record = shared.rows.get(claim.messageId);
		if (record === undefined) return { status: "unknown" };
		if (settled(record)) return { status: "settled", row: row(record) };
		if (record.claim?.token !== claim.token || record.claim.claimantId !== claim.claimantId)
			return { status: "stale" };
		return record;
	};
	const settle = (record: OutboxRecord, state: "delivered" | "failed", reason?: string): OutboxRow => {
		record.state = state;
		record.claim = undefined;
		record.settledAt = Date.now();
		if (reason !== undefined) record.failureReason = reason;
		return row(record);
	};
	return {
		async enqueue(request) {
			if (request.targetIdentity.length === 0) return invalid("empty-target-identity");
			if (request.originBrokerId.length === 0) return invalid("empty-broker-id");
			const messageId = request.frame.message.id;
			if (messageId.length === 0) return invalid("empty-message-id");
			const existing = shared.rows.get(messageId);
			const referenced = (record: OutboxRecord): boolean =>
				routes?.some(
					(ask) =>
						ask.replyId === record.messageId &&
						(ask.replied === replyClaimValue(record.sequence, false) ||
							ask.replied === replyClaimValue(record.sequence, true)),
				) === true;
			if (
				existing !== undefined &&
				!(existing.state === "failed" && request.routeClaim?.kind === "failure" && !referenced(existing))
			) {
				return existing.digest === request.digest
					? { status: "duplicate", row: row(existing) }
					: { status: "conflict", messageId };
			}
			// The claim and the row are one step: a route not in the state the claim needs takes neither (and leaves any
			// existing failed row untouched).
			const claimed =
				request.routeClaim === undefined ? undefined : claimableRoute(routes ?? [], request.routeClaim);
			if (claimed === null) return { status: "unclaimable" };
			const record: OutboxRecord = {
				sequence: shared.nextSequence++,
				messageId,
				targetIdentity: request.targetIdentity,
				originBrokerId: request.originBrokerId,
				digest: request.digest,
				frame: structuredClone(request.frame),
				state: "queued",
				claimAttempts: 0,
			};
			shared.rows.set(messageId, record);
			if (claimed !== undefined) {
				claimed.replied = replyClaimValue(record.sequence, false);
				claimed.replyId = messageId;
			}
			const woke =
				request.wakeHostWithinMs === undefined
					? undefined
					: presence?.(request.targetIdentity, request.wakeHostWithinMs);
			if (woke !== undefined) await wake?.(woke, record.sequence, request.targetIdentity);
			return { status: "inserted", row: row(record), ...(woke === undefined ? {} : { woke }) };
		},
		async claim(request) {
			if (request.claimantId.length === 0) return invalid("empty-claimant-id");
			if (request.targetIdentity.length === 0) return invalid("empty-target-identity");
			const records = undelivered(request.targetIdentity);
			const other = records.find(
				(record) =>
					record.claim !== undefined &&
					record.claim.claimantId !== request.claimantId &&
					isLive(record.claim.renewedAt, request.staleAfterMs),
			);
			if (other?.claim !== undefined) return { status: "held", claimantId: other.claim.claimantId };
			const rows = records.flatMap((record) => {
				if (
					record.claim !== undefined &&
					record.claim.claimantId === request.claimantId &&
					isLive(record.claim.renewedAt, request.staleAfterMs)
				) {
					return [];
				}
				record.claimAttempts += 1;
				record.state = "claimed";
				record.claim = {
					claimantId: request.claimantId,
					token: randomUUID(),
					attempt: record.claimAttempts,
					renewedAt: Date.now(),
				};
				const claim: OutboxClaim = {
					messageId: record.messageId,
					claimantId: request.claimantId,
					token: record.claim.token,
					attempt: record.claim.attempt,
				};
				return [{ row: row(record), claim }];
			});
			return { status: "claimed", rows };
		},
		async renewClaim(claim) {
			const record = heldClaim(claim);
			if ("status" in record) return record;
			record.claim!.renewedAt = Date.now();
			return { status: "renewed" };
		},
		async releaseClaim(claim, options) {
			const record = heldClaim(claim);
			if ("status" in record) return record;
			record.claim = undefined;
			record.state = "queued";
			if (options?.unwritten === true) record.claimAttempts = Math.max(record.claimAttempts - 1, 0);
			return { status: "released" };
		},
		async releaseClaimsOf(claimantId) {
			let released = 0;
			for (const record of shared.rows.values()) {
				if (settled(record) || record.claim?.claimantId !== claimantId) continue;
				record.claim = undefined;
				record.state = "queued";
				released++;
			}
			return released;
		},
		async markDelivered(claim) {
			const record = heldClaim(claim);
			if ("status" in record) return record;
			return { status: "delivered", row: settle(record, "delivered") };
		},
		async markFailed(claim, reason) {
			const record = heldClaim(claim);
			if ("status" in record) return record;
			return { status: "failed", row: settle(record, "failed", reason) };
		},
		async read(messageId) {
			if (messageId.length === 0) return invalid("empty-message-id");
			const record = shared.rows.get(messageId);
			return record === undefined ? { status: "missing" } : { status: "found", row: row(record) };
		},
		async listUndelivered(targetIdentity, limit) {
			if (targetIdentity.length === 0) return invalid("empty-target-identity");
			return { status: "listed", rows: undelivered(targetIdentity).slice(0, limit).map(row) };
		},
		async undeliveredPosition(targetIdentity, messageId) {
			if (targetIdentity.length === 0) return invalid("empty-target-identity");
			if (messageId.length === 0) return invalid("empty-message-id");
			const position = undelivered(targetIdentity).findIndex((record) => record.messageId === messageId) + 1;
			return position === 0 ? { status: "missing" } : { status: "positioned", position };
		},
		async prune(settledOlderThanMs) {
			let removed = 0;
			for (const [messageId, record] of shared.rows) {
				if (record.settledAt === undefined || ageOf(record.settledAt) <= settledOlderThanMs) continue;
				const referenced =
					routes?.some(
						(ask) =>
							ask.replyId === record.messageId &&
							(ask.replied === replyClaimValue(record.sequence, false) ||
								ask.replied === replyClaimValue(record.sequence, true)),
					) === true;
				if (referenced) continue;
				shared.rows.delete(messageId);
				removed++;
			}
			return removed;
		},
	};
}

function heldSendStore(held: Map<string, HeldSend & { readonly chainUntil?: number }>): HeldSendStore {
	const forReservation = (reservationKey: string): HeldSend[] =>
		[...held.values()]
			.filter((send) => send.reservationKey === reservationKey)
			.map(({ chainUntil, ...send }) => {
				const copy = structuredClone(send);
				delete copy.chain;
				if (send.chain === undefined) return copy;
				const remainingMs = (chainUntil ?? 0) - Date.now();
				return send.chain.depth > 1 && remainingMs > 0
					? { ...copy, chain: { depth: send.chain.depth, remainingMs } }
					: { ...copy, chain: { depth: 1, remainingMs: 0 } };
			});
	return {
		async hold(send) {
			if (send.reservationKey.length === 0) return invalid("empty-reservation-key");
			if (send.originBrokerId.length === 0) return invalid("empty-broker-id");
			if (send.senderSessionId.length === 0) return invalid("empty-session-id");
			const messageId = send.request.message.id;
			if (messageId.length === 0) return invalid("empty-message-id");
			if (held.has(messageId)) return { status: "duplicate" };
			const chain = send.chain !== undefined && send.chain.depth >= 1 ? send.chain : undefined;
			const { chain: _given, ...rest } = structuredClone(send);
			held.set(
				messageId,
				chain === undefined
					? rest
					: {
							...rest,
							chain: { depth: chain.depth, remainingMs: chain.remainingMs },
							chainUntil: Date.now() + chain.remainingMs,
						},
			);
			return { status: "held" };
		},
		async list(reservationKey) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			return { status: "listed", sends: forReservation(reservationKey) };
		},
		async take(reservationKey) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const sends = forReservation(reservationKey);
			for (const send of sends) held.delete(send.request.message.id);
			return { status: "taken", sends };
		},
		async drop(messageId) {
			if (messageId.length === 0) return invalid("empty-message-id");
			return held.delete(messageId) ? { status: "dropped" } : { status: "missing" };
		},
	};
}

interface ReservationRecord {
	readonly reservationKey: string;
	order: number;
	ownerSessionId: string;
	ownerBrokerId: string;
	childName: string;
	childTarget: string;
	targets: string[];
	group: string;
	dormant: boolean;
	wake: boolean;
	wakeGeneration: number;
	wakeRequested: boolean;
	wakeClaims: Set<string>;
	/** The chain of the send that asked for this wake generation's wake, until when it counts (`Date.now()`). */
	wakeChain?: { readonly depth: number; readonly until: number };
	/** When the wake the owner's broker deferred is due (`Date.now()`). */
	wakeDueAt?: number;
	/** The wake generation whose wake the owner's broker wrote to its owner. */
	wakeSentGeneration?: number;
	fencingToken: number;
	gone?: string;
	renewedAt: number;
	end?: RestoringReservationEnd;
	endedAt?: number;
}

interface ReservationState {
	readonly records: Map<string, ReservationRecord>;
	nextOrder: number;
	nextToken: number;
}

function restoringReservationStore(shared: ReservationState): RestoringReservationStore {
	const reservation = (record: ReservationRecord): RestoringReservation => ({
		reservationKey: record.reservationKey,
		ownerSessionId: record.ownerSessionId,
		ownerBrokerId: record.ownerBrokerId,
		childName: record.childName,
		childTarget: record.childTarget,
		targets: [...record.targets],
		group: record.group,
		dormant: record.dormant,
		wake: record.wake,
		wakeGeneration: record.wakeGeneration,
		...(record.wakeDueAt !== undefined && record.wakeDueAt > Date.now()
			? { wakeDueInMs: record.wakeDueAt - Date.now() }
			: {}),
		...(record.wakeDueAt !== undefined ? { wakeDeferred: true as const } : {}),
		...(record.wakeSentGeneration === record.wakeGeneration ? { wakeSent: true as const } : {}),
		fencingToken: record.fencingToken,
		...(record.gone === undefined ? {} : { gone: record.gone }),
	});
	const active = (): ReservationRecord[] =>
		[...shared.records.values()].filter((record) => record.end === undefined).sort((l, r) => l.order - r.order);
	const addTargets = (record: ReservationRecord, targets: readonly string[]): void => {
		for (const target of targets) if (!record.targets.includes(target)) record.targets.push(target);
	};
	const end = (record: ReservationRecord, outcome: RestoringReservationEnd): void => {
		record.end = structuredClone(outcome);
		record.endedAt = Date.now();
	};
	const owned = (lease: RestoringReservationLease): ReservationRecord | InvalidStateInput | LeaseStaleResult => {
		if (lease.reservationKey.length === 0) return invalid("empty-reservation-key");
		if (lease.ownerSessionId.length === 0) return invalid("empty-session-id");
		const record = shared.records.get(lease.reservationKey);
		if (record === undefined || record.end !== undefined) return { status: "stale" };
		if (record.ownerSessionId !== lease.ownerSessionId || record.fencingToken !== lease.fencingToken) {
			return { status: "stale", currentFencingToken: record.fencingToken };
		}
		return record;
	};
	return {
		async reserve(request) {
			if (request.reservationKey.length === 0) return invalid("empty-reservation-key");
			if (request.ownerSessionId.length === 0) return invalid("empty-session-id");
			if (request.ownerBrokerId.length === 0) return invalid("empty-broker-id");
			if (request.childName.length === 0) return invalid("empty-child-name");
			if (request.childTarget.length === 0 || request.aliases.some((alias) => alias.length === 0)) {
				return invalid("empty-target");
			}
			if (request.group.length === 0) return invalid("empty-group");
			const existing = shared.records.get(request.reservationKey);
			if (
				existing !== undefined &&
				existing.end === undefined &&
				existing.ownerSessionId !== request.ownerSessionId &&
				isReleasedReservationKey(request.reservationKey) &&
				(request.staleAfterMs === undefined || isLive(existing.renewedAt, request.staleAfterMs))
			) {
				return { status: "not-owner", ownerSessionId: existing.ownerSessionId };
			}
			const superseded: string[] = [];
			let record: ReservationRecord;
			if (existing !== undefined && existing.end === undefined) {
				record = existing;
				if (record.ownerSessionId !== request.ownerSessionId) {
					record.ownerSessionId = request.ownerSessionId;
					record.fencingToken = shared.nextToken++;
					delete record.wakeSentGeneration;
				}
			} else {
				record = {
					reservationKey: request.reservationKey,
					order: shared.nextOrder++,
					ownerSessionId: request.ownerSessionId,
					ownerBrokerId: request.ownerBrokerId,
					childName: request.childName,
					childTarget: request.childTarget,
					targets: [request.childTarget],
					group: request.group,
					dormant: request.dormant,
					wakeGeneration: 0,
					wake: request.wake,
					wakeRequested: false,
					wakeClaims: new Set(),
					fencingToken: shared.nextToken++,
					renewedAt: Date.now(),
				};
				for (const previous of active()) {
					if (previous.childTarget !== request.childTarget) continue;
					if (
						previous.ownerSessionId !== request.ownerSessionId &&
						!(previous.dormant && previous.group === request.group)
					) {
						continue;
					}
					end(previous, { outcome: "superseded", by: request.reservationKey });
					addTargets(record, previous.targets);
					superseded.push(previous.reservationKey);
				}
				shared.records.set(request.reservationKey, record);
			}
			if ((record.wake && request.wake !== true) || record.ownerBrokerId !== request.ownerBrokerId) {
				record.wakeGeneration++;
				record.wakeClaims.clear();
				record.wakeRequested = false;
				delete record.wakeChain;
				delete record.wakeDueAt;
				delete record.wakeSentGeneration;
			}
			record.ownerBrokerId = request.ownerBrokerId;
			record.group = request.group;
			record.dormant = request.dormant;
			record.wake = request.wake;
			record.renewedAt = Date.now();
			if (request.replaceAliases === true) record.targets = [record.childTarget];
			addTargets(record, request.aliases);
			return {
				status: "reserved",
				lease: {
					reservationKey: record.reservationKey,
					ownerSessionId: record.ownerSessionId,
					fencingToken: record.fencingToken,
				},
				superseded,
			};
		},
		async lookup(target, sender, staleAfterMs) {
			if (target.length === 0) return invalid("empty-target");
			if (sender.sessionId.length === 0) return invalid("empty-session-id");
			const found = active().find(
				(record) =>
					isLive(record.renewedAt, staleAfterMs) &&
					record.targets.includes(target) &&
					(record.ownerSessionId === sender.sessionId || reservationAdmitsSender(sender, record.group)),
			);
			if (found === undefined) return { status: "none" };
			return { status: found.gone === undefined ? "reserved" : "gone", reservation: reservation(found) };
		},
		async requestWake(reservationKey, claim) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const record = shared.records.get(reservationKey);
			if (record === undefined || record.end !== undefined || record.gone !== undefined || !record.wake) {
				return { status: "not-wakeable" };
			}
			if (claim !== undefined) {
				const key = JSON.stringify([claim.fencingToken, claim.messageId]);
				if (
					claim.fencingToken !== record.fencingToken ||
					claim.wakeGeneration !== record.wakeGeneration ||
					record.wakeClaims.has(key)
				)
					return { status: "not-wakeable" };
				record.wakeClaims.add(key);
				if (claim.chain !== undefined)
					record.wakeChain = { depth: claim.chain.depth, until: Date.now() + claim.chain.remainingMs };
			}
			record.wakeRequested = true;
			return { status: "requested" };
		},
		async wakeWentOut(reservationKey, epoch) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const record = shared.records.get(reservationKey);
			if (
				record === undefined ||
				record.end !== undefined ||
				record.wakeDueAt === undefined ||
				record.fencingToken !== epoch.fencingToken ||
				record.wakeGeneration !== epoch.wakeGeneration
			)
				return { status: "stale" };
			delete record.wakeDueAt;
			return { status: "deferred" };
		},
		async wakeSent(reservationKey, epoch) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const record = shared.records.get(reservationKey);
			if (
				record === undefined ||
				record.end !== undefined ||
				record.fencingToken !== epoch.fencingToken ||
				record.wakeGeneration !== epoch.wakeGeneration
			)
				return { status: "stale" };
			record.wakeSentGeneration = record.wakeGeneration;
			return { status: "deferred" };
		},
		async deferWake(reservationKey, epoch, deferMs) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const record = shared.records.get(reservationKey);
			if (
				record === undefined ||
				record.end !== undefined ||
				!record.wake ||
				record.fencingToken !== epoch.fencingToken ||
				record.wakeGeneration !== epoch.wakeGeneration
			)
				return { status: "stale" };
			record.wakeDueAt = Date.now() + Math.max(0, Math.ceil(deferMs));
			return { status: "deferred" };
		},
		async takeWakeRequests(ownerBrokerId) {
			if (ownerBrokerId.length === 0) return invalid("empty-broker-id");
			const requests = active().filter((record) => record.ownerBrokerId === ownerBrokerId && record.wakeRequested);
			for (const record of requests) record.wakeRequested = false;
			return {
				status: "taken",
				requests: requests.map((record) => {
					const remainingMs = (record.wakeChain?.until ?? 0) - Date.now();
					return {
						reservationKey: record.reservationKey,
						ownerSessionId: record.ownerSessionId,
						childName: record.childName,
						fencingToken: record.fencingToken,
						wakeGeneration: record.wakeGeneration,
						...(record.wakeChain !== undefined && record.wakeChain.depth > 1 && remainingMs > 0
							? { chain: { depth: record.wakeChain.depth, remainingMs } }
							: {}),
					};
				}),
			};
		},
		async renew(lease) {
			const record = owned(lease);
			if ("status" in record) return record;
			record.renewedAt = Date.now();
			return { status: "renewed" };
		},
		async release(lease, outcome) {
			const record = owned(lease);
			if ("status" in record) return record;
			if (outcome?.gone !== undefined) {
				record.gone = outcome.gone;
				return { status: "gone" };
			}
			end(
				record,
				outcome?.refusal === undefined
					? { outcome: "released" }
					: { outcome: "released", refusal: outcome.refusal },
			);
			return { status: "released" };
		},
		async consume(reservationKey, registered) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			if (registered !== undefined && registered.childTarget.length === 0) return invalid("empty-target");
			const ended: string[] = [];
			const own = shared.records.get(reservationKey);
			const candidates = active().filter(
				(record) =>
					record.gone === undefined &&
					((record === own && !isReleasedReservationKey(record.reservationKey)) ||
						(registered !== undefined &&
							(registered.insertedBy === undefined || record.order <= registered.insertedBy) &&
							(isReleasedReservationKey(record.reservationKey)
								? record.ownerSessionId === registered.authorizedBy
								: record.dormant && registered.releasedOnly !== true) &&
							record.childTarget === registered.childTarget &&
							registered.groups.includes(record.group))),
			);
			for (const record of candidates) {
				end(record, consumedEnd(registered));
				ended.push(record.reservationKey);
			}
			return { status: "consumed", reservationKeys: ended };
		},
		async insertionMark() {
			return shared.nextOrder - 1;
		},
		async read(reservationKey) {
			if (reservationKey.length === 0) return invalid("empty-reservation-key");
			const record = shared.records.get(reservationKey);
			if (record === undefined) return { status: "missing" };
			if (record.end !== undefined) return { status: "ended", end: structuredClone(record.end) };
			return { status: "active", reservation: reservation(record), ageMs: ageOf(record.renewedAt) };
		},
		async prune(olderThanMs) {
			let removed = 0;
			for (const [key, record] of shared.records) {
				if (ageOf(record.endedAt ?? record.renewedAt) > olderThanMs) {
					shared.records.delete(key);
					removed++;
				}
			}
			return removed;
		},
	};
}

interface PendingAskEntry {
	readonly senderSessionId: string;
	targetSessionId: string;
	readonly messageId: string;
	park?: PendingAskPark;
	/** The claim of the reply that holds the route: `sequence + 1`, negated once a handoff may have started. */
	replied?: number;
	replyId?: string;
	endedAt?: number;
}

const plainAsk = (entry: PendingAskEntry): PendingAsk => ({
	senderSessionId: entry.senderSessionId,
	targetSessionId: entry.targetSessionId,
	messageId: entry.messageId,
});

/** The route `claim` names, when it is in the state its kind needs; null when it is not. */
function claimableRoute(asks: PendingAskEntry[], claim: ReplyRouteClaimRequest): PendingAskEntry | null {
	const { route, kind } = claim;
	const entry = asks.find(
		(ask) =>
			ask.targetSessionId === route.replySenderSessionId &&
			ask.senderSessionId === route.replyTargetSessionId &&
			ask.messageId === route.replyTo,
	);
	if (entry === undefined || entry.replied !== undefined) return null;
	return (kind === "reply") === (entry.endedAt === undefined) ? entry : null;
}

function pendingAskStore(asks: PendingAskEntry[], settled: Set<string>, outbox?: OutboxState): PendingAskStore {
	const settledKey = (senderSessionId: string, targetSessionId: string, messageId: string) =>
		JSON.stringify([senderSessionId, targetSessionId, messageId]);
	const invalidPark = (park: PendingAskPark): InvalidStateInput | undefined => {
		if (park.ownerSessionId.length === 0) return invalid("empty-session-id");
		return park.reservationKey.length === 0 ? invalid("empty-reservation-key") : undefined;
	};
	const parkedBy = (ownerSessionId: string, reservationKey: string | undefined) => (entry: PendingAskEntry) =>
		entry.park?.ownerSessionId === ownerSessionId &&
		(reservationKey === undefined || entry.park.reservationKey === reservationKey);
	const invalidRoute = (route: ReplyRoute): InvalidStateInput | undefined => {
		if (route.replySenderSessionId.length === 0 || route.replyTargetSessionId.length === 0) {
			return invalid("empty-session-id");
		}
		return route.replyTo.length === 0 ? invalid("empty-message-id") : undefined;
	};
	const reverseOf = (route: ReplyRoute): number =>
		asks.findIndex(
			(ask) =>
				ask.targetSessionId === route.replySenderSessionId &&
				ask.senderSessionId === route.replyTargetSessionId &&
				ask.messageId === route.replyTo,
		);
	const endWhere = (selects: (ask: PendingAskEntry) => boolean) => {
		const now = Date.now();
		const ended = asks.filter((ask) => selects(ask) && ask.replied === undefined);
		for (const ask of ended) ask.endedAt ??= now;
		return { status: "listed" as const, asks: ended.map(plainAsk) };
	};
	let nextOrder = 1;
	const orders = new WeakMap<object, number>();
	return {
		async record(ask, options) {
			if (ask.senderSessionId.length === 0 || ask.targetSessionId.length === 0) return invalid("empty-session-id");
			if (ask.messageId.length === 0) return invalid("empty-message-id");
			const existingIndex = asks.findIndex(
				(entry) =>
					entry.senderSessionId === ask.senderSessionId &&
					entry.targetSessionId === ask.targetSessionId &&
					entry.messageId === ask.messageId,
			);
			if (settled.has(settledKey(ask.senderSessionId, ask.targetSessionId, ask.messageId)))
				return { status: "settled" };
			if (existingIndex >= 0) {
				if (options?.advanceGeneration === true) {
					const order = nextOrder++;
					orders.set(asks[existingIndex]!, order);
					return { status: "duplicate", order };
				}
				return { status: "duplicate" };
			}
			const created = plainAsk(ask);
			const order = nextOrder++;
			orders.set(created, order);
			asks.push(created);
			return options?.advanceGeneration === true ? { status: "recorded", order } : { status: "recorded" };
		},
		async matchesReply(route) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			if (index < 0) return { status: "no-match" };
			const ask = asks[index]!;
			if (ask.endedAt !== undefined) return { status: "ended" };
			return ask.replied === undefined ? { status: "match" } : { status: "claimed" };
		},
		async clearReply(route) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			// A route a reply holds stays, unsettled.
			if (index >= 0 && asks[index]!.replied !== undefined) return { status: "no-match" };
			settled.add(settledKey(route.replyTargetSessionId, route.replySenderSessionId, route.replyTo));
			if (index < 0) return { status: "no-match" };
			asks.splice(index, 1);
			return { status: "cleared" };
		},
		async heldClaim(route) {
			if (invalidRoute(route) !== undefined) return undefined;
			const index = reverseOf(route);
			const ask = index < 0 ? undefined : asks[index]!;
			if (ask?.replied === undefined || ask.replyId === undefined || Math.abs(ask.replied) < 2) return undefined;
			return { sequence: Math.abs(ask.replied) - 1, replyId: ask.replyId };
		},
		async beginHandoff({ route, sequence, delivery }) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			const record =
				outbox === undefined ? undefined : [...outbox.rows.values()].find((row) => row.sequence === sequence);
			const live =
				record !== undefined &&
				record.messageId === delivery.messageId &&
				record.state === "claimed" &&
				record.claim?.claimantId === delivery.claimantId &&
				record.claim.token === delivery.token;
			const ask = index < 0 ? undefined : asks[index]!;
			if (
				!live ||
				ask === undefined ||
				ask.replyId !== delivery.messageId ||
				(ask.replied !== replyClaimValue(sequence, false) && ask.replied !== replyClaimValue(sequence, true))
			)
				return { status: "refused" };
			ask.replied = replyClaimValue(sequence, true);
			return { status: "handed" };
		},
		async settleClaim({ route, sequence, replyId }) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			const ask = index < 0 ? undefined : asks[index]!;
			if (ask === undefined || ask.replyId !== replyId || ask.replied !== replyClaimValue(sequence, true))
				return { status: "no-match" };
			asks.splice(index, 1);
			settled.add(settledKey(route.replyTargetSessionId, route.replySenderSessionId, route.replyTo));
			return { status: "cleared" };
		},
		async reopenClaim({ route, sequence, replyId }) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			const ask = index < 0 ? undefined : asks[index]!;
			if (ask === undefined || ask.replyId !== replyId || ask.replied !== replyClaimValue(sequence, false))
				return { status: "no-match" };
			delete ask.replied;
			delete ask.replyId;
			return { status: "marked" };
		},
		async settleTerminalClaims() {
			if (outbox === undefined) return { status: "settled", settled: 0, reopened: 0 };
			let settledCount = 0;
			let reopenedCount = 0;
			for (let i = asks.length - 1; i >= 0; i--) {
				const ask = asks[i]!;
				if (ask.replied === undefined || ask.replyId === undefined) continue;
				const seq = Math.abs(ask.replied) - 1;
				const record = outbox.rows.get(ask.replyId);
				if (record === undefined || record.sequence !== seq) continue;
				if (record.state !== "delivered" && record.state !== "failed") continue;
				if (record.state === "failed" && ask.replied > 0) {
					delete ask.replied;
					delete ask.replyId;
					reopenedCount++;
				} else {
					asks.splice(i, 1);
					settled.add(settledKey(ask.senderSessionId, ask.targetSessionId, ask.messageId));
					settledCount++;
				}
			}
			return { status: "settled", settled: settledCount, reopened: reopenedCount };
		},
		async isSettled(route) {
			return settled.has(settledKey(route.replyTargetSessionId, route.replySenderSessionId, route.replyTo));
		},
		async releaseRoute(route, expectedOrder) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			if (index < 0 || asks[index]!.replied !== undefined) return { status: "no-match" };
			if (expectedOrder !== undefined && orders.get(asks[index]!) !== expectedOrder) return { status: "no-match" };
			asks.splice(index, 1);
			return { status: "cleared" };
		},
		async pruneSender(senderSessionId) {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			const before = asks.length;
			const kept = asks.filter((ask) => ask.senderSessionId !== senderSessionId || ask.replied !== undefined);
			asks.splice(0, asks.length, ...kept);
			return { status: "pruned", removed: before - kept.length };
		},
		async takeOpenForSender(senderSessionId) {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			const takes = (ask: PendingAskEntry) =>
				ask.senderSessionId === senderSessionId && ask.replied === undefined && ask.endedAt === undefined;
			const taken = asks.filter(takes);
			asks.splice(0, asks.length, ...asks.filter((ask) => !takes(ask)));
			return { status: "taken", asks: taken.map(plainAsk) };
		},
		async listForSender(senderSessionId) {
			if (senderSessionId.length === 0) return invalid("empty-session-id");
			return {
				status: "listed",
				asks: asks
					.filter((ask) => ask.senderSessionId === senderSessionId && ask.replied === undefined)
					.map(plainAsk),
			};
		},
		async takeForTarget(targetSessionId) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const takes = (ask: PendingAskEntry) => ask.targetSessionId === targetSessionId && ask.replied === undefined;
			const taken = asks.filter(takes);
			asks.splice(0, asks.length, ...asks.filter((ask) => !takes(ask)));
			return { status: "taken", asks: taken.map(plainAsk) };
		},
		async listForTarget(targetSessionId) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			return {
				status: "listed",
				asks: asks
					.filter((ask) => ask.targetSessionId === targetSessionId && ask.replied === undefined)
					.map(plainAsk),
			};
		},
		async parkForTarget(targetSessionId, park) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const bad = invalidPark(park);
			if (bad !== undefined) return bad;
			let parked = 0;
			for (const ask of asks) {
				if (ask.targetSessionId !== targetSessionId) continue;
				ask.park = { ownerSessionId: park.ownerSessionId, reservationKey: park.reservationKey };
				parked++;
			}
			return { status: "parked", parked };
		},
		async rebindParked(park, targetSessionId) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const bad = invalidPark(park);
			if (bad !== undefined) return bad;
			const parked = parkedBy(park.ownerSessionId, park.reservationKey);
			const rebound = asks.filter((ask) => parked(ask) && ask.endedAt === undefined && ask.replied === undefined);
			const result = rebound.map((ask) => ({
				...plainAsk(ask),
				targetSessionId,
				previousTargetSessionId: ask.targetSessionId,
			}));
			for (const ask of rebound) {
				ask.targetSessionId = targetSessionId;
				delete ask.park;
			}
			return { status: "rebound", asks: result };
		},
		async takeParked(ownerSessionId, reservationKey) {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			const parked = parkedBy(ownerSessionId, reservationKey);
			const matches = (ask: PendingAskEntry) => parked(ask) && ask.replied === undefined;
			const taken = asks.filter(matches);
			asks.splice(0, asks.length, ...asks.filter((ask) => !matches(ask)));
			return { status: "taken", asks: taken.map(plainAsk) };
		},
		async endForTarget(targetSessionId) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			return endWhere((ask) => ask.targetSessionId === targetSessionId);
		},
		async endParked(ownerSessionId, reservationKey) {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			return endWhere(parkedBy(ownerSessionId, reservationKey));
		},
		async listEnded(olderThanMs) {
			const now = Date.now();
			return {
				status: "listed",
				asks: asks
					.filter(
						(ask) => ask.endedAt !== undefined && ask.replied === undefined && now - ask.endedAt >= olderThanMs,
					)
					.sort((left, right) => left.endedAt! - right.endedAt!)
					.map(plainAsk),
			};
		},
		async endLost(targetSessionId) {
			if (targetSessionId.length === 0) return invalid("empty-session-id");
			const now = Date.now();
			const marked = asks.filter(
				(ask) =>
					ask.targetSessionId === targetSessionId &&
					ask.park === undefined &&
					ask.replied === undefined &&
					ask.endedAt === undefined,
			);
			for (const ask of marked) ask.endedAt = now;
			return { status: "listed", asks: marked.map(plainAsk) };
		},
		async unmarkEnded(route) {
			const bad = invalidRoute(route);
			if (bad !== undefined) return bad;
			const index = reverseOf(route);
			if (index < 0 || asks[index]!.replied !== undefined) return { status: "no-match" };
			delete asks[index]!.endedAt;
			return { status: "marked" };
		},
		async listParked(ownerSessionId, reservationKey) {
			if (ownerSessionId.length === 0) return invalid("empty-session-id");
			if (reservationKey !== undefined && reservationKey.length === 0) return invalid("empty-reservation-key");
			const parked = parkedBy(ownerSessionId, reservationKey);
			return {
				status: "listed",
				asks: asks.filter((ask) => parked(ask) && ask.replied === undefined).map(plainAsk),
			};
		},
	};
}

interface ReleasedAskEntry {
	readonly ask: ReleasedAsk;
	state: ReleasedAskState;
	replyMessageId?: string;
	claimedAt?: number;
	readonly expiresAt: number;
}

function releasedAskStore(entries: ReleasedAskEntry[]): ReleasedAskStore {
	const invalidKey = (questionId: string, replierSessionId: string): InvalidStateInput | undefined => {
		if (questionId.length === 0) return invalid("empty-message-id");
		return replierSessionId.length === 0 ? invalid("empty-session-id") : undefined;
	};
	const invalidClaim = (claim: ReleasedAskClaim): InvalidStateInput | undefined =>
		invalidKey(claim.questionId, claim.replierSessionId) ??
		(claim.replyMessageId.length === 0 ? invalid("empty-message-id") : undefined);
	const entryOf = (questionId: string, replierSessionId: string): ReleasedAskEntry | undefined =>
		entries.find((entry) => entry.ask.questionId === questionId && entry.ask.replierSessionId === replierSessionId);
	const live = (entry: ReleasedAskEntry | undefined): ReleasedAskEntry | undefined =>
		entry === undefined || (entry.state === "open" && entry.expiresAt <= Date.now()) ? undefined : entry;
	const record = (entry: ReleasedAskEntry): ReleasedAskRecord => ({
		...entry.ask,
		state: entry.state,
		...(entry.replyMessageId === undefined ? {} : { replyMessageId: entry.replyMessageId }),
	});
	const settle = (claim: ReleasedAskClaim, to: ReleasedAskState, from: readonly ReleasedAskState[]) => {
		const entry = entryOf(claim.questionId, claim.replierSessionId);
		if (entry === undefined) return { status: "missing" } as const;
		if (!from.includes(entry.state) || entry.replyMessageId !== claim.replyMessageId)
			return { status: "stale" } as const;
		entry.state = to;
		if (to === "open") delete entry.replyMessageId;
		return { status: "settled" } as const;
	};
	const claimFor = (entry: ReleasedAskEntry, replyMessageId: string) => {
		entry.state = "claimed";
		entry.replyMessageId = replyMessageId;
		entry.claimedAt = Date.now();
		return { status: "claimed", ask: record(entry) } as const;
	};
	return {
		async keep(asks, ttlMs) {
			for (const ask of asks) {
				if (ask.questionId.length === 0) return invalid("empty-message-id");
				if (ask.askerSessionId.length === 0 || ask.replierSessionId.length === 0 || ask.ownerSessionId.length === 0)
					return invalid("empty-session-id");
				if (ask.childName.length === 0) return invalid("empty-child-name");
			}
			let kept = 0;
			for (const ask of asks) {
				if (entryOf(ask.questionId, ask.replierSessionId) !== undefined) continue;
				entries.push({ ask: { ...ask }, state: "open", expiresAt: Date.now() + ttlMs });
				kept++;
			}
			return { status: "kept", kept };
		},
		async lookup(key) {
			const bad = invalidKey(key.questionId, key.replierSessionId);
			if (bad !== undefined) return bad;
			const entry = live(entryOf(key.questionId, key.replierSessionId));
			return entry === undefined ? { status: "missing" } : { status: "found", ask: record(entry) };
		},
		async openForReplier(replierSessionId) {
			if (replierSessionId.length === 0) return invalid("empty-session-id");
			const open = entries.filter(
				(entry) =>
					entry.ask.replierSessionId === replierSessionId && entry.state === "open" && live(entry) !== undefined,
			);
			return { status: "listed", asks: open.map(record) };
		},
		async claim(claim) {
			const bad = invalidClaim(claim);
			if (bad !== undefined) return bad;
			const entry = live(entryOf(claim.questionId, claim.replierSessionId));
			if (entry === undefined) return { status: "missing" };
			if (entry.state === "open") return claimFor(entry, claim.replyMessageId);
			return { status: entry.replyMessageId === claim.replyMessageId ? "claimed" : "taken", ask: record(entry) };
		},
		async supersede(claim) {
			const bad =
				invalidClaim(claim) ?? (claim.staleReplyMessageId.length === 0 ? invalid("empty-message-id") : undefined);
			if (bad !== undefined) return bad;
			const entry = live(entryOf(claim.questionId, claim.replierSessionId));
			if (entry === undefined) return { status: "missing" };
			const stale =
				entry.state === "claimed" &&
				entry.replyMessageId === claim.staleReplyMessageId &&
				ageOf(entry.claimedAt ?? Date.now()) > claim.staleAfterMs;
			if (stale) return claimFor(entry, claim.replyMessageId);
			return { status: entry.replyMessageId === claim.replyMessageId ? "claimed" : "taken", ask: record(entry) };
		},
		async answer(claim) {
			return invalidClaim(claim) ?? settle(claim, "answered", ["claimed", "answered"]);
		},
		async reopen(claim) {
			return invalidClaim(claim) ?? settle(claim, "open", ["claimed"]);
		},
		async prune(olderThanMs) {
			const before = entries.length;
			const kept = entries.filter((entry) => entry.expiresAt + olderThanMs >= Date.now());
			entries.splice(0, entries.length, ...kept);
			return before - kept.length;
		},
	};
}

interface SentRecord {
	readonly digest: string;
	readonly targetIdentity: string;
	readonly questionRoute?: SentQuestionRoute;
	state: SentMessageState;
	readonly recordedAt: number;
}

function sentMessageAuthority(sent: Map<string, SentRecord>): SentMessageAuthority {
	return {
		async reserve(reservation) {
			if (reservation.messageId.length === 0) return invalid("empty-message-id");
			if (reservation.targetIdentity.length === 0) return invalid("empty-target-identity");
			const existing = sent.get(reservation.messageId);
			if (existing !== undefined) {
				return existing.digest === reservation.digest
					? { status: "match", state: existing.state }
					: { status: "conflict" };
			}
			sent.set(reservation.messageId, {
				digest: reservation.digest,
				targetIdentity: reservation.targetIdentity,
				...(reservation.questionRoute === undefined ? {} : { questionRoute: { ...reservation.questionRoute } }),
				state: "reserved",
				recordedAt: Date.now(),
			});
			return { status: "reserved" };
		},
		async accept(key) {
			if (key.messageId.length === 0) return invalid("empty-message-id");
			const existing = sent.get(key.messageId);
			if (existing === undefined) return { status: "missing" };
			if (existing.digest !== key.digest) return { status: "conflict" };
			existing.state = "accepted";
			return { status: "accepted" };
		},
		async lookup(key) {
			if (key.messageId.length === 0) return invalid("empty-message-id");
			const existing = sent.get(key.messageId);
			if (existing === undefined) return { status: "miss" };
			if (existing.digest !== key.digest) return { status: "conflict" };
			return {
				status: "match",
				state: existing.state,
				targetIdentity: existing.targetIdentity,
				...(existing.questionRoute === undefined ? {} : { questionRoute: { ...existing.questionRoute } }),
			};
		},
		async forget(key) {
			if (key.messageId.length === 0) return invalid("empty-message-id");
			const existing = sent.get(key.messageId);
			if (existing === undefined) return { status: "missing" };
			if (existing.digest !== key.digest) return { status: "conflict" };
			sent.delete(key.messageId);
			return { status: "forgotten" };
		},
		async prune(olderThanMs) {
			let removed = 0;
			for (const [messageId, record] of sent) {
				if (ageOf(record.recordedAt) > olderThanMs) {
					sent.delete(messageId);
					removed++;
				}
			}
			return removed;
		},
	};
}

interface KnownRecord {
	readonly session: KnownSession;
	readonly order: number;
	readonly recordedAt: number;
	/** #5154: when its broker was retired before it recorded the session leaving. */
	lostAt?: number;
}

interface BindingRecord {
	readonly returnAddress: string;
	recordedAt: number;
	/** #5607: the claim of the registration that last bound the id, when it gave one. */
	readonly latestClaim?: string;
	/** #5607: the registration that owns the id, its broker, and when that broker last renewed it. */
	owner?: { readonly token: string; readonly brokerId: string; renewedAt: number };
}

function knownSessionStore(
	known: Map<string, KnownRecord>,
	nextOrder: { value: number },
	bindings: Map<string, BindingRecord>,
	presence: MemoryReturnAddressHolders | undefined,
): KnownSessionStore {
	const store: KnownSessionStore = {
		async record(session) {
			if (session.targetIdentity.length === 0) return invalid("empty-target-identity");
			if (session.intercomSessionId.length === 0) return invalid("empty-session-id");
			if (session.group.length === 0) return invalid("empty-group");
			const order = known.get(session.targetIdentity)?.order ?? nextOrder.value++;
			known.set(session.targetIdentity, {
				session: structuredClone({ ...session, groups: [...session.groups] }),
				order,
				recordedAt: Date.now(),
			});
			return { status: "recorded" };
		},
		async lookup(target, retentionMs) {
			if (target.length === 0) return invalid("empty-target");
			const name = target.toLowerCase();
			const sessions = [...known.values()]
				.filter(
					(record) =>
						isLive(record.recordedAt, retentionMs) &&
						(record.session.intercomSessionId === target ||
							record.session.aliasSessionId === target ||
							record.session.atomicSessionId === target ||
							record.session.name?.toLowerCase() === name),
				)
				.sort((left, right) => left.order - right.order)
				.map((record) => ({
					...structuredClone(record.session),
					groups: [...record.session.groups],
					ageMs: ageOf(record.recordedAt),
				}));
			return { status: "found", sessions };
		},
		async bind(intercomSessionId, returnAddress, retentionMs, claim, owner) {
			if (intercomSessionId.length === 0) return invalid("empty-session-id");
			const held = bindings.get(intercomSessionId);
			let holder = held !== undefined && isLive(held.recordedAt, retentionMs) ? held.returnAddress : undefined;
			if (holder === undefined) {
				const earliest = [...known.values()]
					.filter(
						(record) =>
							record.session.intercomSessionId === intercomSessionId && isLive(record.recordedAt, retentionMs),
					)
					.sort((left, right) => left.order - right.order)[0];
				holder = earliest === undefined ? returnAddress : (earliest.session.atomicSessionId ?? "");
			}
			if (holder !== returnAddress) {
				if (held?.returnAddress !== holder)
					bindings.set(intercomSessionId, { returnAddress: holder, recordedAt: Date.now() });
				return { status: "refused", returnAddress: holder };
			}
			const current = bindings.get(intercomSessionId)?.owner;
			if (
				owner !== undefined &&
				current !== undefined &&
				current.token !== owner.token &&
				isLive(current.renewedAt, owner.staleAfterMs)
			)
				return { status: "held", ownerBroker: current.brokerId };
			bindings.set(intercomSessionId, {
				returnAddress,
				recordedAt: Date.now(),
				...(claim === undefined ? {} : { latestClaim: claim }),
				...(owner !== undefined
					? { owner: { token: owner.token, brokerId: owner.brokerId, renewedAt: Date.now() } }
					: current !== undefined
						? { owner: current }
						: {}),
			});
			return { status: "bound" };
		},
		owners: {
			async release({ intercomSessionId, token }) {
				const held = bindings.get(intercomSessionId);
				if (held?.owner?.token === token) delete held.owner;
			},
			async renew(ownerships) {
				const renewed: KnownSessionOwnership[] = [];
				for (const { intercomSessionId, token } of ownerships) {
					const held = bindings.get(intercomSessionId);
					if (held?.owner?.token !== token) continue;
					held.owner.renewedAt = Date.now();
					held.recordedAt = Date.now();
					renewed.push({ intercomSessionId, token });
				}
				return renewed;
			},
			async retireBroker(brokerId) {
				for (const held of bindings.values()) if (held.owner?.brokerId === brokerId) delete held.owner;
			},
			async ownerOf(intercomSessionId) {
				const owner = bindings.get(intercomSessionId)?.owner;
				return owner === undefined
					? undefined
					: { token: owner.token, brokerId: owner.brokerId, ageMs: ageOf(owner.renewedAt) };
			},
		},
		...(presence === undefined
			? {}
			: {
					async reclaim(request) {
						if (request.intercomSessionId.length === 0 || request.freshId.length === 0)
							return invalid("empty-session-id");
						const held = bindings.get(request.intercomSessionId);
						const elsewhere = presence(request.returnAddress, request.presenceStaleAfterMs).some(
							(holder) => holder !== request.brokerId,
						);
						const { owner } = request;
						const ownedElsewhere =
							owner !== undefined &&
							held?.owner !== undefined &&
							held.owner.token !== owner.token &&
							isLive(held.owner.renewedAt, owner.staleAfterMs);
						if (
							held !== undefined &&
							isLive(held.recordedAt, request.retentionMs) &&
							held.returnAddress === request.returnAddress &&
							held.latestClaim === request.claim &&
							!elsewhere &&
							!ownedElsewhere
						) {
							held.recordedAt = Date.now();
							if (owner !== undefined)
								held.owner = { token: owner.token, brokerId: owner.brokerId, renewedAt: Date.now() };
							return { status: "kept" };
						}
						if (owner !== undefined && held?.owner?.token === owner.token) delete held.owner;
						return {
							status: "fresh",
							binding: await store.bind(
								request.freshId,
								request.returnAddress,
								request.retentionMs,
								undefined,
								owner,
							),
						};
					},
				}),
		async binding(intercomSessionId, retentionMs) {
			if (intercomSessionId.length === 0) return invalid("empty-session-id");
			const held = bindings.get(intercomSessionId);
			return held === undefined || !isLive(held.recordedAt, retentionMs)
				? { status: "unbound" }
				: { status: "bound", returnAddress: held.returnAddress };
		},
		async prune(olderThanMs) {
			for (const [id, binding] of bindings) if (ageOf(binding.recordedAt) > olderThanMs) bindings.delete(id);
			let removed = 0;
			for (const [identity, record] of known) {
				if (ageOf(record.recordedAt) > olderThanMs) {
					known.delete(identity);
					removed++;
				}
			}
			return removed;
		},
		async markLost(targetIdentities) {
			for (const identity of targetIdentities) {
				const record = known.get(identity);
				if (record !== undefined && record.lostAt === undefined) record.lostAt = Date.now();
			}
		},
		async listLost(olderThanMs) {
			return [...known.values()]
				.filter((record) => record.lostAt !== undefined && ageOf(record.lostAt) >= olderThanMs)
				.sort((left, right) => left.order - right.order)
				.map((record) => ({
					...structuredClone(record.session),
					groups: [...record.session.groups],
					ageMs: ageOf(record.recordedAt),
				}));
		},
	};
	return store;
}

function sharedFixture<Store>(connect: () => Store): Promise<SharedStoreFixture<Store>> {
	return Promise.resolve({ connect: async () => connect(), close: async () => {} });
}

export async function openMemoryLeaseStoreFixture(): Promise<
	SharedStoreFixture<BrokerLeaseStore> & {
		readonly presenceHolder: MemoryPresenceHolder;
		readonly returnAddressHolders: MemoryReturnAddressHolders;
	}
> {
	const records = new Map<string, LeaseRecord>();
	const nextOrder = { value: 1 };
	const presenceHolder: MemoryPresenceHolder = (targetIdentity, staleAfterMs) => {
		const holder = records.get(JSON.stringify(["presence", targetIdentity]))?.holder;
		return holder !== undefined && isLive(holder.renewedAt, staleAfterMs) ? holder.holderId : undefined;
	};
	const returnAddressHolders: MemoryReturnAddressHolders = (returnAddress, staleAfterMs) => {
		// Keys are `["presence", identity]`; every identity of the return address starts `["return",<address>,`.
		const start = JSON.stringify(["presence", `${JSON.stringify(["return", returnAddress]).slice(0, -1)},`]).slice(
			0,
			-2,
		);
		return [...records.entries()].flatMap(([key, record]) =>
			key.startsWith(start) && record.holder !== undefined && isLive(record.holder.renewedAt, staleAfterMs)
				? [record.holder.holderId]
				: [],
		);
	};
	return { ...(await sharedFixture(() => leaseStore(records, nextOrder))), presenceHolder, returnAddressHolders };
}

/**
 * `presence`: the lease fixture whose presence leases `enqueue` reads for `wakeHostWithinMs`, and `wake`, the hint it
 * sends the broker they name (#5607).
 */
export function openMemoryOutboxFixture(
	presence?: MemoryPresenceHolder,
	wake?: MemoryOutboxWake,
): Promise<SharedStoreFixture<OutboxStore>> {
	const shared: OutboxState = { rows: new Map(), nextSequence: 1 };
	return sharedFixture(() => outboxStore(shared, presence, wake));
}

export function openMemoryHeldSendFixture(): Promise<SharedStoreFixture<HeldSendStore>> {
	const held = new Map<string, HeldSend>();
	return sharedFixture(() => heldSendStore(held));
}

export function openMemoryRestoringReservationFixture(): Promise<SharedStoreFixture<RestoringReservationStore>> {
	const shared: ReservationState = { records: new Map(), nextOrder: 1, nextToken: 1 };
	return sharedFixture(() => restoringReservationStore(shared));
}

export function openMemoryPendingAskFixture(): Promise<SharedStoreFixture<PendingAskStore>> {
	const asks: PendingAskEntry[] = [];
	const settled = new Set<string>();
	return sharedFixture(() => pendingAskStore(asks, settled));
}

/** An outbox and the ask routes its replies claim, sharing one state, as one database holds both. */
export interface ReplyRouteStores {
	readonly outbox: OutboxStore;
	readonly pendingAsks: PendingAskStore;
}

export function openMemoryReplyRouteFixture(): Promise<SharedStoreFixture<ReplyRouteStores>> {
	const asks: PendingAskEntry[] = [];
	const settled = new Set<string>();
	const rows: OutboxState = { rows: new Map(), nextSequence: 1 };
	return sharedFixture(() => ({
		outbox: outboxStore(rows, undefined, undefined, asks),
		pendingAsks: pendingAskStore(asks, settled, rows),
	}));
}

/**
 * The outbox and pending-ask fixtures of one broker state, sharing what one database holds for both: a reply's claim on
 * its route is written with its row. `presence` and `wake` as for {@link openMemoryOutboxFixture}.
 */
export async function openMemoryReplyRouteFixtures(
	presence?: MemoryPresenceHolder,
	wake?: MemoryOutboxWake,
): Promise<{
	readonly outbox: SharedStoreFixture<OutboxStore>;
	readonly pendingAsks: SharedStoreFixture<PendingAskStore>;
}> {
	const asks: PendingAskEntry[] = [];
	const settled = new Set<string>();
	const rows: OutboxState = { rows: new Map(), nextSequence: 1 };
	return {
		outbox: await sharedFixture(() => outboxStore(rows, presence, wake, asks)),
		pendingAsks: await sharedFixture(() => pendingAskStore(asks, settled, rows)),
	};
}

export function openMemoryReleasedAskFixture(): Promise<SharedStoreFixture<ReleasedAskStore>> {
	const entries: ReleasedAskEntry[] = [];
	return sharedFixture(() => releasedAskStore(entries));
}

export function openMemorySentMessageFixture(): Promise<SharedStoreFixture<SentMessageAuthority>> {
	const sent = new Map<string, SentRecord>();
	return sharedFixture(() => sentMessageAuthority(sent));
}

/** `presence`: the lease fixture whose presence leases `reclaim` reads; without it the store has no `reclaim` (#5607). */
export function openMemoryKnownSessionFixture(
	presence?: MemoryReturnAddressHolders,
): Promise<SharedStoreFixture<KnownSessionStore>> {
	const known = new Map<string, KnownRecord>();
	const nextOrder = { value: 1 };
	const bindings = new Map<string, BindingRecord>();
	return sharedFixture(() => knownSessionStore(known, nextOrder, bindings, presence));
}

interface MemorySubscription {
	readonly brokerId: string;
	readonly listener: WakeUpListener;
	readonly connection: MemoryConnection;
	open: boolean;
}

interface MemoryConnection {
	open: boolean;
	readonly subscriptions: Set<MemorySubscription>;
}

export function openMemoryWakeUpBusFixture(): Promise<WakeUpBusFixture> {
	const subscriptions = new Set<MemorySubscription>();
	const connections = new Map<WakeUpBus, MemoryConnection>();
	const deliver = (subscription: MemorySubscription, event: WakeUpEvent): void => {
		queueMicrotask(() => {
			if (subscription.open) subscription.listener(structuredClone(event));
		});
	};
	const closeSubscription = (subscription: MemorySubscription): void => {
		subscription.open = false;
		subscriptions.delete(subscription);
		subscription.connection.subscriptions.delete(subscription);
	};
	const connect = async (): Promise<WakeUpBus> => {
		const connection: MemoryConnection = { open: true, subscriptions: new Set() };
		const bus: WakeUpBus = {
			async publish(hint) {
				if (hint.brokerId.length === 0) return { status: "invalid", reason: "empty-broker-id" };
				if (!connection.open) return { status: "unavailable" };
				for (const subscription of subscriptions) {
					if (subscription.brokerId === hint.brokerId) deliver(subscription, { kind: "hint", hint });
				}
				return { status: "published" };
			},
			async subscribe(brokerId, listener) {
				if (brokerId.length === 0) return { status: "invalid", reason: "empty-broker-id" };
				if (!connection.open) return { status: "unavailable" };
				const subscription: MemorySubscription = { brokerId, listener, connection, open: true };
				subscriptions.add(subscription);
				connection.subscriptions.add(subscription);
				deliver(subscription, { kind: "resync", cause: "subscribed" });
				return {
					status: "subscribed",
					subscription: { brokerId, close: async () => closeSubscription(subscription) },
				};
			},
			async close() {
				connection.open = false;
				for (const subscription of [...connection.subscriptions]) closeSubscription(subscription);
			},
		};
		connections.set(bus, connection);
		return bus;
	};
	return Promise.resolve({
		connect,
		async interrupt(bus) {
			for (const subscription of connections.get(bus)?.subscriptions ?? []) {
				deliver(subscription, { kind: "resync", cause: "reconnected" });
			}
		},
		async close() {
			for (const bus of connections.keys()) await bus.close();
		},
	});
}
