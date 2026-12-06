import assert from "node:assert/strict";
import {
	LEGACY_SWEEP_QUIET_WINDOW_MS,
	type LegacySqlSweepResult,
	type LegacySweepSqlAdapter,
	sweepLegacySessionInSql,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteRow,
	SqliteTransactionOptions,
} from "../../packages/coding-agent/src/core/storage/database.js";
import {
	type EntryJson,
	HOUR_MS,
	hash,
	iso,
	type LegacySchemaShape,
	type LegacyStoreFixture,
	type LegacyTable,
	legacySnapshot,
	message,
	snapshotPointer,
	tombstone,
} from "./legacy-snapshot-fixture.js";

/** Opens an empty store with the given 0.10.31 schema shape, on whichever database the suite runs against. */
export type OpenLegacyStore = (shape?: LegacySchemaShape) => Promise<LegacyStoreFixture>;

export interface LegacySweepCase {
	readonly name: string;
	run(open: OpenLegacyStore): Promise<void>;
}

const T = "2026-11-01T00:00:00.000Z";
const EPOCH_ISO = new Date(0).toISOString();

export function sweepAdapter(store: LegacyStoreFixture): LegacySweepSqlAdapter {
	return createLegacySqlSweepAdapter(store.db, { prefix: store.prefix });
}

function nullableNumber(value: unknown): number | null {
	return value === null || value === undefined ? null : Number(value);
}

async function seqs(store: LegacyStoreFixture, table: LegacyTable, sessionId: string): Promise<number[]> {
	const rows = await store.rows<SqliteRow & { seq: number | string }>(table, "session_id = ? ORDER BY seq", sessionId);
	return rows.map((row) => Number(row.seq));
}

async function seedSession(
	store: LegacyStoreFixture,
	sessionId: string,
	entries: readonly EntryJson[],
	modifiedAt = T,
): Promise<void> {
	await store.session(sessionId, modifiedAt);
	for (const [index, entry] of entries.entries()) await store.entry(sessionId, index + 1, entry);
}

async function isLegacyAt(store: LegacyStoreFixture, sessionId: string, seq: number): Promise<boolean> {
	return (await store.entryAt(sessionId, seq)).type === "worktree_snapshot";
}

/** What a per-session sweep clears, and everything it must leave as it was. */
export const legacySweepScopeCases: readonly LegacySweepCase[] = [
	{
		name: "clears only the old snapshot entries of the swept session and the index rows that point at them",
		async run(open) {
			const store = await open();
			await store.session("a", T);
			await store.session("b", T);
			const kept: Record<number, EntryJson> = {
				1: message("m1", null, T),
				3: snapshotPointer("p1", "w1", T),
				4: tombstone("w0", "p1", T),
				5: message("m2", "w0", T, "restore the worktree_snapshot from yesterday"),
				6: {
					type: "custom",
					id: "c1",
					parentId: "m2",
					timestamp: T,
					customType: "worktree_snapshot",
					data: { type: "worktree_snapshot" },
				},
			};
			for (const [seq, entry] of Object.entries(kept)) await store.entry("a", Number(seq), entry);
			await store.entry("a", 2, legacySnapshot("w1", "m1", T, { blobs: { [hash("1")]: "x" } }));
			await store.entry("a", 7, legacySnapshot("w2", null, T));
			const chunkedTime = "2026-11-02T00:00:00.000Z";
			await store.entry("a", 8, legacySnapshot("w3", "w2", chunkedTime, { payload: "x".repeat(64) }), {
				chunked: true,
			});
			await store.entry("a", 9, message("m3", "w3", T, "y".repeat(200)), { chunked: true });
			await store.entry("b", 1, legacySnapshot("wb", null, T));
			await store.entry("b", 2, message("mb", "wb", T));

			await store.insert("captureHeadings", { session_id: "a", seq: 1, heading: "m1" });
			await store.insert("captureHeadings", { session_id: "a", seq: 2, heading: "w1" });
			await store.insert("captureHeadings", { session_id: "b", seq: 1, heading: "wb" });
			await store.insert("sessionRecords", { session_id: "a", seq: 2, hash: hash("1") });
			await store.insert("sessionRecords", { session_id: "a", seq: 8, hash: hash("2") });
			await store.insert("sessionRecords", { session_id: "b", seq: 1, hash: hash("1") });
			await store.insert("sessionRefs", { session_id: "a", seq: 2, snapshot_id: "snap-w1", prev_seq: null });
			await store.insert("sessionRefs", { session_id: "a", seq: 3, snapshot_id: "image-p1", prev_seq: 2 });
			await store.insert("sessionRefs", { session_id: "b", seq: 1, snapshot_id: "snap-wb", prev_seq: null });
			await store.insert("sessionRefs", { session_id: "b", seq: 3, snapshot_id: "snap-b3", prev_seq: 2 });
			await store.insert("sessionLinks", { session_id: "a", seq: 3, anchor_seq: 2 });
			await store.insert("sessionLinks", { session_id: "a", seq: 5, anchor_seq: 1 });
			await store.insert("sessionLinks", { session_id: "b", seq: 3, anchor_seq: 2 });
			const otherSession = await store.sessionRow("b");
			const otherEntries = await store.entries("b");

			const result = await sweepLegacySessionInSql(sweepAdapter(store), "a");

			assert.deepEqual(result, {
				tombstonedEntries: 3,
				sessionsTouched: 1,
				deletedBlobs: 0,
				touchedSessionIds: ["a"],
			});
			const after = new Map((await store.entries("a")).map((entry) => [entry.seq, entry.json]));
			for (const [seq, entry] of Object.entries(kept)) assert.deepEqual(after.get(Number(seq)), entry);
			assert.deepEqual(after.get(2), tombstone("w1", "m1", T));
			assert.deepEqual(after.get(7), tombstone("w2", null, T));
			assert.deepEqual(after.get(8), tombstone("w3", "w2", chunkedTime));
			assert.deepEqual(after.get(9), { type: "message", id: "m3", parentId: "w3" });
			const [cleared] = await store.rows<SqliteRow & { chunks: number | string }>(
				"entries",
				"session_id = ? AND seq = ?",
				"a",
				8,
			);
			assert.equal(Number(cleared?.chunks), 0);
			assert.equal(await store.entryChunkCount("a", 8), 0);
			assert.equal(await store.entryChunkCount("a", 9), 2);

			assert.deepEqual(await seqs(store, "captureHeadings", "a"), [1]);
			assert.deepEqual(await seqs(store, "captureHeadings", "b"), [1]);
			assert.deepEqual(await seqs(store, "sessionRecords", "a"), []);
			assert.deepEqual(await seqs(store, "sessionRecords", "b"), [1]);
			const refs = async (sessionId: string) =>
				(
					await store.rows<SqliteRow & { seq: number | string; prev_seq: number | string | null }>(
						"sessionRefs",
						"session_id = ? ORDER BY seq",
						sessionId,
					)
				).map((row) => [Number(row.seq), nullableNumber(row.prev_seq)]);
			assert.deepEqual(await refs("a"), [[3, null]]);
			assert.deepEqual(await refs("b"), [
				[1, null],
				[3, 2],
			]);
			const links = async (sessionId: string) =>
				(
					await store.rows<SqliteRow & { seq: number | string; anchor_seq: number | string | null }>(
						"sessionLinks",
						"session_id = ? ORDER BY seq",
						sessionId,
					)
				).map((row) => [Number(row.seq), nullableNumber(row.anchor_seq)]);
			assert.deepEqual(await links("a"), [
				[3, null],
				[5, 1],
			]);
			assert.deepEqual(await links("b"), [[3, 2]]);

			const swept = await store.sessionRow("a");
			assert.notEqual(swept?.revision, "rev-a");
			assert.deepEqual(JSON.parse(swept?.summaryState ?? "null"), { version: 1, epoch: "epoch-a" });
			assert.deepEqual(await store.sessionRow("b"), otherSession);
			assert.deepEqual(await store.entries("b"), otherEntries);
		},
	},
	{
		name: "writes nothing for a session without old snapshot entries, or for an unknown session",
		async run(open) {
			const store = await open();
			await seedSession(store, "c", [
				message("m1", null, T),
				snapshotPointer("p1", "m1", T),
				tombstone("w0", "p1", T),
				message("m2", "w0", T, "the worktree_snapshot entries were removed"),
			]);
			await store.insert("captureHeadings", { session_id: "c", seq: 1, heading: "m1" });
			const before = await store.sessionRow("c");
			const entries = await store.entries("c");
			const nothing = { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0, touchedSessionIds: [] };
			const adapter = sweepAdapter(store);

			assert.deepEqual(await sweepLegacySessionInSql(adapter, "c"), nothing);
			assert.deepEqual(await sweepLegacySessionInSql(adapter, "c", { scanLimit: 2 }), nothing);
			assert.deepEqual(await sweepLegacySessionInSql(adapter, "missing"), nothing);
			assert.deepEqual(await store.sessionRow("c"), before);
			assert.deepEqual(await store.entries("c"), entries);
			assert.deepEqual(await seqs(store, "captureHeadings", "c"), [1]);
		},
	},
	{
		name: "clears every old entry of a long session across many small pages, and a second sweep finds none",
		async run(open) {
			const store = await open();
			const legacySeqs = new Set([1, 5, 6, 7, 20, 29]);
			const chunkedTime = "2026-11-03T00:00:00.000Z";
			await store.session("long", T);
			const expected = new Map<number, EntryJson>();
			for (let seq = 1; seq <= 30; seq += 1) {
				const parentId = seq === 1 ? null : `e${seq - 1}`;
				if (seq === 5) {
					await store.entry(
						"long",
						seq,
						legacySnapshot(`e${seq}`, parentId, chunkedTime, { big: "z".repeat(80) }),
						{
							chunked: true,
						},
					);
					expected.set(seq, tombstone(`e${seq}`, parentId, chunkedTime));
				} else if (legacySeqs.has(seq)) {
					await store.entry("long", seq, legacySnapshot(`e${seq}`, parentId, T));
					expected.set(seq, tombstone(`e${seq}`, parentId, T));
				} else {
					const entry = message(`e${seq}`, parentId, T);
					await store.entry("long", seq, entry);
					expected.set(seq, entry);
				}
			}
			const adapter = sweepAdapter(store);

			const first = await sweepLegacySessionInSql(adapter, "long", { scanLimit: 4 });
			const second = await sweepLegacySessionInSql(adapter, "long", { scanLimit: 4 });

			assert.equal(first.tombstonedEntries, 6);
			assert.equal(second.tombstonedEntries, 0);
			assert.deepEqual(
				(await store.entries("long")).map((entry) => entry.json),
				[...expected.values()],
			);
		},
	},
	{
		name: "a page size of one still clears every old entry of the session in one sweep",
		async run(open) {
			const store = await open();
			const entries: EntryJson[] = [];
			for (let seq = 1; seq <= 10; seq += 1) {
				const parentId = seq === 1 ? null : `e${seq - 1}`;
				entries.push(
					[1, 4, 5, 10].includes(seq) ? legacySnapshot(`e${seq}`, parentId, T) : message(`e${seq}`, parentId, T),
				);
			}
			await seedSession(store, "pages", entries);

			const result = await sweepLegacySessionInSql(sweepAdapter(store), "pages", { scanLimit: 1 });

			assert.deepEqual(result, {
				tombstonedEntries: 4,
				sessionsTouched: 1,
				deletedBlobs: 0,
				touchedSessionIds: ["pages"],
			});
			for (const seq of [1, 4, 5, 10]) assert.equal(await isLegacyAt(store, "pages", seq), false, String(seq));
		},
	},
	{
		name: "an old entry that left out its id, parent or time still gets a well-formed tombstone",
		async run(open) {
			const store = await open();
			await store.session("partial", T);
			await store.entry(
				"partial",
				1,
				{ type: "worktree_snapshot", parentId: null, timestamp: T },
				{ entryId: "row-1" },
			);
			await store.entry("partial", 2, { type: "worktree_snapshot", id: "w2", timestamp: T });
			await store.entry("partial", 3, { type: "worktree_snapshot", id: "w3", parentId: "w2" });
			await store.entry(
				"partial",
				4,
				{ type: "worktree_snapshot", id: 4, parentId: 7, timestamp: 9 },
				{ entryId: "row-4" },
			);

			const result = await sweepLegacySessionInSql(sweepAdapter(store), "partial");

			assert.equal(result.tombstonedEntries, 4);
			assert.deepEqual(
				(await store.entries("partial")).map((entry) => entry.json),
				[
					tombstone("row-1", null, T),
					tombstone("w2", null, T),
					tombstone("w3", "w2", EPOCH_ISO),
					tombstone("row-4", null, EPOCH_ISO),
				],
			);
		},
	},
	{
		name: "decides on the full JSON of a chunked entry, and falls back to its stub when the chunks are gone",
		async run(open) {
			const store = await open();
			await store.session("chunks", T);
			await store.entry("chunks", 1, legacySnapshot("w1", null, T), {
				chunked: true,
				chunkRows: false,
				stub: { type: "worktree_snapshot", id: "w1", parentId: null },
			});
			await store.entry("chunks", 2, message("m2", "w1", T, "a long reply"), {
				chunked: true,
				stub: { type: "worktree_snapshot", id: "m2", parentId: "w1" },
			});
			await store.entry("chunks", 3, legacySnapshot("w3", "m2", "2026-11-04T00:00:00.000Z"), { chunked: true });

			const result = await sweepLegacySessionInSql(sweepAdapter(store), "chunks");

			assert.equal(result.tombstonedEntries, 2);
			assert.deepEqual(await store.entryAt("chunks", 1), tombstone("w1", null, EPOCH_ISO));
			assert.deepEqual(await store.entryAt("chunks", 2), { type: "worktree_snapshot", id: "m2", parentId: "w1" });
			assert.equal(await store.entryChunkCount("chunks", 2), 2);
			assert.deepEqual(await store.entryAt("chunks", 3), tombstone("w3", "m2", "2026-11-04T00:00:00.000Z"));
			assert.equal(await store.entryChunkCount("chunks", 3), 0);
		},
	},
	{
		name: "drops the cached resume of the swept session and of every session that shares its history",
		async run(open) {
			const store = await open();
			await seedSession(store, "parent", [message("m1", null, T), legacySnapshot("w2", "m1", T)]);
			for (const id of ["segment-child", "lineage-child", "grandchild", "unrelated"]) await store.session(id, T);
			await store.insert("forkSegments", { session_id: "segment-child", idx: 0, source_id: "parent" });
			await store.insert("forkSegments", { session_id: "deleted-child", idx: 0, source_id: "parent" });
			await store.insert("forkLineage", { session_id: "lineage-child", parent_id: "parent" });
			await store.insert("forkLineage", { session_id: "grandchild", parent_id: "lineage-child" });
			await store.insert("forkLineage", { session_id: "unrelated", parent_id: "someone-else" });
			const unrelated = await store.sessionRow("unrelated");

			const result = await sweepLegacySessionInSql(sweepAdapter(store), "parent");

			assert.deepEqual([...(result.touchedSessionIds ?? [])].sort(), [
				"grandchild",
				"lineage-child",
				"parent",
				"segment-child",
			]);
			for (const id of ["parent", "segment-child", "lineage-child", "grandchild"]) {
				const row = await store.sessionRow(id);
				assert.notEqual(row?.revision, `rev-${id}`, id);
				assert.deepEqual(JSON.parse(row?.summaryState ?? "null"), { version: 1, epoch: `epoch-${id}` }, id);
			}
			assert.deepEqual(await store.sessionRow("unrelated"), unrelated);
			assert.equal(await store.sessionRow("deleted-child"), undefined);
		},
	},
	{
		name: "leaves a cached summary that is not a JSON object as it is, and writes an empty one where there was none",
		async run(open) {
			const store = await open();
			const summaries = { array: "[1,2]", null: "null", number: "5", text: "not json" };
			for (const [id, summaryState] of Object.entries(summaries)) {
				await store.session(id, T, { summaryState });
				await store.entry(id, 1, legacySnapshot(`w-${id}`, null, T));
			}
			await store.session("missing", T, { summaryState: null });
			await store.entry("missing", 1, legacySnapshot("w-missing", null, T));
			const adapter = sweepAdapter(store);

			for (const id of [...Object.keys(summaries), "missing"]) {
				assert.equal((await sweepLegacySessionInSql(adapter, id)).tombstonedEntries, 1, id);
			}

			for (const [id, summaryState] of Object.entries(summaries)) {
				const row = await store.sessionRow(id);
				assert.equal(row?.summaryState, summaryState, id);
				assert.notEqual(row?.revision, `rev-${id}`, id);
			}
			assert.deepEqual(JSON.parse((await store.sessionRow("missing"))?.summaryState ?? "null"), {});
		},
	},
];

type BackgroundOptions = NonNullable<Parameters<typeof sweepLegacySnapshotsBackgroundInSql>[1]>;

function secondsAgo(now: number, ms: number): number {
	return Math.floor((now - ms) / 1000);
}

/** A background pass; with no quiet window given, a session is quiet once a later look finds it unchanged. */
function background(store: LegacyStoreFixture, options: BackgroundOptions = {}): Promise<LegacySqlSweepResult> {
	return sweepLegacySnapshotsBackgroundInSql(sweepAdapter(store), { quietWindowMs: 0, lookIntervalMs: 0, ...options });
}

/**
 * A background pass that only looks: it records its first look at each session with old entries and replaces none of
 * them. A pass after it replaces the old entries of the sessions it finds unchanged.
 */
async function look(store: LegacyStoreFixture, options: BackgroundOptions = {}): Promise<void> {
	const looked = await background(store, options);
	assert.equal(looked.tombstonedEntries, 0, "a first look at a session replaces none of its entries");
}

async function legacyEntriesLeft(store: LegacyStoreFixture, sessionId: string): Promise<number> {
	return (await store.entries(sessionId)).filter((entry) => entry.json.type === "worktree_snapshot").length;
}

async function lease(
	store: LegacyStoreFixture,
): Promise<{ claimedAt: number | null; holder: string | null; finishedAt: number | null }> {
	const [row] = await store.rows<
		SqliteRow & { claimed_at: number | string | null; holder: string | null; finished_at: number | string | null }
	>("collection", "id = 1");
	return {
		claimedAt: nullableNumber(row?.claimed_at),
		holder: row?.holder ?? null,
		finishedAt: nullableNumber(row?.finished_at),
	};
}

async function setLease(
	store: LegacyStoreFixture,
	claimedAt: number | null,
	holder: string | null,
	finishedAt: number | null = null,
): Promise<void> {
	await store.db.run(
		`UPDATE ${store.table("collection")} SET claimed_at = ?, holder = ?, finished_at = ? WHERE id = 1`,
		claimedAt,
		holder,
		finishedAt,
	);
}

/** A store as 0.10.31 left it: one session nobody used for days, one in use, and blobs with and without pins. */
async function seedForShape(store: LegacyStoreFixture, now: number): Promise<void> {
	const oldBlobSec = secondsAgo(now, 3 * HOUR_MS);
	if (store.has("sessions")) {
		await store.session("old", iso(now - 72 * HOUR_MS));
		await store.session("recent", iso(now - 60_000));
	}
	if (store.has("entries")) {
		await store.entry("old", 1, message("m1", null, T));
		await store.entry("old", 2, legacySnapshot("w2", "m1", T, { blobs: { [hash("1")]: "x" } }));
		if (!store.shape.entriesWithoutChunks) {
			await store.entry("old", 3, legacySnapshot("w3", "w2", T, { blobs: { [hash("2")]: "x" } }), {
				chunked: true,
				chunkRows: store.has("entryChunks"),
			});
		}
		await store.entry("recent", 1, legacySnapshot("r1", null, T, { snapshot: { chain: [{ patch: hash("3") }] } }));
	}
	const withPrev = (prev: number | null): Record<string, number | null> =>
		store.shape.refsWithoutPrevSeq ? {} : { prev_seq: prev };
	if (store.has("sessionRefs")) {
		await store.insert("sessionRefs", { session_id: "old", seq: 2, snapshot_id: "snap-w2", ...withPrev(null) });
		await store.insert("sessionRefs", { session_id: "old", seq: 9, snapshot_id: "snap-w9", ...withPrev(2) });
	}
	if (store.has("sessionLinks")) await store.insert("sessionLinks", { session_id: "old", seq: 1, anchor_seq: 2 });
	if (store.has("captureHeadings"))
		await store.insert("captureHeadings", { session_id: "old", seq: 2, heading: "w2" });
	if (store.has("sessionRecords"))
		await store.insert("sessionRecords", { session_id: "old", seq: 1, hash: hash("6") });
	if (store.has("forkSegments")) await store.insert("forkSegments", { session_id: "fork", idx: 0, source_id: "old" });
	if (store.has("forkLineage")) await store.insert("forkLineage", { session_id: "fork", parent_id: "old" });
	if (store.has("blobs")) {
		for (const digit of ["1", "3", "4", "5", "6", "9"]) {
			await store.blob(hash(digit), oldBlobSec, store.has("blobChunks") ? 1 : 0);
		}
	}
	if (store.has("runRefs")) await store.insert("runRefs", { run_id: "r", hash: hash("4") });
	if (store.has("runState")) await store.insert("runState", { run_id: "r", seq: 1 });
	if (store.has("carriedRefs")) await store.insert("carriedRefs", { owner: "o", hash: hash("5") });
	if (store.has("sources"))
		await store.insert("sources", { source: "journal-events", watermark: 1, backfilled_through: 1 });
}

/** Older installs and partial stores lack some 0.10.31 tables or columns; the sweep works with what is there. */
export const legacySchemaShapes: readonly { readonly name: string; readonly shape: LegacySchemaShape }[] = [
	{ name: "every table", shape: {} },
	{ name: "entries without a chunks column", shape: { entriesWithoutChunks: true } },
	{ name: "chunked entries without a chunk table", shape: { without: ["entryChunks"] } },
	{
		name: "no snapshot index tables",
		shape: { without: ["captureHeadings", "sessionRecords", "sessionRefs", "sessionLinks"] },
	},
	{ name: "snapshot refs without a previous-entry column", shape: { refsWithoutPrevSeq: true } },
	{ name: "no fork tables", shape: { without: ["forkSegments", "forkLineage"] } },
	{ name: "sessions without a cached summary", shape: { sessionsWithout: ["summary_state"] } },
	{ name: "sessions without a revision", shape: { sessionsWithout: ["revision"] } },
	{ name: "sessions with neither summary nor revision", shape: { sessionsWithout: ["summary_state", "revision"] } },
	{ name: "entries without a sessions table", shape: { without: ["sessions", "forkSegments", "forkLineage"] } },
	{ name: "blobs without a chunk table", shape: { without: ["blobChunks"] } },
	{ name: "blobs without any reference table", shape: { without: ["sessionRecords", "runRefs", "carriedRefs"] } },
	{ name: "run tables without a blob table", shape: { without: ["blobs", "blobChunks"] } },
	{ name: "no collection lease table", shape: { without: ["collection"] } },
	{ name: "no index sources table", shape: { without: ["sources"] } },
	{ name: "no snapshot link table", shape: { without: ["sessionLinks"] } },
	{
		name: "snapshot tables only",
		shape: { without: ["sessions", "entries", "entryChunks", "captureHeadings", "forkSegments", "forkLineage"] },
	},
	{
		name: "a store created after the snapshot tables went away",
		shape: {
			without: [
				"sessionRecords",
				"sessionRefs",
				"sessionLinks",
				"blobs",
				"blobChunks",
				"runRefs",
				"runState",
				"carriedRefs",
				"collection",
				"sources",
			],
		},
	},
	{
		name: "an empty database",
		shape: {
			without: [
				"sessions",
				"entries",
				"entryChunks",
				"captureHeadings",
				"forkSegments",
				"forkLineage",
				"sessionRecords",
				"sessionRefs",
				"sessionLinks",
				"blobs",
				"blobChunks",
				"runRefs",
				"runState",
				"carriedRefs",
				"collection",
				"sources",
			],
		},
	},
];

const NOTHING_TO_DO = {
	tombstonedEntries: 0,
	sessionsTouched: 0,
	deletedBlobs: 0,
	touchedSessionIds: [],
	scannedRows: 0,
	done: true,
};

/** Sweeps a store of the given shape end to end and checks what each part of it should look like afterwards. */
export async function sweepStoreOfShape(open: OpenLegacyStore, shape: LegacySchemaShape): Promise<void> {
	const store = await open(shape);
	const now = Date.now();
	await seedForShape(store, now);
	const adapter = sweepAdapter(store);
	const blobsBefore = store.has("blobs") ? await store.blobHashes() : [];

	const sweep = () =>
		sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: now, quietWindowMs: 0, lookIntervalMs: 0 });
	if (store.has("entries")) {
		assert.equal((await sweep()).tombstonedEntries, 0, "a first look replaces no entry");
		// Someone uses the recent session after that look; the old one stays as it was.
		await store.entry("recent", 2, message("r2", "r1", T));
	}
	const first = await sweep();
	const direct = await sweepLegacySessionInSql(adapter, "old");

	if (!store.has("entries")) {
		assert.deepEqual(direct, { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0, touchedSessionIds: [] });
		if (!store.has("blobs")) {
			assert.deepEqual(first, NOTHING_TO_DO);
			return;
		}
		assert.equal(first.tombstonedEntries, 0);
		assert.equal(first.deletedBlobs, 3, "with no entries to walk, old blobs nothing pins go");
		assert.deepEqual(await store.blobHashes(), [hash("4"), hash("5"), hash("6")]);
		return;
	}

	const hasSessions = store.has("sessions");
	assert.equal(first.tombstonedEntries, store.shape.entriesWithoutChunks ? 1 : 2);
	assert.deepEqual(first.touchedSessionIds, hasSessions ? ["old"] : []);
	assert.equal(direct.tombstonedEntries, 0);
	assert.deepEqual(await store.entryAt("old", 1), message("m1", null, T));
	assert.deepEqual(await store.entryAt("old", 2), tombstone("w2", "m1", T));
	assert.equal(await isLegacyAt(store, "recent", 1), true, "a session used since the last look keeps its entry");
	if (store.has("blobs")) {
		assert.deepEqual(await store.blobHashes(), blobsBefore, "no blob goes while a walk left an old entry in place");
	}
	if (hasSessions) {
		const old = await store.sessionRow("old");
		if (!store.shape.sessionsWithout?.includes("revision")) assert.notEqual(old?.revision, "rev-old");
		if (!store.shape.sessionsWithout?.includes("summary_state")) {
			assert.deepEqual(JSON.parse(old?.summaryState ?? "null"), { version: 1, epoch: "epoch-old" });
		}
	}
	if (store.has("sessionRefs")) {
		assert.deepEqual(
			await seqs(store, "sessionRefs", "old"),
			[9],
			"a ref row naming no old entry waits for a clean walk",
		);
		if (!store.shape.refsWithoutPrevSeq) {
			const [left] = await store.rows<SqliteRow & { prev_seq: number | null }>("sessionRefs", "session_id = 'old'");
			assert.equal(left?.prev_seq, null);
		}
	}

	const later = await sweep();
	assert.equal(later.tombstonedEntries, 1);
	assert.equal(await legacyEntriesLeft(store, "old"), 0);
	assert.equal(await legacyEntriesLeft(store, "recent"), 0);
	if (store.has("blobs")) {
		const blobs = await store.blobHashes();
		assert.equal(blobs.includes(hash("9")), false, "an old blob nothing pins goes after a clean walk");
		if (store.has("runRefs")) assert.equal(blobs.includes(hash("4")), true, "kept: a run refers to it");
		if (store.has("carriedRefs")) assert.equal(blobs.includes(hash("5")), true, "kept: a carried ref refers to it");
		if (store.has("sessionRecords")) assert.equal(blobs.includes(hash("6")), true, "kept: a record refers to it");
		if (store.has("blobChunks")) {
			const chunkHashes = (await store.rows<SqliteRow & { hash: string }>("blobChunks")).map((row) => row.hash);
			assert.deepEqual([...new Set(chunkHashes)].sort(), blobs);
		}
	}
}

/** What the budgeted background pass deletes, what it keeps, and how concurrent passes share the store. */
export const legacyBackgroundSweepCases: readonly LegacySweepCase[] = [
	{
		name: "once a walk leaves no old entry it deletes only old blobs nothing pins, with their chunks, then drops pins that name no old entry",
		async run(open) {
			const store = await open();
			const now = Date.now();
			const oldSec = secondsAgo(now, 3 * HOUR_MS);
			await store.session("old", iso(now - 72 * HOUR_MS));
			await store.entry("old", 1, legacySnapshot("o1", null, T, { snapshot: { chain: [{ patch: hash("a") }] } }));
			await store.entry("old", 2, legacySnapshot("o2", "o1", T, { blobs: { [hash("b")]: "x" } }), { chunked: true });
			await store.entry("old", 3, message("m3", "o2", T));
			await store.session("indexed", iso(now - 48 * HOUR_MS));
			await store.entry("indexed", 1, message("i1", null, T));
			await store.insert("sessionRecords", { session_id: "indexed", seq: 1, hash: hash("f") });
			await store.insert("runRefs", { run_id: "run", hash: hash("7") });
			await store.insert("carriedRefs", { owner: "owner", hash: hash("8") });
			for (const digit of ["a", "b", "f", "7", "8"]) await store.blob(hash(digit), oldSec);
			await store.blob(hash("9"), oldSec, 2);
			await store.blob(hash("0"), secondsAgo(now, 10 * 60_000));
			await store.blob(hash("e"), 0, 1);
			const indexed = await store.sessionRow("indexed");
			await look(store, { nowMs: now });

			const first = await background(store, { nowMs: now });

			assert.deepEqual(first, {
				tombstonedEntries: 2,
				sessionsTouched: 1,
				deletedBlobs: 3,
				touchedSessionIds: ["old"],
				scannedRows: 4,
				done: false,
			});
			assert.deepEqual(
				await store.blobHashes(),
				["0", "7", "8", "e", "f"].map((digit) => hash(digit)),
			);
			assert.equal(await store.count("blobChunks", "hash = ?", hash("9")), 0);
			assert.equal(await store.count("blobChunks", "hash = ?", hash("e")), 1);
			const [stamped] = await store.rows<SqliteRow & { created_at: number | string }>(
				"blobs",
				"hash = ?",
				hash("e"),
			);
			assert.ok(
				Number(stamped?.created_at) >= secondsAgo(now, 60_000),
				"a blob of unknown age gets the current time",
			);
			assert.deepEqual(await store.sessionRow("indexed"), indexed);

			const second = await background(store, { nowMs: now });
			assert.equal(second.deletedBlobs, 3, "pins that name no old entry are dropped after the clean walk");
			assert.deepEqual(await store.blobHashes(), [hash("0"), hash("e")]);
			const shortGrace = await background(store, { nowMs: now, graceSeconds: 60 });
			assert.equal(shortGrace.deletedBlobs, 1);
			assert.deepEqual(await store.blobHashes(), [hash("e")]);
		},
	},
	{
		name: "measures the grace from the start of the last clean walk, to the second",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await store.session("s", iso(now - 72 * HOUR_MS));
			await store.entry("s", 1, message("m1", null, T));
			const adapter = sweepAdapter(store);
			const walk = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: now, maxBlobsPerPass: 0 });
			assert.equal(walk.deletedBlobs, 0);
			const startedAt = (await adapter.readState()).clean?.startedAt;
			assert.ok(startedAt !== undefined, "the walk ended clean");
			await store.blob(hash("1"), startedAt - 61);
			await store.blob(hash("2"), startedAt - 60);
			await store.blob(hash("3"), startedAt);
			await store.blob(hash("4"), startedAt + 1);

			const minute = await sweepLegacySnapshotsBackgroundInSql(adapter, {
				nowMs: now,
				graceSeconds: 60,
				maxScanPages: 0,
			});
			assert.equal(minute.deletedBlobs, 1);
			assert.deepEqual(await store.blobHashes(), [hash("2"), hash("3"), hash("4")]);

			const none = await sweepLegacySnapshotsBackgroundInSql(adapter, {
				nowMs: now,
				graceSeconds: 0,
				maxScanPages: 0,
			});
			assert.equal(none.deletedBlobs, 2);
			assert.deepEqual(await store.blobHashes(), [hash("4")]);
		},
	},
	{
		name: "deletes old blobs oldest first, no more than its per-pass budget",
		async run(open) {
			const store = await open();
			const now = Date.now();
			const digits = ["5", "4", "3", "2", "1"];
			for (const [index, digit] of digits.entries()) {
				await store.blob(hash(digit), secondsAgo(now, (10 - index) * HOUR_MS));
			}
			const pass = async () => (await background(store, { nowMs: now, maxBlobsPerPass: 2 })).deletedBlobs;

			assert.equal(await pass(), 2);
			assert.deepEqual(await store.blobHashes(), [hash("1"), hash("2"), hash("3")]);
			assert.equal(await pass(), 2);
			assert.equal(await pass(), 1);
			assert.equal(await pass(), 0);
			assert.deepEqual(await store.blobHashes(), []);
		},
	},
	{
		name: "pinned blobs older than the unpinned ones do not use up the per-pass budget",
		async run(open) {
			const store = await open();
			const now = Date.now();
			const pinned = Array.from({ length: 130 }, (_, index) => index.toString(16).padStart(64, "0"));
			const orphans = [`${"f".repeat(63)}0`, "f".repeat(64)];
			for (const blobHash of pinned) {
				await store.blob(blobHash, secondsAgo(now, 6 * HOUR_MS));
				await store.insert("runRefs", { run_id: "run", hash: blobHash });
			}
			await store.insert("sessionRecords", { session_id: "elsewhere", seq: 1, hash: pinned[0]! });
			for (const blobHash of orphans) await store.blob(blobHash, secondsAgo(now, 5 * HOUR_MS));

			const result = await background(store, { nowMs: now, maxBlobsPerPass: 2 });

			assert.equal(result.deletedBlobs, 2);
			assert.deepEqual(await store.blobHashes(), pinned);
		},
	},
	{
		name: "a walk spread over passes keeps its place, and blobs go only when it has reached the end",
		async run(open) {
			for (const shape of [{}, { without: ["sources"] }] as const) {
				const store = await open(shape);
				const now = Date.now();
				await seedSession(
					store,
					"s",
					[legacySnapshot("w1", null, T), message("m2", "w1", T), message("m3", "m2", T)],
					iso(now - 72 * HOUR_MS),
				);
				await store.blob(hash("9"), secondsAgo(now, 3 * HOUR_MS));
				await look(store, { nowMs: now });
				const steps: (number | boolean | undefined)[][] = [];
				for (let pass = 0; pass < 5; pass += 1) {
					const result = await background(store, { nowMs: now, scanPageSize: 1, maxScanPages: 1 });
					steps.push([result.scannedRows, result.tombstonedEntries, result.deletedBlobs, result.done]);
				}

				assert.deepEqual(steps, [
					[1, 1, 0, false],
					[1, 0, 0, false],
					[1, 0, 0, false],
					[0, 0, 1, true],
					[0, 0, 0, true],
				]);
			}
		},
	},
	{
		name: "an old entry left in place early in a walk keeps every blob even when later pages leave none",
		async run(open) {
			for (const shape of [{}, { without: ["sources"] }] as const) {
				const store = await open(shape);
				const now = Date.now();
				await store.session("recent", iso(now - 60_000));
				await store.session("old", iso(now - 72 * HOUR_MS));
				await store.entry("recent", 1, legacySnapshot("r1", null, T));
				await store.entry("old", 1, legacySnapshot("o1", null, T));
				await store.entry("old", 2, message("m2", "o1", T));
				await store.blob(hash("9"), secondsAgo(now, 3 * HOUR_MS));
				await look(store, { nowMs: now });
				// Someone uses the recent session after that look; the old one stays as it was.
				await store.entry("recent", 2, message("r2", "r1", T));

				// One walk, a row per pass: the recent session is looked at again and left, the old one is cleared.
				let deleted = 0;
				for (let pass = 0; pass < 5; pass += 1) {
					deleted += (await background(store, { nowMs: now, scanPageSize: 1, maxScanPages: 1 })).deletedBlobs;
				}
				assert.equal(deleted, 0);
				assert.equal(await legacyEntriesLeft(store, "old"), 0);
				assert.equal(await legacyEntriesLeft(store, "recent"), 1);

				let tombstonedLater = 0;
				let deletedLater = 0;
				for (let pass = 0; pass < 3; pass += 1) {
					const later = await background(store);
					tombstonedLater += later.tombstonedEntries;
					deletedLater += later.deletedBlobs;
				}
				assert.equal(tombstonedLater, 1);
				assert.equal(deletedLater, 1);
			}
		},
	},
	{
		name: "a session is cleared once a later look finds it and its forks unchanged, whatever times its writers recorded",
		async run(open) {
			const store = await open();
			const now = Date.now();
			// Writers whose clocks run a day ahead of this machine's and a day behind it.
			await seedSession(store, "ahead", [legacySnapshot("a1", null, T)], iso(now + 26 * HOUR_MS));
			await seedSession(store, "behind", [legacySnapshot("b1", null, T)], iso(now - 26 * HOUR_MS));
			await seedSession(store, "active", [legacySnapshot("c1", null, T)], iso(now - 26 * HOUR_MS));
			const daily = (nowMs: number) =>
				sweepLegacySnapshotsBackgroundInSql(sweepAdapter(store), {
					nowMs,
					quietWindowMs: LEGACY_SWEEP_QUIET_WINDOW_MS,
				});

			// With a day's window and this machine's clock a day ahead, neither the first look nor one moments later, with
			// the clock moved on another day, replaces anything: no day has passed between the looks.
			assert.equal((await daily(now + 26 * HOUR_MS)).tombstonedEntries, 0);
			assert.equal((await daily(now + 52 * HOUR_MS)).tombstonedEntries, 0);

			// The active session's writer, its clock a day behind, adds an entry and stamps the session with that time.
			await store.entry("active", 2, legacySnapshot("c2", "c1", iso(now - 26 * HOUR_MS)));
			await store.touchSession("active", iso(now - 26 * HOUR_MS));
			const next = await background(store, { nowMs: now + 26 * HOUR_MS });
			assert.deepEqual([...(next.touchedSessionIds ?? [])].sort(), ["ahead", "behind"]);
			assert.equal(await legacyEntriesLeft(store, "active"), 2, "a session written since the last look is kept");

			const after = await background(store, { nowMs: now + 26 * HOUR_MS });
			assert.deepEqual(after.touchedSessionIds, ["active"]);
		},
	},
	{
		name: "a 0.10.31 client writing throughout keeps every old entry, while the sweeping machine's clock runs a day ahead",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await seedSession(store, "live", [legacySnapshot("l1", null, T)], iso(now - 26 * HOUR_MS));
			let tombstoned = 0;
			for (let pass = 0; pass < 6; pass += 1) {
				// Each pass by a sweeper whose clock is 26 hours ahead and moves on an hour a pass; no look interval.
				const result = await sweepLegacySnapshotsBackgroundInSql(sweepAdapter(store), {
					nowMs: now + (26 + pass) * HOUR_MS,
					lookIntervalMs: 0,
				});
				tombstoned += result.tombstonedEntries;
				// The older client, its clock 26 hours behind, keeps writing to the session between passes.
				const at = iso(now - 26 * HOUR_MS + pass * 60_000);
				await store.entry("live", pass + 2, legacySnapshot(`l${pass + 2}`, `l${pass + 1}`, at));
				await store.touchSession("live", at);
			}
			assert.equal(tombstoned, 0);
			assert.equal(await legacyEntriesLeft(store, "live"), 7);
		},
	},
	{
		name: "a rewrite that keeps the latest entry and modification time but moves the revision counts as a change",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await seedSession(store, "s", [legacySnapshot("s1", null, T)], iso(now - 72 * HOUR_MS));
			await look(store, { nowMs: now });
			// The older client rewrites the session in place: same entries, same recorded time, a new revision.
			await store.db.run(`UPDATE ${store.table("sessions")} SET revision = ? WHERE id = ?`, "rewritten", "s");

			assert.equal((await background(store)).tombstonedEntries, 0, "the rewrite reset the session's mark");
			assert.equal((await background(store)).tombstonedEntries, 1);
		},
	},
	{
		name: "an entry written in place of the one a pass read, before the pass rewrites it, is left as it is",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await seedSession(
				store,
				"s",
				[legacySnapshot("s1", null, T), legacySnapshot("s2", "s1", T)],
				iso(now - 72 * HOUR_MS),
			);
			const replacement = legacySnapshot("s1-again", null, T, { snapshotId: "snap-new" });
			// Right before the pass rewrites the first entry it read, another entry is written in its place.
			let replaced = false;
			const replaceFirst = async (tx: SqliteExecutor) => {
				replaced = true;
				await tx.run(
					`UPDATE ${store.table("entries")} SET entry_id = ?, entry_json = ? WHERE session_id = ? AND seq = ?`,
					"s1-again",
					JSON.stringify(replacement),
					"s",
					1,
				);
			};
			const hookedTx = (tx: SqliteExecutor): SqliteExecutor => ({
				exec: (sql) => tx.exec(sql),
				get: (sql, ...params) => tx.get(sql, ...params),
				all: (sql, ...params) => tx.all(sql, ...params),
				run: async (sql, ...params) => {
					if (!replaced && sql.startsWith(`UPDATE ${store.table("entries")} SET entry_json`))
						await replaceFirst(tx);
					return tx.run(sql, ...params);
				},
			});
			const hookedDb: SqliteDatabase = Object.assign(Object.create(Object.getPrototypeOf(store.db)), store.db, {
				transaction: <R>(fn: (tx: SqliteExecutor) => Promise<R>, options?: SqliteTransactionOptions) =>
					store.db.transaction((tx) => fn(hookedTx(tx)), options),
			});
			const hooked = createLegacySqlSweepAdapter(hookedDb, { prefix: store.prefix });
			// The first look, by the same process as the pass.
			assert.equal(
				(await sweepLegacySnapshotsBackgroundInSql(hooked, { quietWindowMs: 0, lookIntervalMs: 0 }))
					.tombstonedEntries,
				0,
			);

			const result = await sweepLegacySnapshotsBackgroundInSql(hooked, { quietWindowMs: 0, lookIntervalMs: 0 });
			assert.equal(replaced, true);
			assert.equal(result.tombstonedEntries, 1, "only the entry still as read is replaced");
			assert.deepEqual(await store.entryAt("s", 1), replacement);
			assert.deepEqual(await store.entryAt("s", 2), tombstone("s2", "s1", T));
		},
	},
	{
		name: "a long entry written in place of the one a pass read, with the same id and number of chunks, keeps its chunks",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await store.session("s", iso(now - 72 * HOUR_MS));
			await store.entry("s", 1, legacySnapshot("s1", null, T, { big: "a".repeat(80) }), { chunked: true });
			await store.entry("s", 2, legacySnapshot("s2", "s1", T));
			// Same id and parent, so the same stub in the entry's row, and two chunks again; only the chunks differ.
			const replacement = legacySnapshot("s1", null, T, { snapshotId: "snap-new", big: "b".repeat(80) });
			const full = Buffer.from(JSON.stringify(replacement), "utf8");
			const middle = Math.floor(full.byteLength / 2);
			// Between the pass's read and its rewrite of the first entry, a writer replaces that entry.
			let replaced = false;
			const replaceFirst = async (tx: SqliteExecutor) => {
				replaced = true;
				await tx.run(`UPDATE ${store.table("entries")} SET chunks = 2 WHERE session_id = ? AND seq = ?`, "s", 1);
				await tx.run(`DELETE FROM ${store.table("entryChunks")} WHERE session_id = ? AND seq = ?`, "s", 1);
				for (const [idx, part] of [full.subarray(0, middle), full.subarray(middle)].entries()) {
					await tx.run(
						`INSERT INTO ${store.table("entryChunks")} (session_id, seq, idx, data) VALUES (?, ?, ?, ?)`,
						"s",
						1,
						idx,
						new Uint8Array(part),
					);
				}
			};
			const entries = store.table("entries");
			const touchesEntry = (sql: string) =>
				sql.startsWith(`UPDATE ${entries} SET entry_json`) ||
				sql.startsWith(`SELECT entry_id, entry_json, chunks FROM ${entries}`);
			const hookedTx = (tx: SqliteExecutor): SqliteExecutor => ({
				exec: (sql) => tx.exec(sql),
				get: async (sql, ...params) => {
					if (!replaced && touchesEntry(sql)) await replaceFirst(tx);
					return tx.get(sql, ...params);
				},
				all: (sql, ...params) => tx.all(sql, ...params),
				run: async (sql, ...params) => {
					if (!replaced && touchesEntry(sql)) await replaceFirst(tx);
					return tx.run(sql, ...params);
				},
			});
			const hookedDb: SqliteDatabase = Object.assign(Object.create(Object.getPrototypeOf(store.db)), store.db, {
				transaction: <R>(fn: (tx: SqliteExecutor) => Promise<R>, options?: SqliteTransactionOptions) =>
					store.db.transaction((tx) => fn(hookedTx(tx)), options),
			});
			const hooked = createLegacySqlSweepAdapter(hookedDb, { prefix: store.prefix });
			const pass = () => sweepLegacySnapshotsBackgroundInSql(hooked, { quietWindowMs: 0, lookIntervalMs: 0 });
			assert.equal((await pass()).tombstonedEntries, 0, "the first look");

			const result = await pass();
			assert.equal(replaced, true);
			assert.equal(result.tombstonedEntries, 1, "only the entry still as read is replaced");
			assert.deepEqual(await store.entryAt("s", 1), { type: "worktree_snapshot", id: "s1", parentId: null });
			const chunks = await store.rows<SqliteRow & { idx: number | string; data: Uint8Array }>(
				"entryChunks",
				"session_id = ? AND seq = ?",
				"s",
				1,
			);
			const written = chunks
				.sort((a, b) => Number(a.idx) - Number(b.idx))
				.map((chunk) => Buffer.from(chunk.data).toString("utf8"))
				.join("");
			assert.deepEqual(JSON.parse(written), replacement);
			assert.deepEqual(await store.entryAt("s", 2), tombstone("s2", "s1", T));
		},
	},
	{
		name: "a session is cleared once the quiet window has passed on the database clock between two looks that find it unchanged",
		async run(open) {
			const store = await open();
			await seedSession(store, "s", [legacySnapshot("s1", null, T)], iso(Date.now()));
			const pass = async () =>
				(
					await sweepLegacySnapshotsBackgroundInSql(sweepAdapter(store), {
						quietWindowMs: 2_000,
						lookIntervalMs: 0,
					})
				).tombstonedEntries;

			assert.equal(await pass(), 0);
			assert.equal(await pass(), 0, "less than the window since the first look");
			await new Promise((resolve) => setTimeout(resolve, 3_100));
			assert.equal(await pass(), 1);
		},
	},
	{
		name: "keeps the old blobs an older client re-uses while a pass deletes, and keeps them while its entry stays",
		async run(open) {
			const store = await open();
			const now = Date.now();
			const oldSec = secondsAgo(now, 3 * HOUR_MS);
			await store.session("old", iso(now - 72 * HOUR_MS));
			await store.entry("old", 1, legacySnapshot("o1", null, T, { blobs: { [hash("1")]: "x" } }));
			await store.session("writer", iso(now - 72 * HOUR_MS));
			await store.messages("writer", 1, 3, T);
			for (const digit of ["1", "5", "9"]) await store.blob(hash(digit), oldSec);
			await look(store, { nowMs: now });
			const base = sweepAdapter(store);
			let wrote = false;
			const adapter: LegacySweepSqlAdapter = {
				...base,
				async deleteUnreferencedBlobs(options) {
					if (!wrote) {
						wrote = true;
						await store.db.run(
							`UPDATE ${store.table("blobs")} SET created_at = ? WHERE hash = ?`,
							Math.floor(Date.now() / 1000),
							hash("5"),
						);
						await store.entry("writer", 4, legacySnapshot("w4", "writer-m3", T, { blobs: { [hash("5")]: "x" } }));
						await store.touchSession("writer", new Date().toISOString());
					}
					return base.deleteUnreferencedBlobs(options);
				},
			};

			const result = await sweepLegacySnapshotsBackgroundInSql(adapter, {
				nowMs: now,
				quietWindowMs: 0,
				lookIntervalMs: 0,
			});
			assert.equal(result.tombstonedEntries, 1);
			assert.equal(result.deletedBlobs, 2);
			assert.deepEqual(await store.blobHashes(), [hash("5")]);

			const next = await background(store, { nowMs: now });
			assert.equal(next.deletedBlobs, 0);
			assert.equal(await legacyEntriesLeft(store, "writer"), 1, "the writer's session got its first look only now");
			assert.deepEqual(await store.blobHashes(), [hash("5")]);
		},
	},
	{
		name: "while another sweeper holds a fresh lease the pass still clears old entries but deletes no blob",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await seedSession(store, "old", [legacySnapshot("o1", null, T)], iso(now - 72 * HOUR_MS));
			await store.blob(hash("9"), secondsAgo(now, 3 * HOUR_MS));
			const claimedAt = Math.floor(now / 1000);
			await setLease(store, claimedAt, "other-host");
			await look(store, { nowMs: now });

			const result = await background(store, { nowMs: now });

			assert.deepEqual(result, {
				tombstonedEntries: 1,
				sessionsTouched: 1,
				deletedBlobs: 0,
				touchedSessionIds: ["old"],
				scannedRows: 1,
				done: false,
			});
			assert.deepEqual(await store.blobHashes(), [hash("9")]);
			assert.deepEqual(await lease(store), { claimedAt, holder: "other-host", finishedAt: null });
		},
	},
	{
		name: "takes over a lease older than its time to live and releases it when the pass ends",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await store.blob(hash("9"), secondsAgo(now, 3 * HOUR_MS));
			await setLease(store, Math.floor(now / 1000) - 301, "crashed-host");
			const adapter = sweepAdapter(store);

			const result = await sweepLegacySnapshotsBackgroundInSql(adapter, { nowMs: now });

			assert.equal(result.deletedBlobs, 1);
			const released = await lease(store);
			assert.equal(released.claimedAt, null);
			assert.equal(released.holder, null);
			assert.ok((released.finishedAt ?? 0) >= Math.floor(now / 1000) - 1);
			assert.equal(await adapter.tryAcquireCollectionLease?.("next", 300), true);
		},
	},
	{
		name: "gives the collection lease to one holder at a time and lets only that holder release it",
		async run(open) {
			const store = await open();
			const adapter = sweepAdapter(store);
			const acquire = (owner: string) => adapter.tryAcquireCollectionLease?.(owner, 300);
			const nowSec = () => Math.floor(Date.now() / 1000);

			assert.equal(await acquire("a"), true);
			assert.equal(await acquire("b"), false);
			await adapter.releaseCollectionLease?.("b");
			assert.equal(await acquire("c"), false);
			await adapter.releaseCollectionLease?.("a");
			assert.equal(await acquire("c"), true);
			await setLease(store, nowSec() - 299, "c");
			assert.equal(await acquire("d"), false);
			await setLease(store, nowSec() - 400, "c");
			assert.equal(await acquire("d"), true);
			await setLease(store, nowSec(), "d", nowSec());
			assert.equal(await acquire("e"), true, "a holder that recorded its finish no longer holds the lease");
		},
	},
	{
		name: "a pass whose lease was taken over while it ran does not release the new holder's lease",
		async run(open) {
			const store = await open();
			const now = Date.now();
			for (const digit of ["8", "9"]) await store.blob(hash(digit), secondsAgo(now, 3 * HOUR_MS));
			const base = sweepAdapter(store);
			let finishFirst!: () => void;
			const firstFinished = new Promise<void>((resolve) => {
				finishFirst = resolve;
			});
			let secondDeleting!: () => void;
			const secondInDelete = new Promise<void>((resolve) => {
				secondDeleting = resolve;
			});
			let observerGotLease: boolean | undefined;
			let secondWaited = false;
			const second: LegacySweepSqlAdapter = {
				...base,
				async deleteUnreferencedBlobs(options) {
					if (!secondWaited) {
						secondWaited = true;
						secondDeleting();
						await firstFinished;
						observerGotLease = await base.tryAcquireCollectionLease?.("observer", 300);
					}
					return base.deleteUnreferencedBlobs(options);
				},
			};
			let secondRun: Promise<LegacySqlSweepResult> | undefined;
			let firstTookOver = false;
			const first: LegacySweepSqlAdapter = {
				...base,
				async deleteUnreferencedBlobs(options) {
					if (!firstTookOver) {
						firstTookOver = true;
						await store.db.run(`UPDATE ${store.table("collection")} SET claimed_at = 1 WHERE id = 1`);
						secondRun = sweepLegacySnapshotsBackgroundInSql(second, { nowMs: now });
						await secondInDelete;
					}
					return base.deleteUnreferencedBlobs(options);
				},
			};

			const firstResult = await sweepLegacySnapshotsBackgroundInSql(first, { nowMs: now });
			finishFirst();
			const secondResult = await secondRun;

			assert.equal(observerGotLease, false);
			assert.equal(firstResult.deletedBlobs + (secondResult?.deletedBlobs ?? 0), 2);
			assert.deepEqual(await store.blobHashes(), []);
		},
	},
	{
		name: "keeps old run bookkeeping while old entries remain and clears it after a clean walk",
		async run(open) {
			for (const linkRows of [true, false]) {
				const store = await open();
				const now = Date.now();
				await seedSession(store, "quiet", [legacySnapshot("q1", null, T)], iso(now - HOUR_MS));
				await store.insert("sessionRecords", { session_id: "quiet", seq: 1, hash: hash("6") });
				await store.insert("runRefs", { run_id: "run", hash: hash("7") });
				await store.insert("runState", { run_id: "run", seq: 1 });
				await store.insert("carriedRefs", { owner: "owner", hash: hash("8") });
				for (const digit of ["6", "7", "8"]) await store.blob(hash(digit), secondsAgo(now, 3 * HOUR_MS), 1);
				await store.insert("sources", { source: "session-entries", watermark: 3, backfilled_through: 3 });
				await store.insert("sources", { source: "journal-events", watermark: 5, backfilled_through: 5 });
				if (linkRows) await store.insert("sessionLinks", { session_id: "quiet", seq: 2, anchor_seq: null });
				const bookkeeping = async () => ({
					runRefs: await store.count("runRefs"),
					runState: await store.count("runState"),
					carriedRefs: await store.count("carriedRefs"),
					sources: (await store.rows<SqliteRow & { source: string }>("sources"))
						.map((row) => row.source)
						.filter((source) => source === "session-entries" || source === "journal-events")
						.sort(),
				});

				const first = await background(store, { nowMs: now });
				assert.equal(first.deletedBlobs, 0);
				assert.deepEqual(await bookkeeping(), {
					runRefs: 1,
					runState: 1,
					carriedRefs: 1,
					sources: ["journal-events", "session-entries"],
				});

				await sweepLegacySessionInSql(sweepAdapter(store), "quiet");
				const second = await background(store, { nowMs: now });
				assert.equal(second.deletedBlobs, 1);
				assert.deepEqual(await bookkeeping(), {
					runRefs: 0,
					runState: 0,
					carriedRefs: 0,
					sources: linkRows ? ["session-entries"] : [],
				});

				const third = await background(store, { nowMs: now });
				assert.equal(third.deletedBlobs, 2);
				assert.equal(third.done, true);
				assert.equal(await store.count("blobChunks"), 0);
				let idle = await background(store, { nowMs: now });
				for (let pass = 0; pass < 3 && idle.scannedRows !== 0; pass += 1) {
					assert.equal(idle.tombstonedEntries + idle.deletedBlobs, 0);
					assert.equal(idle.done, true);
					idle = await background(store, { nowMs: now });
				}
				assert.deepEqual(idle, NOTHING_TO_DO, "once nothing old is stored, a pass reads no old rows");
			}
		},
	},
	{
		name: "clears chunk rows left without their blob once nothing old is stored",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await store.insert("blobChunks", { hash: hash("4"), idx: 0, data: new Uint8Array(1) });

			const result = await background(store, { nowMs: now });

			assert.equal(result.done, true);
			assert.equal(await store.count("blobChunks"), 0);
		},
	},
	{
		name: "deletes more than one batch of old blobs in a single pass",
		async run(open) {
			const store = await open();
			const now = Date.now();
			for (let index = 0; index < 300; index += 1) {
				await store.blob(index.toString(16).padStart(64, "0"), secondsAgo(now, 3 * HOUR_MS));
			}

			const result = await background(store, { nowMs: now });

			assert.equal(result.deletedBlobs, 300);
			assert.deepEqual(await store.blobHashes(), []);
		},
	},
	{
		name: "clears old entries whose session row is gone, and those of a parent whose fork was last used long ago",
		async run(open) {
			const store = await open();
			const now = Date.now();
			await store.entry("orphaned", 1, legacySnapshot("o1", null, T));
			await seedSession(store, "parent", [legacySnapshot("p1", null, T)], iso(now - 72 * HOUR_MS));
			await store.session("old-fork", iso(now - 48 * HOUR_MS));
			await store.insert("forkSegments", { session_id: "old-fork", idx: 0, source_id: "parent" });
			await seedSession(store, "busy", [legacySnapshot("b1", null, T)], iso(now - 72 * HOUR_MS));
			await store.session("new-fork", iso(now - 60_000));
			await store.insert("forkSegments", { session_id: "new-fork", idx: 0, source_id: "busy" });
			await look(store, { nowMs: now });
			// The fork of "busy" is used after that look: a reader of its entries.
			await store.touchSession("new-fork", iso(now - 72 * HOUR_MS));

			const result = await background(store, { nowMs: now });

			assert.equal(await legacyEntriesLeft(store, "orphaned"), 0);
			assert.equal(await legacyEntriesLeft(store, "parent"), 0);
			assert.equal(await legacyEntriesLeft(store, "busy"), 1, "a fork used since the last look still reads it");
			assert.equal(result.tombstonedEntries, 2);
		},
	},
	{
		name: "counts and clears old entries of several sessions met on the same page",
		async run(open) {
			const store = await open();
			const now = Date.now();
			for (const id of ["a", "b", "c"])
				await seedSession(store, id, [legacySnapshot(`${id}1`, null, T)], iso(now - 72 * HOUR_MS));
			await look(store, { nowMs: now });

			const result = await background(store, { nowMs: now, scanPageSize: 2, maxScanPages: 1 });

			assert.equal(result.tombstonedEntries, 2);
			assert.equal(result.sessionsTouched, 2);
			assert.deepEqual([...(result.touchedSessionIds ?? [])].sort(), ["a", "b"]);
			assert.equal(result.scannedRows, 2);
		},
	},
];
