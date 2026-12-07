import { setTimeout as delay } from "node:timers/promises";
import { SessionManager } from "../src/core/session-manager.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import type {
	Generation,
	OwnerId,
	Sequence,
	SettlementReceipt,
	TaskId,
	TaskResult,
} from "../src/core/tasks/contracts.js";

export const OWNER = "owner-1-0" as OwnerId;

/** How long each write to the slow store takes, as appends did while many history searches read the same store. */
export const WRITE_MS = 100;

export function receipt(index: number): SettlementReceipt {
	const result: TaskResult = { kind: "completed", exitCode: 0 };
	return {
		taskId: `task-1-0-${index}` as TaskId,
		cursor: { generation: "1" as Generation, sequence: String(index) as Sequence },
		result,
		completionId: `completion-${index}`,
	};
}

/** A session whose store takes `WRITE_MS` for every write, and can be made to refuse its next ones. */
export async function slowSession() {
	const store = new MemorySessionStore();
	const manager = await SessionManager.create(store, process.cwd());
	const append = store.append.bind(store);
	const writes = { count: 0, refuse: 0 };
	store.append = (async (...args: Parameters<typeof append>) => {
		writes.count++;
		await delay(WRITE_MS);
		if (writes.refuse > 0) {
			writes.refuse--;
			throw new Error("the store refused the write");
		}
		return append(...args);
	}) as typeof store.append;
	return { manager, writes };
}
