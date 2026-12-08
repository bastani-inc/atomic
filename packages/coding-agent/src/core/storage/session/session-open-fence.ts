import type { SqliteExecutor, SqliteRow, SqliteStatement } from "../database.js";
import type { StorageDialect } from "../dialect.js";
import type { SessionStore } from "./types.js";

const POSTGRES_SCHEMA_PREFIX = "CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END";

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

/**
 * Whether this PostgreSQL role may change `table`: it owns the table, directly or through a role it belongs to, or there
 * is no such table yet, which the role that creates it will own. One catalog read and no lock, so a runtime role with
 * DML privileges only asks before a change only the owner may make, such as installing the trim fence (#8016).
 */
export async function postgresRoleMayAlter(
	executor: SqliteExecutor,
	dialect: StorageDialect,
	table: string,
): Promise<boolean> {
	const owner = await executor.get<SqliteRow & { owned: boolean | number }>(
		`SELECT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE') AS owned
		FROM pg_catalog.pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?`,
		dialect.identifier(table),
	);
	return owner === undefined || owner.owned === true || Number(owner.owned) === 1;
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
	/**
	 * In one statement: the session's revision, and how old, by the database's clock, the heartbeat of the open mark
	 * with `token` is (undefined without one). An admission that takes over its read's mark checks with it that the
	 * mark still counts for trims, which judge it by that clock.
	 */
	readAdmission?(
		sessionId: string,
		token: string,
	): Promise<{ readonly revision: string | undefined; readonly markAgeMs: number | undefined }>;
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

/**
 * Global symbol key for admitting a persisted `SessionManager` for live execution (commits and awaits its open marker
 * and reloads if a concurrent trim changed its revision). Looked up by key instead of a named export from
 * `session-manager-core.js` so processes caught by an in-place update from an earlier release still link cleanly.
 */
export const ADMIT_SESSION_MANAGER_OPEN = Symbol.for("@bastani/atomic/session-manager/admit-open@1");

export type AdmitSessionManagerOpen = (agentDir?: string) => Promise<() => Promise<void>>;

/** Calls `manager`'s live-open admission hook when present (absent only on pre-0.11 copies caught by in-place update). */
export function admitSessionManagerOpen(manager: object, agentDir?: string): Promise<() => Promise<void>> {
	const admit = (manager as { readonly [ADMIT_SESSION_MANAGER_OPEN]?: AdmitSessionManagerOpen })[
		ADMIT_SESSION_MANAGER_OPEN
	];
	return admit === undefined ? Promise.resolve(async () => {}) : admit.call(manager, agentDir);
}

/**
 * Global symbol key of `SessionManager`'s static open that keeps the read's open mark for the admission that follows in
 * this process. Looked up by key, as {@link ADMIT_SESSION_MANAGER_OPEN} is, so a process updated in place falls back to
 * an ordinary open.
 */
export const OPEN_SESSION_KEEPING_READ_HOLD = Symbol.for("@bastani/atomic/session-manager/open-keeping-read-hold@1");

/** Global symbol key of a `SessionManager`'s release of the read's open mark that it kept; see above. */
export const RELEASE_SESSION_READ_HOLD = Symbol.for("@bastani/atomic/session-manager/release-read-hold@1");

type OpenKeepingReadHold<M> = (
	store: SessionStore,
	sessionId: string,
	agentDir: string,
	cwdOverride?: string,
	options?: { readonly history?: "tail" },
) => Promise<M>;

/**
 * Opens session `sessionId` of `store` with `sessionManager`, keeping the read's open mark for the admission that
 * follows in this process with `agentDir`; an ordinary `open` where the class has no such open.
 */
export function openSessionManagerKeepingReadHold<
	M,
	C extends {
		open(store: SessionStore, sessionId: string, cwdOverride?: string, options?: { history?: "tail" }): Promise<M>;
	},
>(
	sessionManager: C,
	store: SessionStore,
	sessionId: string,
	agentDir: string,
	options?: { history?: "tail" },
): Promise<M> {
	const open = (sessionManager as C & { readonly [OPEN_SESSION_KEEPING_READ_HOLD]?: OpenKeepingReadHold<M> })[
		OPEN_SESSION_KEEPING_READ_HOLD
	];
	return open === undefined
		? sessionManager.open(store, sessionId, undefined, options)
		: open.call(sessionManager, store, sessionId, agentDir, undefined, options);
}

/** Releases the read's open mark that `manager` kept for its admission, if any. Never rejects. */
export function releaseSessionManagerReadHold(manager: object): Promise<void> {
	const release = (manager as { readonly [RELEASE_SESSION_READ_HOLD]?: () => Promise<void> })[
		RELEASE_SESSION_READ_HOLD
	];
	return release === undefined ? Promise.resolve() : release.call(manager).catch(() => {});
}
