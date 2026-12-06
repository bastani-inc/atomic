import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { TaskId } from "../src/core/tasks/contracts.js";
import {
	DELIVERY_OVERDUE_STATUS_INTERVAL_MS,
	DeliveryOverdueStatus,
} from "../src/modes/interactive/delivery-overdue-status.js";

function notice(completionId: string, waitedMs: number, subagent?: { id: string; name?: string }) {
	return {
		kind: "notice" as const,
		taskId: `task-${completionId}` as TaskId,
		completionId,
		...(subagent === undefined ? {} : { subagentSessionId: subagent.id }),
		...(subagent?.name === undefined ? {} : { agentName: subagent.name }),
		waitedMs,
	};
}

describe("the footer line for overdue notices (#7111)", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test("shows overdue notices at most once per 30 s, clears when they arrive, and logs each arrival once", () => {
		const lines: (string | undefined)[] = [];
		const log: string[] = [];
		const status = new DeliveryOverdueStatus(
			(text) => lines.push(text),
			(message) => log.push(message),
		);
		const worker3 = { id: "session-3", name: "worker-3" };
		const worker5 = { id: "session-5", name: "worker-5" };

		status.overdue(notice("a", 60_000, worker3));
		assert.deepEqual(lines, ["A notice for worker-3 has waited 60 s"]);

		vi.advanceTimersByTime(10_000);
		status.overdue(notice("b", 60_000, worker5));
		status.overdue(notice("c", 60_000, worker5));
		assert.equal(lines.length, 1, "the line waits for its interval");

		vi.advanceTimersByTime(DELIVERY_OVERDUE_STATUS_INTERVAL_MS - 10_000);
		assert.deepEqual(lines.at(-1), "3 notices for 2 subagents have waited over 60 s; oldest: worker-3, 90 s");
		assert.equal(lines.length, 2);

		status.recovered(notice("a", 95_000, worker3));
		status.recovered(notice("a", 95_000, worker3));
		status.recovered(notice("b", 50_000, worker5));
		status.recovered(notice("c", 50_000, worker5));
		assert.equal(lines.at(-1), undefined, "the line clears once every overdue notice arrived");
		assert.deepEqual(log, [
			"A notice for worker-3 arrived after 95 s",
			"A notice for worker-5 arrived after 50 s",
			"A notice for worker-5 arrived after 50 s",
		]);

		vi.advanceTimersByTime(DELIVERY_OVERDUE_STATUS_INTERVAL_MS * 2);
		assert.equal(lines.at(-1), undefined, "nothing comes back after it cleared");
	});

	test("names this session and a subagent without a name", () => {
		const lines: (string | undefined)[] = [];
		const status = new DeliveryOverdueStatus(
			(text) => lines.push(text),
			() => {},
		);
		status.overdue(notice("own", 61_000));
		assert.deepEqual(lines, ["A notice for this session has waited 61 s"]);
		status.overdue(notice("unnamed", 60_000, { id: "session-9" }));
		vi.advanceTimersByTime(DELIVERY_OVERDUE_STATUS_INTERVAL_MS);
		assert.deepEqual(
			lines.at(-1),
			"2 notices for this session and 1 subagent have waited over 60 s; oldest: this session, 91 s",
		);
	});
});
