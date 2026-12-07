import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { ExtensionContext } from "../../packages/coding-agent/src/core/extensions/index.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import {
	bindSubagentChildOwner,
	type ChildOwnerAPI,
} from "../../packages/subagents/src/runs/foreground/subagent-child-owner.js";
import {
	createSubagentChildRecordSink,
	subagentChildRecordFailures,
	subagentChildRecordRegistrySizes,
	subagentChildRecordsAppended,
	takeChildRecordFailure,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.js";
import { collectEverythingTracked, trackCollection } from "../helpers/collect-garbage.js";

type Input = Parameters<ReturnType<typeof createSubagentChildRecordSink>["record"]>[0];

function input(runId: string, overrides: Partial<Input> = {}): Input {
	return { runId, index: 0, agent: "worker", state: "terminal", cwd: "/repo", ...overrides };
}

async function settle(): Promise<void> {
	for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
}

function gatedOwner() {
	const sessionManager = SessionManager.inMemory("/repo");
	const gates: Array<PromiseWithResolvers<void>> = [];
	const started: string[] = [];
	const finished: string[] = [];
	const sink = createSubagentChildRecordSink(
		{
			appendEntry: async (_type, data) => {
				const record = data as { childId: string };
				started.push(record.childId);
				const gate = Promise.withResolvers<void>();
				gates.push(gate);
				await gate.promise;
				finished.push(record.childId);
			},
		},
		{ sessionManager },
	);
	return { sink, gates, started, finished, ownerSessionId: sessionManager.getSessionId() };
}

describe("appending child records of one owner", () => {
	test("with nothing appending, no owner has a chain and no stop is requested (#4326)", () => {
		assert.deepEqual(subagentChildRecordRegistrySizes(), { appendChains: 0, stopRequests: 0 });
	});

	test("a record is appended only after the earlier ones, and the owner's chain ends with the last (#4326)", async () => {
		const { sink, gates, started, finished, ownerSessionId } = gatedOwner();

		sink.record(input("ord-a"));
		sink.record(input("ord-b"));
		await settle();
		assert.deepEqual(started, ["ord-a:0"], "the second waits for the first");
		assert.deepEqual(subagentChildRecordRegistrySizes().appendChains, 1);

		gates[0]?.resolve();
		await settle();
		assert.deepEqual(started, ["ord-a:0", "ord-b:0"]);
		assert.equal(subagentChildRecordRegistrySizes().appendChains, 1, "the first settling leaves the second's chain");

		gates[1]?.resolve();
		await subagentChildRecordsAppended(ownerSessionId);
		await settle();
		assert.deepEqual(finished, ["ord-a:0", "ord-b:0"]);
		assert.equal(subagentChildRecordRegistrySizes().appendChains, 0, "nothing is kept once everything is appended");
	});

	test("waiting for an owner's appends waits for the one in flight (#4326)", async () => {
		const { sink, gates, ownerSessionId } = gatedOwner();
		sink.record(input("wait-a"));
		await settle();
		let appended = false;
		void subagentChildRecordsAppended(ownerSessionId).then(() => {
			appended = true;
		});
		await settle();
		assert.equal(appended, false);
		gates[0]?.resolve();
		await settle();
		assert.equal(appended, true);
	});
});

describe("records observed while their owner writes", () => {
	function batchingOwner() {
		const sessionManager = SessionManager.inMemory("/repo");
		const writes: string[][] = [];
		const first = Promise.withResolvers<void>();
		let failing = false;
		const sink = createSubagentChildRecordSink(
			{
				appendEntry: async (_type, data) => {
					writes.push([(data as { childId: string }).childId]);
					if (writes.length === 1) await first.promise;
					if (failing) throw new Error("disk full");
				},
				appendEntries: async (entries) => {
					writes.push(entries.map((entry) => (entry.data as { childId: string }).childId));
					if (failing) throw new Error("disk full");
				},
			},
			{ sessionManager },
		);
		return {
			sink,
			writes,
			first,
			fail: () => {
				failing = true;
			},
			ownerSessionId: sessionManager.getSessionId(),
		};
	}

	test("are written together in the next write, in the order observed, not one write each", async () => {
		const { sink, writes, first, ownerSessionId } = batchingOwner();

		sink.record(input("busy-a", { state: "running" }));
		await settle();
		for (const runId of ["busy-b", "busy-c", "busy-d"]) sink.record(input(runId, { state: "running" }));
		await settle();
		assert.deepEqual(writes, [["busy-a:0"]], "the later records wait for the write under way");
		first.resolve();
		await subagentChildRecordsAppended(ownerSessionId);

		assert.deepEqual(writes, [["busy-a:0"], ["busy-b:0", "busy-c:0", "busy-d:0"]]);
		assert.equal(await sink.saved?.(), true);
	});

	test("whose write fails are each reported as their own child's failure", async () => {
		const { sink, first, fail, ownerSessionId } = batchingOwner();
		const before = subagentChildRecordFailures.count;

		sink.record(input("lost-a", { state: "running" }));
		await settle();
		sink.record(input("lost-b", { state: "running" }));
		sink.record(input("lost-c", { state: "running" }));
		fail();
		first.resolve();
		await subagentChildRecordsAppended(ownerSessionId);
		await settle();

		assert.equal(subagentChildRecordFailures.count, before + 3);
		assert.equal(subagentChildRecordFailures.last?.fields.childId, "lost-c:0");
		assert.equal(await sink.saved?.(), false);
	});

	test("written through their owner's binding, which can't write them together, are each tried and keep their own outcome", async () => {
		const sessionManager = SessionManager.inMemory("/repo");
		const ctx = { sessionManager } as unknown as ExtensionContext;
		const tried: string[] = [];
		const first = Promise.withResolvers<void>();
		// An owner API with no batch write, as an earlier Atomic's, behind the binding a session's records go through.
		const pi = {
			appendEntry: async (_type: string, data: unknown) => {
				const childId = (data as { childId: string }).childId;
				tried.push(childId);
				if (tried.length === 1) await first.promise;
				if (childId === "mid-b:0") throw new Error("disk full");
			},
			events: { emit: () => {}, on: () => () => {} },
			getSessionName: () => undefined,
			getResourceLoaderInheritanceSnapshot: undefined,
		} as unknown as ChildOwnerAPI;
		const unbind = bindSubagentChildOwner(pi, ctx);
		try {
			const sink = createSubagentChildRecordSink(pi, ctx);
			const before = subagentChildRecordFailures.count;

			sink.record(input("mid-x", { state: "running" }));
			await settle();
			for (const runId of ["mid-a", "mid-b", "mid-c"]) sink.record(input(runId, { state: "running" }));
			first.resolve();
			await subagentChildRecordsAppended(sessionManager.getSessionId());
			await settle();

			assert.deepEqual(
				tried,
				["mid-x:0", "mid-a:0", "mid-b:0", "mid-c:0"],
				"a failed record never stops the ones after it",
			);
			assert.equal(subagentChildRecordFailures.count, before + 1, "only the record that failed is reported");
			assert.equal(subagentChildRecordFailures.last?.fields.childId, "mid-b:0");
			assert.equal(await sink.saved?.(), true, "the last one was saved");
		} finally {
			unbind();
		}
	});
});

describe("a record that could not be appended", () => {
	function failingSink() {
		const sessionManager = SessionManager.inMemory("/repo");
		const sink = createSubagentChildRecordSink(
			{
				appendEntry: async () => {
					throw new Error("disk full");
				},
			},
			{ sessionManager },
		);
		return { sink, ownerSessionId: sessionManager.getSessionId() };
	}

	test("is counted with the child, its state and its terminal status when it has one (#4326)", async () => {
		const { sink, ownerSessionId } = failingSink();
		const before = subagentChildRecordFailures.count;
		sink.record(input("fail-a", { terminalStatus: "ok" }));
		await sink.flushed?.();
		assert.equal(subagentChildRecordFailures.count, before + 1);
		assert.deepEqual(subagentChildRecordFailures.last?.fields, {
			ownerSessionId,
			childId: "fail-a:0",
			state: "terminal",
			terminalStatus: "ok",
		});
		assert.equal(subagentChildRecordFailures.last?.code, "record-append-failed");
	});

	test("a failed child-record write reports the failure without keeping its disposed session alive (#5570)", async () => {
		const tracked = trackCollection();
		const ownerId = await (async () => {
			const sessionManager = SessionManager.inMemory("/repo");
			tracked.track(sessionManager);
			const sink = createSubagentChildRecordSink(
				{
					appendEntry: async () => {
						throw Object.assign(new Error("session closed"), { sessionManager });
					},
				},
				{ sessionManager },
			);
			sink.record(input("closing", { state: "running" }));
			await sink.flushed?.();
			return sessionManager.getSessionId();
		})();
		await collectEverythingTracked(tracked);
		assert.equal(tracked.collected(), 1);
		assert.equal(subagentChildRecordFailures.last?.fields.childId, "closing:0");
		assert.equal(takeChildRecordFailure(ownerId)?.code, "record-append-failed");
	});

	test("names no terminal status when the record has none (#4326)", async () => {
		const { sink, ownerSessionId } = failingSink();
		sink.record(input("fail-b", { state: "running" }));
		await sink.flushed?.();
		assert.deepEqual(subagentChildRecordFailures.last?.fields, {
			ownerSessionId,
			childId: "fail-b:0",
			state: "running",
		});
	});
});
