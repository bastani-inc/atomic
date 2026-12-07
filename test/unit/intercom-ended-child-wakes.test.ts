import assert from "node:assert/strict";
import type net from "node:net";
import { afterEach, test, vi } from "vitest";
import {
	DepartedChildren,
	type HeldSendRefusal,
	validateEndedChildrenFrame,
	type WakeSender,
} from "../../packages/intercom/broker/departed-children.js";
import {
	ENDED_CHILD_OWNER_AWAY_MAX_MS,
	ENDED_CHILD_OWNER_RETURN_MS,
	ENDED_CHILD_QUEUE_BYTES_MAX,
	ENDED_CHILD_WAKE_ANSWER_MS,
	ENDED_CHILD_WAKE_CHAIN_MAX,
	ENDED_CHILD_WAKE_START_MAX_MS,
	ENDED_CHILD_WAKE_WINDOW_MS,
	ENDED_CHILD_WAKES_PER_WINDOW,
	EndedChildWakeBudget,
	type EndedChildWakeFailure,
	type EndedChildWakeRequest,
	isHeldWhilePaused,
	isQueuedForWake,
	PAUSED_RECIPIENT_TARGET,
	RESUMING_RECIPIENT_TARGET,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import type { HeldSend } from "../../packages/intercom/broker/restoring-recipients.js";

afterEach(() => {
	vi.useRealTimers();
});

const OWNER = "owner-session";
const CHILD = "subagent-worker-aabcf28b-1";

function wakeSender(id = "peer", options: { groups?: string[]; wakeKey?: string } = {}): WakeSender {
	return {
		id,
		info: {
			id,
			name: id,
			cwd: "/repo",
			model: "m",
			pid: 1,
			startedAt: 1,
			lastActivity: 1,
			groups: options.groups ?? ["default"],
		},
		waker: { id, name: id },
		...(options.wakeKey === undefined ? {} : { wakeKey: options.wakeKey }),
	};
}

function send(messageId: string, options: { wake?: boolean; text?: string; broadcastId?: string } = {}): HeldSend {
	return {
		socket: {} as net.Socket,
		senderId: "peer",
		messageId,
		clientMessage: {
			type: "send",
			to: CHILD,
			...(options.wake === false ? {} : { wakeEndedRecipient: true }),
			message: {
				id: messageId,
				timestamp: 1,
				...(options.broadcastId === undefined ? {} : { broadcastId: options.broadcastId }),
				content: { text: options.text ?? "hello" },
			},
		},
	};
}

function children(
	ownerLive: boolean | (() => boolean) = true,
	budget = new EndedChildWakeBudget(),
	onWake?: (wake: EndedChildWakeRequest) => void,
) {
	const failed: EndedChildWakeFailure[] = [];
	const refused: HeldSendRefusal[] = [];
	const live = typeof ownerLive === "function" ? ownerLive : () => ownerLive;
	const departed = new DepartedChildren((refusals) => refused.push(...refusals), undefined, undefined, undefined, {
		failed: (failures) => failed.push(...failures),
		budget,
		ownerLive: live,
		...(onWake === undefined ? {} : { wake: onWake }),
	});
	return { departed, failed, refused };
}

function ended(
	departed: DepartedChildren,
	outcome: "completed" | "failed" | "stopped" | "cancelled",
	messages?: "wake" | "hold",
) {
	return departed.mark(OWNER, [
		{
			childName: CHILD,
			group: "default",
			aliases: [],
			outcome,
			childId: "aabcf28b:0",
			...(messages ? { messages } : {}),
		},
	]);
}

test("an owner's report says what it does with a message to a subagent that ended, never for one cancelled (#5999)", () => {
	const frame = validateEndedChildrenFrame(
		[
			{ childName: "a", outcome: "completed", messages: "wake" },
			{ childName: "b", outcome: "stopped", messages: "hold" },
			{ childName: "c", outcome: "cancelled", messages: "wake" },
			{ childName: "d", outcome: "failed" },
		],
		"default",
	);
	assert.ok(frame.ok);
	assert.deepEqual(
		frame.children.map((child) => child.messages),
		["wake", "hold", undefined, undefined],
	);
	const invalid = validateEndedChildrenFrame(
		[{ childName: "a", outcome: "completed", messages: "always" }],
		"default",
	);
	assert.deepEqual(invalid, { ok: false, refusal: { code: "invalid_frame", childName: "a" } });
});

test("a message to a subagent that finished on its own is queued, and only the first asks its owner to resume it (#5999)", () => {
	vi.useFakeTimers();
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	const first = departed.admitWake(CHILD, wakeSender(), send("m1"));
	assert.equal(first.kind, "queued");
	assert.equal(first.kind === "queued" && first.target, RESUMING_RECIPIENT_TARGET);
	const wake = first.kind === "queued" ? first.wake : undefined;
	assert.ok(wake);
	assert.deepEqual(
		{ ...wake, wakeId: "w" },
		{
			ownerSessionId: OWNER,
			childName: CHILD,
			childId: "aabcf28b:0",
			wakeId: "w",
			waker: { id: "peer", name: "peer" },
			depth: 1,
			messageText: "hello",
		},
	);
	const second = departed.admitWake(CHILD, wakeSender(), send("m2"));
	assert.deepEqual(second, { kind: "queued", target: RESUMING_RECIPIENT_TARGET });
	assert.equal(departed.heldSendCount, 2);

	// Unanswered, the wake ends at its bound and the queued messages fail, once each.
	vi.advanceTimersByTime(ENDED_CHILD_WAKE_ANSWER_MS);
	assert.deepEqual(
		failed.map((failure) => [failure.held.messageId, failure.reason]),
		["m1", "m2"].map((id) => [
			id,
			`Subagent "${CHILD}" was not resumed for this message: its launching session did not answer. The message was not delivered.`,
		]),
	);
	assert.deepEqual(departed.sizes(), { departures: 1, byTarget: 1, byOwner: 1, heldSends: 0, timers: 0 });
	assert.equal(departed.queuedBytes, 0);
});

test("an accepted wake waits for the resumed subagent to register, which takes its queue first and in order (#5999)", () => {
	vi.useFakeTimers();
	const { departed, failed } = children();
	ended(departed, "failed", "wake");
	const first = departed.admitWake(CHILD, wakeSender(), send("m1"));
	const wake = first.kind === "queued" ? first.wake : undefined;
	assert.ok(wake);
	assert.equal(departed.answerWake(OWNER, CHILD, "another wake", true), false, "an answer to another wake is ignored");
	assert.equal(departed.answerWake(OWNER, CHILD, wake.wakeId, true), true);
	departed.admitWake(CHILD, wakeSender(), send("m2"));
	vi.advanceTimersByTime(ENDED_CHILD_WAKE_START_MAX_MS - 1);
	assert.deepEqual(failed, []);
	const delivered = departed.registered(CHILD, new Set(["default"]), OWNER);
	assert.deepEqual(
		delivered.map((held) => held.messageId),
		["m1", "m2"],
	);
	assert.ok(delivered.every(isQueuedForWake));
	assert.deepEqual(departed.sizes(), { departures: 0, byTarget: 0, byOwner: 0, heldSends: 0, timers: 0 });
	vi.advanceTimersByTime(1);
	assert.deepEqual(failed, []);
});

test("an owner that declines the wake fails the queued messages with its reason (#5999)", () => {
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	const first = departed.admitWake(CHILD, wakeSender(), send("m1"));
	assert.ok(first.kind === "queued" && first.wake);
	departed.answerWake(OWNER, CHILD, first.wake.wakeId, false, "it was cancelled for good");
	assert.deepEqual(
		failed.map((failure) => failure.reason),
		[
			`Subagent "${CHILD}" was not resumed for this message: it was cancelled for good. The message was not delivered.`,
		],
	);
	const again = departed.admitWake(CHILD, wakeSender(), send("m2"));
	assert.ok(again.kind === "queued" && again.wake !== undefined, "a later message may ask again");
});

/** The time a pause lasted on main before #5999's first version gave up its messages; no limit applies now. */
const LONGER_THAN_THE_OLD_HOUR_MS = 2 * 60 * 60_000;

test("a paused subagent is never woken: its message waits, with no time limit, until it is continued (#5999)", () => {
	vi.useFakeTimers();
	const { departed, failed } = children();
	ended(departed, "stopped", "hold");
	const held = send("m1");
	assert.deepEqual(departed.admitWake(CHILD, wakeSender(), held), { kind: "queued", target: PAUSED_RECIPIENT_TARGET });
	assert.equal(isHeldWhilePaused(held), true);
	assert.equal(departed.sizes().timers, 0, "nothing times a paused subagent's message out");
	vi.advanceTimersByTime(LONGER_THAN_THE_OLD_HOUR_MS);
	assert.equal(failed.length, 0);
	// Its launching session continues it: it registers again and takes the message.
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((delivered) => delivered.messageId),
		["m1"],
	);
	assert.equal(failed.length, 0);
});

test("a paused subagent's message fails once, plainly, when the session that launched it is gone for good (#5999)", () => {
	vi.useFakeTimers();
	// Its connection drops and nothing of its host session comes back: it may still (`atomic -c`), for 7 days.
	const dropped = children();
	ended(dropped.departed, "stopped", "hold");
	dropped.departed.admitWake(CHILD, wakeSender(), send("m1"));
	dropped.departed.dropOwner(OWNER, "host-session");
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_RETURN_MS + LONGER_THAN_THE_OLD_HOUR_MS);
	assert.equal(dropped.failed.length, 0, "its launching session may still come back");
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS);
	assert.deepEqual(
		dropped.failed.map((failure) => [failure.held.messageId, failure.reason]),
		[
			[
				"m1",
				`Subagent "${CHILD}" was not continued for this message: the session that launched it has not been back for 7 days. The message was not delivered; send it again if it is still needed.`,
			],
		],
	);
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS);
	assert.equal(dropped.failed.length, 1, "once");

	// It said goodbye for good: nothing waits.
	const closed = children();
	ended(closed.departed, "stopped", "hold");
	closed.departed.admitWake(CHILD, wakeSender(), send("m2"));
	closed.departed.dropOwner(OWNER, "host-session", true);
	assert.deepEqual(
		closed.failed.map((failure) => failure.reason),
		[
			`Subagent "${CHILD}" is paused and the session that launched it ended, so nothing can continue it now. The message was not delivered; send it again if it is still needed.`,
		],
	);
	// Cancelled for good while paused: it fails with that refusal.
	const killed = children();
	ended(killed.departed, "stopped", "hold");
	killed.departed.admitWake(CHILD, wakeSender(), send("m3"));
	ended(killed.departed, "cancelled");
	assert.match(killed.failed[0]!.reason, /recipient_cancelled/);
});

test("a paused subagent's message keeps waiting when the session that launched it comes back in time (#5999)", () => {
	vi.useFakeTimers();
	const { departed, failed } = children();
	ended(departed, "stopped", "hold");
	departed.admitWake(CHILD, wakeSender(), send("m1"));
	departed.dropOwner(OWNER, "host-session");
	vi.advanceTimersByTime(ENDED_CHILD_OWNER_AWAY_MAX_MS - 1);
	assert.deepEqual(departed.adoptOrphans("owner-back", "host-session"), []);
	vi.advanceTimersByTime(LONGER_THAN_THE_OLD_HOUR_MS);
	assert.equal(failed.length, 0);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), "owner-back").map((delivered) => delivered.messageId),
		["m1"],
	);
});

test("only a send that asks to wake, to a subagent whose owner offers it, is queued; one for an away owner wakes nothing (#5999)", () => {
	const { departed } = children();
	ended(departed, "completed", "wake");
	assert.deepEqual(departed.admitWake(CHILD, wakeSender(), send("m1", { wake: false })), { kind: "none" });
	assert.deepEqual(departed.admitWake(CHILD, wakeSender(), send("m2", { broadcastId: "b" })), { kind: "none" });
	assert.deepEqual(departed.admitWake(CHILD, wakeSender("outsider", { groups: ["elsewhere"] }), send("m3")), {
		kind: "none",
	});
	const killed = children();
	ended(killed.departed, "cancelled", "wake");
	assert.deepEqual(killed.departed.admitWake(CHILD, wakeSender(), send("m4")), { kind: "none" });
	// Its owner is away: the message waits for it with the others, and nobody is asked to resume the child yet.
	const away = children(false);
	ended(away.departed, "completed", "wake");
	assert.deepEqual(away.departed.admitWake(CHILD, wakeSender(), send("m5")), {
		kind: "queued",
		target: RESUMING_RECIPIENT_TARGET,
	});
	const older = children();
	ended(older.departed, "completed");
	assert.deepEqual(older.departed.admitWake(CHILD, wakeSender(), send("m6")), { kind: "none" });
	const unhooked = new DepartedChildren(() => {});
	unhooked.mark(OWNER, [{ childName: CHILD, group: "default", aliases: [], outcome: "completed", messages: "wake" }]);
	assert.deepEqual(unhooked.admitWake(CHILD, wakeSender(), send("m7")), { kind: "none" });
});

test("the messages queued for one subagent are bounded in bytes, and refused beyond it with its ended refusal (#5999)", () => {
	const { departed } = children();
	ended(departed, "stopped", "hold");
	const large = "x".repeat(1024 * 1024);
	let refused: ReturnType<DepartedChildren["admitWake"]> | undefined;
	for (let index = 0; index < 64 && refused === undefined; index++) {
		const admission = departed.admitWake(CHILD, wakeSender(), send(`m${index}`, { text: large }));
		if (admission.kind === "refused") refused = admission;
	}
	assert.ok(refused?.kind === "refused");
	assert.equal(refused.error.code, "recipient_stopped");
	assert.match(refused.reason, /The message was not queued for it: \d+ MiB of messages already wait for it\.$/);
	assert.ok(departed.queuedBytes <= ENDED_CHILD_QUEUE_BYTES_MAX);
});

test("a send that waited for the owner's verdict is queued once the verdict lets it, or refused as before (#5999)", () => {
	const { departed } = children();
	departed.depart({ ownerSessionId: OWNER, childName: CHILD, group: "default", aliases: [] });
	const flagged = send("m1");
	const plain = send("m2", { wake: false });
	assert.equal(departed.admit(CHILD, wakeSender(), flagged, true, wakeSender()).kind, "held");
	assert.equal(departed.admit(CHILD, wakeSender(), plain, true).kind, "held");
	const marked = ended(departed, "completed", "wake");
	assert.deepEqual(
		marked.queued.map(({ held, target }) => [held.messageId, target]),
		[["m1", RESUMING_RECIPIENT_TARGET]],
	);
	assert.equal(marked.wakes.length, 1);
	assert.deepEqual(
		marked.refused.map(({ held, error }) => [held.messageId, error.code]),
		[["m2", "recipient_completed"]],
	);
});

test("what was queued fails when the owner ends for good, when it reports the subagent cancelled, or is forgotten (#5999)", () => {
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	departed.admitWake(CHILD, wakeSender(), send("m1"));
	ended(departed, "cancelled");
	assert.deepEqual(
		failed.map((failure) => failure.reason),
		[
			`Subagent "${CHILD}" was cancelled for good and has no live session (recipient_cancelled). It cannot be resumed; launch a fresh subagent if its work is still needed.`,
		],
	);
	ended(departed, "completed", "wake");
	departed.admitWake(CHILD, wakeSender(), send("m2"));
	// Only away, it may come back: the message waits for it.
	departed.dropOwner(OWNER, "host-session");
	assert.equal(failed.length, 1);
	assert.equal(departed.heldSendCount, 1);
	assert.deepEqual(departed.adoptOrphans(OWNER, "host-session"), []);
	departed.dropOwner(OWNER, "host-session", true);
	assert.match(failed.at(-1)!.reason, /the session that launched it disconnected before it was resumed/);
	assert.equal(departed.heldSendCount, 0);
});

test("a restoring hold of a subagent queued for keeps its queue; a release or a hosting forgets it (#5999)", () => {
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	departed.admitWake(CHILD, wakeSender(), send("m1"));
	assert.deepEqual(departed.supersede(OWNER, CHILD, true), []);
	assert.equal(departed.heldSendCount, 1, "the resume's own hold keeps what was queued");
	assert.deepEqual(failed, []);
	assert.deepEqual(departed.supersede(OWNER, CHILD), []);
	assert.equal(failed.length, 1);
});

test("a subagent's wake budget defers rather than refusing at rate bounds, while chains still stop at their bound (#5999)", () => {
	let now = 0;
	const budget = new EndedChildWakeBudget(() => now);
	// Two immediate wakes in the first minute fit the burst bound; the third defers until the first ages out.
	assert.deepEqual(budget.check("child", undefined), { ok: true, depth: 1 });
	budget.commit("child");
	now += 10_000;
	assert.deepEqual(budget.check("child", undefined), { ok: true, depth: 1 });
	budget.commit("child");
	const burstDeferred = budget.check("child", undefined);
	assert.equal(burstDeferred.ok, true);
	assert.equal(burstDeferred.ok ? burstDeferred.deferMs : undefined, 50_000);

	// Space out the remaining wakes past 1 minute each until the 10-minute window holds 6 wakes.
	now = 60_000;
	for (let index = 2; index < ENDED_CHILD_WAKES_PER_WINDOW; index++) {
		assert.deepEqual(budget.check("child", undefined), { ok: true, depth: 1 });
		budget.commit("child");
		now += 60_000;
	}
	const longDeferred = budget.check("child", undefined);
	assert.equal(longDeferred.ok, true);
	assert.equal(longDeferred.ok ? longDeferred.deferMs : undefined, ENDED_CHILD_WAKE_WINDOW_MS - now);
	now = ENDED_CHILD_WAKE_WINDOW_MS;
	assert.deepEqual(budget.check("child", undefined), { ok: true, depth: 1 }, "the window moves on");

	// Chain-depth overflow still fails closed even when the target child's rate window is full.
	budget.awoke("a", 1);
	assert.deepEqual(budget.check("b", "a"), { ok: true, depth: 2 }, "a wake from a woken sender is one further down");
	budget.commit("b");
	budget.commit("b");
	budget.awoke("a", ENDED_CHILD_WAKE_CHAIN_MAX);
	const chained = budget.check("b", "a");
	assert.equal(chained.ok, false);
	assert.match(chained.ok ? "" : chained.why, /wakes stop at 4 in a row/);
	budget.resumedByOwner("a");
	const afterOwner = budget.check("b", "a");
	assert.equal(afterOwner.ok, true, "an owner's own resume starts no chain");
	assert.equal(afterOwner.ok ? afterOwner.depth : undefined, 1);
	budget.awoke("a", ENDED_CHILD_WAKE_CHAIN_MAX);
	now += ENDED_CHILD_WAKE_WINDOW_MS + 1;
	assert.deepEqual(budget.check("b", "a"), { ok: true, depth: 1 }, "a wake older than the window counts no more");
});

test("a subagent its owner already holds takes a message without a wake, and a hold given up fails what waits (#5999)", () => {
	vi.useFakeTimers();
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	assert.deepEqual(departed.admitWake(CHILD, wakeSender(), send("m1"), true), {
		kind: "queued",
		target: RESUMING_RECIPIENT_TARGET,
	});
	departed.holdEnded(OWNER, CHILD, {});
	assert.equal(failed.length, 0, "a hold that ended for no reason given keeps the queue");
	departed.holdEnded(OWNER, CHILD, { refusal: "Subagent `x` did not start: boom The message was not sent." });
	assert.deepEqual(
		failed.map((failure) => failure.reason),
		["Subagent `x` did not start: boom The message was not sent."],
	);
	departed.admitWake(CHILD, wakeSender(), send("m2"), true);
	departed.holdEnded(OWNER, CHILD, { gone: "gone for good" });
	assert.equal(failed.at(-1)!.reason, "gone for good");
	assert.deepEqual(
		departed.admitWake(CHILD, wakeSender(), send("m3")),
		{ kind: "none" },
		"a gone subagent is forgotten",
	);

	const unstarted = children();
	ended(unstarted.departed, "completed", "wake");
	unstarted.departed.admitWake(CHILD, wakeSender(), send("m4"), true);
	vi.advanceTimersByTime(ENDED_CHILD_WAKE_START_MAX_MS);
	assert.match(unstarted.failed[0]!.reason, /it did not start in time/);
});

test("an owner with no host session to come back as that disconnects fails what was queued with main's text (#5999)", () => {
	const { departed, failed } = children();
	ended(departed, "completed", "wake");
	departed.admitWake(CHILD, wakeSender(), send("m1"));
	departed.dropOwner(OWNER);
	assert.deepEqual(
		failed.map((failure) => failure.reason),
		[
			`Subagent "${CHILD}" was not resumed for this message: the session that launched it disconnected before it was resumed. The message was not delivered.`,
		],
	);
});

test("a message that alone takes more than a subagent's 32 MiB where it is kept is refused saying so, not citing a backlog (#5999)", () => {
	const failed: EndedChildWakeFailure[] = [];
	const departed = new DepartedChildren(() => {}, undefined, undefined, undefined, {
		failed: (failures) => failed.push(...failures),
		budget: new EndedChildWakeBudget(),
		ownerLive: () => true,
		storedBytes: () => ENDED_CHILD_QUEUE_BYTES_MAX + 4 * 1024 * 1024,
	});
	ended(departed, "stopped", "hold");
	const refused = departed.admitWake(CHILD, wakeSender(), send("m1"));
	assert.ok(refused.kind === "refused");
	assert.match(
		refused.reason,
		/The message was not queued for it: it takes 36 MiB where it is kept, more than the 32 MiB that can wait for one subagent\.$/,
	);
});

test("20 messages over 1 minute to an ended child coalesce into <= 2 wakes in the minute and deliver all 20 in FIFO order without refusals", () => {
	vi.useFakeTimers();
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));
	const delivered: string[] = [];

	const runWake = (wake: EndedChildWakeRequest) => {
		assert.equal(departed.answerWake(OWNER, CHILD, wake.wakeId, true), true);
		const batch = departed.registered(CHILD, new Set(["default"]), OWNER);
		delivered.push(...batch.map((held) => held.messageId));
		ended(departed, "completed", "wake");
	};

	ended(departed, "completed", "wake");
	// Send 20 messages spaced 3 seconds apart across 1 minute (t = 0..57s); the child completes each turn immediately.
	for (let index = 1; index <= 20; index++) {
		const admission = departed.admitWake(CHILD, wakeSender(), send(`m${index}`));
		assert.equal(admission.kind, "queued", `message m${index} must be queued, never refused`);
		assert.equal(admission.kind === "queued" ? admission.target : undefined, RESUMING_RECIPIENT_TARGET);
		if (admission.kind === "queued" && admission.wake !== undefined) {
			woken.push(admission.wake);
			runWake(admission.wake);
		}
		if (index < 20) vi.advanceTimersByTime(3_000);
	}

	// Within the 1-minute window [0, 60s), at most 2 wakes ran; the remaining 18 messages wait on one deferred timer.
	assert.ok(woken.length <= 2, `expected <= 2 wakes during the 1-minute window, got ${woken.length}`);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 1, "one coalesced deferred wake timer");

	// Advance to the end of the 1-minute burst window: one coalesced wake fires and delivers all remaining messages.
	vi.advanceTimersByTime(3_000);
	assert.equal(woken.length, 3);
	runWake(woken[2]!);
	assert.deepEqual(
		delivered,
		Array.from({ length: 20 }, (_, i) => `m${i + 1}`),
		"all 20 messages delivered once in exact FIFO order",
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0, "no leaked timers");
});

test("past the 6 wakes / 10 min window, arriving messages coalesce into one deferred wake instead of refusing", () => {
	vi.useFakeTimers();
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));

	// Perform 6 wakes spaced 90 seconds apart (t = 0, 90s, 180s, 270s, 360s, 450s).
	for (let i = 1; i <= ENDED_CHILD_WAKES_PER_WINDOW; i++) {
		ended(departed, "completed", "wake");
		const adm = departed.admitWake(CHILD, wakeSender(), send(`w${i}`));
		assert.equal(adm.kind, "queued");
		assert.ok(adm.kind === "queued" && adm.wake !== undefined);
		assert.equal(departed.answerWake(OWNER, CHILD, adm.wake.wakeId, true), true);
		assert.deepEqual(
			departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
			[`w${i}`],
		);
		if (i < ENDED_CHILD_WAKES_PER_WINDOW) vi.advanceTimersByTime(90_000);
	}

	// Now 6 wakes have occurred in the last 7.5 min; messages 7, 8, 9 arrive at t = 450s..460s.
	ended(departed, "completed", "wake");
	for (const id of ["m7", "m8", "m9"]) {
		const adm = departed.admitWake(CHILD, wakeSender(), send(id));
		assert.equal(adm.kind, "queued", `${id} must coalesce, never be refused`);
		assert.equal(adm.kind === "queued" ? adm.wake : undefined, undefined);
		vi.advanceTimersByTime(5_000);
	}
	assert.equal(woken.length, 0, "no wake before 10-minute window opens");
	assert.equal(failed.length, 0);

	// Advance to t = 600s (10 min after wake #1): one single deferred wake fires for m7, m8, m9.
	vi.advanceTimersByTime(ENDED_CHILD_WAKE_WINDOW_MS - 465_000);
	assert.equal(woken.length, 1);
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m7", "m8", "m9"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("a duplicate mark after accept preserves the in-flight wake; a restoring hold ending without registration triggers a fresh wake on mark", () => {
	vi.useFakeTimers();
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));

	ended(departed, "completed", "wake");
	const first = departed.admitWake(CHILD, wakeSender(), send("m1"));
	assert.ok(first.kind === "queued" && first.wake !== undefined);
	assert.equal(departed.admitWake(CHILD, wakeSender(), send("m2")).kind, "queued");
	assert.equal(departed.admitWake(CHILD, wakeSender(), send("m3")).kind, "queued");
	assert.equal(departed.answerWake(OWNER, CHILD, first.wake.wakeId, true), true);

	// Replayed/duplicate marks on reconnect while the accepted wake is in flight must NOT issue a second wake.
	assert.equal(
		ended(departed, "completed", "wake").wakes.length,
		0,
		"duplicate completed mark preserves accepted wake",
	);
	assert.equal(
		ended(departed, "failed", "wake").wakes.length,
		0,
		"mark without ended restoring attempt preserves wake",
	);
	// Even while a restoring hold is still active, a replayed mark must NOT issue a duplicate wake.
	assert.deepEqual(departed.supersede(OWNER, CHILD, true), []);
	assert.equal(
		ended(departed, "completed", "wake").wakes.length,
		0,
		"replayed mark during active restoring hold preserves wake",
	);

	// Now the restoring attempt ends without registration (crash mid-wake), then the owner reports the child ended as failed.
	departed.holdEnded(OWNER, CHILD, {});
	const crashed = ended(departed, "failed", "wake");
	assert.equal(crashed.wakes.length, 1, "ended restoring attempt + failed mark starts one fresh wake");
	assert.notEqual(crashed.wakes[0]!.wakeId, first.wake.wakeId);
	assert.equal(departed.answerWake(OWNER, CHILD, crashed.wakes[0]!.wakeId, true), true);

	// Even if a second crash happens immediately, the 3rd recovery wake is rate-paced (no spin loop).
	assert.deepEqual(departed.supersede(OWNER, CHILD, true), []);
	departed.holdEnded(OWNER, CHILD, {});
	const crashedAgain = ended(departed, "failed", "wake");
	assert.equal(crashedAgain.wakes.length, 0, "crash loop is paced by the rolling window");
	assert.equal(departed.sizes().timers, 1);
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 1);
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);

	const delivered = departed.registered(CHILD, new Set(["default"]), OWNER);
	assert.deepEqual(
		delivered.map((held) => held.messageId),
		["m1", "m2", "m3"],
		"every queued message delivered once in exact order after mid-wake crashes",
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("deferred wake timers are disarmed cleanly on direct resume, pause, cancel, away owner, or unqueue", () => {
	vi.useFakeTimers();
	const woken: EndedChildWakeRequest[] = [];
	let ownerLive = true;
	const budget = new EndedChildWakeBudget(() => Date.now());
	const { departed, failed } = children(
		() => ownerLive,
		budget,
		(wake) => woken.push(wake),
	);

	const fillBurst = () => {
		budget.commit(`${OWNER}\0${CHILD}`);
		budget.commit(`${OWNER}\0${CHILD}`);
	};

	// Direct resume (supersede restoring=true) disarms deferred timer and keeps queue.
	fillBurst();
	ended(departed, "completed", "wake");
	const m1 = send("m1");
	assert.equal(departed.admitWake(CHILD, wakeSender(), m1).kind, "queued");
	assert.equal(departed.sizes().timers, 1);
	assert.deepEqual(departed.supersede(OWNER, CHILD, true), []);
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 0, "no spurious deferred wake after owner started restoring");
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m1"],
	);
	assert.equal(departed.sizes().timers, 0);

	// Pausing (messages="hold") disarms deferred timer without failing queue.
	fillBurst();
	ended(departed, "completed", "wake");
	assert.equal(departed.admitWake(CHILD, wakeSender(), send("m2")).kind, "queued");
	assert.equal(departed.sizes().timers, 1);
	ended(departed, "stopped", "hold");
	assert.equal(departed.sizes().timers, 0);
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 0);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m2"],
	);

	// Unqueueing the last message disarms deferred timer.
	fillBurst();
	ended(departed, "completed", "wake");
	const m3 = send("m3");
	assert.equal(departed.admitWake(CHILD, wakeSender(), m3).kind, "queued");
	assert.equal(departed.sizes().timers, 1);
	assert.equal(departed.unqueue(m3), true);
	assert.equal(departed.sizes().timers, 0);
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 0);

	// Resumably disconnecting owner disarms deferred timer and wakes on return once window opens.
	vi.advanceTimersByTime(ENDED_CHILD_WAKE_WINDOW_MS);
	fillBurst();
	ended(departed, "completed", "wake");
	assert.equal(departed.admitWake(CHILD, wakeSender(), send("m4")).kind, "queued");
	assert.equal(departed.sizes().timers, 1);
	ownerLive = false;
	departed.dropOwner(OWNER, "host-1");
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 0, "away owner receives no wake");
	ownerLive = true;
	departed.adoptOrphans(OWNER, "host-1");
	const resumed = ended(departed, "completed", "wake");
	assert.equal(resumed.wakes.length, 1, "returning owner gets one wake once window opened");
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m4"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("early setTimeout jitter re-arms the deferred wake timer instead of exceeding the window bound", () => {
	vi.useFakeTimers();
	let mono = 1_000;
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => mono);
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));

	budget.commit(`${OWNER}\0${CHILD}`);
	budget.commit(`${OWNER}\0${CHILD}`);
	ended(departed, "completed", "wake");
	assert.equal(departed.admitWake(CHILD, wakeSender(), send("m1")).kind, "queued");
	assert.equal(departed.sizes().timers, 1);

	// Timer fires while monotonic clock is still 1ms short of the 1-minute window: re-arms for 1ms instead of firing early.
	mono = 60_999;
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 0, "never exceeds rolling window on early timer wakeup");
	assert.equal(departed.sizes().timers, 1, "re-armed for the remaining 1ms");

	mono = 61_000;
	vi.advanceTimersByTime(1);
	assert.equal(woken.length, 1, "fires once monotonic window opens");
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m1"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("a separate run of the same logical sender while a wake is deferred cannot lower or raise the queued wake's chain depth", () => {
	vi.useFakeTimers();
	let mono = 1_000;
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => mono);
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));
	const senderAKey = `${OWNER}\0subagent-a`;

	// Case 1 (lower replacement must not extend chain past 4 within the same chain window):
	// Sender A woke at depth 3 at t=1_000 (chain window expires at t=601_000); child B already hit 2 wakes in 1 min.
	budget.awoke(senderAKey, 3);
	budget.commit(`${OWNER}\0${CHILD}`);
	budget.commit(`${OWNER}\0${CHILD}`);
	ended(departed, "completed", "wake");

	mono = 11_000;
	const deferredFromDeep = departed.admitWake(CHILD, wakeSender("sender-a", { wakeKey: senderAKey }), send("m-deep"));
	assert.equal(deferredFromDeep.kind, "queued");
	assert.equal(deferredFromDeep.kind === "queued" ? deferredFromDeep.wake : undefined, undefined);

	// Before B's deferred timer fires, A is resumed by its owner (resetting A's live depth to 0).
	mono = 21_000;
	budget.resumedByOwner(senderAKey);

	// B's deferred timer fires at t=61_000 (still inside A's original 10-minute chain window):
	// B must wake at the captured depth 4, not depth 1.
	mono = 61_000;
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 1);
	assert.equal(woken[0]!.depth, 4, "deferred wake preserves original depth 4 within the chain window");
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m-deep"],
	);
	// Now B is awake at depth 4, so if B tries to wake A within the window, chain depth 5 > 4 refuses.
	const loopBack = budget.check(senderAKey, `${OWNER}\0${CHILD}`);
	assert.equal(loopBack.ok, false, "original chain still stops at depth 4");

	// Case 2 (higher replacement must not fail an already-deferred wake or unrelated coalesced messages):
	mono = 700_000;
	budget.resumedByOwner(senderAKey);
	budget.commit(`${OWNER}\0${CHILD}`);
	budget.commit(`${OWNER}\0${CHILD}`);
	ended(departed, "completed", "wake");

	// Sender A (depth 0 -> wake depth 1) sends m-clean, followed by unrelated peer sending m-peer.
	mono = 710_000;
	assert.equal(
		departed.admitWake(CHILD, wakeSender("sender-a", { wakeKey: senderAKey }), send("m-clean")).kind,
		"queued",
	);
	assert.equal(departed.admitWake(CHILD, wakeSender("peer-p"), send("m-peer")).kind, "queued");

	// Before B's deferred timer fires, an unrelated run of sender A wakes at depth 4.
	mono = 720_000;
	budget.awoke(senderAKey, ENDED_CHILD_WAKE_CHAIN_MAX);

	// B's deferred timer fires: m-clean's original depth 1 still applies; neither m-clean nor m-peer fails.
	mono = 760_000;
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 2, "later deeper run of same sender does not poison deferred queue");
	assert.equal(woken[1]!.depth, 1);
	assert.equal(failed.length, 0);
	assert.equal(departed.answerWake(OWNER, CHILD, woken[1]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m-clean", "m-peer"],
	);

	// Case 3 (chain window expiry while deferred):
	// Sender A woke at depth 3 at t=760_000 (expires at t=1_360_000). At t=1_350_000, B is deferred 50s past expiry.
	mono = 760_000;
	budget.awoke(senderAKey, 3);
	mono = 1_340_000;
	budget.commit(`${OWNER}\0${CHILD}`);
	budget.commit(`${OWNER}\0${CHILD}`);
	ended(departed, "completed", "wake");
	mono = 1_350_000;
	assert.equal(
		departed.admitWake(CHILD, wakeSender("sender-a", { wakeKey: senderAKey }), send("m-expired-chain")).kind,
		"queued",
	);
	// Timer fires at t=1_400_000 (> 1_360_000): the original chain window expired, so depth returns to 1.
	mono = 1_400_000;
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 3);
	assert.equal(woken[2]!.depth, 1, "expired chain window counts no more");
	assert.equal(departed.answerWake(OWNER, CHILD, woken[2]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m-expired-chain"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});

test("pre-verdict holds and unqueue-promoted messages retain the chain evidence captured at admission", () => {
	vi.useFakeTimers();
	let mono = 1_000;
	const woken: EndedChildWakeRequest[] = [];
	const budget = new EndedChildWakeBudget(() => mono);
	const { departed, failed } = children(true, budget, (wake) => woken.push(wake));
	const senderAKey = `${OWNER}\0subagent-a`;

	// Pre-verdict hold: sender A at depth 3 sends while verdict is pending, then owner resumes A before mark().
	budget.awoke(senderAKey, 3);
	departed.depart({ ownerSessionId: OWNER, childName: CHILD, group: "default", aliases: [] });
	assert.equal(
		departed.admit(
			CHILD,
			wakeSender("sender-a"),
			send("m-held"),
			true,
			wakeSender("sender-a", { wakeKey: senderAKey }),
		).kind,
		"held",
	);
	mono = 5_000;
	budget.resumedByOwner(senderAKey);
	const marked = ended(departed, "completed", "wake");
	assert.equal(marked.wakes.length, 1);
	assert.equal(marked.wakes[0]!.depth, 4, "pre-verdict hold keeps admission-time chain depth");
	assert.equal(departed.answerWake(OWNER, CHILD, marked.wakes[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m-held"],
	);

	// Unqueue promotion: m1 (peer, depth 1) defers B; m2 (sender A at depth 3) joins; A resets; m1 is unqueued.
	mono = 100_000;
	budget.awoke(senderAKey, 3);
	budget.commit(`${OWNER}\0${CHILD}`);
	budget.commit(`${OWNER}\0${CHILD}`);
	ended(departed, "completed", "wake");
	const m1 = send("m1");
	const m2 = send("m2");
	assert.equal(departed.admitWake(CHILD, wakeSender("peer-p"), m1).kind, "queued");
	assert.equal(departed.admitWake(CHILD, wakeSender("sender-a", { wakeKey: senderAKey }), m2).kind, "queued");
	mono = 110_000;
	budget.resumedByOwner(senderAKey);
	assert.equal(departed.unqueue(m1), true);
	mono = 160_000;
	vi.advanceTimersByTime(60_000);
	assert.equal(woken.length, 1);
	assert.equal(woken[0]!.depth, 4, "promoted message retains its admission-time chain depth");
	assert.equal(departed.answerWake(OWNER, CHILD, woken[0]!.wakeId, true), true);
	assert.deepEqual(
		departed.registered(CHILD, new Set(["default"]), OWNER).map((h) => h.messageId),
		["m2"],
	);
	assert.equal(failed.length, 0);
	assert.equal(departed.sizes().timers, 0);
});
