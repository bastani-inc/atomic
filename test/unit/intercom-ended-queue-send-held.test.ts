import assert from "node:assert/strict";
import { Socket } from "node:net";
import { afterEach, test, vi } from "vitest";
import { IntercomClient } from "../../packages/intercom/broker/client.js";
import {
	DurableEndedQueue,
	ENDED_QUEUE_LOAD_WAIT_MS,
	ENDED_QUEUE_OPEN_WAIT_ENV,
	ENDED_QUEUE_OPEN_WAIT_MS,
	ENDED_QUEUE_PERSIST_HOLD_DELAY_MS,
	ENDED_QUEUE_SEND_HOLD_MAX_MS,
	EndedQueueSendHold,
	endedQueueSendHoldCapMs,
} from "../../packages/intercom/broker/durable-ended-queue.js";
import {
	ENDED_QUEUE_LOCK_WAIT_MS,
	EndedChildWakeBudget,
	RESUMING_RECIPIENT_TARGET,
} from "../../packages/intercom/broker/ended-child-wakes.js";
import type { SendClientMessage } from "../../packages/intercom/broker/send-handler.js";
import type { EndedChildQueueStore } from "../../packages/intercom/broker/sql-ended-child-queue-store.js";
import {
	HELD_SEND_GRACE_MS,
	RECIPIENT_SAVE_MAX_WAIT_MS,
	SEND_RESPONSE_TIMEOUT_MS,
} from "../../packages/intercom/retry-policy.js";
import type { BrokerMessage } from "../../packages/intercom/types.js";

type SendHeldFrame = Extract<BrokerMessage, { type: "send_held" }>;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
});

function connectedClient() {
	const client = new IntercomClient();
	const outbound: Array<Record<string, unknown>> = [];
	const socket = new Socket();
	vi.spyOn(socket, "write").mockImplementation((data) => {
		assert.ok(Buffer.isBuffer(data));
		outbound.push(JSON.parse(data.subarray(4).toString("utf8")) as Record<string, unknown>);
		return true;
	});
	const internal = client as unknown as {
		socket: Socket;
		_sessionId: string;
		handleBrokerMessage(message: BrokerMessage): void;
	};
	internal.socket = socket;
	internal._sessionId = "sender";
	const receive = (message: BrokerMessage) => internal.handleBrokerMessage(message);
	return { client, socket, outbound, receive };
}

function sendFrame(overrides: Partial<SendClientMessage> = {}): SendClientMessage {
	return {
		type: "send",
		to: "worker-1",
		awaitRestoringRecipient: true,
		wakeEndedRecipient: true,
		attemptId: "attempt-1",
		message: { id: "msg-1", timestamp: 1, content: { text: "hello" } },
		...overrides,
	};
}

test("combined restore, count, and persist waits summing past 10 s extend IntercomClient via send_held and succeed", async () => {
	vi.useFakeTimers();
	const { client, socket, outbound, receive } = connectedClient();
	const emitted: SendHeldFrame[] = [];
	const holds = new EndedQueueSendHold((_sock, frame) => {
		emitted.push(frame);
		receive(frame);
	});
	cleanups.push(() => holds.clear());

	let settled = false;
	const sent = client
		.send("worker-1", { text: "work", messageId: "msg-sum", wakeEndedRecipient: true })
		.finally(() => {
			settled = true;
		});
	const wire = outbound[0] as SendClientMessage;
	const attemptId = wire.attemptId as string;
	holds.track(wire);

	// Phase 1: restore holds for 4.8 s (within 5 s default).
	assert.equal(holds.holdPhase(socket, wire, "msg-sum", attemptId, "restore", ENDED_QUEUE_LOAD_WAIT_MS), true);
	await vi.advanceTimersByTimeAsync(4_800);
	assert.equal(settled, false);

	// Phase 2: count holds for 1.9 s (within 2 s default).
	assert.equal(holds.holdPhase(socket, wire, "msg-sum", attemptId, "count", ENDED_QUEUE_OPEN_WAIT_MS), true);
	await vi.advanceTimersByTimeAsync(1_900);
	assert.equal(settled, false);

	// Phase 3: persist holds for 5.5 s (total elapsed = 12.2 s > 10 s SEND_RESPONSE_TIMEOUT_MS).
	const stopPersist = holds.beginPersist(socket, wire, "msg-sum", attemptId);
	await vi.advanceTimersByTimeAsync(5_500);
	assert.equal(settled, false, "extended client must not time out at 10 s");
	stopPersist();

	receive({ type: "queued", messageId: "msg-sum", attemptId, target: RESUMING_RECIPIENT_TARGET, position: 1 });
	assert.deepEqual(await sent, {
		id: "msg-sum",
		delivered: false,
		queued: true,
		target: RESUMING_RECIPIENT_TARGET,
		position: 1,
	});
	assert.equal(emitted.length, 3, "at most one send_held per phase");
});

test("a 60 s open-wait override respects the extension rule and stays bounded below the hard ceiling", async () => {
	vi.useFakeTimers();
	const previous = process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
	process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = "60000";
	cleanups.push(() => {
		if (previous === undefined) delete process.env[ENDED_QUEUE_OPEN_WAIT_ENV];
		else process.env[ENDED_QUEUE_OPEN_WAIT_ENV] = previous;
	});

	assert.equal(endedQueueSendHoldCapMs(ENDED_QUEUE_LOAD_WAIT_MS, 60_000), 80_000);
	assert.equal(
		endedQueueSendHoldCapMs(ENDED_QUEUE_LOAD_WAIT_MS, 2_147_483_647),
		RECIPIENT_SAVE_MAX_WAIT_MS,
		"extreme overrides clamp to RECIPIENT_SAVE_MAX_WAIT_MS",
	);

	const { client, socket, outbound, receive } = connectedClient();
	const holds = new EndedQueueSendHold((_sock, frame) => receive(frame));
	cleanups.push(() => holds.clear());

	let settled = false;
	const sent = client
		.send("worker-1", { text: "override", messageId: "msg-60s", wakeEndedRecipient: true })
		.finally(() => {
			settled = true;
		});
	const wire = outbound[0] as SendClientMessage;
	const attemptId = wire.attemptId as string;
	holds.track(wire);

	assert.equal(holds.holdPhase(socket, wire, "msg-60s", attemptId, "count", 60_000), true);
	await vi.advanceTimersByTimeAsync(55_000);
	assert.equal(settled, false, "60 s override keeps client alive past 10 s");

	receive({ type: "queued", messageId: "msg-60s", attemptId, target: RESUMING_RECIPIENT_TARGET, position: 1 });
	const result = await sent;
	assert.equal(result.queued, true);
});

test("hard total bound prevents infinite waiting when a durable store hangs", async () => {
	vi.useFakeTimers();
	const { client, socket, outbound, receive } = connectedClient();
	const emitted: SendHeldFrame[] = [];
	const holds = new EndedQueueSendHold((_sock, frame) => {
		emitted.push(frame);
		receive(frame);
	});
	cleanups.push(() => holds.clear());

	const sent = client
		.send("worker-1", { text: "hung", messageId: "msg-hung", wakeEndedRecipient: true })
		.then(
			() => "resolved",
			(error: Error) => `${error.name}: ${error.message}`,
		);
	const wire = outbound[0] as SendClientMessage;
	const attemptId = wire.attemptId as string;
	holds.track(wire);

	holds.holdPhase(socket, wire, "msg-hung", attemptId, "restore", ENDED_QUEUE_LOAD_WAIT_MS);
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_LOAD_WAIT_MS);
	holds.holdPhase(socket, wire, "msg-hung", attemptId, "count", ENDED_QUEUE_OPEN_WAIT_MS);
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_OPEN_WAIT_MS);
	holds.beginPersist(socket, wire, "msg-hung", attemptId);

	// Broker remains responsive to list_groups health checks while store hangs forever.
	const answerHealthChecks = setInterval(() => {
		for (const frame of outbound.splice(0)) {
			if (frame.type === "list_groups" && typeof frame.requestId === "string") {
				receive({ type: "groups", requestId: frame.requestId, groups: [] });
			}
		}
	}, 100);
	cleanups.push(() => clearInterval(answerHealthChecks));

	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_SEND_HOLD_MAX_MS);
	assert.equal(await sent, "Error: Send timeout", "client must time out within ENDED_QUEUE_SEND_HOLD_MAX_MS");
	assert.ok(emitted.length <= 3, "bounded number of send_held frames");
	for (const frame of emitted) {
		assert.ok(frame.timeoutMs + HELD_SEND_GRACE_MS <= ENDED_QUEUE_SEND_HOLD_MAX_MS);
	}
});

test("send_held is emitted at most once per phase, never for legacy clients, and never on fast fresh writes", async () => {
	vi.useFakeTimers();
	const emitted: SendHeldFrame[] = [];
	const holds = new EndedQueueSendHold((_sock, frame) => emitted.push(frame));
	cleanups.push(() => holds.clear());
	const socket = new Socket();

	// Re-entering restore (identifying_targets -> loading) emits at most once.
	const capable = sendFrame();
	holds.track(capable);
	assert.equal(holds.holdPhase(socket, capable, "msg-1", "attempt-1", "restore", ENDED_QUEUE_LOAD_WAIT_MS), true);
	assert.equal(holds.holdPhase(socket, capable, "msg-1", "attempt-1", "restore", ENDED_QUEUE_LOAD_WAIT_MS), false);
	assert.equal(emitted.length, 1);

	// Fast fresh durable persist (< ENDED_QUEUE_PERSIST_HOLD_DELAY_MS) emits zero send_held and clears its timer.
	const fast = sendFrame({ message: { id: "msg-fast", timestamp: 1, content: { text: "fast" } } });
	holds.track(fast);
	const stopFast = holds.beginPersist(socket, fast, "msg-fast", "attempt-fast");
	await vi.advanceTimersByTimeAsync(100);
	stopFast();
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_PERSIST_HOLD_DELAY_MS * 2);
	assert.equal(emitted.length, 1, "fast persist must emit zero send_held");

	// Slow fresh durable persist (>= ENDED_QUEUE_PERSIST_HOLD_DELAY_MS) emits once and never repeats.
	const slow = sendFrame({ message: { id: "msg-slow", timestamp: 1, content: { text: "slow" } } });
	holds.track(slow);
	const stopSlow = holds.beginPersist(socket, slow, "msg-slow", "attempt-slow");
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_PERSIST_HOLD_DELAY_MS);
	assert.equal(emitted.length, 2, "slow persist emits one send_held after delay");
	assert.equal(emitted[1]?.messageId, "msg-slow");
	assert.equal(emitted[1]?.timeoutMs, ENDED_QUEUE_LOCK_WAIT_MS);
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_SEND_HOLD_MAX_MS);
	assert.equal(emitted.length, 2, "slow persist never repeats send_held");
	stopSlow();

	// Legacy client without awaitRestoringRecipient never receives send_held.
	const legacy = sendFrame({ awaitRestoringRecipient: undefined });
	holds.track(legacy);
	assert.equal(holds.holdPhase(socket, legacy, "msg-legacy", "attempt-legacy", "restore", 5_000), false);
	assert.equal(holds.holdPhase(socket, legacy, "msg-legacy", "attempt-legacy", "count", 60_000), false);
	const stopLegacy = holds.beginPersist(socket, legacy, "msg-legacy", "attempt-legacy");
	await vi.advanceTimersByTimeAsync(ENDED_QUEUE_PERSIST_HOLD_DELAY_MS * 2);
	stopLegacy();
	assert.equal(emitted.length, 2, "legacy client receives zero send_held");
});

test("a genuinely dead broker still times out at the existing send + health-check bound", async () => {
	vi.useFakeTimers();
	const { client } = connectedClient();
	let outcome: string | undefined;
	const sent = client
		.send("worker-1", { text: "dead", messageId: "msg-dead", wakeEndedRecipient: true })
		.then(
			() => {
				outcome = "resolved";
			},
			(error: Error) => {
				outcome = `${error.name}: ${error.message}`;
			},
		);

	await vi.advanceTimersByTimeAsync(SEND_RESPONSE_TIMEOUT_MS - 1);
	assert.equal(outcome, undefined);
	// SEND_RESPONSE_TIMEOUT_MS (10 s) expires, then GROUP_REQUEST_TIMEOUT_MS (5 s) health check expires.
	await vi.advanceTimersByTimeAsync(5_001);
	await sent;
	assert.equal(outcome, "IntercomBrokerTimeoutError: Send timeout");
});

test("DurableEndedQueue.restoreRemainingMs stays bounded in [0, loadWaitMs] and drops to 0 once ready", async () => {
	vi.useFakeTimers();
	let releaseTargets!: (value: string[]) => void;
	const targetsPromise = new Promise<string[]>((resolve) => {
		releaseTargets = resolve;
	});
	const store: EndedChildQueueStore = {
		id: "store-rem",
		targets: () => targetsPromise,
		load: async () => ({ rows: [], budget: [] }),
		counted: () => ({ child: 0, total: 0, counting: false }),
		whenCounted: () => Promise.resolve(),
		add: async () => "added",
		remove: async () => {},
		dispatched: async () => {},
		fail: async () => {},
		setWake: async () => {},
		setOwnerAway: async () => {},
		rekeyOwner: async () => {},
		recordBudget: async () => {},
		close: async () => {},
	};
	const queue = new DurableEndedQueue({
		openStore: async () => store,
		routingStarted: () => undefined,
		retireStore: () => {},
		budget: new EndedChildWakeBudget(),
		delivered: () => "unknown",
		log: () => {},
	});
	cleanups.push(() => queue.close());

	assert.equal(queue.restoreRemainingMs(), 0, "idle reports 0");
	await queue.decide(() => {});
	const atStart = queue.restoreRemainingMs();
	assert.ok(atStart > 0 && atStart <= ENDED_QUEUE_LOAD_WAIT_MS);
	await vi.advanceTimersByTimeAsync(2_000);
	const mid = queue.restoreRemainingMs();
	assert.ok(mid > 0 && mid < atStart);
	releaseTargets([]);
	await queue.untilLoaded();
	assert.equal(queue.restoreRemainingMs(), 0, "ready reports 0");
});
