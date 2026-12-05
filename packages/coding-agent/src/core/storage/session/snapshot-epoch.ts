import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteStatement,
	SqliteTransactionOptions,
} from "../database.js";
import { dialectOf } from "../dialect.js";
import { StorageTransientError } from "../errors.js";
import { fencedPath } from "../fenced-paths.js";

const PROTOCOL_SETTING = "atomic.snapshot_record_transaction";
export const SNAPSHOT_EPOCH_TRIGGER = "atomic_snapshot_epoch_1";

const schema = `CASE WHEN current_schema() = 'public' THEN '' ELSE current_schema() || ':' END`;
const globalKey = `hashtextextended((${schema}) || 'atomic', 0)`;
const scopedKey = (scope: string) => `hashtextextended((${schema}) || ${scope}, 0)`;
const epochKey = (table: string) => `hashtextextended(current_schema() || ':snapshot-record-epoch:' || ${table}, 0)`;
const protocolTag = (table: string) =>
	`set_config('${PROTOCOL_SETTING}', ${table} || ':' || pg_current_xact_id()::text, true)`;

function snapshotEpochGate(table: string, shared: boolean): SqliteStatement {
	return { sql: `SELECT pg_advisory_xact_lock${shared ? "_shared" : ""}(${epochKey("?")})`, params: [table] };
}

const isActive = (table: string) =>
	`EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = to_regclass(${table}) AND tgname = '${SNAPSHOT_EPOCH_TRIGGER}')`;

export function snapshotEpochFunctionPrelude(table: string, domain: string): string {
	const literal = `'${table}'`;
	return `PERFORM pg_advisory_xact_lock_shared(${epochKey(literal)});
	IF ${isActive(literal)} THEN
		PERFORM ${protocolTag(literal)};
	ELSE
		PERFORM pg_advisory_xact_lock_shared(${globalKey});
	END IF;
	PERFORM pg_advisory_xact_lock(${scopedKey(domain)});`;
}

type Admission = { readonly kind: "writer"; readonly domain?: string };

function enter(table: string, admission: Admission): readonly [SqliteStatement, SqliteStatement] {
	const gate = snapshotEpochGate(table, true);
	const domain = admission.domain;
	const legacy = `pg_advisory_xact_lock${domain === undefined ? "" : "_shared"}(${globalKey}) IS NOT NULL`;
	const scoped = domain === undefined ? "true" : `(pg_advisory_xact_lock(${scopedKey("?")}) IS NOT NULL)`;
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

export function snapshotReferenceTransaction<T>(
	database: SqliteDatabase,
	table: string,
	body: (tx: SqliteExecutor) => Promise<T>,
	options: SqliteTransactionOptions,
): Promise<T> {
	if (dialectOf(database).name !== "postgres" || options.readOnly === true) {
		return database.transaction(body, options);
	}
	const concurrency = options.concurrency;
	if (concurrency?.kind === "fenced") throw new Error("Snapshot reference writer must declare its serial domain");
	const domain = concurrency?.domain;
	const [gate, admit] = enter(table, { kind: "writer", ...(domain === undefined ? {} : { domain }) });
	return database.transaction(
		async (tx) => {
			await tx.get(gate.sql, ...gate.params);
			const found = await tx.get<SqliteRow & { active: number; won: number }>(admit.sql, ...admit.params);
			if (Number(found?.won) !== 1) {
				throw new StorageTransientError(database.descriptor, {
					code: "lock-conflict",
					outcome: "not-applied",
					attempts: 1,
				});
			}
			return body(tx);
		},
		{
			...options,
			concurrency: {
				kind: "fenced",
				audit: fencedPath("snapshot-epoch"),
				queueDomain: domain ?? null,
			},
			leading: [gate, admit, ...(options.leading ?? [])],
		},
	);
}
