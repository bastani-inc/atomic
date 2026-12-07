import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { AgentSessionInternalSurface as AgentSession } from "../../packages/coding-agent/src/core/agent-session-methods.ts";
import {
	flushTurnWriteHold,
	openTurnWriteHold,
} from "../../packages/coding-agent/src/core/agent-session-turn-writes.ts";
import type { TurnWriteHold } from "../../packages/coding-agent/src/core/session-manager-core.ts";

function makeSession(nextHold: () => TurnWriteHold): AgentSession {
	return {
		sessionManager: {
			holdTurnWrites: nextHold,
		},
	} as unknown as AgentSession;
}

function makeHold(flush: () => Promise<void>): TurnWriteHold {
	return {
		flush,
		deferNotification: () => false,
		stageSystemMessage: async () => ({ entryId: "e", staged: true }),
		stageCustomEntry: async () => ({ entryId: "e", staged: true }),
		stageCustomMessageEntry: async () => ({ entryId: "e", staged: true }),
	};
}

async function flushMicrotasks(turns = 4): Promise<void> {
	for (let i = 0; i < turns; i += 1) {
		await Promise.resolve();
	}
}

describe("flushTurnWriteHold serialization", () => {
	test("chains overlapping flushes strictly in order and makes no-hold waiters await the tail flush", async () => {
		const events: string[] = [];
		const release1 = Promise.withResolvers<void>();
		const release2 = Promise.withResolvers<void>();
		const holds: TurnWriteHold[] = [
			makeHold(async () => {
				events.push("hold1:start");
				await release1.promise;
				events.push("hold1:end");
			}),
			makeHold(async () => {
				events.push("hold2:start");
				await release2.promise;
				events.push("hold2:end");
			}),
		];
		const session = makeSession(() => {
			const hold = holds.shift();
			assert.ok(hold, "expected a queued hold");
			return hold;
		});

		openTurnWriteHold(session);
		const flush1 = flushTurnWriteHold(session);
		await flushMicrotasks();
		assert.deepEqual(events, ["hold1:start"]);

		openTurnWriteHold(session);
		const flush2 = flushTurnWriteHold(session);
		let waiterResolved = false;
		const waiter = flushTurnWriteHold(session).then(() => {
			waiterResolved = true;
		});
		await flushMicrotasks();
		assert.deepEqual(events, ["hold1:start"], "hold 2 must not start before hold 1 finishes");
		assert.equal(waiterResolved, false);

		release1.resolve();
		await flush1;
		await flushMicrotasks();
		assert.deepEqual(events, ["hold1:start", "hold1:end", "hold2:start"]);
		assert.equal(waiterResolved, false, "no-hold waiter must stay pending until tail hold 2 finishes");

		release2.resolve();
		await Promise.all([flush2, waiter]);
		assert.equal(waiterResolved, true);
		assert.deepEqual(events, ["hold1:start", "hold1:end", "hold2:start", "hold2:end"]);

		// Once idle, a subsequent no-hold flush completes immediately.
		await flushTurnWriteHold(session);
	});

	test("continues chained flushes and clears the tail entry when a flush rejects or throws synchronously", async () => {
		const events: string[] = [];
		const release1 = Promise.withResolvers<void>();
		const holds: TurnWriteHold[] = [
			makeHold(async () => {
				events.push("rejecting:start");
				await release1.promise;
				events.push("rejecting:throw");
				throw new Error("simulated ENOSPC");
			}),
			makeHold(async () => {
				events.push("second:run");
			}),
			makeHold(() => {
				events.push("sync-throw");
				throw new Error("synchronous failure");
			}),
			makeHold(async () => {
				events.push("after-sync-throw:run");
			}),
		];
		const session = makeSession(() => {
			const hold = holds.shift();
			assert.ok(hold, "expected a queued hold");
			return hold;
		});

		openTurnWriteHold(session);
		const flush1 = flushTurnWriteHold(session);
		await flushMicrotasks();

		openTurnWriteHold(session);
		const flush2 = flushTurnWriteHold(session);
		const waiter = flushTurnWriteHold(session);

		release1.resolve();
		await Promise.all([flush1, flush2, waiter]);
		assert.deepEqual(events, ["rejecting:start", "rejecting:throw", "second:run"]);

		openTurnWriteHold(session);
		await flushTurnWriteHold(session);

		openTurnWriteHold(session);
		await flushTurnWriteHold(session);
		assert.deepEqual(events, [
			"rejecting:start",
			"rejecting:throw",
			"second:run",
			"sync-throw",
			"after-sync-throw:run",
		]);
	});

	test("clears the flushing entry before waking waiters so a follow-up flush starts cleanly", async () => {
		const events: string[] = [];
		const release1 = Promise.withResolvers<void>();
		const holds: TurnWriteHold[] = [
			makeHold(async () => {
				events.push("hold1:start");
				await release1.promise;
				events.push("hold1:end");
			}),
			makeHold(async () => {
				events.push("hold2:run");
			}),
		];
		const session = makeSession(() => {
			const hold = holds.shift();
			assert.ok(hold, "expected a queued hold");
			return hold;
		});

		openTurnWriteHold(session);
		const flush1 = flushTurnWriteHold(session);
		await flushMicrotasks();

		const chainedFromWaiter = flushTurnWriteHold(session).then(async () => {
			events.push("waiter:woke");
			openTurnWriteHold(session);
			await flushTurnWriteHold(session);
		});

		release1.resolve();
		await Promise.all([flush1, chainedFromWaiter]);
		assert.deepEqual(events, ["hold1:start", "hold1:end", "waiter:woke", "hold2:run"]);
	});
});
