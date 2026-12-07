import type { SqliteRow, SqliteStatement, SqliteValue } from "../database.js";
import type { StorageDialect } from "../dialect.js";
import { inJsonList } from "./json-list.js";
import type { SessionFilterSql } from "./session-search-index.js";
import type { SessionPagePosition } from "./types.js";

/**
 * The ledger step, `schema:session-pages`, that gives the sessions table the indexes `SqlSessionStore.listPage` reads:
 * sessions by project and latest activity, by latest activity alone, and the few whose times are not in the form
 * those orders hold for.
 */
export const SESSION_PAGES_DOMAIN = "session-pages";
export const SESSION_PAGES_REVISION = 1;
export const SESSION_PAGE_INDEXES = Object.freeze({
	recent: "sessions_recent",
	recentAll: "sessions_recent_all",
	otherTimes: "sessions_other_times",
});

/**
 * The most sessions one page statement passes over when each literal's indexed rows were read whole, so that passing
 * over a session costs an index read; and when some session's own rows are read for a literal instead.
 */
export const SESSION_PAGE_WALK = 4_096;
export const SESSION_PAGE_PROBED_WALK = 256;

/**
 * True for a time column holding an ISO 8601 time of the form `YYYY-MM-DDTHH:MM:SS.sssZ` that `Date.parse` reads as
 * written (no day past the month's last, February's 29th excluded). Such times order as text as they order in time.
 */
export function canonicalTimeSql(dialect: StorageDialect, column: string): string {
	const iso = "####-##-##T##:##:##.###Z".replaceAll("#", "[0-9]");
	const shape = dialect.name === "postgres" ? `${column} ~ '^${iso.replace(".", "[.]")}$'` : `${column} GLOB '${iso}'`;
	const month = `substr(${column},6,2)`;
	return `${shape} AND ${month} BETWEEN '01' AND '12'
			AND substr(${column},9,2) BETWEEN '01' AND CASE WHEN ${month}='02' THEN '28'
				WHEN ${month} IN ('04','06','09','11') THEN '30' ELSE '31' END
			AND substr(${column},12,2) <= '23' AND substr(${column},15,2) <= '59' AND substr(${column},18,2) <= '59'`;
}

/** Whether `text` is a time `canonicalTimeSql` accepts. */
export function isCanonicalTime(text: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{3}Z$/.exec(text);
	if (!match) return false;
	const month = Number(match[2]);
	const last = month === 2 ? 28 : [4, 6, 9, 11].includes(month) ? 30 : 31;
	const day = Number(match[3]);
	return (
		month >= 1 &&
		month <= 12 &&
		day >= 1 &&
		day <= last &&
		Number(match[4]) <= 23 &&
		Number(match[5]) <= 59 &&
		Number(match[6]) <= 59
	);
}

interface PageTables {
	readonly sessions: string;
}

/** The statements that create the page indexes of `tables.sessions`, named by `names`. */
export function sessionPageIndexSql(
	dialect: StorageDialect,
	tables: PageTables,
	names: Readonly<Record<keyof typeof SESSION_PAGE_INDEXES, string>>,
): string {
	const c = dialect.byteOrderCollation;
	const other = `internal = 0 AND NOT (${canonicalTimeSql(dialect, "modified_at")} AND ${canonicalTimeSql(dialect, "created_at")})`;
	if (dialect.name === "postgres")
		return `CREATE INDEX IF NOT EXISTS ${names.recent} ON ${tables.sessions} (cwd, modified_at${c} DESC, created_at${c} DESC, id${c}) INCLUDE (last_seq) WHERE internal = 0;
			CREATE INDEX IF NOT EXISTS ${names.recentAll} ON ${tables.sessions} (modified_at${c} DESC, created_at${c} DESC, id${c}) INCLUDE (cwd, last_seq) WHERE internal = 0;
			CREATE INDEX IF NOT EXISTS ${names.otherTimes} ON ${tables.sessions} (cwd) WHERE ${other}`;
	return `CREATE INDEX IF NOT EXISTS ${names.recent} ON ${tables.sessions} (cwd, modified_at DESC, created_at DESC, id, last_seq) WHERE internal = 0;
		CREATE INDEX IF NOT EXISTS ${names.recentAll} ON ${tables.sessions} (modified_at DESC, created_at DESC, id, cwd, last_seq) WHERE internal = 0;
		CREATE INDEX IF NOT EXISTS ${names.otherTimes} ON ${tables.sessions} (cwd) WHERE ${other}`;
}

/** Which sessions a page statement reads: those of the project spellings `cwds` (every project when absent). */
export interface PageScope {
	readonly cwds?: readonly string[];
	readonly exclude?: string;
}

function scopeWhere(dialect: StorageDialect, scope: PageScope, alias = "s"): SqliteStatement {
	const params: SqliteValue[] = [];
	let sql = `${alias}.internal = 0`;
	if (scope.cwds?.length === 1) {
		// One spelling, the usual case: the index then gives the project's sessions in order.
		sql += ` AND ${alias}.cwd = ?`;
		params.push(scope.cwds[0]!);
	} else if (scope.cwds !== undefined) {
		sql += ` AND ${inJsonList(dialect, `${alias}.cwd`)}`;
		params.push(JSON.stringify(scope.cwds));
	}
	if (scope.exclude !== undefined) {
		sql += ` AND ${alias}.id <> ?`;
		params.push(scope.exclude);
	}
	return { sql, params };
}

function orderSql(dialect: StorageDialect, alias = ""): string {
	const c = dialect.byteOrderCollation;
	return `${alias}modified_at${c} DESC, ${alias}created_at${c} DESC, ${alias}id${c}`;
}

/** Sessions ordered after `after`, or at or before it with `atOrBefore`. */
function positionSql(
	dialect: StorageDialect,
	after: SessionPagePosition,
	atOrBefore: boolean,
	alias = "s",
): SqliteStatement {
	const c = dialect.byteOrderCollation;
	const [outer, inner, same] = atOrBefore ? [">=", ">", "<="] : ["<=", "<", ">"];
	return {
		sql: `${alias}.modified_at${c} ${outer} ? AND (${alias}.modified_at${c} ${inner} ? OR ${alias}.created_at${c} ${inner} ? OR (${alias}.created_at${c} = ? AND ${alias}.id${c} ${same} ?))`,
		params: [after.modifiedAt, after.modifiedAt, after.createdAt, after.createdAt, after.id],
	};
}

/**
 * Sessions `alias` ordered at or before the one row of the common table expression `cte` (columns `m`, `c` and `i`),
 * or every session when it has none: an index range first, then the exact test.
 */
function upToSql(dialect: StorageDialect, alias: string, cte: string): string {
	const c = dialect.byteOrderCollation;
	return `${alias}.modified_at${c} >= coalesce((SELECT m FROM ${cte}), '') AND NOT EXISTS (SELECT 1 FROM ${cte} AS b WHERE ${alias}.modified_at${c} < b.m OR (${alias}.modified_at${c} = b.m AND (${alias}.created_at${c} < b.c OR (${alias}.created_at${c} = b.c AND ${alias}.id${c} > b.i))))`;
}

/** The `row_number()`, walk-end summary, and `lag()` columns computed over an ordered `walked` CTE. */
function walkWindowColumns(dialect: StorageDialect): string {
	const order = orderSql(dialect);
	const frame = `ORDER BY ${order} ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING`;
	return `id, modified_at, created_at, row_number() OVER (ORDER BY ${order}) AS n, count(*) OVER () AS walked, last_value(id) OVER (${frame}) AS last_id, last_value(modified_at) OVER (${frame}) AS last_modified, last_value(created_at) OVER (${frame}) AS last_created, lag(id) OVER (ORDER BY ${order}) AS before_id, lag(modified_at) OVER (ORDER BY ${order}) AS before_modified, lag(created_at) OVER (ORDER BY ${order}) AS before_created`;
}

export interface PageStatementOptions {
	readonly scope: PageScope;
	readonly after?: SessionPagePosition;
	/** Without `after`: the place to start at. A page with a filter starts after a position or at the first place. */
	readonly offset?: number;
	readonly limit: number;
	/** The columns of each kept session's row to return too, read from the alias `s`. */
	readonly columns?: string;
	/**
	 * The index of the sessions whose times are not in canonical form, where it exists. SQLite's planner, without
	 * statistics, would rather read every session from the larger index that covers the query.
	 */
	readonly otherTimesIndex?: string;
}

/** A row of a page statement: the page's counts and last session, and one kept session (or none). */
export type SessionPageRow = SqliteRow & {
	readonly total: number | bigint | string;
	readonly start: number | bigint | string;
	readonly walked: number | bigint | string;
	readonly other: number | bigint | string;
	readonly last_id: string | null;
	readonly last_modified: string | null;
	readonly last_created: string | null;
	readonly n: number | bigint | string | null;
	readonly kept_id: string | null;
	readonly kept_modified: string | null;
	readonly kept_created: string | null;
	readonly covered: number | bigint | boolean | null;
	/** The session the walk passed just before the kept one. */
	readonly before_id: string | null;
	readonly before_modified: string | null;
	readonly before_created: string | null;
};

/**
 * One statement that counts the sessions in scope, finds the page's start and returns the next `limit` sessions in
 * order, one row each (one row with none).
 */
export function sessionPageStatement(
	dialect: StorageDialect,
	tables: PageTables,
	options: PageStatementOptions,
): SqliteStatement {
	const scope = scopeWhere(dialect, options.scope);
	const after = options.after === undefined ? undefined : positionSql(dialect, options.after, false);
	const walked = `walked AS MATERIALIZED (SELECT s.id, s.modified_at, s.created_at FROM ${tables.sessions} AS s WHERE ${scope.sql}${after ? ` AND ${after.sql}` : ""} ORDER BY ${orderSql(dialect, "s.")} LIMIT ?${after === undefined ? " OFFSET ?" : ""})`;
	const params: SqliteValue[] = [...scope.params, ...(after?.params ?? []), options.limit];
	if (after === undefined) params.push(options.offset ?? 0);
	const ctes = [
		walked,
		`walk AS MATERIALIZED (SELECT ${walkWindowColumns(dialect)} FROM walked)`,
		"kept AS MATERIALIZED (SELECT w.n, w.id, w.modified_at, w.created_at, NULL AS covered, w.walked, w.last_id, w.last_modified, w.last_created, w.before_id, w.before_modified, w.before_created FROM walk AS w)",
	];
	const tail = pageTail(dialect, tables, options, "kept.n NULLS LAST");
	return { sql: `WITH ${ctes.join(",\n")}\n${tail.sql}`, params: [...params, ...tail.params] };
}

/** The select that ends a page statement: the counts, the walk's last session, and one row per kept session. */
function pageTail(
	dialect: StorageDialect,
	tables: PageTables,
	options: PageStatementOptions,
	keptOrder: string,
): SqliteStatement {
	const scope = scopeWhere(dialect, options.scope);
	const params: SqliteValue[] = [];
	const total = `(SELECT count(*) FROM ${tables.sessions} AS s WHERE ${scope.sql})`;
	params.push(...scope.params);
	let start = "?";
	if (options.after === undefined) params.push(options.offset ?? 0);
	else {
		const before = positionSql(dialect, options.after, true);
		start = `(SELECT count(*) FROM ${tables.sessions} AS s WHERE ${scope.sql} AND ${before.sql})`;
		params.push(...scope.params, ...before.params);
	}
	// Read from the index of such sessions alone: the session left out does not matter here.
	const anyProject = scopeWhere(dialect, {
		...(options.scope.cwds === undefined ? {} : { cwds: options.scope.cwds }),
	});
	const otherFrom =
		options.otherTimesIndex !== undefined && dialect.name === "sqlite"
			? `${tables.sessions} AS s INDEXED BY ${options.otherTimesIndex}`
			: `${tables.sessions} AS s`;
	const other = `(SELECT count(*) FROM (SELECT 1 FROM ${otherFrom} WHERE ${anyProject.sql} AND NOT (${canonicalTimeSql(dialect, "s.modified_at")} AND ${canonicalTimeSql(dialect, "s.created_at")}) LIMIT 1) AS other_times)`;
	params.push(...anyProject.params);
	const columns = options.columns === undefined ? "" : `, ${options.columns}`;
	return {
		sql: `SELECT ${total} AS total, ${start} AS start, coalesce(kept.walked, 0) AS walked, ${other} AS other,
				kept.last_id AS last_id, kept.last_modified AS last_modified, kept.last_created AS last_created,
				kept.n AS n, kept.id AS kept_id, kept.modified_at AS kept_modified, kept.created_at AS kept_created,
				kept.covered AS covered, kept.before_id AS before_id, kept.before_modified AS before_modified,
				kept.before_created AS before_created${columns}
			FROM (SELECT 1 AS one) AS head
			LEFT JOIN kept ON 1 = 1
			${options.columns === undefined ? "" : `LEFT JOIN ${tables.sessions} AS s ON s.id = kept.id`}
			ORDER BY ${keptOrder}`,
		params,
	};
}

/**
 * One statement that counts the sessions in scope, finds the page's start, and passes over the sessions after
 * `after` in order, keeping those `filter` keeps, until it has found `limit + 1` of them or passed over the walk's
 * bound: the index scan stops there, so a common pattern tests few sessions. The rows have the shape of
 * `sessionPageStatement`'s, the session after the page's last one included when there is one.
 */
export function sessionMatchPageStatement(
	dialect: StorageDialect,
	tables: PageTables,
	options: PageStatementOptions & { readonly filter: SessionFilterSql },
): SqliteStatement {
	const { filter } = options;
	if (options.after === undefined && (options.offset ?? 0) !== 0)
		throw new RangeError("A page of sessions that may match starts after a position or at the first place");
	const order = orderSql(dialect, "w.");
	const scope = scopeWhere(dialect, options.scope, "w");
	const after = options.after === undefined ? undefined : positionSql(dialect, options.after, false, "w");
	const from = `${scope.sql}${after === undefined ? "" : ` AND ${after.sql}`}`;
	const fromParams = [...scope.params, ...(after?.params ?? [])];
	const params: SqliteValue[] = [];
	const ctes: string[] = [];
	for (const cte of filter.ctes) {
		ctes.push(cte.sql);
		params.push(...cte.params);
	}
	// Preserve exact 3-column index-range pruning (`upToSql`) and early stop on both `found` (at `limit + 1`) and
	// `walk` (at `page_stop`, including timestamp ties) while keeping SQLite CTE expansion within budget up to
	// `MAX_TERMS_PER_SET`: `walk_limit` is computed once, `walk` drops the redundant `walk_bound` predicate (already
	// bounded by `LIMIT (SELECT n FROM walk_limit)`) and carries `walked`, `last_*`, and `before_*` via window
	// functions so `pageTail` references only `kept` once instead of referencing `walk` four times.
	ctes.push(
		`walk_limit(n) AS MATERIALIZED (SELECT CASE WHEN ${filter.listed.sql} THEN CAST(? AS ${dialect.types.int}) ELSE CAST(? AS ${dialect.types.int}) END)`,
	);
	params.push(
		...filter.listed.params,
		Math.max(options.limit + 1, SESSION_PAGE_WALK),
		Math.max(options.limit + 1, SESSION_PAGE_PROBED_WALK),
	);
	ctes.push(
		`walk_bound AS MATERIALIZED (SELECT w.modified_at AS m, w.created_at AS c, w.id AS i FROM ${tables.sessions} AS w WHERE ${from} ORDER BY ${order} LIMIT 1 OFFSET (SELECT n FROM walk_limit) - 1)`,
	);
	params.push(...fromParams);
	ctes.push(
		`found AS MATERIALIZED (SELECT w.id, w.modified_at, w.created_at, (w.last_seq <= 1 OR ${filter.covered.sql}) AS covered FROM ${tables.sessions} AS w LEFT JOIN ${filter.state} AS st ON st.session_id = w.id WHERE ${from} AND ${upToSql(dialect, "w", "walk_bound")} AND ${filter.keep.sql} ORDER BY ${order} LIMIT ?)`,
	);
	params.push(...filter.covered.params, ...fromParams, ...filter.keep.params, options.limit + 1);
	ctes.push(
		`page_stop AS MATERIALIZED (SELECT w.modified_at AS m, w.created_at AS c, w.id AS i FROM found AS w ORDER BY ${order} LIMIT 1 OFFSET ?)`,
	);
	params.push(options.limit);
	ctes.push(
		`walk AS MATERIALIZED (SELECT ${walkWindowColumns(dialect)} FROM (SELECT w.id, w.modified_at, w.created_at FROM ${tables.sessions} AS w WHERE ${from} AND ${upToSql(dialect, "w", "page_stop")} ORDER BY ${order} LIMIT (SELECT n FROM walk_limit)) AS walked)`,
	);
	params.push(...fromParams);
	ctes.push(
		"kept AS MATERIALIZED (SELECT CASE WHEN f.id IS NULL THEN NULL ELSE w.n END AS n, f.id, f.modified_at, f.created_at, f.covered, w.walked, w.last_id, w.last_modified, w.last_created, w.before_id, w.before_modified, w.before_created FROM walk AS w LEFT JOIN found AS f ON f.id = w.id WHERE f.id IS NOT NULL OR w.n = w.walked)",
	);
	const tail = pageTail(dialect, tables, options, "kept.n NULLS LAST");
	return { sql: `WITH ${ctes.join(",\n")}\n${tail.sql}`, params: [...params, ...tail.params] };
}

/** A row of a match statement: one session the store holds. */
export type SessionMatchRow = SqliteRow & {
	readonly id: string;
	readonly covered: number | bigint | boolean | null;
	readonly kept: number | bigint | boolean | null;
};

/** One statement that tells, of each of the sessions `ids` the store holds, whether `filter` keeps it. */
export function sessionMatchStatement(
	dialect: StorageDialect,
	tables: PageTables,
	ids: readonly string[],
	filter: SessionFilterSql,
): SqliteStatement {
	const ctes = filter.ctes.map((cte) => cte.sql);
	ctes.push(
		`asked AS MATERIALIZED (SELECT s.id, s.last_seq FROM ${tables.sessions} AS s WHERE ${inJsonList(dialect, "s.id")})`,
	);
	return {
		sql: `WITH ${ctes.join(",\n")}
			SELECT w.id, (w.last_seq <= 1 OR ${filter.covered.sql}) AS covered, (${filter.keep.sql}) AS kept FROM asked AS w LEFT JOIN ${filter.state} AS st ON st.session_id = w.id`,
		params: [
			...filter.ctes.flatMap((cte) => cte.params),
			JSON.stringify(ids),
			...filter.covered.params,
			...filter.keep.params,
		],
	};
}

/** The project spellings of the store's non-internal sessions, one index lookup each where the page index exists. */
export function sessionPageCwdsStatement(tables: PageTables, indexed: boolean): SqliteStatement {
	if (!indexed) return { sql: `SELECT DISTINCT cwd FROM ${tables.sessions} WHERE internal = 0`, params: [] };
	return {
		sql: `WITH RECURSIVE spelled(cwd) AS (
				SELECT (SELECT min(cwd) FROM ${tables.sessions} WHERE internal = 0)
				UNION ALL
				SELECT (SELECT min(s.cwd) FROM ${tables.sessions} AS s WHERE s.internal = 0 AND s.cwd > spelled.cwd)
				FROM spelled WHERE spelled.cwd IS NOT NULL
			) SELECT cwd FROM spelled WHERE cwd IS NOT NULL`,
		params: [],
	};
}
