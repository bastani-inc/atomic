import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SqliteExecutor } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";
import { interceptConnectionRequests } from "../helpers/sqlite-connection-requests.js";

/** SQLite's `synchronous=FULL`: a commit returns once it is on disk, so it survives an operating system crash. */
const FULL = 2;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openDatabase(name: string) {
	const directory = makeTempDirectory(`atomic-${name}-`);
	cleanups.push(() => removeTempDirectory(directory));
	const database = await openNodeSqliteDatabase(join(directory, `${name}.sqlite`));
	cleanups.push(() => database.close());
	return database;
}

/** The SQL text of a request to a connection's thread: its `sql` fields, not its bound parameters. */
function sqlOf(request: unknown): string[] {
	if (Array.isArray(request)) return request.flatMap(sqlOf);
	if (typeof request !== "object" || request === null) return [];
	return Object.entries(request).flatMap(([key, value]) =>
		key === "sql" && typeof value === "string" ? [value] : typeof value === "object" ? sqlOf(value) : [],
	);
}

/** An identifier as SQLite takes it: bare, or quoted with "", ``, or []. */
const NAME = String.raw`(?:"[^"]*"|\`[^\`]*\`|\[[^\]]*\]|\w+)`;
/** `PRAGMA [schema.]synchronous = value` or `(value)`, any case, names quoted or not; the value in group 1, 2 or 3. */
const SYNC_SETTING = new RegExp(
	String.raw`^\s*PRAGMA\s+(?:${NAME}\s*\.\s*)?(?:"synchronous"|\`synchronous\`|\[synchronous\]|synchronous)\s*(?:=|\()\s*(?:'([^']*)'|"([^"]*)"|([\w+-]+))`,
	"i",
);

/** The levels the statements in `sql` set, lowercase, such as `["full"]`. */
function syncLevelsSet(sql: string): string[] {
	return sql.split(";").flatMap((statement) => {
		const match = SYNC_SETTING.exec(statement);
		return match === null ? [] : [(match[1] ?? match[2] ?? match[3] ?? "").toLowerCase()];
	});
}

/** The level the transaction `tx` commits at, which SQLite fixes before the transaction begins. */
async function commitLevel(tx: SqliteExecutor): Promise<number> {
	return Number((await tx.get<{ synchronous: number }>("PRAGMA synchronous"))?.synchronous);
}

test("a SQLite write transaction waits for the disk when it commits, alone or with others (#7133)", async () => {
	const database = await openDatabase("commit-durability");
	await database.exec("CREATE TABLE items (value TEXT NOT NULL)");
	const alone = await database.transaction(async (tx) => {
		await tx.run("INSERT INTO items VALUES (?)", "alone");
		return commitLevel(tx);
	});
	const grouped = await Promise.all(
		Array.from({ length: 40 }, (_, index) =>
			database.transaction(async (tx) => {
				await tx.run("INSERT INTO items VALUES (?)", `grouped-${index}`);
				return commitLevel(tx);
			}),
		),
	);
	assert.equal(alone, FULL);
	assert.deepEqual(new Set(grouped), new Set([FULL]), "every grouped transaction commits at FULL");
	const resting = await database.get<{ synchronous: number }>("PRAGMA synchronous");
	assert.equal(Number(resting?.synchronous), FULL, "statements outside a transaction commit at FULL too");
});

test("a SQLite session store saves the user's messages and task completion records waiting for the disk (#7133)", async () => {
	// Every request a connection sends its thread, so a statement that lowers the sync level cannot go unseen.
	const sent: unknown[] = [];
	const interception = interceptConnectionRequests(async (request, send) => {
		sent.push(request);
		return send(request);
	});
	cleanups.push(() => interception.restore());
	const database = await openDatabase("session-durability");
	const store = await SqlSessionStore.open(database);
	cleanups.push(() => store.close());
	const manager = await SessionManager.create(store, "/projects/durability");
	const ids = [
		// A message about the setting is the user's content, which goes to SQLite as a bound value, not SQL.
		await manager.appendMessage({ role: "user", content: "run PRAGMA synchronous=NORMAL?", timestamp: Date.now() }),
		await manager.appendMessage(
			{ role: "user", content: "steer", timestamp: Date.now() },
			{ queuedMessageId: "receipt-1" },
		),
		await manager.appendCustomEntry("task-completion-intent", { completionId: "c1" }),
		...(await manager.appendCustomEntries([{ customType: "task-completion-ack", data: { completionId: "c1" } }])),
	];
	const settings = sent.flatMap((request) => sqlOf(request).flatMap(syncLevelsSet));
	assert.ok(settings.length > 0, "the connection sets its level when it opens");
	const lowered = settings.filter((value) => !["full", "extra", "2", "3"].includes(value));
	assert.deepEqual(lowered, [], "no request lowers the sync level");
	const resting = await database.get<{ synchronous: number }>("PRAGMA synchronous");
	assert.equal(Number(resting?.synchronous), FULL);
	const stored = new Set((await store.load(manager.getSessionId())).entries.map((entry) => entry.id));
	for (const id of ids) assert.ok(stored.has(id), `entry ${id} is stored`);
});
