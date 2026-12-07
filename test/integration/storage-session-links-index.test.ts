import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { SqliteDatabase, SqliteExecutor } from "@bastani/atomic/storage";
import pg from "pg";
import { describe, test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { isStorageTransientError } from "../../packages/coding-agent/src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	buildHotSessionLinksIndex,
	ensureSessionEntryLinksSchema,
} from "../../packages/coding-agent/src/core/storage/session/entry-links.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION } from "../../packages/coding-agent/src/core/storage/session/types.js";
import {
	type PostgresScope,
	postgresSkipReason,
	postgresTestPassword,
	withPostgresDatabase,
} from "../helpers/postgres-database.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * The session links' index of anchored rows on PostgreSQL (#6560). An earlier release indexed only leaves
 * (`children = 0`), so every new child updated the index; the anchored index leaves `children` out, which lets those
 * updates stay heap-only. A store swaps the earlier index for it when it opens a small table it owns, and records the
 * step `schema:snapshot-links-hot` in the ledger; a large table, one it does not own, or one whose index a failed
 * build left invalid is left to `atomic storage migrate`, which builds the index concurrently.
 */

const LINKS = "snapshot_session_links";
const STEP = "schema:snapshot-links-hot";
const HOT = [
	`${LINKS}_anchored: (session_id, anchor_seq) WHERE (anchor_seq IS NOT NULL)`,
	`${LINKS}_broken: (session_id) WHERE (broken = 1)`,
	`${LINKS}_entry: (session_id, entry_id)`,
	`${LINKS}_pkey: (session_id, seq)`,
];
const EARLIER = [
	`${LINKS}_broken: (session_id) WHERE (broken = 1)`,
	`${LINKS}_entry: (session_id, entry_id)`,
	`${LINKS}_leaves: (session_id, anchor_seq) WHERE ((children = 0) AND (anchor_seq IS NOT NULL))`,
	`${LINKS}_pkey: (session_id, seq)`,
];

function entry(id: string, parentId: string | null): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-12-07T00:00:00.000Z",
		message: { role: "user", content: id, timestamp: 1 },
	} as SessionEntry;
}

/** Opens a session store on `database`, saves a session of two entries in it, and closes it. */
async function saveSession(database: SqliteDatabase): Promise<void> {
	const store = await SqlSessionStore.open(database);
	try {
		const id = `s-${randomUUID()}`;
		const created = await store.create(
			{ id, version: SESSION_FORMAT_VERSION, cwd: "/work", createdAt: "2026-12-07T00:00:00.000Z" },
			[],
		);
		await store.append(id, [entry("first", null), entry("second", "first")], {
			expectSeq: created.lastSeq,
			epoch: created.epoch,
		});
	} finally {
		await store.close();
	}
}

async function schemaOf(database: SqliteDatabase): Promise<string> {
	const row = await database.get<{ schema: string }>("SELECT current_schema() AS schema");
	return String(row?.schema);
}

async function indexes(database: SqliteDatabase): Promise<string[]> {
	const rows = await database.all<{ name: string; definition: string }>(
		"SELECT indexname AS name, indexdef AS definition FROM pg_indexes WHERE schemaname = current_schema() AND tablename = ? ORDER BY indexname",
		LINKS,
	);
	return rows.map((index) => `${index.name}: ${index.definition.replace(/^.* USING btree /, "")}`);
}

async function steps(database: SqliteDatabase): Promise<string[]> {
	const rows = await database.all<{ domain: string }>(
		"SELECT domain FROM atomic_migrations WHERE domain LIKE 'schema:%' ORDER BY domain",
	);
	return rows.map((row) => row.domain);
}

async function anchoredIndex(database: SqliteDatabase): Promise<{ oid: number; valid: boolean } | undefined> {
	const row = await database.get<{ oid: number; valid: number }>(
		"SELECT c.oid::bigint AS oid, x.indisvalid AS valid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_index x ON x.indexrelid = c.oid WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?",
		`${LINKS}_anchored`,
	);
	return row === undefined ? undefined : { oid: Number(row.oid), valid: Number(row.valid) === 1 };
}

/** As an earlier release left the schema: the index of leaves, and no ledger record of the step. */
async function asEarlierRelease(database: SqliteDatabase): Promise<void> {
	await database.exec(`DROP INDEX IF EXISTS ${LINKS}_anchored`);
	await database.exec(
		`CREATE INDEX ${LINKS}_leaves ON ${LINKS} (session_id, anchor_seq) WHERE children = 0 AND anchor_seq IS NOT NULL`,
	);
	await database.run("DELETE FROM atomic_migrations WHERE domain = ?", STEP);
}

/** Leaves the anchored index invalid, as a concurrent build that failed does, in place of the leaves' index. */
async function withInvalidAnchoredIndex(database: SqliteDatabase): Promise<void> {
	await asEarlierRelease(database);
	await assert.rejects(database.exec(`CREATE UNIQUE INDEX CONCURRENTLY ${LINKS}_anchored ON ${LINKS} (session_id)`));
	assert.equal((await anchoredIndex(database))?.valid, false);
}

/** `database`, recording each statement it is sent, a transaction's included; without an identity with `anonymous`. */
function recording(database: SqliteDatabase, statements: string[], anonymous = false): SqliteDatabase {
	const executor = <E extends SqliteExecutor>(target: E): E =>
		new Proxy(target, {
			get(object, key, receiver) {
				const value = Reflect.get(object, key, receiver);
				if (anonymous && key === "databaseIdentity") return undefined;
				if (key === "exec" || key === "run" || key === "get" || key === "all")
					return (sql: string, ...params: unknown[]) => {
						statements.push(sql);
						return (value as (...args: unknown[]) => unknown).call(object, sql, ...params);
					};
				if (key === "transaction")
					return (body: (tx: SqliteExecutor) => Promise<unknown>, ...rest: unknown[]) =>
						(value as (...args: unknown[]) => unknown).call(
							object,
							(tx: SqliteExecutor) => body(executor(tx)),
							...rest,
						);
				return typeof value === "function" ? value.bind(object) : value;
			},
		});
	return executor(database);
}

const ownerChecks = (statements: readonly string[]) => statements.filter((sql) => sql.includes("relowner")).length;

/** `database` as a driver that answers the catalog's booleans as `true` and `false`, where this one answers 1 and 0. */
function booleanDriver(database: SqliteDatabase): SqliteDatabase {
	return new Proxy(database, {
		get(object, key, receiver) {
			const value = Reflect.get(object, key, receiver);
			if (key === "get")
				return async (sql: string, ...params: unknown[]) => {
					const row = await (value as (...args: unknown[]) => Promise<Record<string, unknown> | undefined>).call(
						object,
						sql,
						...params,
					);
					if (row === undefined || !sql.includes("relowner")) return row;
					return Object.fromEntries(
						Object.entries(row).map(([name, field]) => [
							name,
							name === "bytes" || field === null ? field : Number(field) === 1,
						]),
					);
				};
			return typeof value === "function" ? value.bind(object) : value;
		},
	});
}

/**
 * `database`, whose first statement in a transaction that `matches` waits on a lock (`mode`, a writer's by default)
 * another connection takes on `table` just before it is sent, and releases once the statement has failed waiting: a
 * lock held for a moment.
 * `failure` is what that first attempt of the statement failed with, if it failed.
 */
function lockedOnce(
	database: SqliteDatabase,
	url: string,
	table: string,
	matches: (sql: string) => boolean,
	mode = "ROW EXCLUSIVE",
): { database: SqliteDatabase; failure(): unknown; end(): Promise<void> } {
	const holder = new pg.Client({ connectionString: url });
	let connected: Promise<unknown> | undefined;
	let armed = true;
	let failure: unknown;
	const executor = <E extends SqliteExecutor>(target: E): E =>
		new Proxy(target, {
			get(object, key, receiver) {
				const value = Reflect.get(object, key, receiver);
				if (key === "exec" || key === "run" || key === "get" || key === "all")
					return async (sql: string, ...params: unknown[]) => {
						const send = () => (value as (...args: unknown[]) => Promise<unknown>).call(object, sql, ...params);
						if (!armed || !matches(sql)) return send();
						armed = false;
						const schema = await (object as SqliteExecutor).get<{ schema: string }>(
							"SELECT current_schema() AS schema",
						);
						connected ??= holder.connect();
						await connected;
						await holder.query("BEGIN");
						try {
							// Bounded: should this transaction already hold a lock that conflicts, taking it fails rather than hangs.
							await holder.query("SET LOCAL lock_timeout = '5s'");
							await holder.query(`LOCK TABLE ${schema?.schema}.${table} IN ${mode} MODE`);
						} catch (error) {
							await holder.query("ROLLBACK");
							throw error;
						}
						try {
							return await send();
						} catch (error) {
							failure = error;
							throw error;
						} finally {
							await holder.query("COMMIT");
						}
					};
				if (key === "transaction")
					return (body: (tx: SqliteExecutor) => Promise<unknown>, ...rest: unknown[]) =>
						(value as (...args: unknown[]) => unknown).call(
							object,
							(tx: SqliteExecutor) => body(executor(tx)),
							...rest,
						);
				return typeof value === "function" ? value.bind(object) : value;
			},
		});
	return {
		database: executor(database),
		failure: () => failure,
		end: async () => {
			if (connected !== undefined) await holder.end();
		},
	};
}

/** Runs `body` while another store's write on `database` holds its own domain's lock, until it commits. */
async function duringAnotherWrite(database: SqliteDatabase, body: () => Promise<unknown>): Promise<void> {
	let release!: () => void;
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	let holding!: () => void;
	const held = new Promise<void>((resolve) => {
		holding = resolve;
	});
	const write = database.transaction(
		async (transaction) => {
			await transaction.get("SELECT 1 AS one");
			holding();
			await released;
		},
		{ concurrency: { kind: "serial", domain: "another_store_table" } },
	);
	await held;
	try {
		await body();
	} finally {
		release();
		await write;
	}
}

/** A store opened as a role that may read and write the tables, but owns none of them. */
async function withNonOwner<T>(scope: PostgresScope, body: (database: SqliteDatabase) => Promise<T>): Promise<T> {
	const role = `atomic_writer_${randomBytes(4).toString("hex")}`;
	const password = `pw-${randomUUID()}`;
	const owner = await scope.open();
	const schema = await schemaOf(owner);
	await scope.admin.exec(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
	try {
		for (const statement of [
			`GRANT CONNECT ON DATABASE ${scope.name} TO ${role}`,
			`GRANT USAGE ON SCHEMA ${schema} TO ${role}`,
			`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`,
			`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`,
			`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${role}`,
		])
			await owner.exec(statement);
		const url = new URL(scope.url);
		url.username = role;
		const { openPostgresDatabase } = await import("../../packages/storage-postgres/postgres.js");
		const database = await openPostgresDatabase({ url: url.href, password });
		try {
			return await body(database);
		} finally {
			await database.close();
		}
	} finally {
		await owner.exec(`REASSIGN OWNED BY ${role} TO CURRENT_USER; DROP OWNED BY ${role}`);
		await scope.admin.exec(`DROP ROLE IF EXISTS ${role}`);
	}
}

describe.skipIf(postgresSkipReason !== undefined)("the session links' anchored index on PostgreSQL (#6560)", () => {
	test("a new store builds the anchored index and records both of its links steps", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			assert.deepEqual(await indexes(database), HOT);
			const recorded = await steps(database);
			assert.ok(recorded.includes("schema:session-entry-links"), recorded.join(", "));
			assert.ok(recorded.includes(STEP), recorded.join(", "));
		});
	});

	test("a store swaps the index of a table of exactly 16 MiB itself", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			const limit = 16 * 1024 * 1024;
			const size = async () =>
				Number(
					(await database.get<{ bytes: number }>("SELECT pg_relation_size(?::regclass) AS bytes", LINKS))?.bytes,
				);
			let next = 1;
			const fill = (rows: number) => {
				const from = next;
				next += rows;
				return database.exec(
					`INSERT INTO ${LINKS} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken) SELECT 'bulk', g, 'entry-' || g, NULL, NULL, 0, 0 FROM generate_series(${from}, ${from + rows - 1}) AS g`,
				);
			};
			while ((await size()) < limit - 2 * 1024 * 1024) await fill(20_000);
			// Fewer rows than a page holds, so the table grows a page at a time and stops at the limit exactly.
			while ((await size()) < limit) await fill(20);
			assert.equal(await size(), limit);
			await asEarlierRelease(database);
			assert.equal(await size(), limit);
			await saveSession(await open());
			assert.deepEqual(await indexes(database), HOT);
		});
	}, 120_000);

	test("a store opening a small table it owns swaps the earlier leaves' index for the anchored one and records the step", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await asEarlierRelease(database);
			assert.deepEqual(await indexes(database), EARLIER);
			await saveSession(await open());
			assert.deepEqual(await indexes(database), HOT);
			assert.ok((await steps(database)).includes(STEP));
		});
	});

	test("a store leaves an anchored index a failed build left invalid, for migrate to build again, and asks only once", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await withInvalidAnchoredIndex(database);
			const statements: string[] = [];
			const recorded = recording(await open(), statements);
			await saveSession(recorded);
			await saveSession(recorded);
			assert.equal(ownerChecks(statements), 1, "one process asks once whether to build");
			assert.equal((await anchoredIndex(database))?.valid, false);
			assert.ok(!(await steps(database)).includes(STEP));

			assert.equal(await buildHotSessionLinksIndex(database), "built");
			assert.deepEqual(await indexes(database), HOT);
			assert.equal((await anchoredIndex(database))?.valid, true);
			assert.ok((await steps(database)).includes(STEP));
			assert.equal(await buildHotSessionLinksIndex(database), "current");
		});
	});

	test("a store asks again at every open of a database it cannot tell from another", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await withInvalidAnchoredIndex(database);
			const statements: string[] = [];
			await saveSession(recording(await open(), statements, true));
			await saveSession(recording(await open(), statements, true));
			assert.equal(ownerChecks(statements), 2);
		});
	});

	test("a process that built the index builds it again when an earlier release's schema comes back", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			for (let round = 1; round <= 2; round++) {
				await asEarlierRelease(database);
				await saveSession(await open());
				assert.deepEqual(await indexes(database), HOT, `round ${round}`);
			}
		});
	});

	test("a store leaves the index of a table over 16 MiB to migrate, which builds it", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await database.exec(
				`INSERT INTO ${LINKS} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken) SELECT 'bulk', g, 'entry-' || g, NULL, NULL, 0, 0 FROM generate_series(1, 400000) AS g`,
			);
			const size = await database.get<{ bytes: number }>("SELECT pg_relation_size(?::regclass) AS bytes", LINKS);
			assert.ok(Number(size?.bytes) > 16 * 1024 * 1024, `the table holds ${size?.bytes} bytes`);
			await asEarlierRelease(database);
			await saveSession(await open());
			assert.deepEqual(await indexes(database), EARLIER);
			assert.ok(!(await steps(database)).includes(STEP));
			assert.equal(await buildHotSessionLinksIndex(database), "built");
			assert.deepEqual(await indexes(database), HOT);
		});
	}, 120_000);

	test("building the index keeps a valid anchored index, drops the leaves' index, and answers current afterwards", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			const kept = await anchoredIndex(database);
			await database.exec(
				`CREATE INDEX ${LINKS}_leaves ON ${LINKS} (session_id, anchor_seq) WHERE children = 0 AND anchor_seq IS NOT NULL`,
			);
			await database.run("DELETE FROM atomic_migrations WHERE domain = ?", STEP);
			assert.equal(await buildHotSessionLinksIndex(database), "built");
			assert.deepEqual(await indexes(database), HOT);
			assert.deepEqual(await anchoredIndex(database), kept);
			assert.equal(await buildHotSessionLinksIndex(database), "current");
		});
	});

	test("a driver answering the catalog's booleans as true and false gets the same decisions", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await asEarlierRelease(database);
			await saveSession(booleanDriver(await open()));
			assert.deepEqual(await indexes(database), HOT, "a small table it owns gets the anchored index");
			await withInvalidAnchoredIndex(database);
			assert.equal(await buildHotSessionLinksIndex(booleanDriver(await open())), "built");
			assert.equal((await anchoredIndex(database))?.valid, true);
		});
	});

	test("setting the links schema up outside a store's open swaps an earlier release's leaves' index too", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			await saveSession(database);
			await asEarlierRelease(database);
			await ensureSessionEntryLinksSchema(await open());
			assert.deepEqual(await indexes(database), HOT);
			assert.ok((await steps(database)).includes(STEP));
		});
	});

	test("a store leaves the index alone while another index of the table is being built", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			await saveSession(database);
			await asEarlierRelease(database);
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const client = () => new pg.Client({ connectionString: url.href });
			const snapshot = client();
			const builder = client();
			await snapshot.connect();
			await builder.connect();
			try {
				const schema = await schemaOf(database);
				await builder.query(`SET search_path TO ${schema}`);
				// A concurrent build waits for every transaction older than it before it finishes.
				await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
				await snapshot.query("SELECT 1");
				const built = builder.query(`CREATE INDEX CONCURRENTLY ${LINKS}_other ON ${LINKS} (entry_id)`);
				for (let wait = 0; ; wait++) {
					const row = await database.get<{ n: number }>(
						"SELECT count(*) AS n FROM pg_stat_progress_create_index WHERE relid = ?::regclass",
						LINKS,
					);
					if (Number(row?.n) === 1) break;
					assert.ok(wait < 200, "the concurrent build started");
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				const statements: string[] = [];
				let timer: NodeJS.Timeout | undefined;
				await Promise.race([
					saveSession(recording(await scope.open(), statements)),
					new Promise((_, reject) => {
						timer = setTimeout(() => reject(new Error("the store waited for the other build")), 20_000);
					}),
				]).finally(() => clearTimeout(timer));
				assert.deepEqual(
					statements.filter((sql) => /^\s*(CREATE|DROP)\s+INDEX\b/i.test(sql)),
					[],
					"no index is built or dropped beside the other build",
				);
				assert.ok(!(await steps(database)).includes(STEP));
				await snapshot.query("COMMIT");
				await built;
			} finally {
				await snapshot.end();
				await builder.end();
			}
		});
	}, 60_000);

	test("building the index waits for another build of it to finish and keeps what that build made", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			await saveSession(database);
			await asEarlierRelease(database);
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const snapshot = new pg.Client({ connectionString: url.href });
			const builder = new pg.Client({ connectionString: url.href });
			await snapshot.connect();
			await builder.connect();
			try {
				await builder.query(`SET search_path TO ${await schemaOf(database)}`);
				await snapshot.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
				await snapshot.query("SELECT 1");
				// Another migrate building the anchored index, held back until the older transaction ends.
				const other = builder.query(
					`CREATE INDEX CONCURRENTLY ${LINKS}_anchored ON ${LINKS} (session_id, anchor_seq) WHERE anchor_seq IS NOT NULL`,
				);
				let theirs: { oid: number; valid: boolean } | undefined;
				for (let wait = 0; theirs === undefined; wait++) {
					assert.ok(wait < 200, "the other build started");
					await new Promise((resolve) => setTimeout(resolve, 50));
					theirs = await anchoredIndex(database);
				}
				const statements: string[] = [];
				const built = buildHotSessionLinksIndex(recording(database, statements));
				// It has read the other build in progress, still unfinished, twice: it is waiting for it.
				for (let wait = 0; ownerChecks(statements) < 2; wait++) {
					assert.ok(wait < 200, "building the index reads the other build twice");
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
				assert.deepEqual(await anchoredIndex(database), theirs, "the other build is still running");
				assert.equal(theirs.valid, false);
				await snapshot.query("COMMIT");
				await other;
				assert.equal(await built, "built");
				assert.deepEqual(await anchoredIndex(database), { oid: theirs.oid, valid: true });
				assert.deepEqual(await indexes(database), HOT);
			} finally {
				await snapshot.end();
				await builder.end();
			}
		});
	}, 60_000);

	test("building the index keeps a valid anchored index without asking for a lock another build holds", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open({ statementTimeoutMs: 2_000 });
			await saveSession(database);
			await database.run("DELETE FROM atomic_migrations WHERE domain = ?", STEP);
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const holder = new pg.Client({ connectionString: url.href });
			await holder.connect();
			try {
				await holder.query(`SET search_path TO ${await schemaOf(database)}`);
				// The lock a concurrent index build or VACUUM holds on the table.
				await holder.query("BEGIN");
				await holder.query(`LOCK TABLE ${LINKS} IN SHARE UPDATE EXCLUSIVE MODE`);
				const kept = await anchoredIndex(database);
				assert.equal(await buildHotSessionLinksIndex(database), "built");
				assert.deepEqual(await anchoredIndex(database), kept);
				assert.ok((await steps(database)).includes(STEP));
			} finally {
				await holder.query("ROLLBACK");
				await holder.end();
			}
		});
	}, 60_000);

	test("a store sets the links schema up, and drops an earlier release's fork trigger, beside another store's write", async () => {
		await withPostgresDatabase(async (scope) => {
			const other = await scope.open();
			const holdOtherWrite = (body: () => Promise<unknown>) => duringAnotherWrite(other, body);
			await holdOtherWrite(async () => saveSession(await scope.open({ statementTimeoutMs: 2_000 })));
			const database = await scope.open();
			assert.deepEqual(await indexes(database), HOT);
			await database.exec(
				"CREATE FUNCTION session_entries_fork_links_v1_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
			);
			await database.exec(
				"CREATE TRIGGER session_entries_fork_links_v1 AFTER INSERT ON session_entries FOR EACH ROW EXECUTE FUNCTION session_entries_fork_links_v1_fn()",
			);
			await holdOtherWrite(async () => saveSession(await scope.open({ statementTimeoutMs: 2_000 })));
			const triggers = await database.all<{ name: string }>(
				"SELECT tgname AS name FROM pg_trigger WHERE tgname = 'session_entries_fork_links_v1' UNION ALL SELECT proname FROM pg_proc WHERE proname = 'session_entries_fork_links_v1_fn'",
			);
			assert.deepEqual(triggers, []);
		});
	}, 60_000);

	test("setting the links schema up, or dropping an earlier release's fork trigger, waits out a writer's lock held past its lock wait by trying again", async () => {
		await withPostgresDatabase(async (scope) => {
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const creating = lockedOnce(
				await scope.open({ statementTimeoutMs: 500 }),
				url.href,
				"session_entries",
				(sql) => sql.includes("TRIGGER session_entries_snapshot_links "),
			);
			try {
				await saveSession(creating.database);
				const failed = creating.failure();
				assert.ok(
					isStorageTransientError(failed),
					`setting the schema up failed its first try waiting on the lock: ${failed}`,
				);
				assert.equal(failed.outcome, "not-applied");
			} finally {
				await creating.end();
			}
			const database = await scope.open();
			assert.deepEqual(await indexes(database), HOT);
			await database.exec(
				"CREATE FUNCTION session_entries_fork_links_v1_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
			);
			await database.exec(
				"CREATE TRIGGER session_entries_fork_links_v1 AFTER INSERT ON session_entries FOR EACH ROW EXECUTE FUNCTION session_entries_fork_links_v1_fn()",
			);
			const dropping = lockedOnce(
				await scope.open({ statementTimeoutMs: 500 }),
				url.href,
				"session_entries",
				(sql) => sql.includes("session_entries_fork_links_v1"),
			);
			try {
				await saveSession(dropping.database);
				const failed = dropping.failure();
				assert.ok(
					isStorageTransientError(failed),
					`dropping the trigger failed its first try waiting on the lock: ${failed}`,
				);
				assert.equal(failed.outcome, "not-applied");
			} finally {
				await dropping.end();
			}
			assert.deepEqual(
				await database.all(
					"SELECT tgname AS name FROM pg_trigger WHERE tgname = 'session_entries_fork_links_v1' UNION ALL SELECT proname FROM pg_proc WHERE proname = 'session_entries_fork_links_v1_fn'",
				),
				[],
			);
		});
	}, 60_000);

	test("a store whose swap of the index waits on a lock past its lock wait tries again, and swaps it once the lock is gone", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			await saveSession(database);
			await asEarlierRelease(database);
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const holder = new pg.Client({ connectionString: url.href });
			await holder.connect();
			try {
				await holder.query(`SET search_path TO ${await schemaOf(database)}`);
				// A writer's lock: rows still go in, but no index can be built until it commits.
				await holder.query("BEGIN");
				await holder.query(`LOCK TABLE ${LINKS} IN ROW EXCLUSIVE MODE`);
				const opened = saveSession(await scope.open({ statementTimeoutMs: 500 }));
				const waiting = async () =>
					Number(
						(
							await database.get<{ n: number }>(
								"SELECT count(*) AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'CREATE INDEX%'",
							)
						)?.n,
					);
				for (let wait = 0; (await waiting()) === 0; wait++) {
					assert.ok(wait < 200, "the store's build waits on the lock");
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				for (let wait = 0; (await waiting()) > 0; wait++) {
					assert.ok(wait < 200, "the store's build gives up waiting");
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
				await holder.query("COMMIT");
				await opened;
				assert.deepEqual(await indexes(database), HOT);
				assert.ok((await steps(database)).includes(STEP));
			} finally {
				await holder.end();
			}
		});
	}, 60_000);

	test("building the index records its step beside another store's write, and waits out a lock held on the ledger by trying again", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			await saveSession(database);
			await asEarlierRelease(database);
			await duringAnotherWrite(await scope.open(), async () =>
				assert.equal(await buildHotSessionLinksIndex(await scope.open({ statementTimeoutMs: 2_000 })), "built"),
			);
			assert.deepEqual(await indexes(database), HOT);
			assert.ok((await steps(database)).includes(STEP));

			await asEarlierRelease(database);
			const url = new URL(scope.url);
			if (postgresTestPassword !== undefined) url.password = postgresTestPassword;
			const recording = lockedOnce(
				await scope.open({ statementTimeoutMs: 500 }),
				url.href,
				"atomic_migrations",
				(sql) => sql.startsWith("INSERT INTO") && sql.includes("atomic_migrations"),
				"SHARE",
			);
			try {
				assert.equal(await buildHotSessionLinksIndex(recording.database), "built");
				const failed = recording.failure();
				assert.ok(
					isStorageTransientError(failed),
					`recording the step failed its first try on the lock: ${failed}`,
				);
				assert.equal(failed.outcome, "not-applied");
			} finally {
				await recording.end();
			}
			assert.ok((await steps(database)).includes(STEP));
		});
	}, 60_000);

	test("setting the links schema up outside a store's open drops an earlier release's fork trigger with its function", async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			const store = await SqlSessionStore.open(database, { prefix: "other_" });
			await store.close();
			await database.exec(
				"CREATE FUNCTION other_session_entries_fork_links_v1_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$",
			);
			await database.exec(
				"CREATE TRIGGER other_session_entries_fork_links_v1 AFTER INSERT ON other_session_entries FOR EACH ROW EXECUTE FUNCTION other_session_entries_fork_links_v1_fn()",
			);
			// As a release before the ledger recorded the links' setup left it: no record of it, and the leaves' index.
			await database.exec("DROP INDEX other_snapshot_session_links_anchored");
			await database.exec(
				"CREATE INDEX other_snapshot_session_links_leaves ON other_snapshot_session_links (session_id, anchor_seq) WHERE children = 0 AND anchor_seq IS NOT NULL",
			);
			await database.run(
				"DELETE FROM other_atomic_migrations WHERE domain IN ('schema:session-entry-links', 'schema:snapshot-links-hot')",
			);
			await ensureSessionEntryLinksSchema(await open(), "other_");
			// The setup leaves the index alone: only the checked swap, or migrate, builds the anchored one.
			assert.deepEqual(
				(
					await database.all<{ name: string }>(
						"SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'other_snapshot_session_links' AND indexname LIKE '%_anchored' OR indexname = 'other_snapshot_session_links_leaves' ORDER BY indexname",
					)
				).map((index) => index.name),
				["other_snapshot_session_links_leaves"],
			);
			assert.deepEqual(
				await database.all<{ name: string }>(
					"SELECT tgname AS name FROM pg_trigger WHERE tgname LIKE 'other_session_entries_snapshot%' OR tgname LIKE 'other_session_entries_fork%' UNION ALL SELECT proname FROM pg_proc WHERE proname LIKE 'other_session_entries_snapshot%' OR proname LIKE 'other_session_entries_fork%' ORDER BY name",
				),
				[
					{ name: "other_session_entries_snapshot_links" },
					{ name: "other_session_entries_snapshot_links_fn" },
					{ name: "other_session_entries_snapshot_pending" },
					{ name: "other_session_entries_snapshot_pending_fn" },
					{ name: "other_session_entries_snapshot_refs_delete" },
					{ name: "other_session_entries_snapshot_refs_delete_fn" },
				],
			);
			assert.ok(
				(
					await database.all(
						"SELECT domain FROM other_atomic_migrations WHERE domain = 'schema:session-entry-links'",
					)
				).length === 1,
			);
		});
	});

	test("a role that may not change the schema sets up a complete links schema the ledger has no record of, without DDL", async () => {
		await withPostgresDatabase(async (scope) => {
			const database = await scope.open();
			await saveSession(database);
			// As a release before the ledger recorded the links' setup left a complete schema.
			await database.run("DELETE FROM atomic_migrations WHERE domain = ?", "schema:session-entry-links");
			await withNonOwner(scope, async (writer) => {
				const statements: string[] = [];
				await ensureSessionEntryLinksSchema(recording(writer, statements));
				assert.deepEqual(
					statements.filter((sql) => /^\s*(CREATE|DROP|ALTER)\b/i.test(sql)),
					[],
					"no DDL for objects that are there",
				);
			});
			assert.ok((await steps(database)).includes("schema:session-entry-links"));
		});
	});

	test("building the index answers absent where no session was stored, and not-owner for a role that does not own the table", async () => {
		await withPostgresDatabase(async (scope) => {
			assert.equal(await buildHotSessionLinksIndex(await scope.open()), "absent");
			const database = await scope.open();
			await saveSession(database);
			await asEarlierRelease(database);
			await withNonOwner(scope, async (writer) => {
				const statements: string[] = [];
				await saveSession(recording(writer, statements));
				assert.deepEqual(
					statements.filter((sql) => /^\s*(CREATE|DROP|ALTER)\b/i.test(sql)),
					[],
					"the role that does not own the table runs no DDL",
				);
				assert.equal(await buildHotSessionLinksIndex(writer), "not-owner");
			});
			assert.deepEqual(await indexes(database), EARLIER);
		});
	});
});

test("a SQLite store whose entry-links trigger is missing has it again once it is opened", async () => {
	const directory = makeTempDirectory("atomic-links-trigger-");
	try {
		const database = await openNodeSqliteDatabase(`${directory}/sessions.sqlite`);
		try {
			await saveSession(database);
			await database.exec("DROP TRIGGER session_entries_snapshot_pending");
			await saveSession(database);
			assert.deepEqual(
				await database.all(
					"SELECT name FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'session_entries_snapshot%' ORDER BY name",
				),
				[
					{ name: "session_entries_snapshot_links" },
					{ name: "session_entries_snapshot_pending" },
					{ name: "session_entries_snapshot_refs_delete" },
				],
			);
		} finally {
			await database.close();
		}
	} finally {
		removeTempDirectory(directory);
	}
});

test("building the index answers current on SQLite, which has no such index to build", async () => {
	const directory = makeTempDirectory("atomic-hot-links-");
	try {
		const database = await openNodeSqliteDatabase(`${directory}/sessions.sqlite`);
		try {
			await saveSession(database);
			assert.equal(await buildHotSessionLinksIndex(database), "current");
		} finally {
			await database.close();
		}
	} finally {
		removeTempDirectory(directory);
	}
});

test("setting the links schema up on SQLite outside a store's open creates its tables and triggers, drops an earlier release's fork trigger, and a store then links its rows", async () => {
	const directory = makeTempDirectory("atomic-links-schema-");
	try {
		const database = await openNodeSqliteDatabase(`${directory}/sessions.sqlite`);
		try {
			await database.exec(
				"CREATE TABLE session_entries (session_id TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL, entry_json TEXT NOT NULL, chunks INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, seq))",
			);
			// The trigger an earlier release linked forks' rows with, which the links' own triggers replace.
			await database.exec(
				"CREATE TRIGGER session_entries_fork_links_v1 AFTER INSERT ON session_entries BEGIN SELECT 1; END",
			);
			await ensureSessionEntryLinksSchema(database);
			const objects = await database.all<{ name: string }>(
				"SELECT name FROM sqlite_schema WHERE name LIKE 'snapshot%' OR name LIKE 'session_entries_%' OR name LIKE 'atomic%' ORDER BY name",
			);
			assert.deepEqual(
				objects.map((object) => object.name),
				[
					"session_entries_snapshot_links",
					"session_entries_snapshot_pending",
					"session_entries_snapshot_refs_delete",
					"snapshot_index_sources",
					"snapshot_session_links",
					"snapshot_session_links_broken",
					"snapshot_session_links_entry",
					"snapshot_session_links_leaves",
				],
				"no migrations ledger or schema stamps: SQLite keeps none for this setup",
			);
			await database.run(
				"INSERT INTO session_entries (session_id, seq, entry_id, entry_json) VALUES (?, 1, ?, ?), (?, 2, ?, ?)",
				"s",
				"first",
				JSON.stringify(entry("first", null)),
				"s",
				"second",
				JSON.stringify(entry("second", "first")),
			);
			assert.deepEqual(
				await database.all(
					"SELECT seq, entry_id, parent_id, children, broken FROM snapshot_session_links WHERE session_id = 's' ORDER BY seq",
				),
				[
					{ seq: 1, entry_id: "first", parent_id: null, children: 1, broken: 0 },
					{ seq: 2, entry_id: "second", parent_id: "first", children: 0, broken: 0 },
				],
			);
		} finally {
			await database.close();
		}
	} finally {
		removeTempDirectory(directory);
	}
});
