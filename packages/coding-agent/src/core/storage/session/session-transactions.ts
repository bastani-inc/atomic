import type { SqliteStatement, SqliteTransactionOptions } from "../database.js";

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
