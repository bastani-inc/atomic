import type net from "node:net";
import { hasGroup } from "../group.js";
import type { DeliveryFailureReasonCode } from "../types.js";
import { type HoldSender, holdAdmitsSender } from "./group-membership.js";
import { type IntercomRecipientGoneError, SubagentRecipientOwnerSuspendedError } from "./recipient-gone-errors.js";
import { ReleasedChildReservationError } from "./released-child-errors.js";
import { isReleasedReservationKey, normalizeReservationTarget, releasedReservationKey } from "./released-children.js";

/** How long the broker holds a send for a subagent that is being restored; matches its owner's own wait (#3760). */
export const RESTORING_RECIPIENT_HOLD_MS = 20_000;
/** The most a send can be held in total once its owner confirms it is waking the subagent, counted from the send's admission (#4326). */
export const RESTORING_RECIPIENT_HOLD_MAX_MS = 120_000;
/**
 * The longest an owner may have a send held for a subagent that is starting: launching, resuming or relaunching. Its
 * start, a retry of a stalled start included, may take that long on a busy host; the owner ends the hold sooner when
 * the start fails, telling the held senders why.
 */
export const STARTING_RECIPIENT_HOLD_MAX_MS = 60 * 60_000;
/** A reservation covers the child's name plus its Atomic session id and its pre-restart Intercom id. */
const MAX_RESERVED_TARGETS = 8;
const MAX_HELD_SENDS = 256;
/**
 * The most released-child reservations kept for owners that disconnected, across the broker (#4639); the oldest is
 * forgotten first.
 */
export const ORPHANED_RESERVATIONS_MAX = 4_096;

/** A send the broker is holding for a subagent that is being restored. */
export interface HeldSend {
	readonly socket: net.Socket;
	readonly senderId: string;
	readonly messageId: string;
	readonly attemptId?: string;
	/** #5999: the sender's host-owned return address, by which a sender that reconnected is still told about it. */
	readonly senderReturnAddress?: string;
	/** The original send frame, dispatched again once the hold ends. */
	readonly clientMessage: { readonly type: string; readonly to: string } & Record<string, unknown>;
}

/** The owner to tell that a send now waits for its released child (#4326). */
export interface RestoringRecipientWake {
	readonly ownerSessionId: string;
	readonly childName: string;
	/** Present for a reservation made under a supervisor capability; absent for one made by child name. */
	readonly capability?: string;
}

export type RestoringRecipientAdmission =
	| { readonly kind: "none" }
	| { readonly kind: "held"; readonly timeoutMs: number; readonly wake?: RestoringRecipientWake }
	| {
			readonly kind: "refused";
			readonly reason: string;
			readonly reasonCode?: DeliveryFailureReasonCode;
			/** #4639: the typed refusal, when there is one; its message is `reason`. */
			readonly error?: IntercomRecipientGoneError;
	  };

/** One reservation as `RestoringRecipients.active` reports it; `gone` is the formatted gone refusal. */
export interface RestoringReservationSnapshot {
	readonly capability: string;
	readonly ownerSessionId: string;
	readonly childName: string;
	readonly group: string;
	readonly aliases: readonly string[];
	readonly dormant: boolean;
	readonly wake: boolean;
	readonly gone?: string;
}

/** A held send whose hold the owner's wake confirmation lengthened, with the time it now has left. */
export interface ExtendedHold {
	readonly held: HeldSend;
	readonly timeoutMs: number;
}

interface HeldEntry {
	timer: ReturnType<typeof setTimeout> | undefined;
	readonly admittedAt: number;
	reservation: Reservation;
}

interface Reservation {
	readonly key: string;
	releaseOrder?: number;
	ownerSessionId: string;
	readonly childName: string;
	group: string;
	/**
	 * Made by a session that is only keeping the child addressable until the session that will really restore it
	 * is back, such as the owner of a released child. The restoring supervisor of the same child and group takes it
	 * over with its held sends.
	 */
	dormant: boolean;
	/** The child is released, not being restored: the first send held tells its owner to wake it (#4326). */
	wake: boolean;
	/** The owner already confirmed the wake of the sends held now, so their hold was extended once (#4326). */
	extended: boolean;
	/** How long a send waits for the child: an owner starting the child holds sends until its start can end. */
	holdMs: number;
	/** The child is starting (launching, resuming or relaunching), not being restored after a restart. */
	starting: boolean;
	readonly targets: Set<string>;
	/** Set once the owner reports the child gone; held and later senders get this refusal. */
	gone?: string;
	readonly held: Map<HeldSend, HeldEntry>;
}

export interface RestoringRecipientSizes {
	readonly reservations: number;
	readonly byTarget: number;
	readonly byTargetMembers: number;
	readonly byChild: number;
	readonly byOwner: number;
	readonly withHeld: number;
	readonly heldSends: number;
	readonly timers: number;
}

export interface ReserveOptions {
	readonly releaseOrder?: number;
	readonly dormant?: boolean;
	readonly wake?: boolean;
	/** The aliases given are all the child has, not additions to those reserved before. */
	readonly replaceAliases?: boolean;
	/**
	 * The child is starting, and a send waits for it up to this long (at most {@link STARTING_RECIPIENT_HOLD_MAX_MS})
	 * instead of {@link RESTORING_RECIPIENT_HOLD_MS}.
	 */
	readonly holdMs?: number;
}

/** The hold a reservation gives each send: the owner's, for a starting child, within the broker's bounds. */
function reservationHoldMs(options: ReserveOptions): number {
	const requested = options.holdMs;
	if (requested === undefined || !Number.isFinite(requested)) return RESTORING_RECIPIENT_HOLD_MS;
	return Math.min(Math.max(Math.trunc(requested), RESTORING_RECIPIENT_HOLD_MS), STARTING_RECIPIENT_HOLD_MAX_MS);
}

/** The owner-suspended refusal of a send to a released child whose owner is away (#4639). */
function ownerSuspended(reservation: Reservation, held: Pick<HeldSend, "clientMessage">): IntercomRecipientGoneError {
	return new SubagentRecipientOwnerSuspendedError({
		target: held.clientMessage.to.trim(),
		childName: reservation.childName,
	});
}

const normalizeTarget = normalizeReservationTarget;

export function restoringRecipientRetryReason(childName: string, starting = false): string {
	return starting
		? `Subagent \`${childName}\` is still starting and has not registered on Intercom yet. The message was not sent; try again shortly.`
		: `Subagent \`${childName}\` is still being restored after the restart. The message was not sent; try again shortly.`;
}

export function goneRecipientReason(childName: string, reason: string): string {
	return `Subagent \`${childName}\` did not survive the restart and is gone${reason.trim() ? `: ${reason.trim()}` : ""}. The message was not sent; launch a fresh subagent if its work is still needed.`;
}

const RESTORING_RECIPIENT_GONE_REASON_MAX = 1_000;

/** At most `max` UTF-16 units of `reason`, never ending in half of a surrogate pair (#5097). */
function boundedReason(reason: string): string {
	const lead = reason.charCodeAt(RESTORING_RECIPIENT_GONE_REASON_MAX - 1);
	const end = lead >= 0xd800 && lead <= 0xdbff ? RESTORING_RECIPIENT_GONE_REASON_MAX - 1 : RESTORING_RECIPIENT_GONE_REASON_MAX;
	return reason.slice(0, end);
}

/**
 * The reasons an owner gave for ending a reservation, bounded for the broker to keep. A blank refusal is none. The
 * broker cannot load `@bastani/atomic`, whose `sliceHead` cuts text this way for the extensions.
 */
export function boundedReleaseReasons(
	gone: string | undefined,
	refusal: string | undefined,
): { readonly gone: string | undefined; readonly refusal: string | undefined } {
	return {
		gone: gone === undefined ? undefined : boundedReason(gone),
		refusal: refusal?.trim() ? boundedReason(refusal) : undefined,
	};
}

/** Why a send held for a reservation was refused or timed out: a parked released child is never woken for it. */
export function unrestoredReasonCode(reservationKey: string, wake: boolean): DeliveryFailureReasonCode {
	return isReleasedReservationKey(reservationKey) && !wake ? "recipient_parked" : "recipient_not_restored";
}

const addToIndex = <Key, Value>(index: Map<Key, Set<Value>>, key: Key, value: Value): void => {
	const members = index.get(key);
	if (members === undefined) index.set(key, new Set([value]));
	else members.add(value);
};

const removeFromIndex = <Key, Value>(index: Map<Key, Set<Value>>, key: Key, value: Value): void => {
	const members = index.get(key);
	if (members === undefined) return;
	members.delete(value);
	if (members.size === 0) index.delete(key);
};

/**
 * Broker-side holds for background subagents that their owner is restoring after a restart (#3760).
 *
 * The owner reserves the child's targets (its name, Atomic session id and pre-restart Intercom id) under the
 * supervisor capability it was issued for that child, or, for a released child, under its name for the whole
 * connection; only that names the child, and the extra targets are ids, never names. While a send by any sender
 * in the child's group finds no live session, it is held instead of failing with `Session not found`. A hold ends
 * in exactly one way: the child registers and every held send is dispatched again, once and in order; the owner
 * reports the child gone and held and later senders get the gone refusal; or the hold times out and the sender
 * is told to try again. Reservations end when their owner disconnects, except a released child's, which is kept for the
 * owner's host session until it is back (#4639; see {@link dropOwner}).
 *
 * A reservation can start before the restore does: a resumed session reserves its recorded children at session
 * start. The restoring supervisor's own reservation of the same child then takes the earlier one over, so a send is
 * held from the first moment until the child is back, without a gap.
 *
 * Targets, child names and owners are indexed, so admitting a send, reserving and dropping an owner cost what
 * they touch, not the number of reservations.
 */
export class RestoringRecipients {
	private readonly reservations = new Map<string, Reservation>();
	private readonly byTarget = new Map<string, Set<Reservation>>();
	private readonly byChild = new Map<string, Set<Reservation>>();
	private readonly byOwner = new Map<string, Set<Reservation>>();
	private readonly withHeld = new Set<Reservation>();
	/**
	 * #4639: released-child reservations whose owner's connection closed, oldest first, each with the owner's host
	 * session (its return address). An orphan goes on holding sends, waking nobody, until a session of that host session
	 * takes it over.
	 */
	private readonly orphans = new Map<Reservation, string>();
	private heldTotal = 0;
	private liveTimers = 0;

	constructor(
		private readonly onExpired: (
			held: HeldSend,
			reason: string,
			reasonCode: DeliveryFailureReasonCode,
			error?: IntercomRecipientGoneError,
		) => void,
		private readonly orphansMax = ORPHANED_RESERVATIONS_MAX,
	) {}

	/** Reservations kept for owners that disconnected (#4639). */
	get orphanCount(): number {
		return this.orphans.size;
	}

	/** Reservations in force, including gone markers. */
	get size(): number {
		return this.reservations.size;
	}

	/** Sends held now, across every reservation. */
	get heldSendCount(): number {
		return this.heldTotal;
	}

	sizes(): RestoringRecipientSizes {
		let byTargetMembers = 0;
		for (const members of this.byTarget.values()) byTargetMembers += members.size;
		return {
			reservations: this.reservations.size,
			byTarget: this.byTarget.size,
			byTargetMembers,
			byChild: this.byChild.size,
			byOwner: this.byOwner.size,
			withHeld: this.withHeld.size,
			heldSends: this.heldTotal,
			timers: this.liveTimers,
		};
	}

	/** #5352: whether `ownerSessionId` still holds the reservation under `key` here (not released, taken or replaced). */
	holds(key: string, ownerSessionId: string): boolean {
		return this.reservations.get(key)?.ownerSessionId === ownerSessionId;
	}

	/** A diagnostic check only: never adopts an orphan, wakes the child, or extends held sends. */
	isCurrentRelease(childName: string, owner: string, order: number): boolean {
		const held = this.reservations.get(releasedReservationKey(childName));
		return held !== undefined && held.ownerSessionId === owner && held.wake && held.gone === undefined && !this.orphans.has(held) && held.releaseOrder === order;
	}

	releasedOwner(childName: string): string | undefined {
		return this.reservations.get(releasedReservationKey(childName))?.ownerSessionId;
	}

	/**
	 * #4639: the session `ownerSessionId`, whose host session is `returnAddress`, comes back for the released children
	 * it kept before its connection closed: every orphaned reservation of that host session becomes its own again. The
	 * sends held for them wait for its next reservation, which asks it to wake the child.
	 */
	adoptOrphans(ownerSessionId: string, returnAddress: string | undefined): void {
		for (const [reservation, host] of [...this.orphans]) {
			if (host !== returnAddress) continue;
			this.orphans.delete(reservation);
			removeFromIndex(this.byOwner, reservation.ownerSessionId, reservation);
			delete reservation.releaseOrder;
			reservation.ownerSessionId = ownerSessionId;
			addToIndex(this.byOwner, ownerSessionId, reservation);
			// Nobody was asked to wake the child for the sends held meanwhile: the owner's next reservation asks.
			reservation.wake = false;
			reservation.extended = false;
		}
	}

	/**
	 * Reserve, or add targets to, the reservation for the child this capability authorizes. `group` is normalized.
	 * A `dormant` reservation may be taken over by the supervisor that restores the child. Returns the wake to ask
	 * of the owner when this makes sends that were already held wakeable.
	 */
	reserve(
		key: string,
		ownerSessionId: string,
		childName: string,
		group: string,
		aliases: readonly string[],
		options: ReserveOptions = {},
	): RestoringRecipientWake | undefined {
		const dormant = options.dormant === true;
		const wake = options.wake === true;
		const childTarget = normalizeTarget(childName);
		const existing = this.reservations.get(key);
		const displaced = existing !== undefined && existing.ownerSessionId !== ownerSessionId ? existing : undefined;
		if (displaced !== undefined && isReleasedReservationKey(key)) {
			throw new ReleasedChildReservationError({ code: "not_owner", childName });
		}
		const kept = displaced === undefined ? existing : undefined;
		const wasWakeable = kept?.wake === true;
		let reservation = kept;
		if (reservation === undefined) {
			const created: Reservation = {
				key,
				ownerSessionId,
				childName,
				group,
				dormant,
				wake,
				extended: false,
				holdMs: reservationHoldMs(options),
				starting: options.holdMs !== undefined,
				targets: new Set([childTarget]),
				held: new Map(),
			};
			reservation = created;
			// A newer restoration of the same child replaces its owner's earlier reservation, gone marker included,
			// and a dormant owner's reservation of that child and group, whoever restores it.
			for (const previous of [...(this.byChild.get(childTarget) ?? [])]) {
				if (previous !== displaced && previous.ownerSessionId !== ownerSessionId && !(previous.dormant && previous.group === group))
					continue;
				this.forget(previous);
				for (const target of previous.targets) created.targets.add(target);
				for (const [held, entry] of previous.held) {
					entry.reservation = created;
					created.held.set(held, entry);
				}
				created.extended = created.extended || previous.extended;
				if (previous.held.size > 0) this.withHeld.delete(previous);
			}
			if (created.held.size > 0) this.withHeld.add(created);
			this.reservations.set(key, created);
			addToIndex(this.byChild, childTarget, created);
			addToIndex(this.byOwner, ownerSessionId, created);
			for (const target of created.targets) addToIndex(this.byTarget, target, created);
		}
		if (options.releaseOrder !== undefined) reservation.releaseOrder = options.releaseOrder;
		else delete reservation.releaseOrder;
		reservation.group = group;
		reservation.dormant = dormant;
		reservation.wake = wake;
		reservation.holdMs = reservationHoldMs(options);
		reservation.starting = options.holdMs !== undefined;
		if (options.replaceAliases === true && kept !== undefined) this.dropAliases(reservation, childTarget);
		for (const alias of aliases) {
			const target = normalizeTarget(alias);
			if (target && reservation.targets.size < MAX_RESERVED_TARGETS && !reservation.targets.has(target)) {
				reservation.targets.add(target);
				addToIndex(this.byTarget, target, reservation);
			}
		}
		if (!wake || wasWakeable || reservation.held.size === 0) return undefined;
		reservation.extended = false;
		return this.wakeOf(reservation);
	}

	/**
	 * #5999: whether a reservation `sender` may be held by answers to `target`, without holding anything: `gone` for one
	 * its owner reported gone, `active` for one that holds sends.
	 */
	peek(target: string, sender: HoldSender): "none" | "active" | "gone" {
		for (const candidate of this.byTarget.get(normalizeTarget(target)) ?? []) {
			if (candidate.ownerSessionId !== sender.id && !holdAdmitsSender(sender, candidate.group)) continue;
			return candidate.gone === undefined ? "active" : "gone";
		}
		return "none";
	}

	/**
	 * #4326: decide a send whose recipient is live again while a send from the same sender is still held for it. It is held
	 * behind that send, on the reservation that holds it, as `admit` would hold it there (refused at capacity or when its
	 * client cannot wait), and nothing is woken. Undefined when no reservation for `target` this sender may be held by
	 * holds one of its sends: it is delivered as usual.
	 */
	admitBehind(
		target: string,
		sender: HoldSender,
		held: HeldSend,
		canHold: boolean,
	): Exclude<RestoringRecipientAdmission, { kind: "none" }> | undefined {
		for (const candidate of this.byTarget.get(normalizeTarget(target)) ?? []) {
			if (candidate.ownerSessionId !== sender.id && !holdAdmitsSender(sender, candidate.group)) continue;
			if (candidate.gone !== undefined) continue;
			for (const earlier of candidate.held.keys()) {
				if (earlier.senderId === held.senderId) return this.holdOn(candidate, held, canHold);
			}
		}
		return undefined;
	}

	/**
	 * Decide a send that found no live recipient. `canHold` is false for clients that cannot wait past their
	 * ordinary acknowledgement timeout; they are told to try again instead of being held.
	 */
	admit(
		target: string,
		sender: HoldSender,
		held: HeldSend,
		canHold: boolean,
	): RestoringRecipientAdmission {
		const candidates = this.byTarget.get(normalizeTarget(target));
		if (candidates === undefined) return { kind: "none" };
		let reservation: Reservation | undefined;
		for (const candidate of candidates) {
			if (candidate.ownerSessionId !== sender.id && !holdAdmitsSender(sender, candidate.group)) continue;
			reservation = candidate;
			break;
		}
		if (reservation === undefined) return { kind: "none" };
		if (reservation.gone !== undefined) return { kind: "refused", reason: reservation.gone };
		return this.holdOn(reservation, held, canHold);
	}

	/** Hold `held` for `reservation`, or refuse it when its client cannot wait or the reservation holds all it may. */
	private holdOn(
		reservation: Reservation,
		held: HeldSend,
		canHold: boolean,
	): Exclude<RestoringRecipientAdmission, { kind: "none" }> {
		const orphaned = this.orphans.has(reservation);
		if (orphaned && (!canHold || reservation.held.size >= MAX_HELD_SENDS)) {
			const error = ownerSuspended(reservation, held);
			return { kind: "refused", reason: error.message, error };
		}
		if (!canHold || reservation.held.size >= MAX_HELD_SENDS) {
			return {
				kind: "refused",
				reason: restoringRecipientRetryReason(reservation.childName, reservation.starting),
				reasonCode: unrestoredReasonCode(reservation.key, reservation.wake),
			};
		}
		const wake =
			reservation.wake && !orphaned && reservation.held.size === 0
				? this.wakeOf(reservation)
				: undefined;
		if (reservation.held.size === 0) reservation.extended = false;
		const entry: HeldEntry = { timer: undefined, admittedAt: Date.now(), reservation };
		this.arm(held, entry, reservation.holdMs);
		reservation.held.set(held, entry);
		this.withHeld.add(reservation);
		this.heldTotal += 1;
		return { kind: "held", timeoutMs: reservation.holdMs, ...(wake === undefined ? {} : { wake }) };
	}

	/**
	 * The owner confirms it is waking this released child: every send held for it now may wait until
	 * `RESTORING_RECIPIENT_HOLD_MAX_MS` after its admission, once per wake. Undefined when this owner holds no
	 * reservation for the child; empty when this wake was already confirmed.
	 */
	extendHolds(childName: string, ownerSessionId: string): ExtendedHold[] | undefined {
		const reservation = this.reservations.get(releasedReservationKey(childName));
		if (reservation === undefined || reservation.ownerSessionId !== ownerSessionId) return undefined;
		if (reservation.extended || reservation.held.size === 0) return [];
		reservation.extended = true;
		const now = Date.now();
		const extended: ExtendedHold[] = [];
		for (const [held, entry] of reservation.held) {
			const remaining = Math.max(0, entry.admittedAt + RESTORING_RECIPIENT_HOLD_MAX_MS - now);
			this.disarm(entry);
			this.arm(held, entry, remaining);
			extended.push({ held, timeoutMs: remaining });
		}
		return extended;
	}

	/**
	 * A child registered: end the reservation `capability` names, when given, and return the sends held for it, in
	 * the order they arrived. Each is routed again as it was addressed, so it reaches the child only through a name
	 * or id the child really registered with, never merely because the owner listed it as an alias.
	 *
	 * `registered` names the child that registered. A dormant reservation of that child and group that no
	 * restoring supervisor took over (it restored the child without reserving first) ends with it too. A released
	 * child's reservation ends only when `authorizedBy`, the supervisor whose capability the registering session
	 * proved, is the session that owns it; sharing the child's name and group proves nothing.
	 */
	consume(
		capability: string | undefined,
		registered?: {
			readonly childName: string;
			readonly groups: ReadonlySet<string>;
			readonly authorizedBy?: string;
		},
	): HeldSend[] {
		const held: HeldSend[] = [];
		const reservation = capability === undefined ? undefined : this.reservations.get(capability);
		if (reservation !== undefined && reservation.gone === undefined) {
			this.forget(reservation);
			held.push(...this.take(reservation));
		}
		if (registered === undefined) return held;
		const name = normalizeTarget(registered.childName);
		for (const orphan of [...(this.byChild.get(name) ?? [])]) {
			const takenByRegistration = isReleasedReservationKey(orphan.key)
				? orphan.ownerSessionId === registered.authorizedBy
				: orphan.dormant && capability !== undefined;
			if (!takenByRegistration || orphan.gone !== undefined) continue;
			if (!hasGroup(registered.groups, orphan.group)) continue;
			this.forget(orphan);
			held.push(...this.take(orphan));
		}
		return held;
	}

	/**
	 * The owner ended its reservation. With `goneReason` the reservation stays as a gone marker and the held
	 * sends are returned with the gone refusal. Without it the reservation ends: the held sends are returned with
	 * the owner's `refusal` when it gave one (the child is coming back elsewhere), otherwise for ordinary routing.
	 * Undefined when this owner holds no such reservation.
	 */
	release(
		key: string,
		ownerSessionId: string,
		goneReason: string | undefined,
		refusal?: string,
	): { readonly held: HeldSend[]; readonly gone?: string; readonly refusal?: string } | undefined {
		const reservation = this.reservations.get(key);
		if (reservation === undefined || reservation.ownerSessionId !== ownerSessionId) return undefined;
		const held = this.take(reservation);
		if (goneReason === undefined) {
			this.forget(reservation);
			return refusal === undefined ? { held } : { held, refusal };
		}
		reservation.gone = goneRecipientReason(reservation.childName, goneReason);
		return { held, gone: reservation.gone };
	}

	/** #5999: the child `ownerSessionId`'s reservation `key` holds sends for, if it holds one. */
	childOf(key: string, ownerSessionId: string): string | undefined {
		const reservation = this.reservations.get(key);
		return reservation?.ownerSessionId === ownerSessionId ? reservation.childName : undefined;
	}

	/**
	 * The owner disconnected: end its reservations and return their held sends for ordinary routing. #4639: given the
	 * owner's host session (`returnAddress`), its released children are kept instead, holding sends, until a session of
	 * that host session takes them over ({@link adoptOrphans}) or they are forgotten as the oldest beyond
	 * {@link ORPHANED_RESERVATIONS_MAX}, whose held sends are returned too.
	 */
	dropOwner(ownerSessionId: string, returnAddress?: string): HeldSend[] {
		const released: HeldSend[] = [];
		for (const reservation of [...(this.byOwner.get(ownerSessionId) ?? [])]) {
			if (returnAddress !== undefined && isReleasedReservationKey(reservation.key) && reservation.gone === undefined) {
				this.orphans.set(reservation, returnAddress);
				continue;
			}
			this.forget(reservation);
			released.push(...this.take(reservation));
		}
		for (const oldest of this.orphans.keys()) {
			if (this.orphans.size <= this.orphansMax) break;
			this.forget(oldest);
			released.push(...this.take(oldest));
		}
		return released;
	}

	/** A sender disconnected: nobody is waiting for its held sends any more. */
	dropSender(senderId: string): void {
		for (const reservation of [...this.withHeld]) {
			for (const held of [...reservation.held.keys()]) {
				if (held.senderId === senderId) this.detach(reservation, held);
			}
		}
	}

	/**
	 * The reservations in force now, as their owners made them: the child's name, its other targets, and the gone
	 * marker its owner left. Multi-node routing that starts after they were acknowledged mirrors them from here.
	 */
	active(): RestoringReservationSnapshot[] {
		return [...this.reservations.values()].map((reservation) => {
			const childTarget = normalizeTarget(reservation.childName);
			return {
				capability: reservation.key,
				ownerSessionId: reservation.ownerSessionId,
				childName: reservation.childName,
				group: reservation.group,
				aliases: [...reservation.targets].filter((target) => target !== childTarget),
				dormant: reservation.dormant,
				wake: reservation.wake,
				...(reservation.gone === undefined ? {} : { gone: reservation.gone }),
			};
		});
	}

	clear(): void {
		for (const reservation of this.reservations.values()) this.take(reservation);
		this.reservations.clear();
		this.byTarget.clear();
		this.byChild.clear();
		this.byOwner.clear();
		this.withHeld.clear();
		this.orphans.clear();
	}

	private wakeOf(reservation: Reservation): RestoringRecipientWake {
		return {
			ownerSessionId: reservation.ownerSessionId,
			childName: reservation.childName,
			...(isReleasedReservationKey(reservation.key) ? {} : { capability: reservation.key }),
		};
	}

	private arm(held: HeldSend, entry: HeldEntry, delayMs: number): void {
		const timer = setTimeout(() => {
			entry.timer = undefined;
			this.liveTimers -= 1;
			this.expire(held, entry);
		}, delayMs);
		timer.unref?.();
		entry.timer = timer;
		this.liveTimers += 1;
	}

	private disarm(entry: HeldEntry): void {
		if (entry.timer === undefined) return;
		clearTimeout(entry.timer);
		entry.timer = undefined;
		this.liveTimers -= 1;
	}

	private expire(held: HeldSend, entry: HeldEntry): void {
		const reservation = entry.reservation;
		if (reservation.held.get(held) !== entry) return;
		this.detach(reservation, held);
		if (this.orphans.has(reservation)) {
			const error = ownerSuspended(reservation, held);
			this.onExpired(held, error.message, error.code, error);
			return;
		}
		this.onExpired(
			held,
			restoringRecipientRetryReason(reservation.childName, reservation.starting),
			unrestoredReasonCode(reservation.key, reservation.wake),
		);
	}

	private detach(reservation: Reservation, held: HeldSend): void {
		const entry = reservation.held.get(held);
		if (entry === undefined) return;
		this.disarm(entry);
		reservation.held.delete(held);
		this.heldTotal -= 1;
		if (reservation.held.size > 0) return;
		reservation.extended = false;
		this.withHeld.delete(reservation);
	}

	private dropAliases(reservation: Reservation, childTarget: string): void {
		for (const target of [...reservation.targets]) {
			if (target === childTarget) continue;
			reservation.targets.delete(target);
			removeFromIndex(this.byTarget, target, reservation);
		}
	}

	private forget(reservation: Reservation): void {
		this.orphans.delete(reservation);
		this.reservations.delete(reservation.key);
		removeFromIndex(this.byChild, normalizeTarget(reservation.childName), reservation);
		removeFromIndex(this.byOwner, reservation.ownerSessionId, reservation);
		for (const target of reservation.targets) removeFromIndex(this.byTarget, target, reservation);
	}

	private take(reservation: Reservation): HeldSend[] {
		const held = [...reservation.held.keys()];
		for (const entry of reservation.held.values()) this.disarm(entry);
		this.heldTotal -= reservation.held.size;
		reservation.held.clear();
		reservation.extended = false;
		this.withHeld.delete(reservation);
		return held;
	}
}
