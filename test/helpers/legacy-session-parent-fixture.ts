import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { dialectOf } from "../../packages/coding-agent/src/core/storage/dialect.js";
import { renderStorageIdentifiers } from "../../packages/coding-agent/src/core/storage/prefix.js";
import { humanForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { sessionEntryLinks } from "../../packages/coding-agent/src/core/storage/session/entry-links.js";
import { sessionForkTables } from "../../packages/coding-agent/src/core/storage/session/fork-schema.js";
import {
	SESSION_TABLES,
	type SqlSessionStore,
} from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { type ForkKind, sessionHeader, type Worlds } from "./lazy-fork-worlds.js";

/**
 * Seed rows an older writer could leave. The actual snapshot-index insert triggers still handle each raw row. With
 * `ranges`, rows a donor stores one after another, at seqs one after another here too, share one fork segment, as a
 * fork's segments name a run of rows; otherwise each shared row has a segment of its own.
 */
export async function seedLegacyHistory(
	database: SqliteDatabase,
	prefix: string,
	store: SqlSessionStore,
	id: string,
	entries: readonly SessionEntry[],
	options: { after?: number; donor?: string; shared?: boolean; ranges?: boolean } = {},
): Promise<void> {
	const { after = 0, donor, shared = true, ranges = false } = options;
	if (after === 0) await store.create(sessionHeader(id), []);
	const tables = renderStorageIdentifiers("sessions", SESSION_TABLES, prefix);
	const { forkSegments, forkLineage } = sessionForkTables(prefix);
	await database.transaction(async (tx) => {
		const summaries = await tx.get<SqliteRow & { summary_state: string }>(
			`SELECT summary_state FROM ${tables.sessions} WHERE id = ?`,
			id,
		);
		const state = JSON.parse(summaries!.summary_state) as Record<string, object | string | number>;
		delete state.parentLinksCheckedThrough;
		const forked =
			donor !== undefined ||
			(shared &&
				after > 0 &&
				(await tx.get(`SELECT 1 FROM ${forkSegments} WHERE session_id = ? LIMIT 1`, id)) !== undefined);
		let held: { body: string; source: string; seq: number }[] = [];
		if (donor !== undefined) {
			const rows = await tx.all<
				SqliteRow & { entry_json: string; source: string; seq: number; destination: number }
			>(
				`SELECT entry_json, session_id AS source, seq, seq AS destination FROM ${tables.entries} WHERE session_id = ?
				UNION ALL SELECT e.entry_json, e.session_id AS source, e.seq, f.base_seq + e.seq - f.from_seq + 1 AS destination
				FROM ${forkSegments} f JOIN ${tables.entries} e ON e.session_id = f.source_id AND e.seq BETWEEN f.from_seq AND f.to_seq
				WHERE f.session_id = ? ORDER BY destination`,
				donor,
				donor,
			);
			held = rows.map((row) => ({ body: row.entry_json, source: row.source, seq: Number(row.seq) }));
			await tx.run(
				`INSERT INTO ${forkLineage} (session_id, parent_id, cut_seq, generation) VALUES (?, ?, ?, ?)`,
				id,
				donor,
				held.length,
				crypto.randomUUID(),
			);
		}
		const segments: { source: string; from: number; to: number; base: number }[] = [];
		for (const [index, entry] of entries.entries()) {
			const seq = after + index + 1;
			const body = JSON.stringify(entry);
			const from = held.find((row) => row.body === body);
			if (from !== undefined) {
				const last = segments.at(-1);
				if (
					ranges &&
					last !== undefined &&
					last.source === from.source &&
					last.to + 1 === from.seq &&
					last.base + last.to - last.from + 2 === seq
				)
					last.to = from.seq;
				else segments.push({ source: from.source, from: from.seq, to: from.seq, base: seq - 1 });
			} else {
				await tx.run(
					`INSERT INTO ${tables.entries} (session_id, seq, entry_id, entry_json, chunks) VALUES (?, ?, ?, ?, 0)`,
					id,
					seq,
					entry.id,
					body,
				);
			}
		}
		const existing =
			segments.length === 0
				? undefined
				: await tx.get<SqliteRow & { n: number }>(
						`SELECT count(*) AS n FROM ${forkSegments} WHERE session_id = ?`,
						id,
					);
		for (const [index, segment] of segments.entries())
			await tx.run(
				`INSERT INTO ${forkSegments} (session_id, idx, source_id, from_seq, to_seq, base_seq) VALUES (?, ?, ?, ?, ?, ?)`,
				id,
				Number(existing?.n ?? 0) + index,
				segment.source,
				segment.from,
				segment.to,
				segment.base,
			);
		if (forked) await sessionEntryLinks(prefix, dialectOf(database), forkSegments).settle(tx, id, after + 1, []);
		await tx.run(
			`UPDATE ${tables.sessions} SET last_seq = ?, summary_state = ?, revision = ? WHERE id = ?`,
			after + entries.length,
			JSON.stringify(state),
			crypto.randomUUID(),
			id,
		);
	});
}

export async function seedLegacyBoth(worlds: Worlds, id: string, entries: readonly SessionEntry[]): Promise<void> {
	const prior = worlds.views.get(id) ?? [];
	if (entries.length) {
		await seedLegacyHistory(worlds.database, worlds.copyPrefix, worlds.copy, id, entries, {
			after: prior.length,
			shared: false,
		});
		await seedLegacyHistory(worlds.database, worlds.sharedPrefix, worlds.shared, id, entries, {
			after: prior.length,
		});
	}
	worlds.views.set(id, [...prior, ...entries]);
}

export async function seedLegacyForkBoth(worlds: Worlds, parent: string, id: string, kind: ForkKind): Promise<void> {
	let entries: readonly SessionEntry[];
	if ("entries" in kind) entries = kind.entries;
	else if ("cut" in kind) entries = worlds.views.get(parent)!.slice(0, kind.cut);
	else {
		const head = await worlds.copy.readEntrySizes(parent, 1, 0);
		const stream = humanForkStream(
			parent,
			head.epoch,
			head.lastSeq,
			kind.leafSeq,
			kind.leaf.id,
			new Map(),
			new Map(),
		);
		const seen = new Set<string>();
		entries = await Array.fromAsync(
			stream.read(worlds.copy, async (id) => seen.has(id)),
			({ entry }) => {
				seen.add(entry.id);
				return entry;
			},
		);
	}
	await seedLegacyHistory(worlds.database, worlds.copyPrefix, worlds.copy, id, entries);
	await seedLegacyHistory(worlds.database, worlds.sharedPrefix, worlds.shared, id, entries, { donor: parent });
	worlds.views.set(id, [...entries]);
}
