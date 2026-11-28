import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteStatement,
	SqliteTransactionOptions,
} from "../storage/database.js";
import { dialectOf } from "../storage/dialect.js";
import { StorageTransientError } from "../storage/errors.js";
import { fencedPath } from "../storage/fenced-paths.js";

/** This marker is local to a transaction and can never authorize the next client of a transaction pooler. */
const PROTOCOL_SETTING = "atomic.snapshot_record_transaction";
export const SNAPSHOT_EPOCH_TRIGGER = "atomic_snapshot_epoch_1";
export const snapshotEpochProof = (
	table: string,
) => `current_setting('${PROTOCOL_SETTING}', true) = '${table}:' || pg_current_xact_id_if_assigned()::text
	AND current_setting('transaction_isolation') = 'read committed'`;
const schema = `CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END`;
const globalKey = `hashtextextended((${schema}) || 'atomic', 0)`;
const scopedKey = (scope: string) => `hashtextextended((${schema}) || ${scope}, 0)`;
const epochKey = (table: string) => `hashtextextended(current_schema() || ':snapshot-record-epoch:' || ${table}, 0)`;
const protocolTag = (table: string) =>
	`set_config('${PROTOCOL_SETTING}', ${table} || ':' || pg_current_xact_id()::text, true)`;

/** Runtime takes this shared; a mode change takes it exclusively. Neither form is the legacy database key. */
export function snapshotEpochGate(table: string, shared: boolean): SqliteStatement {
	return { sql: `SELECT pg_advisory_xact_lock${shared ? "_shared" : ""}(${epochKey("?")})`, params: [table] };
}

const isActive = (table: string) =>
	`EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass(${table}) AND tgname = '${SNAPSHOT_EPOCH_TRIGGER}')`;

/** The optimized append function uses the same ordered preamble as the ordinary transaction. */
export function snapshotEpochFunctionPrelude(table: string, domain: string): string {
	// `table` is a validated storage identifier, not supplied by the caller of the stored function.
	const literal = `'${table}'`;
	return `PERFORM pg_advisory_xact_lock_shared(${epochKey(literal)});
	IF ${isActive(literal)} THEN
		PERFORM ${protocolTag(literal)};
	ELSE
		PERFORM pg_advisory_xact_lock_shared(${globalKey});
	END IF;
	PERFORM pg_advisory_xact_lock(${scopedKey(domain)});`;
}

export async function snapshotEpochActive(tx: SqliteExecutor, table: string): Promise<boolean> {
	const found = await tx.get<SqliteRow & { active: number }>(`SELECT (${isActive("?")})::int AS active`, table);
	return Number(found?.active) === 1;
}

type Admission =
	| { readonly kind: "writer"; readonly domain?: string }
	| { readonly kind: "collector"; readonly scope: string; readonly claim: boolean; readonly background: boolean };

/** Send the gate and the epoch decision as separate commands, even when sent in one network round trip. */
function enter(table: string, admission: Admission): readonly [SqliteStatement, SqliteStatement] {
	const gate = snapshotEpochGate(table, true);
	let legacy: string;
	let domain: string | undefined;
	if (admission.kind === "writer") {
		domain = admission.domain;
		legacy = `pg_advisory_xact_lock${domain === undefined ? "" : "_shared"}(${globalKey}) IS NOT NULL`;
	} else {
		domain = admission.scope;
		const shared = admission.claim ? "_shared" : "";
		legacy = admission.background
			? `pg_try_advisory_xact_lock${shared}(${globalKey})`
			: `pg_advisory_xact_lock${shared}(${globalKey}) IS NOT NULL`;
	}
	const scoped =
		domain === undefined
			? "true"
			: admission.kind === "collector" && admission.background
				? `pg_try_advisory_xact_lock(${scopedKey("?")})`
				: `(pg_advisory_xact_lock(${scopedKey("?")}) IS NOT NULL)`;
	return [
		gate,
		{
			sql: `WITH epoch AS MATERIALIZED (SELECT ${isActive("?")} AS active),
			legacy AS MATERIALIZED (SELECT active, CASE WHEN active THEN true ELSE ${legacy} END AS won FROM epoch),
			domain AS MATERIALIZED (SELECT active, CASE WHEN won THEN ${scoped} ELSE false END AS won FROM legacy)
			SELECT active::int AS active, won::int AS won,
			CASE WHEN active AND won THEN ${protocolTag("?")} END FROM domain`,
			params: domain === undefined ? [table, table] : [table, domain, table],
		},
	];
}

/** Uses the legacy admission only before the owner enables the record protocol. SQLite stays unchanged. */
export function snapshotEpochTransaction<T>(
	database: SqliteDatabase,
	table: string,
	admission: Admission,
	body: (tx: SqliteExecutor, recordMode: boolean) => Promise<T>,
	options: SqliteTransactionOptions = {},
): Promise<T> {
	if (dialectOf(database).name !== "postgres" || options.readOnly === true)
		return database.transaction((tx) => body(tx, false), options);
	const [gate, admit] = enter(table, admission);
	return database.transaction(
		async (tx) => {
			await tx.get(gate.sql, ...gate.params);
			const found = await tx.get<SqliteRow & { active: number; won: number }>(admit.sql, ...admit.params);
			if (Number(found?.won) !== 1)
				throw new StorageTransientError(database.descriptor, {
					code: "lock-conflict",
					outcome: "not-applied",
					attempts: 1,
				});
			return body(tx, Number(found?.active) === 1);
		},
		{
			...options,
			concurrency: {
				kind: "fenced",
				audit: fencedPath("snapshot-epoch"),
				...(admission.kind === "writer" ? { queueDomain: admission.domain ?? null } : {}),
			},
			leading: [gate, admit, ...(options.leading ?? [])],
		},
	);
}

export function snapshotReferenceTransaction<T>(
	database: SqliteDatabase,
	table: string,
	body: (tx: SqliteExecutor) => Promise<T>,
	options: SqliteTransactionOptions,
): Promise<T> {
	const concurrency = options.concurrency;
	if (concurrency?.kind === "fenced") throw new Error("Snapshot reference writer must declare its serial domain");
	const domain = concurrency?.domain;
	return snapshotEpochTransaction(
		database,
		table,
		{ kind: "writer", ...(domain === undefined ? {} : { domain }) },
		body,
		options,
	);
}
