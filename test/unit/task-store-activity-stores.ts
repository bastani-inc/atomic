import assert from "node:assert/strict";
import type {
	Cursor,
	Generation,
	NativeEvent,
	OwnerId,
	OwnerSnapshot,
	Sequence,
	TaskRecord,
} from "../../packages/coding-agent/src/core/tasks/contracts.ts";
import { OwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.ts";

/** A task owner whose journal events the test pushes, one by one or in bursts. */
export function ownerWithJournal(tasks: TaskRecord[]) {
	const pending: NativeEvent[] = [];
	let wake: (() => void) | undefined;
	let closed = false;
	let sequence = 0;
	const cursor = (): Cursor => ({ generation: "generation" as Generation, sequence: String(sequence) as Sequence });
	const snapshot: OwnerSnapshot = {
		ownerId: "owner" as OwnerId,
		scope: { kind: "session", sessionId: "session" },
		generation: "generation" as Generation,
		state: "open",
		tasks,
		cursor: cursor(),
	};
	const events: AsyncIterable<NativeEvent> = {
		async *[Symbol.asyncIterator]() {
			while (!closed) {
				const event = pending.shift();
				if (event) {
					yield event;
					continue;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		},
	};
	const subscription = {
		snapshot,
		events,
		onReconcile: undefined,
		drain() {},
		dispose() {
			closed = true;
			wake?.();
		},
	};
	const supervisor = {
		watchOwnerTasks: () => ({ ok: true, value: subscription }),
		lookupTask: () => ({ ok: false, error: { kind: "not-found" } }),
		isRunnerFinishing: () => false,
	};
	const store = new OwnerTaskStore(supervisor as never, {} as never);
	assert.equal(store.connect().ok, true);
	return {
		store,
		report(task: TaskRecord, text: string) {
			sequence++;
			pending.push({
				cursor: cursor(),
				payload: {
					kind: "task-activity",
					ref: task.ref,
					activity: { reportId: `report-${sequence}`, change: { kind: "action", tool: "bash", text } },
				},
			} as NativeEvent);
			const resume = wake;
			wake = undefined;
			resume?.();
		},
	};
}

/** Lets the store's journal reader take every pushed event, without ending the current turn of the event loop. */
export async function readJournal(): Promise<void> {
	for (let step = 0; step < 1000; step++) await Promise.resolve();
}

export function nextTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}
