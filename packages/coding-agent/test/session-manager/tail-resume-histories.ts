import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SqliteDatabase } from "../../src/core/storage/database.ts";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.ts";
import type { TaskCompletionEnvelope } from "../../src/core/tasks/completion.ts";
import type { OwnerId, Sequence, TaskId } from "../../src/core/tasks/contracts.ts";

export function intent(completionId: string, taskId: string): TaskCompletionEnvelope {
	return {
		completionId,
		ownerId: "owner" as OwnerId,
		taskId: taskId as TaskId,
		terminalSequence: "1" as Sequence,
		result: { kind: "failed", code: "fixture", message: "done" },
		display: false,
	};
}

export const cleanups: (() => Promise<void>)[] = [];

export async function directory(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "tail-completions-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10 }));
	return dir;
}

export async function sqlite(path: string): Promise<{ store: SqlSessionStore; database: SqliteDatabase }> {
	const database = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
	});
	return { store, database };
}
