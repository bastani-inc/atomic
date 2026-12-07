/**
 * The background pass over pre-0.11 snapshot data in a SQL store decides a session is quiet, and clears its old
 * snapshot entries, only once a look at least the quiet window after the first one finds it unchanged; on SQLite two
 * looks of this process, at least the look interval apart on its monotonic clock, must also have found it unchanged.
 * These cases pin what follows from that: a session with more old entries than one transaction replaces is cleared in
 * the same pass; a first look another process recorded isn't this process's look; the look interval counts from this
 * process's first look; a walk resumes only from a place it recorded itself; the first looks go once a walk leaves no
 * old entry; a pass that didn't reach the end of its walk never says it is done; and the mark a first look records
 * is the number every Atomic build computes for the session, which every reader gets back exactly.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	type LegacyCyclePage,
	type LegacySweepSqlAdapter,
	sweepLegacySnapshotsBackgroundInSql,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type { SqliteDatabase, SqliteRow } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	HOUR_MS,
	hash,
	iso,
	type LegacySchemaShape,
	LegacyStoreFixture,
	legacySnapshot,
	message,
} from "../helpers/legacy-snapshot-fixture.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;
const T = "2026-11-01T00:00:00.000Z";

const databases: SqliteDatabase[] = [];
const directories: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const database of databases.splice(0)) await database.close();
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

async function openDatabase(path: string): Promise<SqliteDatabase> {
	const database = await openNodeSqliteDatabase(path);
	databases.push(database);
	return database;
}

/** A 0.10.31 store on a new SQLite file, and the file's path for a second process to open. */
async function openStore(shape: LegacySchemaShape = {}): Promise<{ store: LegacyStoreFixture; path: string }> {
	const directory = makeTempDirectory("atomic-legacy-quiet-");
	directories.push(directory);
	const path = join(directory, "sessions.sqlite");
	return { store: await LegacyStoreFixture.create(await openDatabase(path), shape), path };
}

/** Session `id`: a message, `old` old snapshot entries, and a message after them. */
async function sessionWithOldEntries(store: LegacyStoreFixture, id: string, old: number): Promise<void> {
	await store.session(id, iso(Date.now() - 72 * HOUR_MS));
	await store.entry(id, 1, message(`${id}-m1`, null, T));
	for (let index = 0; index < old; index += 1) {
		const seq = index + 2;
		await store.entry(id, seq, legacySnapshot(`${id}-w${seq}`, seq === 2 ? `${id}-m1` : `${id}-w${seq - 1}`, T));
	}
	await store.entry(id, old + 2, message(`${id}-m${old + 2}`, old === 0 ? `${id}-m1` : `${id}-w${old + 1}`, T));
}

async function oldEntriesLeft(store: LegacyStoreFixture, id: string): Promise<number> {
	return (await store.entries(id)).filter((entry) => entry.json.type === "worktree_snapshot").length;
}

type PassOptions = NonNullable<Parameters<typeof sweepLegacySnapshotsBackgroundInSql>[1]>;

function pass(adapter: LegacySweepSqlAdapter, options: PassOptions) {
	return sweepLegacySnapshotsBackgroundInSql(adapter, {
		quietWindowMs: DAY_MS,
		lookIntervalMs: 0,
		pauseFactor: 0,
		...options,
	});
}

const progressShapes: readonly { readonly name: string; readonly shape: LegacySchemaShape }[] = [
	{ name: "with the old progress table", shape: {} },
	{ name: "without it, keeping its place in memory", shape: { without: ["sources"] } },
	{ name: "in a sessions table without a revision column", shape: { sessionsWithout: ["revision"] } },
];

describe("a session with more old snapshot entries than one transaction replaces", () => {
	for (const { name, shape } of progressShapes) {
		test(`is cleared in one pass once it is quiet, ${name}`, async () => {
			const { store } = await openStore(shape);
			await sessionWithOldEntries(store, "s", 5);
			const adapter = createLegacySqlSweepAdapter(store.db, {});
			const now = Date.now();

			assert.equal((await pass(adapter, { nowMs: now, maxEntriesPerTransaction: 2 })).tombstonedEntries, 0);
			const quiet = await pass(adapter, { nowMs: now + DAY_MS, maxEntriesPerTransaction: 2 });
			assert.equal(quiet.tombstonedEntries, 5, "replacing the first entries doesn't make the rest wait a day");
			assert.equal(await oldEntriesLeft(store, "s"), 0);
		});
	}

	test("is cleared in one pass once it is quiet when a fork of it has a fork of its own", async () => {
		const { store } = await openStore();
		await sessionWithOldEntries(store, "s", 5);
		for (const [child, parent] of [
			["c", "s"],
			["g", "c"],
		] as const) {
			await store.session(child, iso(Date.now() - 72 * HOUR_MS));
			await store.entry(child, 1, message(`${child}-m1`, null, T));
			await store.insert("forkLineage", { session_id: child, parent_id: parent });
		}
		const adapter = createLegacySqlSweepAdapter(store.db, {});
		const now = Date.now();

		await pass(adapter, { nowMs: now, maxEntriesPerTransaction: 2 });
		const quiet = await pass(adapter, { nowMs: now + DAY_MS, maxEntriesPerTransaction: 2 });
		assert.equal(quiet.tombstonedEntries, 5);
		assert.equal(await oldEntriesLeft(store, "s"), 0);
	});
});

describe("on SQLite, this process's own looks at a session", () => {
	test("are needed besides a first look another process recorded", async () => {
		const { store, path } = await openStore();
		await sessionWithOldEntries(store, "s", 1);
		const now = Date.now();
		const first = createLegacySqlSweepAdapter(store.db, {});
		const second = createLegacySqlSweepAdapter(await openDatabase(path), {});

		await pass(first, { nowMs: now });
		assert.equal((await pass(second, { nowMs: now + DAY_MS })).tombstonedEntries, 0, "its first look of its own");
		assert.equal((await pass(second, { nowMs: now + DAY_MS })).tombstonedEntries, 1);
	});

	test("count only while the session stays as they saw it, even when another process looked since", async () => {
		const { store, path } = await openStore();
		await sessionWithOldEntries(store, "s", 1);
		const now = Date.now();
		const first = createLegacySqlSweepAdapter(store.db, {});
		const second = createLegacySqlSweepAdapter(await openDatabase(path), {});

		await pass(first, { nowMs: now });
		await store.entry("s", 4, message("s-m4", "s-m3", T));
		// The other process records its first look at the session as it is now.
		await pass(second, { nowMs: now });
		assert.equal(
			(await pass(first, { nowMs: now + DAY_MS })).tombstonedEntries,
			0,
			"this process last saw the session before it changed",
		);
		assert.equal((await pass(first, { nowMs: now + DAY_MS })).tombstonedEntries, 1);
	});

	test("must be the look interval apart, counted from the first look that saw it as it is", async () => {
		const { store } = await openStore({ without: ["sources"] });
		await sessionWithOldEntries(store, "s", 1);
		let monotonic = 1_000_000;
		vi.spyOn(performance, "now").mockImplementation(() => monotonic);
		const adapter = createLegacySqlSweepAdapter(store.db, {});
		const now = Date.now();
		const later = () => pass(adapter, { nowMs: now + DAY_MS, lookIntervalMs: 15 * MINUTE_MS });

		await pass(adapter, { nowMs: now, lookIntervalMs: 15 * MINUTE_MS });
		monotonic += 10 * MINUTE_MS;
		assert.equal((await later()).tombstonedEntries, 0, "10 minutes after the first look");
		monotonic += 5 * MINUTE_MS;
		assert.equal((await later()).tombstonedEntries, 1, "exactly 15 minutes after the first look");
	});
});

describe("a walk recorded in the old progress table", () => {
	/** Progress rows of a walk that began at `startedAt`, and a start row as `start` says. */
	async function recordWalk(store: LegacyStoreFixture, startedAt: number, start: "stale" | "missing") {
		await store.insert("sources", {
			source: "atomic-legacy-sweep:cycle",
			watermark: startedAt,
			backfilled_through: 0,
		});
		await store.insert("sources", {
			source: "atomic-legacy-sweep:skipped",
			watermark: startedAt,
			backfilled_through: 0,
		});
		if (start === "stale") {
			await store.insert("sources", {
				source: "atomic-legacy-sweep:start",
				watermark: startedAt - 1,
				backfilled_through: 1,
			});
		}
	}

	for (const start of ["stale", "missing"] as const) {
		test(`starts over when its start is ${start === "stale" ? "from another walk" : "not recorded"}, so its end can let old blobs go`, async () => {
			const { store } = await openStore();
			const now = Date.now();
			await store.session("s", iso(now - 72 * HOUR_MS));
			await store.messages("s", 1, 3, T);
			await store.blob(hash("a"), Math.floor((now - 3 * HOUR_MS) / 1000));
			await recordWalk(store, Math.floor((now - HOUR_MS) / 1000), start);

			const result = await pass(createLegacySqlSweepAdapter(store.db, {}), { nowMs: now });
			assert.equal(result.deletedBlobs, 1, "a walk of the whole table that left no old entry lets the blob go");
			assert.deepEqual(await store.blobHashes(), []);
		});
	}
});

describe("once a walk leaves no old entry", () => {
	test("no first look at a session stays in the old progress table", async () => {
		const { store } = await openStore();
		await sessionWithOldEntries(store, "s", 1);
		const adapter = createLegacySqlSweepAdapter(store.db, {});
		const now = Date.now();
		const firstLooks = () =>
			store.rows<SqliteRow & { source: string }>("sources", "source LIKE ?", "atomic-legacy-sweep:quiet:%");

		await pass(adapter, { nowMs: now });
		assert.equal((await firstLooks()).length, 1);
		assert.equal((await pass(adapter, { nowMs: now + DAY_MS })).tombstonedEntries, 1);
		assert.deepEqual(await firstLooks(), []);
	});
});

describe("a background pass that stops before its walk reaches the end", () => {
	test("says it isn't done, though nothing is left to collect", async () => {
		const unfinished: LegacyCyclePage = {
			scannedRows: 1,
			tombstonedEntries: 0,
			skippedEntries: 0,
			tombstonedSessionIds: [],
			touchedSessionIds: [],
			cycleEnded: false,
			clean: false,
		};
		const adapter: LegacySweepSqlAdapter = {
			dialect: "sqlite",
			transaction: async () => {
				throw new Error("a background pass opens no transaction of its own");
			},
			readState: async () => ({ persisted: true, leftovers: false }),
			scanCyclePage: async () => unfinished,
			deleteUnreferencedBlobs: async () => 0,
			clearLeftoversWhenNoOldEntries: async () => false,
		};
		const result = await sweepLegacySnapshotsBackgroundInSql(adapter, { maxScanPages: 1, pauseFactor: 0 });
		assert.equal(result.done, false);
	});
});

describe("the mark a first look records for a session", () => {
	test("is the number every Atomic build computes for that session as it is, and fits a JavaScript number exactly", async () => {
		const { store } = await openStore();
		await store.session("u", T);
		await store.entry("u", 1, message("u-m1", null, T));
		await store.entry("u", 2, legacySnapshot("u-w2", "u-m1", T));

		await pass(createLegacySqlSweepAdapter(store.db, {}), { nowMs: Date.now() });
		const [look] = await store.rows<SqliteRow & { backfilled_through: number | string }>(
			"sources",
			"source = ?",
			"atomic-legacy-sweep:quiet:u",
		);
		const mark = Number(look?.backfilled_through);
		assert.ok(Number.isSafeInteger(mark) && mark >= 0 && mark < 2 ** 52, `mark ${mark}`);
		// Every process sharing the database, whatever its Atomic build, compares the marks others recorded with its own:
		// a build that computed them differently would restart the quiet window of every session another build looked at.
		assert.equal(mark, 2_193_458_607_137_106);
	});
});
