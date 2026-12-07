import type { SqliteExecutor, SqliteStatement, SqliteTransactionOptions } from "../database.js";
import type { StorageDialect } from "../dialect.js";
import type { SessionStore } from "./types.js";

const POSTGRES_SCHEMA_PREFIX = "CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END";

/**
 * A write to the rows of the session `sessionId` of the sessions table `sessions`: on Postgres it is the only writer of
 * that session, while writers of other sessions run beside it; SQLite runs every write alone anyway. Every writer of a
 * session's rows names this one domain, whatever table it writes (the session store, its chat records, its search
 * index), so the checks each makes against the session's row hold until it commits. A transient failure runs it again
 * (#4383).
 */
export function sessionWriteTransaction(sessions: string, sessionId: string): SqliteTransactionOptions {
	return { retryTransientFailures: true, concurrency: { kind: "serial", domain: `${sessions}:${sessionId}` } };
}

/**
 * The advisory lock scope for session `sessionId`'s open markers in `openTable`. Open-marker writes take it shared so
 * concurrent opens never wait on one another; an in-place tool-output trim takes it exclusively for the session and
 * each sharing fork before checking open markers, so an open either commits before the check or waits for the batch.
 */
export function sessionOpenLockDomain(openTable: string, sessionId: string): string {
	return `${openTable}:${sessionId}`;
}

/** PostgreSQL expression hashing a schema-qualified lock domain parameter (`?`) into a 64-bit advisory lock key. */
export const POSTGRES_SCOPED_LOCK_KEY_SQL = `pg_catalog.hashtextextended((${POSTGRES_SCHEMA_PREFIX}) || ?, 0)`;

/**
 * On PostgreSQL, a statement taking the exclusive transaction advisory lock for session `sessionId`'s open markers in
 * `openTable`.
 */
export function postgresSessionOpenExclusiveLock(openTable: string, sessionId: string): SqliteStatement {
	return {
		sql: `SELECT pg_catalog.pg_advisory_xact_lock(${POSTGRES_SCOPED_LOCK_KEY_SQL}) IS NULL AS locked`,
		params: [sessionOpenLockDomain(openTable, sessionId)],
	};
}

/** Name of the PostgreSQL trigger on `openTable` that fences compatible older marker writers against tool-output trims. */
export function sessionOpenTrimFenceTriggerName(openTable: string): string {
	return `${openTable}_trim_fence`;
}

/**
 * PostgreSQL DDL creating the `BEFORE INSERT OR UPDATE` trigger on `openTable` that takes the session's shared open
 * advisory lock on every row write, fencing compatible older clients whose SQL writes `openTable` directly.
 */
export function renderSessionOpenTrimFenceTrigger(dialect: StorageDialect, openTable: string): string {
	const literalOpenTable = openTable.replaceAll("'", "''");
	return dialect.renderTrigger({
		name: sessionOpenTrimFenceTriggerName(openTable),
		table: openTable,
		timing: "BEFORE",
		event: "INSERT OR UPDATE",
		statements: [
			`PERFORM pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended((${POSTGRES_SCHEMA_PREFIX}) || '${literalOpenTable}:' || NEW.session_id, 0))`,
		],
	});
}

/** Whether PostgreSQL's open-marker trim fence trigger is installed and enabled on `openTable`. */
export async function hasActiveSessionOpenTrimFence(
	executor: SqliteExecutor,
	dialect: StorageDialect,
	openTable: string,
): Promise<boolean> {
	const table = dialect.identifier(openTable);
	const trigger = dialect.identifier(sessionOpenTrimFenceTriggerName(openTable));
	const row = await executor.get(
		`SELECT 1 AS active FROM pg_catalog.pg_trigger
		 WHERE tgrelid = to_regclass(?) AND tgname = ? AND tgenabled IN ('O', 'A')`,
		table,
		trigger,
	);
	return row !== undefined;
}

/** Internal metadata for fencing session opens against concurrent tool-output trims on SQL stores. */
export interface SqlSessionStoreOpenInfo {
	readonly isReadOnly: boolean;
	readRevision(sessionId: string): Promise<string | undefined>;
}

const sqlSessionStoreOpenInfoMap = new WeakMap<SessionStore, SqlSessionStoreOpenInfo>();

/** Registers open-fencing metadata for a SQL session store without expanding public SDK types. */
export function registerSqlSessionStoreOpenInfo(store: SessionStore, info: SqlSessionStoreOpenInfo): void {
	sqlSessionStoreOpenInfoMap.set(store, info);
}

/** Returns open-fencing metadata registered for `store`, or undefined for non-SQL stores. */
export function sqlSessionStoreOpenInfo(store: SessionStore): SqlSessionStoreOpenInfo | undefined {
	return sqlSessionStoreOpenInfoMap.get(store);
}
