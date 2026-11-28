import type { SqliteStatement } from "./database.js";

/** An advisory lock PostgreSQL tries for the current transaction, without joining the lock queue. */
export interface PostgresTryLock {
	readonly scope: string;
	/** Qualify the scope like the adapter's serial locks: `<schema>:<scope>`, or just `<scope>` in `public`. */
	readonly inSchema?: boolean;
	readonly shared?: boolean;
}

// The adapter sets a transaction-local search path with the storage schema as its first entry.
const SCHEMA_LOCK_PREFIX = `(SELECT CASE WHEN name = 'public' THEN '' ELSE name || ':' END
	FROM (SELECT trim(both '"' from split_part(current_setting('search_path'), ',', 1)) AS name) AS search)`;

/** A first statement that tries the given locks and says whether it took them all. */
export function tryPostgresLocks(locks: readonly PostgresTryLock[]): SqliteStatement {
	const taken = locks.map(
		({ inSchema, shared }) =>
			`pg_try_advisory_xact_lock${shared === true ? "_shared" : ""}(hashtextextended(${inSchema === true ? `${SCHEMA_LOCK_PREFIX} || ` : ""}?, 0))`,
	);
	return { sql: `SELECT (${taken.join(" AND ")})::int AS won`, params: locks.map(({ scope }) => scope) };
}
