import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { TaskId, TaskRecord } from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import { bindOwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.ts";
import { bindReleasedTaskOwner, bindTaskResumer } from "../../packages/coding-agent/src/core/tasks/task-resumer.ts";
import { agentPanelRows } from "../../packages/coding-agent/src/modes/rpc/agent-panel-bridge.ts";
import { FakeOwnerTaskStore } from "../helpers/fake-owner-task-store.ts";
import { taskRecord } from "../helpers/task-record.ts";

// The agent panel re-derives only the rows whose task changed between two structural changes of the task list, and its
// rows always equal those a full ranking gives (#7111).

/** A store whose metrics reports replace a task without a structural change, as the real store's reports do. */
class ReportingStore extends FakeOwnerTaskStore {
	private revision = 1;
	private reported: TaskRecord[];
	constructor(records: TaskRecord[]) {
		super(records);
		this.reported = records;
	}
	override get panelRevision(): number {
		return this.revision;
	}
	override get ownerTasks(): TaskRecord[] {
		return [...this.reported];
	}
	override taskRecord(id: TaskId): TaskRecord | undefined {
		return this.reported.find((task) => task.ref.taskId === id);
	}
	override set(records: TaskRecord[]): void {
		this.reported = records;
		this.revision++;
		super.set(records);
	}
	/** Replace a task's record without a structural change: the panel's revision stays. */
	report(id: string, change: (task: TaskRecord) => TaskRecord): void {
		this.reported = this.reported.map((task) => (task.ref.taskId === id ? change(task) : task));
		const revision = this.revision;
		super.set(this.reported);
		this.revision = revision;
	}
}

function agent(id: string, ordinal: number): TaskRecord {
	return {
		...taskRecord(id),
		agentName: `agent-${id}`,
		title: `Task ${id}\nwith a second line`,
		launchOrdinal: ordinal,
		wasBackground: true,
		metrics: { elapsedMs: 1_000 * ordinal, tokenCount: 10 * ordinal },
	};
}

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** What a row shows, to the second. */
const shown = (rows: ReturnType<typeof agentPanelRows>) =>
	rows.map((row) => [
		row.id,
		row.state,
		row.name,
		row.task,
		row.tokens ?? null,
		row.elapsedMs === undefined ? null : Math.floor(row.elapsedMs / 1000),
	]);

/**
 * The resumer of released subagents: it says which were stopped, and stops one without a new record or revision, as an
 * extension's resumer does.
 */
function releasedResumer(): { readonly stopped: Set<string>; release(task: TaskRecord): TaskRecord; unbind(): void } {
	const owner = {};
	const stopped = new Set<string>();
	const unbind = bindTaskResumer(owner, {
		readOnlyReason: () => undefined,
		resume: async () => ({ ok: true }),
		isStopped: (id) => stopped.has(id),
	});
	return {
		stopped,
		release(task) {
			bindReleasedTaskOwner(task.ref, owner);
			return {
				...task,
				execution: {
					kind: "settled",
					result: {
						kind: "cancelled",
						cause: "pause",
						released: { waitingOn: [{ toolCallId: `wait-${task.ref.taskId}`, toolName: "bash" }] },
					},
				},
			};
		},
		unbind,
	};
}

let resumer: ReturnType<typeof releasedResumer>;
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(1_000_000_000_000);
	resumer = releasedResumer();
});
afterEach(() => {
	resumer.unbind();
	vi.useRealTimers();
});

describe("the agent panel's rows between structural changes", () => {
	test("random reports, state changes, releases, stops of released subagents, launches and time: the rows always equal a full ranking's", () => {
		for (let seed = 1; seed <= 30; seed++) {
			const next = random(seed);
			let serial = 0;
			let records = Array.from({ length: 6 + Math.floor(next() * 10) }, () => agent(`t${++serial}`, serial));
			// The panel under test keeps its ranking between structural changes; the oracle ranks in full every time, as
			// its store reports every change as structural. Both see the same records and the same refreshes.
			const store = new ReportingStore(records);
			const oracleStore = new FakeOwnerTaskStore(records);
			const session = { extensionRunner: {} };
			const oracle = { extensionRunner: {} };
			bindOwnerTaskStore(session, store);
			bindOwnerTaskStore(oracle, oracleStore);
			for (let step = 0; step < 120; step++) {
				const roll = next();
				const pick = records[Math.floor(next() * records.length)]!;
				const id = pick.ref.taskId;
				const replace = (change: (task: TaskRecord) => TaskRecord, structural: boolean) => {
					const changed = change(pick);
					records = records.map((task) => (task.ref.taskId === id ? changed : task));
					if (structural) store.set(records);
					else store.report(id, () => changed);
					oracleStore.set(records);
				};
				if (roll < 0.45)
					replace(
						(task) => ({
							...task,
							metrics: {
								elapsedMs: (task.metrics?.elapsedMs ?? 0) + Math.floor(next() * 3_000),
								tokenCount: (task.metrics?.tokenCount ?? 0) + Math.floor(next() * 500),
							},
						}),
						false,
					);
				else if (roll < 0.55) replace((task) => ({ ...task, agentName: `renamed-${step}` }), true);
				else if (roll < 0.65) {
					const ending = next();
					replace(
						(task) =>
							ending < 0.4
								? resumer.release(task)
								: {
										...task,
										execution: {
											kind: "settled",
											result:
												ending < 0.7
													? { kind: "completed", output: task.output }
													: { kind: "failed", code: "Boom", message: "boom", output: task.output },
										},
									},
						true,
					);
				} else if (roll < 0.72)
					replace(
						(task) => ({
							...task,
							attention:
								task.attention.kind === "none"
									? {
											kind: "input-needed",
											requestId: `ask-${step}`,
											prompt: "Which branch?",
											route: { sessionId: `s-${id}`, promptId: "p1" },
										}
									: { kind: "none" },
						}),
						true,
					);
				else if (roll < 0.8) {
					records = [...records, agent(`t${++serial}`, serial)];
					store.set(records);
					oracleStore.set(records);
				} else if (roll < 0.88) {
					// The resumer stops a released subagent, or forgets the stop: neither its record nor the revision changes.
					if (resumer.stopped.has(id)) resumer.stopped.delete(id);
					else resumer.stopped.add(id);
				} else vi.setSystemTime(Date.now() + Math.floor(next() * 4_000));
				assert.deepEqual(
					shown(agentPanelRows(session)),
					shown(agentPanelRows(oracle)),
					`seed ${seed} step ${step}`,
				);
			}
		}
	});

	test("a released subagent its resumer stops is listed as stopped at the next refresh, with no new record or revision", () => {
		const records = [agent("t1", 1), resumer.release(agent("t2", 2)), agent("t3", 3)];
		const store = new ReportingStore(records);
		const oracleStore = new FakeOwnerTaskStore(records);
		const session = { extensionRunner: {} };
		const oracle = { extensionRunner: {} };
		bindOwnerTaskStore(session, store);
		bindOwnerTaskStore(oracle, oracleStore);
		assert.equal(agentPanelRows(session).find((row) => row.id === "task:t2")?.state, "waiting");
		resumer.stopped.add("t2");
		oracleStore.set(records);
		const rows = agentPanelRows(session);
		assert.equal(rows.find((row) => row.id === "task:t2")?.state, "stopped");
		// Stopped, it is listed with the finished rows, after the running ones.
		assert.deepEqual(shown(rows), shown(agentPanelRows(oracle)));
	});

	test("a report on one task of 200 derives that task's row again, and no other", () => {
		// Deriving a row reads its task's title: count the reads of every title.
		const reads = { count: 0 };
		const counted = (record: TaskRecord): TaskRecord => {
			const title = record.title;
			const copy = { ...record };
			Object.defineProperty(copy, "title", {
				enumerable: true,
				get: () => {
					reads.count++;
					return title;
				},
			});
			return copy;
		};
		const records = Array.from({ length: 200 }, (_, index) => counted(agent(`t${index}`, index)));
		const store = new ReportingStore(records);
		const session = { extensionRunner: {} };
		bindOwnerTaskStore(session, store);
		agentPanelRows(session);
		store.report("t7", (task) => counted({ ...task, metrics: { elapsedMs: 7_000, tokenCount: 99_999 } }));
		reads.count = 0;
		const rows = agentPanelRows(session);
		assert.equal(rows.find((row) => row.id === "task:t7")?.tokens, 99_999);
		assert.equal(reads.count, 1, `${reads.count} titles read for one report`);
	});
});
