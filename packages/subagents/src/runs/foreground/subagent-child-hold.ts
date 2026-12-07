import type { ExtensionContext } from "@bastani/atomic";
import { INTERCOM_CONNECTED_EVENT } from "../../intercom/own-intercom-session.js";
import {
	requestSupervisorAuthorization,
	type SupervisorAuthorization,
} from "../../intercom/supervisor-authorization.js";
import type { IntercomEventBus } from "../../shared/types.js";
import { inheritedIntercomGroup } from "../shared/intercom-group.js";
import {
	isRestorableSubagentChild,
	readSubagentChildRecords,
	type SubagentChildRecord,
	subagentChildOwner,
} from "./subagent-child-records.js";
import { readPreviousIntercomId, reopenChildSession } from "./subagent-child-session.js";

/**
 * Asks Intercom to have the broker hold sends from any sender to a child this session is restoring, or is about
 * to restore, by the supervisor capability just issued for that child (#3760). The broker holds them until the
 * child registers with that capability, the owner releases the hold, or the owner disconnects.
 */
export const SUBAGENT_RESERVE_RESTORING_CHILD_EVENT = "subagent:reserve-restoring-child";
/** Ends that hold; with `gone` (the reason) held and later senders are told the child did not survive the restart. */
export const SUBAGENT_RELEASE_RESTORING_CHILD_EVENT = "subagent:release-restoring-child";
export interface SubagentReserveRestoringChildRequest {
	readonly capability: string;
	readonly group?: string;
	/** The child's Atomic session id and the Intercom id it had before the restart. */
	readonly aliases: readonly string[];
	/** The child is starting: each send waits this long for it to register. */
	readonly holdMs?: number;
	completion?: Promise<void>;
}

export interface SubagentReleaseRestoringChildRequest {
	readonly capability: string;
	readonly gone?: string;
	/** Told to the senders held now when the child is coming back elsewhere; later sends are routed normally. */
	readonly refusal?: string;
	completion?: Promise<void>;
}

/**
 * The broker's hold on a child's Intercom targets while its owner restores it (#3760): sends from any sender to
 * its name, Atomic session id or pre-restart Intercom id wait for the child instead of failing with `Session not found`.
 */
export interface ChildTargetHold {
	/** The supervisor capability the hold was made under; the relaunched child registers with it. */
	readonly authorization: SupervisorAuthorization;
	/** Also hold sends addressed to `alias`. */
	add(alias: string): Promise<void>;
	/** Reserve everything again under the same capability, as a restoration taking an earlier hold over does. */
	refresh(): Promise<void>;
	/** The child is starting again: hold each send up to `holdMs` for it, from now until it registers or the hold ends. */
	holdWhileStarting(holdMs: number): Promise<void>;
	/** End the hold; held sends go through ordinary routing, or are told `refusal` when it is given. */
	release(refusal?: string): Promise<void>;
	/** End the hold as gone; held and later senders are told the child did not survive the restart. */
	gone(reason: string): Promise<void>;
}

/** Holding is best effort: without it senders get `Session not found`, as they did before the hold existed. */
function emitIntercomRequest(events: IntercomEventBus, eventName: string, request: { completion?: Promise<void> }) {
	try {
		events.emit(eventName, request);
	} catch {
		return Promise.resolve();
	}
	return (request.completion ?? Promise.resolve()).catch(() => undefined);
}

/** Shared reconnect fanout per Intercom event bus so 1,000 queued holds attach one listener, not 1,000. */
const reconnectCallbacksByBus = new WeakMap<
	IntercomEventBus,
	{ readonly callbacks: Set<() => void>; unsubscribe: (() => void) | undefined }
>();

function subscribeIntercomReconnect(events: IntercomEventBus, callback: () => void): () => void {
	let entry = reconnectCallbacksByBus.get(events);
	if (entry === undefined) {
		const callbacks = new Set<() => void>();
		const unsubscribe = events.on(INTERCOM_CONNECTED_EVENT, () => {
			for (const fn of [...callbacks]) fn();
		});
		entry = { callbacks, unsubscribe };
		reconnectCallbacksByBus.set(events, entry);
	}
	entry.callbacks.add(callback);
	return () => {
		if (!entry!.callbacks.delete(callback)) return;
		if (entry!.callbacks.size === 0) {
			entry!.unsubscribe?.();
			entry!.unsubscribe = undefined;
			reconnectCallbacksByBus.delete(events);
		}
	};
}

/**
 * Authorize this session as the child's supervisor and, under that capability, have the broker hold sends to the
 * child's name and Atomic session id. Undefined when the child has no Intercom name or no Intercom extension
 * answers. Rejects when Intercom is present but cannot issue the capability yet.
 */
export async function holdChildTargets(
	events: IntercomEventBus,
	record: Pick<SubagentChildRecord, "intercomTarget" | "childSessionId">,
	group: string | undefined,
	options: {
		/**
		 * The child is starting: each send waits up to this long for it to register, instead of the broker's short hold,
		 * and the hold is made again whenever this session reconnects to Intercom, until it ends.
		 */
		readonly holdMs?: number;
		/** The capability the child's launch was already issued; otherwise one is asked for. */
		readonly authorization?: SupervisorAuthorization;
	} = {},
): Promise<ChildTargetHold | undefined> {
	if (!record.intercomTarget) return undefined;
	const authorization = options.authorization ?? (await requestSupervisorAuthorization(events, record.intercomTarget));
	if (!authorization) return undefined;
	const { capability } = authorization;
	const known = new Set<string>();
	let holdMs = options.holdMs;
	const reserve = (aliases: readonly string[], all = false) => {
		for (const alias of aliases) known.add(alias);
		const request: SubagentReserveRestoringChildRequest = {
			capability,
			aliases: all ? [...known] : aliases,
			...(group ? { group } : {}),
			...(holdMs === undefined ? {} : { holdMs }),
		};
		return emitIntercomRequest(events, SUBAGENT_RESERVE_RESTORING_CHILD_EVENT, request);
	};
	let ended = false;
	// The broker forgets this session's holds when its connection ends; a starting child's hold is made again.
	let stopRefreshing: (() => void) | undefined;
	const refreshOnReconnect = () => {
		stopRefreshing ??= subscribeIntercomReconnect(events, () => {
			if (!ended) void reserve([], true);
		});
	};
	if (holdMs !== undefined) refreshOnReconnect();
	const end = (outcome: { gone?: string; refusal?: string } = {}) => {
		if (ended) return Promise.resolve();
		ended = true;
		stopRefreshing?.();
		const request: SubagentReleaseRestoringChildRequest = { capability, ...outcome };
		return emitIntercomRequest(events, SUBAGENT_RELEASE_RESTORING_CHILD_EVENT, request);
	};
	await reserve(record.childSessionId ? [record.childSessionId] : []);
	return {
		authorization,
		add: (alias) => (ended ? Promise.resolve() : reserve([alias])),
		refresh: () => (ended ? Promise.resolve() : reserve([], true)),
		holdWhileStarting: (ms) => {
			if (ended) return Promise.resolve();
			holdMs = ms;
			refreshOnReconnect();
			return reserve([], true);
		},
		release: (refusal) => end(refusal === undefined ? {} : { refusal }),
		gone: (reason) => end({ gone: reason }),
	};
}

/** Intercom may still be starting when a session has just started; ask again shortly, for about 1.5 s in all. */
const HOLD_RETRY_DELAYS_MS = [0, 25, 50, 100, 200, 400, 800];

function pause(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

async function holdChildTargetsWhenReady(
	events: IntercomEventBus,
	record: SubagentChildRecord,
	group: string | undefined,
	isWanted: () => boolean,
	signal?: AbortSignal,
): Promise<ChildTargetHold | undefined> {
	for (const delay of HOLD_RETRY_DELAYS_MS) {
		await pause(delay, signal);
		if (!isWanted() || signal?.aborted) return undefined;
		try {
			return await holdChildTargets(events, record, group);
		} catch {
			// Intercom has not finished starting this session yet.
		}
	}
	return undefined;
}

/**
 * The child's pre-restart Intercom id sits in the child's own session. Reading it is the slow part of a hold, so it
 * follows the hold: the child's name and Atomic session id are held from the first moment, this id as soon as it is read.
 */
async function holdPreviousIntercomId(
	ctx: Pick<ExtensionContext, "sessionManager">,
	record: SubagentChildRecord,
	hold: ChildTargetHold,
): Promise<void> {
	try {
		const reopened = await reopenChildSession(ctx, record);
		if ("reason" in reopened) return;
		const previousIntercomId = readPreviousIntercomId(reopened.sessionManager);
		if (previousIntercomId) await hold.add(previousIntercomId);
	} catch {
		// The restoration reads it again and holds it then.
	}
}

/**
 * How long a hold taken when a session starts waits for the session's recovery to restore the child. A host that
 * never runs recovery (print mode) restores nothing, so senders then get `Session not found` again.
 */
export const EARLY_CHILD_HOLD_MAX_MS = 60_000;

interface EarlyChildHold {
	readonly hold: Promise<ChildTargetHold | undefined>;
	/** Absent for a paused child's hold, which lasts until its resume, its quit, or the end of its owner's session. */
	readonly expire?: ReturnType<typeof setTimeout>;
	wanted: boolean;
}

const earlyHolds = new Map<string, EarlyChildHold>();

export function childHoldKey(ownerSessionId: string, childId: string): string {
	return `${ownerSessionId}\u0000${childId}`;
}

function endEarlyHold(key: string, early: EarlyChildHold): void {
	early.wanted = false;
	clearTimeout(early.expire);
	if (earlyHolds.get(key) === early) earlyHolds.delete(key);
	void early.hold.then((hold) => hold?.release()).catch(() => undefined);
}

/**
 * Hold the targets of every background child this session launched that had not settled when it was interrupted
 * (#3760), as soon as Intercom can issue the capability: well before the session's recovery restores them. Sends
 * by their name, Atomic session id or pre-restart Intercom id are then held instead of failing with `Session not
 * found`. The restoration takes each hold over with the same capability, so nothing held is dropped or repeated;
 * a hold nothing takes over ends after `EARLY_CHILD_HOLD_MAX_MS`, when its session ends, or when its owner disconnects.
 * Settles when every hold is in place; it never rejects.
 */
export async function holdRunningSubagentChildren(events: IntercomEventBus, ctx: ExtensionContext): Promise<void> {
	const signal = ctx.getCurrentSessionSignal?.() ?? ctx.sessionSignal;
	const ownerSessionId = subagentChildOwner(ctx).sessionId;
	const running = [...readSubagentChildRecords(ctx.sessionManager.getEntries(), ownerSessionId).values()].filter(
		(record) => isRestorableSubagentChild(record) && record.intercomTarget,
	);
	await Promise.all(
		running.map(async (record) => {
			if (signal?.aborted) return;
			const key = childHoldKey(ownerSessionId, record.childId);
			if (earlyHolds.has(key)) return;
			const early: EarlyChildHold = {
				wanted: true,
				expire: setTimeout(() => endEarlyHold(key, early), EARLY_CHILD_HOLD_MAX_MS),
				hold: holdChildTargetsWhenReady(
					events,
					record,
					record.intercomGroup ?? inheritedIntercomGroup(ctx),
					() => early.wanted,
					signal,
				),
			};
			early.expire?.unref?.();
			earlyHolds.set(key, early);
			const hold = await early.hold.catch(() => undefined);
			if (hold === undefined) {
				if (earlyHolds.get(key) === early) endEarlyHold(key, early);
				return;
			}
			if (early.wanted) await holdPreviousIntercomId(ctx, record, hold);
		}),
	).catch(() => undefined);
}

/** The hold taken for this child when its session started, handed to the restoration that now owns it. */
export function takeEarlyChildHold(key: string): Promise<ChildTargetHold | undefined> | undefined {
	const early = earlyHolds.get(key);
	if (early === undefined) return undefined;
	earlyHolds.delete(key);
	clearTimeout(early.expire);
	return early.hold.catch(() => undefined);
}

/**
 * Keep a paused child's targets held, so sends to it wait in the broker instead of failing, until `resume` takes
 * the hold over under the same capability, `quit` ends it, or its owner's session ends.
 */
export function parkPausedChildHold(key: string, hold: ChildTargetHold): void {
	const previous = earlyHolds.get(key);
	if (previous) endEarlyHold(key, previous);
	earlyHolds.set(key, { hold: Promise.resolve(hold), wanted: true });
}

/** End a paused child's hold; sends to it are routed normally again. */
export function releasePausedChildHold(key: string): void {
	const early = earlyHolds.get(key);
	if (early) endEarlyHold(key, early);
}

/** End the holds of the session's children that nothing took over, because its session ended. */
export function releaseEarlyChildHolds(ownerSessionId: string): void {
	const prefix = `${ownerSessionId}\u0000`;
	for (const [key, early] of [...earlyHolds]) if (key.startsWith(prefix)) endEarlyHold(key, early);
}

/** Holds made before a child's restoration took them over; counted by tests and the benchmark. */
export function earlyChildHoldCount(): number {
	return earlyHolds.size;
}

/** The hold on a launching child's Intercom target, until it registers or its start ends. */
export interface StartingChildHold {
	/** The child's start is retried: its stalled start registered and took the sends held so far; hold new ones. */
	renew(): Promise<void>;
	/** The child ended: a child that never registered tells the senders still held why. */
	settle(child?: { readonly status: string; readonly error?: string }): void;
}

/**
 * Have the broker hold every send to a child that is launching, from any sender in its group, until the child
 * registers on Intercom and receives them before its first turn, instead of answering `Session not found`. The hold
 * lasts through both of its start attempts; the child's registration ends it. Best effort: without Intercom the
 * launch goes on as before.
 */
export async function holdStartingChild(input: {
	readonly events: IntercomEventBus | undefined;
	readonly intercomTarget: string | undefined;
	readonly authorization: SupervisorAuthorization | undefined;
	readonly group: string | undefined;
	readonly holdMs: number;
}): Promise<StartingChildHold> {
	const { events, intercomTarget, authorization } = input;
	if (events === undefined || intercomTarget === undefined || authorization === undefined)
		return { renew: () => Promise.resolve(), settle() {} };
	const hold = await holdChildTargets(events, { intercomTarget }, input.group, {
		authorization,
		holdMs: input.holdMs,
	}).catch(() => undefined);
	let settled = false;
	return {
		renew: () => (hold === undefined || settled ? Promise.resolve() : hold.holdWhileStarting(input.holdMs)),
		settle(child) {
			if (hold === undefined || settled) return;
			settled = true;
			const reason = child?.status === "error" ? child.error?.trim() : undefined;
			void hold
				.release(
					reason ? `Subagent \`${intercomTarget}\` did not start: ${reason} The message was not sent.` : undefined,
				)
				.catch(() => undefined);
		},
	};
}
