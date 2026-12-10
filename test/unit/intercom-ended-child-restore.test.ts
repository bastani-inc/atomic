import assert from "node:assert/strict";
import type net from "node:net";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import {
	DepartedChildren,
	departureKey,
	type JournalDeparture,
	type RestoredEndedQueue,
	type WakeSender,
} from "../../packages/intercom/broker/departed-children.js";
import { DurableEndedQueue, type RestoredEndedQueues } from "../../packages/intercom/broker/durable-ended-queue.js";
import {
	ENDED_CHILD_OWNER_AWAY_MAX_MS,
	ENDED_CHILD_WAKE_CHAIN_MAX,
	ENDED_CHILD_WAKE_WINDOW_MS,
	ENDED_CHILD_WAKES_PER_WINDOW,
	EndedChildWakeBudget,
	type EndedChildWakeFailure,
	type EndedChildWakeRequest,
	isHeldWhilePaused,
	PAUSED_RECIPIENT_TARGET,
	RESUMING_RECIPIENT_TARGET,
	setWakeChain,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import type { HeldSend } from "../../packages/intercom/broker/restoring-recipients.js";
import {
	type BrokerConnectedSession,
	detachSend,
	type SendClientMessage,
} from "../../packages/intercom/broker/send-handler.js";
import { openLocalEndedChildQueueStore } from "../../packages/intercom/broker/sql-ended-child-queue-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * #5999 durable wake queue: what a restarted broker does with the messages an earlier one kept for subagents that
 * ended, before and after their owner reports them again.
 */

afterEach(() => {
	vi.useRealTimers();
});

const OWNER = "owner-session";
const HOST = "owner-host";
const CHILD = "subagent-worker-restored-1";

function sender(id = "peer"): WakeSender {
	return {
		id,
		info: { id, name: id, cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, groups: ["default"] },
		waker: { id, name: id },
	};
}

function send(messageId: string, wake = true): HeldSend {
	return {
		socket: {} as net.Socket,
		senderId: "peer",
		messageId,
		clientMessage: {
			type: "send",
			to: CHILD,
			...(wake ? { wakeEndedRecipient: true } : {}),
			message: { id: messageId, timestamp: 1, content: { text: messageId } },
		},
	};
}

function restoredQueue(
	messages: "wake" | "hold",
	ids: readonly string[],
	extra: Partial<RestoredEndedQueue> = {},
): RestoredEndedQueue {
	return {
		ownerSessionId: OWNER,
		ownerHost: HOST,
		childName: CHILD,
		group: "default",
		aliases: [],
		childId: "run:0",
		outcome: messages === "hold" ? "stopped" : "completed",
		messages,
		sends: ids.map((id) => ({ held: send(id), sender: sender() })),
		...extra,
	};
}

function children(
	ownerLive: () => boolean = () => true,
	budget = new EndedChildWakeBudget(),
	onWake?: (wake: EndedChildWakeRequest) => void,
) {
	const failed: EndedChildWakeFailure[] = [];
	const journal = { away: [] as Array<number | undefined>, wakes: [] as unknown[] };
	const departed = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: (failures) => failed.push(...failures),
		budget,
		ownerLive,
		ownerHost: () => HOST,
		...(onWake === undefined ? {} : { wake: onWake }),
		journal: {
			queued: () => undefined,
			wake: (_departure: JournalDeparture, wake) => journal.wakes.push(wake),
			ownerAway: (_departures, since) => journal.away.push(since),
			rekeyOwner: () => {},
		},
	});
	return { departed, failed, journal, budget };
}

function mark(departed: DepartedChildren, outcome: "completed" | "stopped" | "cancelled") {
	return departed.mark(OWNER, [
		{
			childName: CHILD,
			group: "default",
			aliases: [],
			outcome,
			childId: "run:0",
			...(outcome === "cancelled"
				? {}
				: { messages: outcome === "stopped" ? ("hold" as const) : ("wake" as const) }),
		},
	]);
}

test("a restored queue wakes its finished subagent only once its owner reports it again: one new wake, counted", () => {
	const budget = new EndedChildWakeBudget();
	const { departed, failed } = children(() => true, budget);
	// Its owner is connected already, and has not reported the child yet.
	assert.deepEqual(
		departed.restore([restoredQueue("wake", ["m1", "m2"], { wake: { id: "lost-wake", depth: 1 } })], () => OWNER),
		[],
		"no wake from what an earlier broker knew",
	);
	const marked = mark(departed, "completed");
	assert.equal(marked.wakes.length, 1);
	assert.notEqual(marked.wakes[0]!.wakeId, "lost-wake");
	assert.equal(marked.wakes[0]!.childName, CHILD);
	// Reported again (another reconnect): no second wake while this one is pending.
	assert.equal(mark(departed, "completed").wakes.length, 0);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((held) => held.messageId),
		["m1", "m2"],
	);
	assert.deepEqual(failed, []);
	// The wake counted against the bounds (deferring once full, never refusing).
	for (let index = 1; index < ENDED_CHILD_WAKES_PER_WINDOW; index++) budget.commit(`${OWNER}\0${CHILD}`);
	const deferred = budget.check(`${OWNER}\0${CHILD}`, undefined);
	assert.equal(deferred.ok, true);
	assert.ok(deferred.ok && (deferred.deferMs ?? 0) > 0);
});

test("a restored queue of a paused subagent is never woken, whatever its owner reports, until it is continued", () => {
	const { departed, failed } = children();
	departed.restore([restoredQueue("hold", ["p1"])], () => OWNER);
	assert.deepEqual(mark(departed, "stopped").wakes, []);
	const [held] = departed.registered(CHILD, new Set(["default"]), OWNER);
	assert.equal(held?.messageId, "p1");
	assert.equal(isHeldWhilePaused(held as HeldSend), true, "it follows what continues the subagent");
	assert.deepEqual(failed, []);
});

test("a restored queue fails once when its owner reports the subagent cancelled", () => {
	const { departed, failed } = children();
	departed.restore([restoredQueue("wake", ["m1", "m2"])], () => OWNER);
	assert.deepEqual(mark(departed, "cancelled").wakes, []);
	assert.deepEqual(
		failed.map((failure) => [failure.held.messageId, failure.reason]),
		[
			[
				"m1",
				`Subagent "${CHILD}" was cancelled for good and has no live session (recipient_cancelled). It cannot be resumed; launch a fresh subagent if its work is still needed.`,
			],
			[
				"m2",
				`Subagent "${CHILD}" was cancelled for good and has no live session (recipient_cancelled). It cannot be resumed; launch a fresh subagent if its work is still needed.`,
			],
		],
	);
	mark(departed, "cancelled");
	assert.equal(failed.length, 2, "once");
});

test("before its owner reports it, a restored subagent takes only sends that ask to wake it, behind what was restored", () => {
	const { departed } = children();
	departed.restore([restoredQueue("wake", ["m1"])], () => OWNER);
	assert.deepEqual(
		departed.admit(CHILD, sender(), send("plain", false), true),
		{ kind: "none" },
		"the answer of before the restart",
	);
	assert.deepEqual(departed.admitWake(CHILD, sender(), send("m2")), {
		kind: "queued",
		target: RESUMING_RECIPIENT_TARGET,
	});
	// A retry of a restored message, whose answer the restart cut off, is answered again and queued nowhere else.
	assert.deepEqual(departed.admitWake(CHILD, sender(), send("m1")), {
		kind: "queued",
		target: RESUMING_RECIPIENT_TARGET,
		duplicate: true,
	});
	assert.equal(mark(departed, "completed").wakes.length, 1);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((held) => held.messageId),
		["m1", "m2"],
	);
});

test("an owner that is not back waits for what is left of its 7 days, from when it went away", () => {
	vi.useFakeTimers();
	vi.setSystemTime(10 * ENDED_CHILD_OWNER_AWAY_MAX_MS);
	const { departed, failed, journal } = children(() => false);
	const awaySince = Date.now() - ENDED_CHILD_OWNER_AWAY_MAX_MS / 2;
	departed.restore([restoredQueue("hold", ["p1"], { awaySince })], () => undefined);
	assert.deepEqual(journal.away, [awaySince]);
	assert.deepEqual(
		departed.admitWake(CHILD, sender(), send("p2")),
		{ kind: "queued", target: PAUSED_RECIPIENT_TARGET },
		"a message for it waits with the others",
	);
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS / 2 - 1);
	assert.equal(failed.length, 0);
	vi.advanceTimersByTime(1);
	assert.deepEqual(
		failed.map((failure) => failure.held.messageId),
		["p1", "p2"],
	);
	assert.match(failed[0]!.reason, /the session that launched it has not been back for 7 days/);
});

test("an owner back after a restart takes its subagents over again, untimed", () => {
	vi.useFakeTimers();
	const { departed, failed, journal } = children(() => true);
	departed.restore([restoredQueue("hold", ["p1"])], () => undefined);
	assert.deepEqual(departed.adoptOrphans("owner-back", HOST), []);
	assert.deepEqual(journal.away.at(-1), undefined, "it is back");
	vi.advanceTimersByTime(2 * ENDED_CHILD_OWNER_AWAY_MAX_MS);
	assert.deepEqual(failed, []);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), "owner-back").map((held) => held.messageId),
		["p1"],
	);
});

test("the wake bounds count again what an earlier broker counted, as long as it would have", () => {
	let now = 1_000_000;
	const wall = 50_000_000;
	const budget = new EndedChildWakeBudget(
		() => now,
		undefined,
		undefined,
		undefined,
		() => wall + (now - 1_000_000),
	);
	const key = `${OWNER}\0${CHILD}`;
	budget.restore([
		...Array.from({ length: ENDED_CHILD_WAKES_PER_WINDOW }, () => ({
			childKey: key,
			kind: "wake" as const,
			at: wall - ENDED_CHILD_WAKE_WINDOW_MS / 2,
			depth: 1,
		})),
		{ childKey: "chain", kind: "awake", at: wall - 1_000, depth: 3 },
	]);
	const deferred = budget.check(key, undefined);
	assert.equal(deferred.ok, true, "rate bounds defer rather than refuse after restart");
	assert.equal(deferred.ok ? deferred.deferMs : undefined, ENDED_CHILD_WAKE_WINDOW_MS / 2);
	assert.equal((budget.check("other", "chain") as { depth: number }).depth, 4, "the chain goes on where it was");
	now += ENDED_CHILD_WAKE_WINDOW_MS / 2;
	assert.deepEqual(
		budget.check(key, undefined),
		{ ok: true, depth: 1 },
		"and they leave the window when they would have",
	);
});

test("after the wall clock stepped back, a wake counts as just now, and is forgotten one window later", () => {
	let now = 1_000_000;
	const wall = 50_000_000;
	const budget = new EndedChildWakeBudget(
		() => now,
		undefined,
		undefined,
		undefined,
		() => wall,
	);
	const key = `${OWNER}\0${CHILD}`;
	budget.restore(
		Array.from({ length: ENDED_CHILD_WAKES_PER_WINDOW }, () => ({
			childKey: key,
			kind: "wake" as const,
			// Written before the step back: in the future now.
			at: wall + 10 * ENDED_CHILD_WAKE_WINDOW_MS,
			depth: 1,
		})),
	);
	const atStart = budget.check(key, undefined);
	assert.equal(atStart.ok, true);
	assert.equal(atStart.ok ? atStart.deferMs : undefined, ENDED_CHILD_WAKE_WINDOW_MS);
	now += ENDED_CHILD_WAKE_WINDOW_MS - 1;
	const almostDone = budget.check(key, undefined);
	assert.equal(almostDone.ok, true);
	assert.equal(almostDone.ok ? almostDone.deferMs : undefined, 1);
	now += 1;
	assert.deepEqual(budget.check(key, undefined), { ok: true, depth: 1 }, "never stricter for longer than a window");
});

const DAY_MS = 24 * 60 * 60_000;

test("with its launching session connected, a paused subagent's message waits past 7 days and reaches it when continued", () => {
	vi.useFakeTimers();
	const { departed, failed } = children(() => true);
	mark(departed, "stopped");
	assert.deepEqual(departed.admitWake(CHILD, sender(), send("p1")), {
		kind: "queued",
		target: PAUSED_RECIPIENT_TARGET,
	});
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS + 3 * DAY_MS);
	assert.deepEqual(failed, [], "no time limit while the launching session is here");
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((held) => held.messageId),
		["p1"],
	);
});

test("its launching session away for just under 7 days, a paused subagent's message is still held, and reaches it when continued", () => {
	vi.useFakeTimers();
	assert.equal(ENDED_CHILD_OWNER_AWAY_MAX_MS, 7 * DAY_MS);
	const { departed, failed } = children(() => true);
	mark(departed, "stopped");
	departed.admitWake(CHILD, sender(), send("p1"));
	departed.dropOwner(OWNER, HOST);
	vi.advanceTimersByTime(7 * DAY_MS - 1);
	assert.deepEqual(failed, []);
	assert.deepEqual(departed.adoptOrphans(OWNER, HOST), []);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((held) => held.messageId),
		["p1"],
	);
});

test("the 7 days count only while the launching session is away without a break; then the message fails once", () => {
	vi.useFakeTimers();
	const { departed, failed } = children(() => true);
	mark(departed, "stopped");
	departed.admitWake(CHILD, sender(), send("p1"));
	departed.dropOwner(OWNER, HOST);
	vi.advanceTimersByTime(6 * DAY_MS);
	// Back for a while: its count starts again when it next goes away.
	assert.deepEqual(departed.adoptOrphans(OWNER, HOST), []);
	vi.advanceTimersByTime(6 * DAY_MS);
	departed.dropOwner(OWNER, HOST);
	vi.advanceTimersByTime(6 * DAY_MS);
	assert.equal(failed.length, 0, "never 7 days away in a row yet");
	vi.advanceTimersByTime(DAY_MS);
	assert.deepEqual(
		failed.map((failure) => [failure.held.messageId, failure.reason]),
		[
			[
				"p1",
				`Subagent "${CHILD}" was not continued for this message: the session that launched it has not been back for 7 days. The message was not delivered; send it again if it is still needed.`,
			],
		],
	);
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS);
	assert.equal(failed.length, 1, "once");
});

test("a restored queue whose wake window is already full defers one coalesced wake instead of failing the queue", () => {
	vi.useFakeTimers();
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => Date.now());
	const key = `${OWNER}\0${CHILD}`;
	for (let i = 0; i < ENDED_CHILD_WAKES_PER_WINDOW; i++) budget.commit(key);
	const { departed, failed } = children(
		() => true,
		budget,
		(wake) => woken.push(wake),
	);

	departed.restore([restoredQueue("wake", ["m1", "m2", "m3"])], () => OWNER);
	const marked = mark(departed, "completed");
	assert.equal(marked.wakes.length, 0, "deferred while window is full");
	assert.equal(failed.length, 0, "restored messages are never dropped for hitting the wake rate bound");
	assert.equal(departed.sizes().timers, 1);

	vi.advanceTimersByTime(ENDED_CHILD_WAKE_WINDOW_MS);
	assert.equal(woken.length, 1);
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m1", "m2", "m3"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("a restored accepted wake re-wakes when a restarted owner reports the child ended again", () => {
	vi.useFakeTimers();
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(() => true, budget);

	departed.restore(
		[
			restoredQueue("wake", ["m1", "m2"], {
				wake: { id: "pre-crash-wake", depth: 1, acceptedAt: Date.now() - 1_000 },
			}),
		],
		() => OWNER,
	);
	const marked = mark(departed, "completed");
	assert.equal(marked.wakes.length, 1, "restarted owner reporting child ended triggers a fresh wake");
	assert.notEqual(marked.wakes[0]!.wakeId, "pre-crash-wake");
	assert.equal(departed.answerWake(OWNER, CHILD, marked.wakes[0]!.wakeId, true), true);
	// A subsequent duplicate mark on the fresh accepted wake must not trigger another wake.
	assert.equal(mark(departed, "completed").wakes.length, 0, "duplicate mark after fresh accept preserves wake");
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m1", "m2"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("when a restarted owner reports the child ended before restore finishes, a restored accepted wake still re-wakes immediately", () => {
	vi.useFakeTimers();
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(() => true, budget);

	// Owner connects and marks child ended before store.load() finishes calling restore().
	assert.equal(mark(departed, "completed").wakes.length, 0);
	const wakes = departed.restore(
		[
			restoredQueue("wake", ["m1", "m2"], {
				wake: { id: "pre-crash-wake", depth: 1, acceptedAt: Date.now() - 1_000 },
			}),
		],
		() => OWNER,
	);
	assert.equal(wakes.length, 1, "restore starts a fresh wake instead of keeping the dead pre-crash accepted wake");
	assert.notEqual(wakes[0]!.wakeId, "pre-crash-wake");
	assert.equal(departed.answerWake(OWNER, CHILD, wakes[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m1", "m2"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);

	// If the owner instead reported the child cancelled before restore finished, restored messages fail immediately.
	const cancelled = children(() => true, new EndedChildWakeBudget(() => Date.now()));
	mark(cancelled.departed, "cancelled");
	assert.deepEqual(
		cancelled.departed.restore(
			[restoredQueue("wake", ["m3"], { wake: { id: "pre-crash-wake", depth: 1, acceptedAt: Date.now() - 1_000 } })],
			() => OWNER,
		),
		[],
	);
	assert.equal(cancelled.failed.length, 1);
	assert.match(cancelled.failed[0]!.reason, /recipient_cancelled/);
});

function durableSenderSession(id: string, name: string, supervisorId?: string): BrokerConnectedSession {
	return {
		socket: {} as net.Socket,
		info: { id, name, cwd: "/repo", model: "m", pid: 1, startedAt: 1, lastActivity: 1, groups: ["default"] },
		registrationGroup: "default",
		registrationName: name,
		...(supervisorId === undefined ? {} : { supervisorId }),
	};
}

function durableSend(messageId: string, from: BrokerConnectedSession, childName = CHILD): HeldSend {
	const clientMessage = {
		type: "send" as const,
		to: childName,
		wakeEndedRecipient: true as const,
		message: { id: messageId, timestamp: 1, content: { text: messageId } },
	};
	detachSend(clientMessage as unknown as SendClientMessage, from);
	return {
		socket: from.socket,
		senderId: from.info.id,
		messageId,
		clientMessage,
	};
}

function wakeSenderFor(from: BrokerConnectedSession): WakeSender {
	return {
		id: from.info.id,
		info: from.info,
		waker: { id: from.info.id, name: from.info.name },
		...(from.supervisorId !== undefined && from.registrationName !== undefined
			? { wakeKey: departureKey(from.supervisorId, from.registrationName) }
			: {}),
	};
}

async function openBrokerInstance(
	dbPath: string,
	holder: string,
	clock: { mono: () => number; wall: () => number },
	onWake: (wake: EndedChildWakeRequest) => void,
) {
	const budget = new EndedChildWakeBudget(clock.mono, undefined, undefined, undefined, clock.wall);
	const failed: EndedChildWakeFailure[] = [];
	let restoredSnapshot: RestoredEndedQueues | undefined;
	const queue = new DurableEndedQueue({
		openStore: () => openLocalEndedChildQueueStore(dbPath, holder),
		routingStarted: () => undefined,
		retireStore: () => {},
		budget,
		delivered: () => "unknown",
		log: () => {},
	});
	const departed = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: (failures) => failed.push(...failures),
		wake: onWake,
		budget,
		ownerLive: () => true,
		ownerHost: () => HOST,
		journal: queue.journal,
		storedBytes: (held) => queue.storedBytes(held),
		storedCounts: (dep) => queue.storedCounts(dep),
	});
	await queue.decide((snapshot) => {
		restoredSnapshot = snapshot;
		budget.restore(snapshot.budget);
		for (const wake of departed.restore(snapshot.queues, () => OWNER, clock.wall())) onWake(wake);
	});
	await queue.untilLoaded();
	await queue.untilCounted();
	return { queue, departed, budget, failed, restoredSnapshot };
}

test("persisted admission-time chain evidence survives broker restart when the sender later resets or deepens its run", async () => {
	const dir = makeTempDirectory("ecq-chain-restart-");
	try {
		const dbPath = join(dir, "ended-child-queue.sqlite");
		let mono = 10_000;
		let wall = 1_700_000_000_000;
		const clock = { mono: () => mono, wall: () => wall };
		const woken1: EndedChildWakeRequest[] = [];
		const broker1 = await openBrokerInstance(dbPath, "broker-1", clock, (w) => woken1.push(w));

		const senderA = durableSenderSession("sess-a", "subagent-a", OWNER);
		const senderAKey = departureKey(OWNER, "subagent-a");
		const targetKey = departureKey(OWNER, CHILD);

		// Case 1 (lower replacement before broker restart):
		// Sender A is awake at depth 2 -> its message to B carries wake depth 3. Fill B's burst window so it defers.
		broker1.budget.awoke(senderAKey, 2);
		broker1.budget.commit(targetKey, 1);
		broker1.budget.commit(targetKey, 1);
		mark(broker1.departed, "completed");
		mono += 10_000;
		wall += 10_000;
		const adm1 = broker1.departed.admitWake(CHILD, wakeSenderFor(senderA), durableSend("m-lower", senderA));
		assert.equal(adm1.kind, "queued");
		if (adm1.kind === "queued" && adm1.kept) await adm1.kept;

		// Before broker 1 crashes, owner manually resumes sender A (durable depth becomes 0).
		mono += 5_000;
		wall += 5_000;
		broker1.budget.resumedByOwner(senderAKey);
		await broker1.queue.close();

		// Broker 2 starts 60 seconds later (past the 1-min burst window, still inside the 10-min chain window).
		mono = 500; // fresh process monotonic clock!
		wall += 60_000;
		const woken2: EndedChildWakeRequest[] = [];
		const broker2 = await openBrokerInstance(dbPath, "broker-2", clock, (w) => woken2.push(w));
		const marked2 = mark(broker2.departed, "completed");
		assert.equal(marked2.wakes.length, 1, "window opened across restart so wake fires immediately");
		assert.equal(
			marked2.wakes[0]!.depth,
			3,
			"restored message preserves admission-time depth 3 despite sender reset",
		);
		assert.equal(broker2.departed.answerWake(OWNER, CHILD, marked2.wakes[0]!.wakeId, true), true);
		assert.deepEqual(
			broker2.departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
			["m-lower"],
		);
		broker2.queue.settled(["m-lower"]);
		await broker2.queue.close();

		// Case 2 (higher replacement before broker restart):
		// Sender A starts at depth 0 (wake depth 1); peer P coalesces behind it; then A wakes at depth 4 before crash.
		const dbPath2 = join(dir, "ended-child-queue-higher.sqlite");
		mono = 10_000;
		wall = 1_700_001_000_000;
		const broker3 = await openBrokerInstance(dbPath2, "broker-3", clock, () => {});
		const peerP = durableSenderSession("sess-p", "peer-p");
		broker3.budget.commit(targetKey, 1);
		broker3.budget.commit(targetKey, 1);
		mark(broker3.departed, "completed");
		mono += 5_000;
		wall += 5_000;
		const admClean = broker3.departed.admitWake(CHILD, wakeSenderFor(senderA), durableSend("m-clean", senderA));
		const admPeer = broker3.departed.admitWake(CHILD, wakeSenderFor(peerP), durableSend("m-peer", peerP));
		assert.equal(admClean.kind, "queued");
		assert.equal(admPeer.kind, "queued");
		if (admClean.kind === "queued" && admClean.kept) await admClean.kept;
		if (admPeer.kind === "queued" && admPeer.kept) await admPeer.kept;

		// Before crash, an unrelated deep chain wakes sender A at depth 4.
		mono += 5_000;
		wall += 5_000;
		broker3.budget.awoke(senderAKey, ENDED_CHILD_WAKE_CHAIN_MAX);
		await broker3.queue.close();

		// Broker 4 starts after burst window opens: m-clean keeps depth 1 and delivers [m-clean, m-peer] without failure.
		mono = 200;
		wall += 60_000;
		const broker4 = await openBrokerInstance(dbPath2, "broker-4", clock, () => {});
		const marked4 = mark(broker4.departed, "completed");
		assert.equal(marked4.wakes.length, 1);
		assert.equal(marked4.wakes[0]!.depth, 1, "higher replacement of sender before restart never poisons queued wake");
		assert.equal(broker4.failed.length, 0);
		assert.equal(broker4.departed.answerWake(OWNER, CHILD, marked4.wakes[0]!.wakeId, true), true);
		assert.deepEqual(
			broker4.departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
			["m-clean", "m-peer"],
		);
		await broker4.queue.close();
	} finally {
		removeTempDirectory(dir);
	}
});

test("messages a sender's broker kept for another broker's reservation come back with that reservation, its owner and their chain", async () => {
	const dir = makeTempDirectory("ecq-routed-restart-");
	try {
		const dbPath = join(dir, "ended-child-queue.sqlite");
		let mono = 10_000;
		let wall = 1_700_000_000_000;
		const clock = { mono: () => mono, wall: () => wall };
		const broker1 = await openBrokerInstance(dbPath, "broker-1", clock, () => {});
		const sender = durableSenderSession("sess-sender", "sender");
		const departure: JournalDeparture = {
			ownerSessionId: "remote-owner",
			childKey: CHILD,
			child: {
				childName: CHILD,
				group: "",
				aliases: [],
				outcome: "stopped",
				messages: "wake",
				released: true,
				routed: { reservationKey: "reservation-1" },
			},
		};
		const deep = durableSend("m-deep", sender);
		setWakeChain(deep, broker1.budget.chainFrom(3, 120_000));
		const unknown = durableSend("m-unknown", sender);
		await broker1.queue.journal.queued(deep, departure);
		await broker1.queue.journal.queued(unknown, departure);
		await broker1.queue.close();

		// A new process: its own monotonic clock, a minute later on the wall clock.
		mono = 500;
		wall += 60_000;
		const broker2 = await openBrokerInstance(dbPath, "broker-2", clock, () => {});
		const restored = broker2.restoredSnapshot;
		assert.deepEqual(
			restored?.routed.map(({ held, childName, reservationKey, ownerSessionId, chain }) => ({
				id: held.messageId,
				childName,
				reservationKey,
				ownerSessionId,
				depth: chain?.depth,
				remainingMs: chain === undefined ? undefined : broker2.budget.remainingMs(chain),
			})),
			[
				{
					id: "m-deep",
					childName: CHILD,
					reservationKey: "reservation-1",
					ownerSessionId: "remote-owner",
					depth: 3,
					remainingMs: 60_000,
				},
				{
					id: "m-unknown",
					childName: CHILD,
					reservationKey: "reservation-1",
					ownerSessionId: "remote-owner",
					depth: undefined,
					remainingMs: undefined,
				},
			],
		);
		assert.deepEqual(restored?.ownerless, [], "they are not failed as messages whose launching session left");
		assert.deepEqual(broker2.failed, []);
		await broker2.queue.close();
	} finally {
		removeTempDirectory(dir);
	}
});

test("restored message lacking broker-derived chain evidence stays queued for owner-authorized registration but never originates a wake", async () => {
	const dir = makeTempDirectory("ecq-missing-chain-");
	try {
		const dbPath = join(dir, "ended-child-queue.sqlite");
		const store = await openLocalEndedChildQueueStore(dbPath, "legacy-broker");
		const legacySender = durableSenderSession("sess-a", "subagent-a", OWNER);
		const msg = durableSend("m-legacy", legacySender);
		// Simulate a legacy or corrupted row whose sender_json lacks valid wakeChain evidence.
		await store.add({
			messageId: "m-legacy",
			ownerSessionId: OWNER,
			ownerHost: HOST,
			childKey: CHILD,
			child: {
				childName: CHILD,
				group: "default",
				aliases: [],
				childId: "run:0",
				outcome: "completed",
				messages: "wake",
			},
			sender: {
				info: legacySender.info,
				registrationGroup: "default",
				registrationName: "subagent-a",
				supervisorId: OWNER,
			},
			request: msg.clientMessage as Record<string, unknown>,
			bytes: 128,
			queuedAt: Date.now(),
		});
		await store.close();

		let mono = 1_000;
		let wall = 1_700_002_000_000;
		const clock = { mono: () => mono, wall: () => wall };
		const woken: EndedChildWakeRequest[] = [];
		const broker = await openBrokerInstance(dbPath, "broker-after", clock, (w) => woken.push(w));

		// Owner re-report must NOT originate an automatic wake from the missing-evidence row.
		assert.deepEqual(mark(broker.departed, "completed").wakes, []);
		assert.equal(woken.length, 0);
		assert.equal(broker.failed.length, 0, "missing-evidence row stays queued rather than failing");

		// A new valid message joining behind it can originate a wake without the legacy row failing or poisoning it,
		// and if that valid message is unqueued while deferred, the legacy row still must not originate a wake on promotion.
		const targetKey = departureKey(OWNER, CHILD);
		broker.budget.commit(targetKey, 1);
		broker.budget.commit(targetKey, 1);
		const peerP = durableSenderSession("sess-p", "peer-p");
		const mValid = durableSend("m-valid", peerP);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const admValid = broker.departed.admitWake(CHILD, wakeSenderFor(peerP), mValid);
		assert.equal(admValid.kind, "queued");
		assert.equal(broker.departed.unqueue(mValid), true);

		mono += 60_000;
		wall += 60_000;
		vi.advanceTimersByTime(60_000);
		assert.equal(woken.length, 0, "promoted missing-evidence row never originates a deferred wake");
		assert.equal(broker.failed.length, 0);

		// A second valid message arriving behind m-legacy still wakes cleanly and delivers [m-legacy, m-valid-2] in FIFO order.
		const mValid2 = durableSend("m-valid-2", peerP);
		const admValid2 = broker.departed.admitWake(CHILD, wakeSenderFor(peerP), mValid2);
		assert.equal(admValid2.kind, "queued");
		assert.ok(
			admValid2.kind === "queued" && admValid2.wake !== undefined,
			"valid message behind legacy row still wakes",
		);
		assert.equal(broker.departed.answerWake(OWNER, CHILD, admValid2.wake.wakeId, true), true);
		assert.deepEqual(
			broker.departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
			["m-legacy", "m-valid-2"],
		);
		vi.useRealTimers();
		await broker.queue.close();
	} finally {
		vi.useRealTimers();
		removeTempDirectory(dir);
	}
});

test("an already-accepted legacy wake without per-message chain evidence retains its persisted wake depth when the child registers after restart", async () => {
	const dir = makeTempDirectory("ecq-legacy-accepted-");
	try {
		const dbPath = join(dir, "ended-child-queue.sqlite");
		const store = await openLocalEndedChildQueueStore(dbPath, "legacy-broker");
		const legacySender = durableSenderSession("sess-a", "subagent-a", OWNER);
		const msg = durableSend("m-legacy-accepted", legacySender);
		const wall = 1_700_003_000_000;
		// Legacy row with no per-message wakeChain in sender_json, but an already-accepted wake carrying trusted depth 3.
		await store.add({
			messageId: "m-legacy-accepted",
			ownerSessionId: OWNER,
			ownerHost: HOST,
			childKey: CHILD,
			child: {
				childName: CHILD,
				group: "default",
				aliases: [],
				childId: "run:0",
				outcome: "completed",
				messages: "wake",
			},
			sender: {
				info: legacySender.info,
				registrationGroup: "default",
				registrationName: "subagent-a",
				supervisorId: OWNER,
			},
			request: msg.clientMessage as Record<string, unknown>,
			bytes: 128,
			queuedAt: wall - 2_000,
			wake: { id: "legacy-wake-1", depth: 3, acceptedAt: wall - 1_000 },
		});
		await store.close();

		const mono = 1_000;
		const clock = { mono: () => mono, wall: () => wall };
		const woken: EndedChildWakeRequest[] = [];
		const broker = await openBrokerInstance(dbPath, "broker-after", clock, (w) => woken.push(w));
		assert.equal(woken.length, 0);

		// Child registers while that accepted wake is still in progress: it receives the message AND retains depth 3!
		const delivered = broker.departed.registered(CHILD, new Set(["default"]), OWNER);
		assert.deepEqual(
			delivered.map((h) => h.messageId),
			["m-legacy-accepted"],
		);
		const nextLink = broker.budget.check(`${OWNER}\0other`, departureKey(OWNER, CHILD));
		assert.equal(nextLink.ok, true);
		assert.equal(nextLink.ok ? nextLink.depth : undefined, 4, "retained trusted wake_json.depth (3 -> next link 4)");
		await broker.queue.close();
	} finally {
		removeTempDirectory(dir);
	}
});

test("wall-clock step back across restart clamps restored chain expiry to at most one wake window", () => {
	const mono = 10_000;
	const wall = 1_700_000_000_000;
	const budget1 = new EndedChildWakeBudget(
		() => mono,
		undefined,
		undefined,
		undefined,
		() => wall,
	);
	const senderKey = `${OWNER}\0subagent-a`;
	budget1.awoke(senderKey, 3);
	const captured = budget1.captureChain(senderKey);
	assert.equal(captured.depth, 4);
	const persisted = budget1.persistChain(captured);
	assert.equal(persisted.depth, 4);

	// New broker process starts with wall clock stepped BACK 10 hours!
	let mono2 = 500;
	const wall2 = wall - 10 * 60 * 60_000;
	const budget2 = new EndedChildWakeBudget(
		() => mono2,
		undefined,
		undefined,
		undefined,
		() => wall2,
	);
	const restored = budget2.restoreChain(persisted);
	assert.equal(restored.depth, 4);
	assert.equal(budget2.check("child", restored).ok, true);
	assert.equal((budget2.check("child", restored) as { depth: number }).depth, 4);
	mono2 += ENDED_CHILD_WAKE_WINDOW_MS;
	assert.equal(
		(budget2.check("child", restored) as { depth: number }).depth,
		4,
		"still valid at exact window boundary",
	);
	mono2 += 1;
	assert.equal(
		(budget2.check("child", restored) as { depth: number }).depth,
		1,
		"never extended longer than one window after a wall-clock rollback",
	);
});
