import {
	dialectOf,
	type SqliteDatabase,
	type StorageDialect,
	storageMigrationTable,
} from "@bastani/atomic/storage";
import { isDuplicateColumn } from "./sql-add-column.js";
import { brokerSchemaCurrent, ensureBrokerSchema, queueBrokerSqliteSetup, refuseUnlessOwner } from "./sql-schema.js";

/**
 * What a broker of an earlier release reads when it writes the shared state after an upgraded broker fenced it: every
 * such write fails with it.
 */
export const UPGRADED_STORAGE_MESSAGE =
	"Intercom shared storage was upgraded by a newer Atomic: upgrade every broker that shares this storage to the same version";

/**
 * The column every write of an upgraded broker sets on a fenced table: 1 on an insert, and flipped (1 to 2, 2 or
 * none to 1) by every update. A broker of an earlier release writes no such column: its inserts leave it empty and its
 * updates leave it as it was, so the table's triggers refuse both.
 */
export const WRITE_MARK = "write_mark";

/** The column list entry and value of an upgraded broker's insert into a fenced table. */
export const MARKED_INSERT = { column: WRITE_MARK, value: "1" } as const;

/** The SET clause of an upgraded broker's update of a fenced table, `alias` naming the row being updated. */
export function flipWriteMark(alias?: string): string {
	const current = alias === undefined ? WRITE_MARK : `${alias}.${WRITE_MARK}`;
	return `${WRITE_MARK} = CASE WHEN ${current} = 1 THEN 2 ELSE 1 END`;
}

/** The triggers that refuse a fenced table's unmarked inserts and updates. */
function fenceTriggers(dialect: StorageDialect, table: string): string[] {
	const raise =
		dialect.name === "postgres"
			? `RAISE EXCEPTION '${UPGRADED_STORAGE_MESSAGE}'`
			: `SELECT RAISE(ABORT, '${UPGRADED_STORAGE_MESSAGE}')`;
	return [
		dialect.renderTrigger({
			name: `${table}_marked_insert`,
			table,
			timing: "BEFORE",
			event: "INSERT",
			when: `NEW.${WRITE_MARK} IS NULL OR NEW.${WRITE_MARK} <> 1`,
			statements: [raise],
		}),
		dialect.renderTrigger({
			name: `${table}_marked_update`,
			table,
			timing: "BEFORE",
			event: "UPDATE",
			when: `NEW.${WRITE_MARK} IS NULL OR NEW.${WRITE_MARK} NOT IN (1, 2)
				OR (OLD.${WRITE_MARK} IS NOT NULL AND NEW.${WRITE_MARK} = OLD.${WRITE_MARK})`,
			statements: [raise],
		}),
	];
}

/**
 * Fences `table` against brokers of earlier releases, once per database (schema step `intercom-<step>`): adds the
 * write mark and the triggers that refuse writes without it. On PostgreSQL the table is locked first, so a write of an
 * earlier release already under way commits before, and every later one meets the triggers. On SQLite it joins the
 * open's single write transaction (#6709). Only the table's owner may fence it: a runtime role with DML privileges only
 * is refused before any DDL or lock, with the `atomic storage migrate` it needs (#8016). The broker then keeps
 * delivering on this machine and retries the shared storage, as it does whenever that is unavailable.
 */
export async function ensureWriteFence(
	database: SqliteDatabase,
	prefix: string | undefined,
	table: string,
	step: string,
): Promise<void> {
	if (await brokerSchemaCurrent(database, prefix, step)) return;
	const dialect = dialectOf(database);
	const triggers = fenceTriggers(dialect, table);
	if (
		queueBrokerSqliteSetup(database, prefix ?? "", {
			stamp: { ledger: storageMigrationTable(prefix), domain: `intercom-${step}`, revision: 1 },
			run(ctx) {
				if (!ctx.hasColumn(table, WRITE_MARK)) {
					ctx.enqueue(`ALTER TABLE ${table} ADD COLUMN ${WRITE_MARK} ${dialect.types.int}`, {
						ignoreError: isDuplicateColumn,
					});
					ctx.noteColumnAdded(table, WRITE_MARK);
				}
				for (const trigger of triggers) ctx.enqueue(trigger);
			},
		})
	)
		return;
	await refuseUnlessOwner(dialect, database, table);
	await ensureBrokerSchema(database, prefix, step, async (tx) => {
		if (dialect.name === "postgres") {
			await tx.exec(
				[
					`LOCK TABLE ${table} IN EXCLUSIVE MODE;`,
					`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${WRITE_MARK} ${dialect.types.int};`,
					...triggers,
				].join("\n"),
			);
			return;
		}
		const present = (await tx.all<{ name: string }>("SELECT name FROM pragma_table_xinfo(?)", table)).some(
			(row) => row.name === WRITE_MARK,
		);
		if (!present) {
			await tx.exec(`ALTER TABLE ${table} ADD COLUMN ${WRITE_MARK} ${dialect.types.int}`).catch((error: unknown) => {
				if (!isDuplicateColumn(error)) throw error;
			});
		}
		await tx.exec(triggers.join("\n"));
	});
}
