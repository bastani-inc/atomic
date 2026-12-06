/**
 * Appends to a session in a SQLite session store until it is killed, and prints each entry's id and kind once its append
 * has returned: `saved <id> completion|progress`. The first line is `session <id>`.
 *
 *   bun test/fixtures/session-append-crash-child.ts <database file>
 */
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";

const file = process.argv[2];
if (file === undefined) throw new Error("usage: session-append-crash-child.ts <database file>");
const database = await openNodeSqliteDatabase(file);
const store = await SqlSessionStore.open(database);
const manager = await SessionManager.create(store, "/projects/crash");
const write = (line: string) => new Promise<void>((resolve) => process.stdout.write(`${line}\n`, () => resolve()));
await write(`session ${manager.getSessionId()}`);
for (let index = 0; ; index++) {
	// Every third entry is a task completion record; the others are progress records.
	const completion = index % 3 === 2;
	const id = completion
		? await manager.appendCustomEntry("task-completion-intent", { completionId: `c${index}` })
		: await manager.appendCustomEntry("progress", { index });
	await write(`saved ${id} ${completion ? "completion" : "progress"}`);
}
