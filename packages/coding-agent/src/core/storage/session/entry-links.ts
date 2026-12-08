import { sleepFor } from "@bastani/atomic-timers";
import { storageSchemaCurrent } from "../added-exports.js";
import type { SqliteDatabase, SqliteExecutor, SqliteRow, SqliteStatement } from "../database.js";
import { dialectOf, type StorageDialect } from "../dialect.js";
import { StorageConfigError } from "../errors.js";
import { ensureStorageSchema } from "../migrations.js";
import { renderStorageIdentifiers, storageMigrationTable, validateStoragePrefix } from "../prefix.js";
import { schemaCatalogOf } from "../schema-catalog.js";
import { queueSqliteSchemaSetup } from "../sqlite-open-batch.js";
import { postgresRoleMayAlter } from "./session-open-fence.js";

export interface SessionLinkTables {
	readonly sessionLinks: string;
	readonly sources: string;
}

export function sessionLinkTables(prefix = ""): SessionLinkTables {
	const validated = validateStoragePrefix(prefix);
	return Object.freeze({
		sessionLinks: `${validated}snapshot_session_links`,
		sources: `${validated}snapshot_index_sources`,
	});
}

export function legacyForkLinksTriggerName(entries: string): string {
	return `${entries}_fork_links_v1`;
}

function sessionLinksLeafIndex(t: SessionLinkTables, dialect: StorageDialect): string {
	return dialect.name === "postgres"
		? `CREATE INDEX IF NOT EXISTS ${t.sessionLinks}_anchored ON ${t.sessionLinks} (session_id, anchor_seq) WHERE anchor_seq IS NOT NULL`
		: `CREATE INDEX IF NOT EXISTS ${t.sessionLinks}_leaves ON ${t.sessionLinks} (session_id, anchor_seq) WHERE children = 0 AND anchor_seq IS NOT NULL`;
}

function ownParentSeq(links: string): string {
	return `(SELECT min(+p.seq) FROM ${links} AS p WHERE p.session_id = r.session_id AND p.entry_id = r.parent_id AND r.parent_type = 'text' AND +p.seq < r.seq)`;
}

function ownDuplicate(links: string): string {
	return `EXISTS (SELECT 1 FROM ${links} AS other WHERE other.session_id = r.session_id AND other.entry_id = r.entry_id AND +other.seq < r.seq)`;
}

export function parentColumns(d: StorageDialect, json: string): string {
	return `${d.jsonText(json, "parentId")} AS parent_id, ${d.jsonType(json, "parentId")} AS parent_type`;
}

export function entriesIndexComplete(sources: string): string {
	return `(SELECT backfilled_through >= watermark FROM ${sources} WHERE source = 'session-entries')`;
}

const segmentEnd = (alias: string) => `${alias}.base_seq + ${alias}.to_seq - ${alias}.from_seq + 1`;

function childViewSeq(
	links: string,
	segments: string,
	child: string,
	source: string,
	seq: string,
	bound: string,
): string {
	const inheritedBy = `ss.session_id = ${source} AND ${seq} BETWEEN ss.base_seq + 1 AND ${segmentEnd("ss")}`;
	const stored = `${seq} - ss.base_seq - 1 + ss.from_seq`;
	const entryId = `COALESCE((SELECT a.entry_id FROM ${links} AS a WHERE a.session_id = ${source} AND a.seq = ${seq}), (SELECT a.entry_id FROM ${segments} AS ss JOIN ${links} AS a ON a.session_id = ss.source_id AND a.seq = ${stored} WHERE ${inheritedBy}))`;
	return `COALESCE(
		(SELECT ${seq} - cs.from_seq + cs.base_seq + 1 FROM ${segments} AS cs WHERE cs.session_id = ${child} AND cs.source_id = ${source} AND ${seq} BETWEEN cs.from_seq AND cs.to_seq),
		(SELECT ${stored} - cs.from_seq + cs.base_seq + 1 FROM ${segments} AS ss JOIN ${segments} AS cs ON cs.session_id = ${child} AND cs.source_id = ss.source_id AND ${stored} BETWEEN cs.from_seq AND cs.to_seq WHERE ${inheritedBy}),
		(SELECT min(+own.seq) FROM ${links} AS own WHERE own.session_id = ${child} AND own.entry_id = ${entryId} AND +own.seq < ${bound}),
		(SELECT x.seq - cs.from_seq + cs.base_seq + 1 FROM ${segments} AS cs JOIN ${links} AS x ON x.session_id = cs.source_id AND x.entry_id = ${entryId} AND +x.seq BETWEEN cs.from_seq AND cs.to_seq WHERE cs.session_id = ${child} AND cs.base_seq < ${bound} ORDER BY cs.base_seq, x.seq LIMIT 1)
	)`;
}

function forkLinkValues(
	links: string,
	segments: string,
	isAnchor: string,
	options: {
		readonly isAnchorOut?: string;
		readonly hasSegments?: boolean;
		readonly segmentBefore?: string;
		readonly parentPerRow?: boolean;
	} = {},
): {
	readonly parent: string;
	readonly columns: string;
	readonly anchor: string;
	readonly broken: string;
} {
	const isAnchorOut = options.isAnchorOut ?? isAnchor;
	const hasSegments = options.hasSegments ?? true;
	const segmentBefore = options.segmentBefore;
	// PostgreSQL can plan the join as a scan of the session's links, each with a scan for an earlier link, for every row:
	// when its statistics predate a fork, it takes the fork for a few rows, and checking a large detached fork ran past
	// the statement timeout (#6705). With `parentPerRow`, a LATERAL subquery binds the row's session and parent id before
	// it reads, so it can only look them up; `+p.seq` keeps it to the entry index rather than the session in seq order.
	const parent = options.parentPerRow
		? `LEFT JOIN LATERAL (SELECT p.seq, p.anchor_seq, p.broken FROM ${links} AS p WHERE p.session_id = r.session_id AND p.entry_id = r.parent_id AND r.parent_type = 'text' ORDER BY +p.seq LIMIT 1) AS par ON par.seq < r.seq`
		: `LEFT JOIN ${links} AS par ON par.session_id = r.session_id AND par.entry_id = r.parent_id AND r.parent_type = 'text' AND +par.seq < r.seq AND NOT EXISTS (SELECT 1 FROM ${links} AS earlier WHERE earlier.session_id = par.session_id AND earlier.entry_id = par.entry_id AND +earlier.seq < par.seq)`;
	if (!hasSegments) {
		return {
			parent,
			columns: `par.anchor_seq AS par_anchor, par.broken AS par_broken, CASE WHEN ${ownDuplicate(links)} THEN 1 ELSE 0 END AS dup`,
			anchor: `CASE WHEN ${isAnchorOut} THEN t.seq ELSE t.par_anchor END`,
			broken: `CASE WHEN t.dup = 1 THEN 1 WHEN t.parent_type IS NULL OR t.parent_type = 'null' THEN 0 ELSE COALESCE(t.par_broken, 1) END`,
		};
	}
	const inhAnchor = `CASE WHEN ${isAnchor} THEN 0 WHEN up.anchor_seq IS NOT NULL THEN COALESCE(${childViewSeq(links, segments, "r.session_id", "up.session_id", "up.anchor_seq", "r.seq")} + 1, 0) ELSE 0 END`;
	const inhSub = `(SELECT ${inhAnchor} * 2 + up.broken FROM ${segments} AS seg JOIN ${links} AS up ON up.session_id = seg.source_id AND up.entry_id = r.parent_id AND +up.seq BETWEEN seg.from_seq AND seg.to_seq WHERE seg.session_id = r.session_id AND seg.base_seq < r.seq ORDER BY seg.base_seq, up.seq LIMIT 1)`;
	const inherited =
		segmentBefore === undefined
			? `CASE WHEN par.seq IS NULL AND r.parent_type = 'text' THEN ${inhSub} END`
			: `CASE WHEN par.seq IS NULL AND r.parent_type = 'text' THEN CASE WHEN ${segmentBefore} THEN ${inhSub} END END`;
	const segDupExists = `EXISTS (SELECT 1 FROM ${segments} AS seg JOIN ${links} AS other ON other.session_id = seg.source_id AND other.entry_id = r.entry_id AND +other.seq BETWEEN seg.from_seq AND seg.to_seq WHERE seg.session_id = r.session_id AND seg.base_seq < r.seq)`;
	const segDup =
		segmentBefore === undefined
			? `CASE WHEN ${segDupExists} THEN 1 ELSE 0 END`
			: `CASE WHEN ${segmentBefore} THEN CASE WHEN ${segDupExists} THEN 1 ELSE 0 END ELSE 0 END`;
	return {
		parent,
		columns: `par.seq AS par_seq, par.anchor_seq AS par_anchor, par.broken AS par_broken, ${inherited} AS inh, CASE WHEN ${ownDuplicate(links)} THEN 1 ELSE ${segDup} END AS dup`,
		anchor: `CASE WHEN ${isAnchorOut} THEN t.seq WHEN t.par_seq IS NOT NULL THEN t.par_anchor ELSE NULLIF(t.inh / 2, 0) - 1 END`,
		broken: `CASE WHEN t.dup = 1 THEN 1 WHEN t.parent_type IS NULL OR t.parent_type = 'null' THEN 0 WHEN t.par_seq IS NOT NULL THEN t.par_broken ELSE COALESCE(t.inh % 2, 1) END`,
	};
}

export function forkSessionLink(links: string, segments: string, rows: string, isAnchor: string): string {
	const { parent, columns, anchor, broken } = forkLinkValues(links, segments, isAnchor, {
		isAnchorOut: "t.is_anchor = 1",
	});
	return `INSERT INTO ${links} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken)
		SELECT t.session_id, t.seq, t.entry_id, CASE WHEN t.parent_type = 'text' THEN t.parent_id END, ${anchor}, 0, ${broken}
		FROM (SELECT r.session_id, r.seq, r.entry_id, r.parent_id, r.parent_type,
			CASE WHEN ${isAnchor} THEN 1 ELSE 0 END AS is_anchor,
			${columns}
			FROM ${rows} AS r ${parent}
			WHERE EXISTS (SELECT 1 FROM ${segments} AS any_segment WHERE any_segment.session_id = r.session_id)) AS t
		WHERE true
		ON CONFLICT (session_id, seq) DO UPDATE SET anchor_seq = excluded.anchor_seq, broken = excluded.broken`;
}

function materializedForkLinks(
	links: string,
	segments: string,
	complete: string,
	int: string,
	dialectName?: StorageDialect["name"],
): string {
	const mCte = `WITH m AS (
		SELECT CAST(? AS text) AS child, CAST(? AS ${int}) AS shift,
			CAST(? AS text) AS source, CAST(? AS ${int}) AS from_seq, CAST(? AS ${int}) AS to_seq,
			CAST(? AS text) AS kids_child
	)`;
	if (dialectName === "postgres") {
		const anchor = `CASE WHEN counted.anchor_seq IS NOT NULL THEN ${childViewSeq(links, segments, "counted.child", "counted.session_id", "counted.anchor_seq", "counted.seq + counted.shift")} END`;
		return `${mCte},
	counted AS (
		SELECT child, shift, session_id, seq, entry_id, parent_id, anchor_seq, broken, is_kid,
			sum(is_kid) OVER (PARTITION BY entry_id) AS n
		FROM (
			SELECT m.child, m.shift, up.session_id, up.seq, up.entry_id, up.parent_id, up.anchor_seq, up.broken, 0 AS is_kid
			FROM m CROSS JOIN ${links} AS up
			WHERE up.session_id = m.source AND up.seq BETWEEN m.from_seq AND m.to_seq
			UNION ALL
			SELECT NULL, NULL, NULL, NULL, l.parent_id, NULL, NULL, NULL, 1 AS is_kid
			FROM m CROSS JOIN ${links} AS l
			WHERE l.session_id = m.kids_child AND l.seq > m.from_seq + m.shift AND l.parent_id IS NOT NULL
		) AS u
	)
	INSERT INTO ${links} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken)
	SELECT counted.child, counted.seq + counted.shift, counted.entry_id, counted.parent_id, ${anchor}, counted.n, counted.broken
	FROM counted
	WHERE counted.is_kid = 0 AND ${complete}
	ON CONFLICT (session_id, seq) DO UPDATE SET anchor_seq = excluded.anchor_seq, children = excluded.children, broken = excluded.broken`;
	}
	const anchor = `CASE WHEN up.anchor_seq IS NOT NULL THEN ${childViewSeq(links, segments, "m.child", "up.session_id", "up.anchor_seq", "up.seq + m.shift")} END`;
	return `${mCte}
	INSERT INTO ${links} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken)
	SELECT m.child, up.seq + m.shift, up.entry_id, up.parent_id, ${anchor}, COALESCE(kids.n, 0), up.broken
	FROM m
	CROSS JOIN ${links} AS up
	LEFT JOIN (
		SELECT l.parent_id, count(*) AS n
		FROM m AS km
		CROSS JOIN ${links} AS l
		WHERE l.session_id = km.kids_child AND l.seq > km.from_seq + km.shift
			AND l.parent_id IN (
				SELECT p.entry_id FROM m AS pm CROSS JOIN ${links} AS p
				WHERE p.session_id = pm.source AND p.seq BETWEEN pm.from_seq AND pm.to_seq
			)
		GROUP BY l.parent_id
	) AS kids ON kids.parent_id = up.entry_id
	WHERE up.session_id = m.source AND up.seq BETWEEN m.from_seq AND m.to_seq AND ${complete}
	ON CONFLICT (session_id, seq) DO UPDATE SET anchor_seq = excluded.anchor_seq, children = excluded.children, broken = excluded.broken`;
}

/**
 * The statement that checks a fork's links from a seq on against what a save in seq order writes: the first wrong row,
 * and whether a row before them names one of them as its parent. On PostgreSQL (`dialectName`), each row's parent is
 * looked up by its id, however few rows the statistics expect (`forkLinkValues`' `parentPerRow`).
 */
export function forkLinksCheck(
	tables: { readonly links: string; readonly segments: string },
	complete: string,
	options: {
		readonly hasSegments?: boolean;
		readonly materialize?: boolean;
		readonly dialectName?: StorageDialect["name"];
	} = {},
): string {
	const { links, segments } = tables;
	const hasSegments = options.hasSegments ?? true;
	const materialize = options.materialize ?? true;
	const parentPerRow = options.dialectName === "postgres";
	const rows = `(SELECT l.session_id, l.seq, l.entry_id, l.parent_id, CASE WHEN l.parent_id IS NOT NULL THEN 'text' ELSE 'null' END AS parent_type, l.anchor_seq AS own_anchor, l.broken AS own_broken FROM ${links} AS l WHERE l.session_id = ? AND l.seq >= ?)`;
	if (!hasSegments && !materialize) {
		const { parent } = forkLinkValues(links, segments, "r.own_anchor = r.seq", { hasSegments: false, parentPerRow });
		const anchor = "CASE WHEN r.own_anchor = r.seq THEN r.seq ELSE par.anchor_seq END";
		const broken = `CASE WHEN ${ownDuplicate(links)} THEN 1 WHEN r.parent_type IS NULL OR r.parent_type = 'null' THEN 0 ELSE COALESCE(par.broken, 1) END`;
		return `SELECT v.seq,
			CASE WHEN v.children = 1 OR EXISTS (SELECT 1 FROM ${links} AS c WHERE c.session_id = ? AND c.seq < ? AND c.parent_id IN (SELECT q.entry_id FROM ${links} AS q WHERE q.session_id = ? AND q.seq >= ?)) THEN 1 ELSE 0 END AS children
		FROM (SELECT
			min(CASE WHEN COALESCE(r.own_anchor, -1) <> COALESCE(${anchor}, -1) OR r.own_broken <> ${broken} THEN r.seq END) AS seq,
			max(CASE WHEN r.parent_id IS NOT NULL AND (r.parent_id = r.entry_id OR EXISTS (SELECT 1 FROM ${links} AS q WHERE q.session_id = r.session_id AND q.entry_id = r.parent_id AND +q.seq > r.seq)) THEN 1 ELSE 0 END) AS children
			FROM ${rows} AS r ${parent}) AS v
		WHERE ${complete}`;
	}
	const { parent, columns, anchor, broken } = forkLinkValues(links, segments, "r.own_anchor = r.seq", {
		isAnchorOut: "t.own_anchor = t.seq",
		hasSegments,
		segmentBefore: hasSegments ? "s.first_seg < r.seq" : undefined,
		parentPerRow,
	});
	const fromChecked = hasSegments
		? `(SELECT min(seg.base_seq) AS first_seg FROM ${segments} AS seg WHERE seg.session_id = ?) AS s CROSS JOIN ${rows} AS r`
		: `${rows} AS r`;
	// PostgreSQL may join the probe for a row before the checked ones that names one of them as its parent as a loop over
	// `t` for every earlier row; with `parentPerRow` each earlier row looks its parent's id up in the entry index among
	// the checked seqs instead.
	const earlierChild = parentPerRow
		? `EXISTS (SELECT 1 FROM ${links} AS c CROSS JOIN LATERAL (SELECT 1 FROM ${links} AS k WHERE k.session_id = c.session_id AND k.entry_id = c.parent_id AND +k.seq >= (SELECT min(t.seq) FROM t) LIMIT 1) AS kid WHERE c.session_id = ? AND c.seq < ?)`
		: `EXISTS (SELECT 1 FROM ${links} AS c WHERE c.session_id = ? AND c.seq < ? AND c.parent_id IN (SELECT entry_id FROM t))`;
	return `WITH t AS MATERIALIZED (
		SELECT r.session_id, r.seq, r.entry_id, r.parent_id, r.parent_type, r.own_anchor, r.own_broken,
			${columns}
		FROM ${fromChecked} ${parent}
	)
	SELECT v.seq,
		CASE WHEN v.children = 1 OR ${earlierChild} THEN 1 ELSE 0 END AS children
	FROM (SELECT
		min(CASE WHEN COALESCE(t.own_anchor, -1) <> COALESCE(${anchor}, -1) OR t.own_broken <> ${broken} THEN t.seq END) AS seq,
		max(CASE WHEN t.parent_id IS NOT NULL AND (t.parent_id = t.entry_id OR EXISTS (SELECT 1 FROM ${links} AS q WHERE q.session_id = t.session_id AND q.entry_id = t.parent_id AND +q.seq > t.seq)) THEN 1 ELSE 0 END) AS children
		FROM t) AS v
	WHERE ${complete}`;
}

export interface ForkLinkTables {
	readonly entries: string;
	readonly sessionLinks: string;
	readonly sources: string;
	readonly forkSegments: string;
}

/** A row a fork stores whose parent is the row stored right before it. */
export interface ForkLinkRow {
	readonly seq: number;
	readonly entryId: string;
	readonly parentId: string;
}

/** The rows one statement of {@link ForkLinkWrites.chain} links at most. */
export const FORK_LINK_CHAIN_ROWS = 256;

export interface ForkLinkWrites {
	entry(sessionId: string, seq: number): SqliteStatement;
	/**
	 * The links of `rows`, at most {@link FORK_LINK_CHAIN_ROWS}, as `entry` writes them one by one: the first row's
	 * parent is the row at seq `head`, whose link `entry` wrote, and each next row's parent is the one before it. No ID
	 * of them may name an earlier row of the session, so each row takes its parent's anchor and break, which are the
	 * head's, with nothing to look up.
	 */
	chain(sessionId: string, head: number, rows: readonly ForkLinkRow[]): SqliteStatement;
}

export function forkLinkWrites(tables: ForkLinkTables, d: StorageDialect): ForkLinkWrites {
	const complete = entriesIndexComplete(tables.sources);
	const rows = `(SELECT session_id, seq, entry_id, entry_json, ${parentColumns(d, "entry_json")} FROM ${tables.entries} WHERE session_id = ? AND seq = ? AND ${complete})`;
	const sql = forkSessionLink(tables.sessionLinks, tables.forkSegments, rows, d.literals.false);
	const row = `(CAST(? AS ${d.types.int}), CAST(? AS text), CAST(? AS text))`;
	return {
		entry: (sessionId, seq) => ({ sql, params: [sessionId, seq] }),
		chain: (sessionId, head, chained) => {
			if (chained.length === 0 || chained.length > FORK_LINK_CHAIN_ROWS)
				throw new RangeError(`A fork link chain holds 1 to ${FORK_LINK_CHAIN_ROWS} rows, not ${chained.length}`);
			return {
				sql: `INSERT INTO ${tables.sessionLinks} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken)
					SELECT h.session_id, v.column1, v.column2, v.column3, h.anchor_seq, 0, h.broken
					FROM (SELECT session_id, anchor_seq, broken FROM ${tables.sessionLinks} WHERE session_id = ? AND seq = ?) AS h
					CROSS JOIN (VALUES ${chained.map(() => row).join(", ")}) AS v
					WHERE ${complete}
					ON CONFLICT (session_id, seq) DO UPDATE SET anchor_seq = excluded.anchor_seq, broken = excluded.broken`,
				params: [sessionId, head, ...chained.flatMap(({ seq, entryId, parentId }) => [seq, entryId, parentId])],
			};
		},
	};
}

export interface SessionEntryLinks {
	readonly materialized: string;
	settle(
		executor: SqliteExecutor,
		sessionId: string,
		fromSeq: number,
		before: readonly SqliteStatement[],
		hasSegments?: boolean,
	): Promise<void>;
}

async function runInOrder(executor: SqliteExecutor, statements: readonly SqliteStatement[]): Promise<void> {
	await Promise.all(statements.map(({ sql, params }) => executor.run(sql, ...params)));
}

function sessionLinkStatements(links: string, rows: string): readonly string[] {
	const parentOf = `${rows} AS r LEFT JOIN ${links} AS parent ON parent.session_id = r.session_id AND parent.seq = ${ownParentSeq(links)}`;
	return [
		`UPDATE ${links} SET children = children + 1 FROM ${rows} AS r WHERE ${links}.session_id = r.session_id AND ${links}.entry_id = r.parent_id AND r.parent_type = 'text' AND +${links}.seq < r.seq AND NOT EXISTS (SELECT 1 FROM ${links} AS own WHERE own.session_id = r.session_id AND own.seq = r.seq)`,
		`INSERT INTO ${links} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken)
			SELECT r.session_id, r.seq, r.entry_id, CASE WHEN r.parent_type = 'text' THEN r.parent_id END, parent.anchor_seq, 0, CASE WHEN ${ownDuplicate(links)} THEN 1 WHEN r.parent_type IS NULL OR r.parent_type = 'null' THEN 0 WHEN parent.entry_id IS NOT NULL THEN parent.broken ELSE 1 END FROM ${parentOf} WHERE true
			ON CONFLICT (session_id, seq) DO UPDATE SET anchor_seq = excluded.anchor_seq, broken = excluded.broken`,
	];
}

export function sessionEntryLinks(prefix: string, dialect: StorageDialect, forkSegments: string): SessionEntryLinks {
	const t = sessionLinkTables(prefix);
	const entries = renderStorageIdentifiers("sessions", { entries: "entries" }, prefix).entries;
	const complete = entriesIndexComplete(t.sources);
	const storedEntry = `(SELECT session_id, seq, entry_id, entry_json, ${parentColumns(dialect, "entry_json")} FROM ${entries} WHERE ${dialect.rowOrder()} = ?)`;
	const linkStmts = sessionLinkStatements(t.sessionLinks, storedEntry);
	const forkStmt = forkSessionLink(t.sessionLinks, forkSegments, storedEntry, dialect.literals.false);
	const allRowwise = [...linkStmts, forkStmt];
	const relinkOne = linkStmts[1]!;

	const relinkSessionEntries = async (executor: SqliteExecutor, sessionId: string, fromSeq: number): Promise<void> => {
		const rows = await executor.all<SqliteRow & { id: number; linked: number }>(
			`SELECT ${dialect.rowOrder("e")} AS id,
				CASE WHEN EXISTS (SELECT 1 FROM ${t.sessionLinks} AS l WHERE l.session_id = e.session_id AND l.seq = e.seq) THEN 1 ELSE 0 END AS linked
			FROM ${entries} AS e WHERE e.session_id = ? AND e.seq >= ? ORDER BY e.seq`,
			sessionId,
			fromSeq,
		);
		const forked =
			(await executor.get(`SELECT 1 AS found FROM ${forkSegments} WHERE session_id = ? LIMIT 1`, sessionId)) !==
			undefined;
		const again = forked ? [relinkOne, forkStmt] : [relinkOne];
		await runInOrder(
			executor,
			rows.flatMap(({ id, linked }) =>
				(Number(linked) === 1 ? again : allRowwise).map((sql) => ({ sql, params: [id] })),
			),
		);
		const linked = await executor.all<
			SqliteRow & { seq: number; entry_id: string; parent_id: string | null; children: number }
		>(
			`SELECT seq, entry_id, parent_id, children FROM ${t.sessionLinks} WHERE session_id = ? AND seq >= ? ORDER BY seq DESC`,
			sessionId,
			fromSeq,
		);
		const later = new Map<string, number>();
		const counts: SqliteStatement[] = [];
		for (const link of linked) {
			const children = later.get(link.entry_id) ?? 0;
			if (Number(link.children) !== children) {
				counts.push({
					sql: `UPDATE ${t.sessionLinks} SET children = ? WHERE session_id = ? AND seq = ?`,
					params: [children, sessionId, Number(link.seq)],
				});
			}
			if (link.parent_id !== null) later.set(link.parent_id, (later.get(link.parent_id) ?? 0) + 1);
		}
		await runInOrder(executor, counts);
	};

	const linkThrough = async (executor: SqliteExecutor, sessionId: string, seq: number): Promise<void> => {
		const pending = await executor.all<SqliteRow & { source_id: string; to_seq: number }>(
			`SELECT seg.source_id, seg.to_seq FROM ${forkSegments} AS seg WHERE seg.session_id = ? AND seg.base_seq < ? AND NOT EXISTS (SELECT 1 FROM ${t.sessionLinks} AS l WHERE l.session_id = seg.source_id AND l.seq = seg.to_seq) ORDER BY seg.base_seq`,
			sessionId,
			seq,
		);
		for (const segment of pending) await linkThrough(executor, segment.source_id, Number(segment.to_seq));
		const first = await executor.get<SqliteRow & { seq: number | null; later: number }>(
			`SELECT f.seq, CASE WHEN EXISTS (SELECT 1 FROM ${t.sessionLinks} AS l WHERE l.session_id = ? AND l.seq > f.seq) THEN 1 ELSE 0 END AS later
			FROM (SELECT min(e.seq) AS seq FROM ${entries} AS e WHERE e.session_id = ? AND e.seq <= ? AND NOT EXISTS (SELECT 1 FROM ${t.sessionLinks} AS l WHERE l.session_id = e.session_id AND l.seq = e.seq)) AS f`,
			sessionId,
			sessionId,
			seq,
		);
		if (first?.seq === null || first?.seq === undefined) return;
		if (Number(first.later) === 1) {
			await relinkFrom(executor, sessionId, Number(first.seq));
			return;
		}
		const rows = await executor.all<SqliteRow & { id: number }>(
			`SELECT ${dialect.rowOrder()} AS id FROM ${entries} WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq`,
			sessionId,
			Number(first.seq),
			seq,
		);
		await runInOrder(
			executor,
			rows.flatMap(({ id }) => allRowwise.map((sql) => ({ sql, params: [id] }))),
		);
		await relinkReaders(executor, sessionId, Number(first.seq), seq);
	};

	const relinkReaders = async (
		executor: SqliteExecutor,
		sessionId: string,
		fromSeq: number,
		throughSeq?: number,
	): Promise<void> => {
		const readers = await executor.all<SqliteRow & { session_id: string; first: number }>(
			`SELECT seg.session_id, min(seg.base_seq + 1 + CASE WHEN seg.from_seq < ? THEN ? - seg.from_seq ELSE 0 END) AS first
			FROM ${forkSegments} AS seg WHERE seg.source_id = ? AND seg.to_seq >= ?${throughSeq === undefined ? "" : " AND seg.from_seq <= ?"} GROUP BY seg.session_id ORDER BY seg.session_id`,
			fromSeq,
			fromSeq,
			sessionId,
			fromSeq,
			...(throughSeq === undefined ? [] : [throughSeq]),
		);
		for (const reader of readers) {
			const hasLinked = await executor.get(
				`SELECT 1 AS found FROM ${t.sessionLinks} WHERE session_id = ? AND seq >= ? LIMIT 1`,
				reader.session_id,
				Number(reader.first),
			);
			if (hasLinked !== undefined) await relinkFrom(executor, reader.session_id, Number(reader.first));
		}
	};

	const relinkFrom = async (executor: SqliteExecutor, sessionId: string, fromSeq: number): Promise<void> => {
		const pending = await executor.all<SqliteRow & { source_id: string; to_seq: number }>(
			`SELECT seg.source_id, seg.to_seq FROM ${forkSegments} AS seg WHERE seg.session_id = ? AND NOT EXISTS (SELECT 1 FROM ${t.sessionLinks} AS l WHERE l.session_id = seg.source_id AND l.seq = seg.to_seq) ORDER BY seg.base_seq`,
			sessionId,
		);
		for (const segment of pending) await linkThrough(executor, segment.source_id, Number(segment.to_seq));
		await relinkSessionEntries(executor, sessionId, fromSeq);
		await relinkReaders(executor, sessionId, fromSeq);
	};

	const checkTables = { links: t.sessionLinks, segments: forkSegments };
	const materializePlain = dialect.name === "postgres";
	const checkWithSegments = forkLinksCheck(checkTables, complete, { hasSegments: true, dialectName: dialect.name });
	const checkWithoutSegments = forkLinksCheck(checkTables, complete, {
		hasSegments: false,
		materialize: materializePlain,
		dialectName: dialect.name,
	});

	return {
		materialized: materializedForkLinks(t.sessionLinks, forkSegments, complete, dialect.types.int, dialect.name),
		async settle(executor, sessionId, fromSeq, before, hasSegments = true) {
			type Verdict = SqliteRow & { seq: number | null; children: number };
			const [, verdict] = await Promise.all([
				runInOrder(executor, before),
				hasSegments
					? executor.get<Verdict>(checkWithSegments, sessionId, sessionId, fromSeq, sessionId, fromSeq)
					: materializePlain
						? executor.get<Verdict>(checkWithoutSegments, sessionId, fromSeq, sessionId, fromSeq)
						: executor.get<Verdict>(
								checkWithoutSegments,
								sessionId,
								fromSeq,
								sessionId,
								fromSeq,
								sessionId,
								fromSeq,
							),
			]);
			if (verdict === undefined) return;
			const children = Number(verdict.children) === 1;
			if (verdict.seq !== null || children) {
				await relinkFrom(executor, sessionId, children ? fromSeq : Number(verdict.seq));
			}
		},
	};
}

const SESSION_LINKS_HOT_DOMAIN = "snapshot-links-hot";
const HOT_SESSION_LINKS_OPEN_BUILD_BYTES = 16 * 1024 * 1024;
const HOT_SESSION_LINKS_BUILD_POLL_MS = 500;
const hotSessionLinksChecks = new Map<string, Promise<boolean>>();

function sessionLinksHotSchema(prefix: string) {
	return { ledger: storageMigrationTable(prefix), domain: SESSION_LINKS_HOT_DOMAIN, revision: 1 };
}

function hotSessionLinksRecord(prefix: string, dialect: StorageDialect): string {
	const { ledger, domain, revision } = sessionLinksHotSchema(prefix);
	return `INSERT INTO ${ledger} (domain, version, applied_at) VALUES ('schema:${domain}', ${revision}, ${dialect.nowMs}) ON CONFLICT DO NOTHING`;
}

interface SessionLinksState {
	readonly owned: boolean;
	readonly bytes: number;
	readonly anchored: boolean | undefined;
	readonly building: boolean;
}

async function sessionLinksState(
	database: SqliteExecutor,
	t: SessionLinkTables,
	dialect: StorageDialect,
): Promise<SessionLinksState | undefined> {
	const row = await database.get<
		SqliteRow & {
			owned: boolean | number;
			bytes: number | string;
			anchored: boolean | number | null;
			building: boolean | number;
		}
	>(
		`SELECT pg_catalog.pg_has_role(current_user, c.relowner, 'USAGE') AS owned, pg_catalog.pg_relation_size(c.oid) AS bytes,
			(SELECT x.indisvalid FROM pg_catalog.pg_index x JOIN pg_catalog.pg_class i ON i.oid = x.indexrelid
				WHERE x.indrelid = c.oid AND i.relname = ?) AS anchored,
			EXISTS (SELECT 1 FROM pg_catalog.pg_stat_progress_create_index p WHERE p.relid = c.oid) AS building
		FROM pg_catalog.pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relname = ?`,
		dialect.identifier(`${t.sessionLinks}_anchored`),
		dialect.identifier(t.sessionLinks),
	);
	if (row === undefined) return undefined;
	const yes = (value: boolean | number | null) => value === true || Number(value) === 1;
	return {
		owned: yes(row.owned),
		bytes: Number(row.bytes),
		anchored: row.anchored === null ? undefined : yes(row.anchored),
		building: yes(row.building),
	};
}

async function hotSessionLinks(
	transaction: SqliteExecutor,
	t: SessionLinkTables,
	prefix: string,
	dialect: StorageDialect,
): Promise<void> {
	await ensureStorageSchema(transaction, dialect, sessionLinksHotSchema(prefix), async () => {
		await transaction.exec(sessionLinksLeafIndex(t, dialect));
		await transaction.exec(`DROP INDEX IF EXISTS ${t.sessionLinks}_leaves`);
	});
}

async function checkHotSessionLinks(database: SqliteDatabase, t: SessionLinkTables, prefix: string): Promise<boolean> {
	const dialect = dialectOf(database);
	const found = await sessionLinksState(database, t, dialect);
	if (found === undefined) return false;
	if (!found.owned || found.bytes > HOT_SESSION_LINKS_OPEN_BUILD_BYTES || found.anchored === false || found.building)
		return true;
	await database.transaction((transaction) => hotSessionLinks(transaction, t, prefix, dialect), {
		retryTransientFailures: true,
		concurrency: { kind: "serial", domain: sessionLinksHotSchema(prefix).ledger },
	});
	return false;
}

async function ensureHotSessionLinks(database: SqliteDatabase, t: SessionLinkTables, prefix: string): Promise<void> {
	const dialect = dialectOf(database);
	if (dialect.name !== "postgres" || database.readOnly === true) return;
	const schema = sessionLinksHotSchema(prefix);
	if (await storageSchemaCurrent(database, schema)) return;
	const identity = database.databaseIdentity?.();
	if (identity === undefined) {
		await checkHotSessionLinks(database, t, prefix);
		return;
	}
	const key = JSON.stringify([identity, schema.ledger, t.sessionLinks]);
	let check = hotSessionLinksChecks.get(key);
	if (check === undefined) {
		const made = checkHotSessionLinks(database, t, prefix);
		check = made;
		hotSessionLinksChecks.set(key, made);
		const forget = () => {
			if (hotSessionLinksChecks.get(key) === made) hotSessionLinksChecks.delete(key);
		};
		made.then((settled) => {
			if (!settled) forget();
		}, forget);
	}
	await check;
}

/**
 * Rebuilds the `snapshot_session_links` HOT-friendly `_anchored` index concurrently on PostgreSQL without
 * blocking writes, then drops the legacy `_leaves` index and records `schema:snapshot-links-hot`.
 */
export async function buildHotSessionLinksIndex(
	database: SqliteDatabase,
	prefix = "",
): Promise<"built" | "current" | "absent" | "not-owner"> {
	const dialect = dialectOf(database);
	if (dialect.name !== "postgres") return "current";
	const t = sessionLinkTables(prefix);
	const schema = sessionLinksHotSchema(prefix);
	const recorded = async () => {
		const ledger = dialect.tableExists(schema.ledger);
		if ((await database.get(ledger.sql, ...ledger.params)) === undefined) return false;
		return (
			(await database.get(
				`SELECT 1 AS found FROM ${schema.ledger} WHERE domain = ? AND version >= ?`,
				`schema:${schema.domain}`,
				schema.revision,
			)) !== undefined
		);
	};
	if (await recorded()) return "current";
	for (;;) {
		const found = await sessionLinksState(database, t, dialect);
		if (found === undefined) return "absent";
		if (!found.owned) return "not-owner";
		if (found.building) {
			await sleepFor(HOT_SESSION_LINKS_BUILD_POLL_MS);
			continue;
		}
		if (found.anchored === false) await database.exec(`DROP INDEX CONCURRENTLY IF EXISTS ${t.sessionLinks}_anchored`);
		if (found.anchored !== true)
			await database.exec(sessionLinksLeafIndex(t, dialect).replace("CREATE INDEX", "CREATE INDEX CONCURRENTLY"));
		break;
	}
	await database.exec(`DROP INDEX CONCURRENTLY IF EXISTS ${t.sessionLinks}_leaves`);
	await database.transaction((transaction) => ensureStorageSchema(transaction, dialect, schema, async () => {}), {
		retryTransientFailures: true,
		concurrency: { kind: "serial", domain: schema.ledger },
	});
	return "built";
}

/**
 * Throws the `atomic storage migrate` a PostgreSQL role needs where it does not own `entries` and would drop
 * `legacyTrigger` from it: DROP TRIGGER takes the table's ACCESS EXCLUSIVE lock before the server refuses a role that is
 * not the owner, so a runtime role is refused first (#8016).
 */
async function refuseLegacyTriggerDropUnlessOwner(
	executor: SqliteExecutor,
	dialect: StorageDialect,
	entries: string,
	legacyTrigger: string,
): Promise<void> {
	if (dialect.name !== "postgres" || (await postgresRoleMayAlter(executor, dialect, entries))) return;
	throw new StorageConfigError(
		"sdk",
		"schema",
		"migrate-required",
		`The session tables still hold trigger ${legacyTrigger}, which a development build of Atomic installed, and only their owner may remove it. Run \`atomic storage migrate\` as the owner role, then start again. See "Before you run migrate" in docs/storage/postgres.md`,
	);
}

/**
 * Sets up the non-snapshot entry-link index tables (`snapshot_session_links` and `snapshot_index_sources`)
 * and clean entry-link triggers for `SqlSessionStore`. Creates NO legacy snapshot blob or reference tables.
 */
export async function ensureSessionEntryLinksSchema(
	database: SqliteDatabase,
	prefix = "",
	entriesTable?: string,
): Promise<void> {
	if (database.readOnly === true) return;
	const dialect = dialectOf(database);
	const t = sessionLinkTables(prefix);
	const entries = entriesTable ?? renderStorageIdentifiers("sessions", { entries: "entries" }, prefix).entries;
	const ledger = storageMigrationTable(prefix);

	const triggerNames = [`${entries}_snapshot_links`, `${entries}_snapshot_pending`, `${entries}_snapshot_refs_delete`];
	const legacyTrigger = legacyForkLinksTriggerName(entries);
	const catalog = await schemaCatalogOf(database);
	if (
		catalog?.hasTable(t.sessionLinks) &&
		catalog.hasTable(t.sources) &&
		triggerNames.every((name) => catalog.hasObject(name))
	) {
		if (catalog.hasObject(legacyTrigger)) {
			await refuseLegacyTriggerDropUnlessOwner(database, dialect, entries, legacyTrigger);
			await database.transaction(
				async (tx) => {
					await tx.exec(dialect.dropTrigger(legacyTrigger, entries, true));
				},
				{ retryTransientFailures: true, concurrency: { kind: "serial", domain: ledger } },
			);
		}
		await ensureHotSessionLinks(database, t, prefix);
		return;
	}

	const { int, text } = dialect.types;
	const strict = dialect.tableOptions;
	const keyed = dialect.withoutRowidTableOptions;
	const entryColumns = ["session_id", "seq", "entry_id", "entry_json"];
	const triggerEntry = `(SELECT ${entryColumns.map((name) => `NEW.${name} AS ${name}`).join(", ")}, ${parentColumns(dialect, "NEW.entry_json")})`;
	const indexComplete = entriesIndexComplete(t.sources);
	const newRowOrder = dialect.rowOrder("NEW");

	const buildStatements = (existingTables: ReadonlySet<string>, existingObjects: ReadonlySet<string>): string[] => {
		const stmts: string[] = [];
		if (!existingTables.has(t.sessionLinks)) {
			stmts.push(`
				CREATE TABLE IF NOT EXISTS ${t.sessionLinks} (
					session_id ${text} NOT NULL, seq ${int} NOT NULL, entry_id ${text} NOT NULL,
					parent_id ${text}, anchor_seq ${int}, children ${int} NOT NULL, broken ${int} NOT NULL,
					PRIMARY KEY (session_id, seq)
				)${strict};
				CREATE INDEX IF NOT EXISTS ${t.sessionLinks}_entry ON ${t.sessionLinks} (session_id, entry_id);
				${sessionLinksLeafIndex(t, dialect)};
				CREATE INDEX IF NOT EXISTS ${t.sessionLinks}_broken ON ${t.sessionLinks} (session_id) WHERE broken = 1;
			`);
		}
		if (!existingTables.has(t.sources)) {
			stmts.push(`
				CREATE TABLE IF NOT EXISTS ${t.sources} (
					source ${text} PRIMARY KEY, watermark ${int} NOT NULL, backfilled_through ${int} NOT NULL
				)${keyed};
			`);
		}
		if (!existingObjects.has(`${entries}_snapshot_links`)) {
			stmts.push(
				dialect.renderTrigger({
					name: `${entries}_snapshot_links`,
					table: entries,
					timing: "AFTER",
					event: "INSERT",
					when: indexComplete,
					statements: sessionLinkStatements(t.sessionLinks, triggerEntry),
				}),
			);
		}
		if (!existingObjects.has(`${entries}_snapshot_pending`)) {
			stmts.push(
				dialect.renderTrigger({
					name: `${entries}_snapshot_pending`,
					table: entries,
					timing: "AFTER",
					event: "INSERT",
					when: `NOT COALESCE(${indexComplete}, ${dialect.literals.true})`,
					statements: [
						`UPDATE ${t.sources} SET watermark = ${newRowOrder} WHERE source = 'session-entries' AND watermark < ${newRowOrder}`,
						`UPDATE ${t.sources} SET backfilled_through = ${newRowOrder} - 1 WHERE source = 'session-entries' AND backfilled_through >= ${newRowOrder}`,
					],
				}),
			);
		}
		if (!existingObjects.has(`${entries}_snapshot_refs_delete`)) {
			stmts.push(
				dialect.renderTrigger({
					name: `${entries}_snapshot_refs_delete`,
					table: entries,
					timing: "AFTER",
					event: "DELETE",
					statements: [
						`UPDATE ${t.sessionLinks} SET children = children - 1 WHERE session_id = OLD.session_id AND children > 0 AND entry_id = (SELECT parent_id FROM ${t.sessionLinks} WHERE session_id = OLD.session_id AND seq = OLD.seq)`,
						`DELETE FROM ${t.sessionLinks} WHERE session_id = OLD.session_id AND seq = OLD.seq`,
					],
				}),
			);
		}
		return stmts;
	};

	const schemaSetup = async (tx: SqliteExecutor) => {
		const probe = dialect.schemaObjects([t.sessionLinks, t.sources, ...triggerNames, legacyTrigger]);
		const found = new Set(
			(await tx.all<SqliteRow & { name: string }>(probe.sql, ...probe.params)).map((row) => row.name),
		);
		const stmts = buildStatements(found, found);
		if (found.has(legacyTrigger)) {
			await refuseLegacyTriggerDropUnlessOwner(tx, dialect, entries, legacyTrigger);
			stmts.push(dialect.dropTrigger(legacyTrigger, entries, true));
		}
		const createdLinks = !found.has(t.sessionLinks);
		for (const stmt of stmts) {
			await tx.exec(stmt);
		}
		if (createdLinks && dialect.name === "postgres") {
			await tx.exec(hotSessionLinksRecord(prefix, dialect));
		}
		await tx.run(
			`INSERT INTO ${t.sources} (source, watermark, backfilled_through) VALUES ('session-entries', 0, 0) ON CONFLICT DO NOTHING`,
		);
	};

	const batched = queueSqliteSchemaSetup(database, ledger, {
		run: (ctx) => {
			const stmts = buildStatements(new Set(), new Set());
			for (const stmt of stmts) ctx.enqueue(stmt);
			ctx.enqueue({
				sql: `INSERT INTO ${t.sources} (source, watermark, backfilled_through) VALUES ('session-entries', 0, 0) ON CONFLICT DO NOTHING`,
				params: [],
			});
		},
	});
	if (batched) return;

	let ranHotRecord = false;
	await database.transaction(
		async (tx) => {
			if (dialect.name === "postgres") {
				await ensureStorageSchema(tx, dialect, { ledger, domain: "session-entry-links", revision: 1 }, async () => {
					await schemaSetup(tx);
					ranHotRecord = true;
				});
			} else {
				await schemaSetup(tx);
			}
		},
		{ retryTransientFailures: true, concurrency: { kind: "serial", domain: ledger } },
	);
	if (!ranHotRecord) await ensureHotSessionLinks(database, t, prefix);
}
