import assert from "node:assert/strict";
import { test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { sessionForkTables } from "../../packages/coding-agent/src/core/storage/session/fork-schema.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { snapshotIndexTables } from "../../packages/coding-agent/src/core/worktree-snapshot/blob-store.js";
import {
	entriesIndexComplete,
	forkLinksCheck,
} from "../../packages/coding-agent/src/core/worktree-snapshot/fork-snapshot-index.js";
import { linksOf, seeded, segmentCount, sessionHeader } from "../helpers/lazy-fork-worlds.js";
import { postgresSkipReason, withPostgresDatabase } from "../helpers/postgres-database.js";
import { snapshotEntry, syntheticSnapshot, textBlob } from "../helpers/snapshot-reference-index.js";

/**
 * PostgreSQL plans a statement from the statistics its last ANALYZE gathered. Autovacuum analyzes a table after a
 * tenth of its rows change, so the statistics of a session that was saved, then forked, usually describe the session
 * alone: the forks' rows, a small change, are not in them, and the planner takes each fork for a handful of rows. The
 * check of a detached fork's links (#6705) must still look each row's parent, and the parents the rows before each page
 * name, up by id then. Read as a scan of the whole fork for each row, a 500-entry fork took 27 s and a 20,000-entry one exceeded
 * the statement timeout five times over.
 */

const ENTRIES = 2_000;
const SNAPSHOT_EVERY = 500;
// Four pages, so the check of each page after the first also reads the rows the earlier pages copied.
const PAGE_ROWS = 500;
// Detaching these forks takes well under a second when every lookup goes by id, and minutes when it scans.
const STATEMENT_TIMEOUT_MS = 5_000;

/** Rebuilds the snapshot index of every session from nothing, as after an upgrade. */
async function rebuild(database: SqliteDatabase, store: SqlSessionStore): Promise<void> {
	await database.run(
		`UPDATE ${snapshotIndexTables("").sources} SET watermark = -1, backfilled_through = -1 WHERE source = 'session-entries'`,
	);
	await store.snapshotBlobs.completeIndex();
}

test.skipIf(postgresSkipReason !== undefined)(
	"forks of a 2,000-entry session detach page by page within the statement timeout when the statistics predate the forks (#6705)",
	async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open({ statementTimeoutMs: STATEMENT_TIMEOUT_MS });
			const store = await SqlSessionStore.open(database);
			try {
				const blob = textBlob("detached fork statistics");
				await store.snapshotBlobs.putBlobs([blob]);
				const entries: SessionEntry[] = [];
				for (let seq = 1; seq <= ENTRIES; seq++) {
					const id = `p-${seq}`;
					const parentId = seq === 1 ? null : `p-${seq - 1}`;
					entries.push(
						seq % SNAPSHOT_EVERY === 0
							? ({
									...snapshotEntry(
										"/repo",
										`snap-${seq}`,
										syntheticSnapshot(`snap-${seq}`, [blob.hash], { root: "/repo" }),
										parentId,
									),
									id,
								} as SessionEntry)
							: ({
									type: "message",
									id,
									parentId,
									timestamp: "2026-12-06T00:00:00.000Z",
									message: { role: "user", content: `m${seq}`, timestamp: seq },
								} as SessionEntry),
					);
				}
				await store.create(sessionHeader("parent"), entries);
				// The statistics autovacuum gathers once the parent is saved: they know no fork.
				await database.exec("ANALYZE");
				const head = await store.readEntrySizes("parent", 1, 0);
				for (const child of ["first", "second"]) {
					const created = await store.createFork(
						sessionHeader(child),
						completeSessionForkStream("parent", head.epoch, head.lastSeq),
						{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
					);
					assert.equal(created?.lastSeq, ENTRIES);
					await store.append(
						child,
						[
							{
								...snapshotEntry(
									"/repo",
									`snap-${child}`,
									syntheticSnapshot(`snap-${child}`, [blob.hash], { root: "/repo" }),
									`p-${ENTRIES}`,
								),
								id: `${child}-own`,
							} as SessionEntry,
						],
						{ expectSeq: ENTRIES },
					);
				}

				const report = await store.detachForks("parent", { pageRows: PAGE_ROWS });

				assert.deepEqual([...report.detached, ...report.reparented].sort(), ["first", "second"]);
				const detachedId = report.detached[0]!;
				assert.equal(await segmentCount(database, "", detachedId), 0);
				const detached = await linksOf(database, "", detachedId);
				assert.equal(detached.size, ENTRIES + 1);
				for (let seq = 1; seq <= ENTRIES; seq++)
					assert.deepEqual(detached.get(seq), {
						seq,
						entry: `p-${seq}`,
						parent: seq === 1 ? null : `p-${seq - 1}`,
						anchor: seq < SNAPSHOT_EVERY ? null : seq - (seq % SNAPSHOT_EVERY),
						children: 1,
						broken: 0,
					});
				assert.deepEqual(detached.get(ENTRIES + 1), {
					seq: ENTRIES + 1,
					entry: `${detachedId}-own`,
					parent: `p-${ENTRIES}`,
					anchor: ENTRIES + 1,
					children: 0,
					broken: 0,
				});

				await rebuild(database, store);
				assert.deepEqual(
					[...(await linksOf(database, "", detachedId)).values()],
					[...detached.values()],
					"a rebuild links the detached fork as its detach did",
				);
			} finally {
				await store.close();
			}
		});
	},
	120_000,
);

/**
 * The PostgreSQL form of the check looks parents up row by row; the form SQLite runs joins them. Both must read the same
 * verdict from any links, also ones no save writes: repeated entry IDs, parents stored after their children or never,
 * self-parents, stray anchors and references, and a segment naming another session's rows.
 */
test.skipIf(postgresSkipReason !== undefined)(
	"the PostgreSQL check of a fork's links reads the verdict the portable check reads, from every start seq of 100 random link tables (#6705)",
	async () => {
		await withPostgresDatabase(async ({ open }) => {
			const database = await open();
			const store = await SqlSessionStore.open(database);
			try {
				const t = snapshotIndexTables("");
				const segments = sessionForkTables("").forkSegments;
				const tables = { links: t.sessionLinks, segments, refs: t.sessionRefs };
				const complete = entriesIndexComplete(t.sources);
				const forms = [
					{
						name: "with segments",
						portable: forkLinksCheck(tables, complete, { hasSegments: true }),
						postgres: forkLinksCheck(tables, complete, { hasSegments: true, dialectName: "postgres" }),
						params: (session: string, from: number) => [session, session, from, session, from],
					},
					{
						name: "without segments",
						portable: forkLinksCheck(tables, complete, { hasSegments: false }),
						postgres: forkLinksCheck(tables, complete, { hasSegments: false, dialectName: "postgres" }),
						params: (session: string, from: number) => [session, from, session, from],
					},
				];
				const seen = { children: 0, seq: 0, refs: 0 };
				for (let seed = 1; seed <= 100; seed++) {
					const random = seeded(seed);
					await database.exec(
						`DELETE FROM ${t.sessionLinks}; DELETE FROM ${t.sessionRefs}; DELETE FROM ${segments}`,
					);
					for (const session of ["a", "b"]) {
						const length = 1 + Math.floor(random() * 14);
						const ids = Array.from({ length: length + 3 }, (_, index) => `e${index}`);
						for (let seq = 1; seq <= length; seq++) {
							const entry = random() < 0.2 ? ids[Math.floor(random() * seq)]! : ids[seq]!;
							const pick = random();
							const parent =
								pick < 0.15 ? null : pick < 0.25 ? entry : ids[Math.floor(random() * (length + 2))]!;
							const anchor = random() < 0.4 ? null : random() < 0.5 ? seq : 1 + Math.floor(random() * length);
							await database.run(
								`INSERT INTO ${t.sessionLinks} (session_id, seq, entry_id, parent_id, anchor_seq, children, broken) VALUES (?, ?, ?, ?, ?, ?, ?)`,
								session,
								seq,
								entry,
								parent,
								anchor,
								Math.floor(random() * 3),
								random() < 0.3 ? 1 : 0,
							);
							if (random() < 0.3)
								await database.run(
									`INSERT INTO ${t.sessionRefs} (session_id, seq, root, snapshot_id, prev_seq) VALUES (?, ?, '/repo', ?, ?)`,
									session,
									seq,
									`snap-${seq}`,
									random() < 0.5 ? null : Math.floor(random() * length),
								);
						}
					}
					if (random() < 0.6) {
						const from = 1 + Math.floor(random() * 4);
						await database.run(
							`INSERT INTO ${segments} (session_id, idx, source_id, from_seq, to_seq, base_seq) VALUES ('a', 0, 'b', ?, ?, ?)`,
							from,
							from + Math.floor(random() * 4),
							Math.floor(random() * 3),
						);
					}
					for (const form of forms)
						for (const session of ["a", "b"])
							for (let from = 0; from <= 17; from++) {
								const params = form.params(session, from);
								const portable = await database.get<SqliteRow>(form.portable, ...params);
								assert.deepEqual(
									await database.get<SqliteRow>(form.postgres, ...params),
									portable,
									`${form.name}, seed ${seed}, session ${session}, from seq ${from}`,
								);
								if (Number(portable?.children) === 1) seen.children++;
								if (portable?.seq !== null) seen.seq++;
								if (Number(portable?.refs) === 1) seen.refs++;
							}
				}
				// The histories reach every verdict: a child before the checked rows, a row linked otherwise, a stray reference.
				assert.ok(seen.children > 0 && seen.seq > 0 && seen.refs > 0, JSON.stringify(seen));
			} finally {
				await store.close();
			}
		});
	},
	120_000,
);
