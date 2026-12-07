import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "vitest";
import {
	cleanUpSqliteStore,
	rewriteDuration,
	type StorageCleanupContext,
	type StorageCleanupStep,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const MIB = 1024 * 1024;

let root: string;

beforeEach(() => {
	root = makeTempDirectory("storage-cleanup-results-");
});

afterEach(() => {
	removeTempDirectory(root);
});

/**
 * A store in the write-ahead log mode Atomic uses, at `path`, with one kept row and `mebibytes` of rows written and
 * deleted again, in SQLite's auto-vacuum `mode`: `INCREMENTAL`, as Atomic creates stores, or `NONE`, as older ones are.
 */
function storeWithDeletedRows(path: string, mebibytes: number, mode: "INCREMENTAL" | "NONE"): void {
	const database = new DatabaseSync(path);
	database.exec(
		`PRAGMA auto_vacuum=${mode}; PRAGMA journal_mode=WAL; CREATE TABLE kept (x); INSERT INTO kept VALUES (1); CREATE TABLE filler (data BLOB NOT NULL)`,
	);
	const insert = database.prepare("INSERT INTO filler VALUES (?)");
	for (let row = 0; row < mebibytes; row += 1) insert.run(new Uint8Array(MIB));
	database.exec("DELETE FROM filler");
	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	database.close();
}

/** How the file at `path` uses its pages, as SQLite reports it. */
function pages(path: string): { pageCount: number; freePages: number; pageSize: number } {
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		const read = (pragma: string) => Number(Object.values(database.prepare(`PRAGMA ${pragma}`).get() ?? {})[0]);
		return { pageCount: read("page_count"), freePages: read("freelist_count"), pageSize: read("page_size") };
	} finally {
		database.close();
	}
}

/** The bytes the store takes on disk: its file and its write-ahead log. */
function onDisk(path: string): number {
	const size = (file: string) => {
		try {
			return statSync(file).size;
		} catch {
			return 0;
		}
	};
	return size(path) + size(`${path}-wal`);
}

describe("what a dry run of a SQLite store plans", () => {
	test("online steps for a store in incremental mode, with exactly its free and live bytes and no rewrite estimate", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const { pageCount, freePages, pageSize } = pages(path);
		const result = await cleanUpSqliteStore(path, { dryRun: true, steps: [] });
		assert.deepEqual(result, {
			kind: "planned",
			steps: [],
			method: "online",
			freeBytes: freePages * pageSize,
			liveBytes: (pageCount - freePages) * pageSize,
			processes: [],
			shortfall: [],
		});
		assert.ok(freePages * pageSize >= 4 * MIB, `${freePages} free pages`);
		assert.ok((pageCount - freePages) * pageSize < MIB, `${pageCount - freePages} pages in use`);
	});

	test("the one-time rewrite for an older store, with how long it may take", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "NONE");
		const { pageCount, freePages, pageSize } = pages(path);
		const result = await cleanUpSqliteStore(path, { dryRun: true, steps: [] });
		assert.equal(result.kind, "planned");
		if (result.kind !== "planned") return;
		assert.equal(result.method, "rewrite");
		assert.equal(result.freeBytes, freePages * pageSize);
		assert.equal(result.liveBytes, (pageCount - freePages) * pageSize);
		assert.ok(result.duration !== undefined, "a rewrite says how long it may take");
		assert.ok(result.duration.fastestSeconds <= result.duration.slowestSeconds);
		assert.deepEqual([result.processes, result.shortfall], [[], []]);
	});

	test("nothing for a store with no free pages", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 0, "NONE");
		const result = await cleanUpSqliteStore(path, { dryRun: true, steps: [] });
		assert.equal(result.kind, "planned");
		if (result.kind !== "planned") return;
		assert.deepEqual([result.method, result.freeBytes], ["none", 0]);
		assert.equal(result.duration, undefined);
	});
});

describe("what an online cleanup of a SQLite store reports", () => {
	test("all the free space returned and nothing left or pending", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const before = onDisk(path);
		const result = await cleanUpSqliteStore(path, { steps: [] });
		assert.deepEqual(result, {
			kind: "cleaned",
			steps: [],
			method: "online",
			beforeBytes: before,
			afterBytes: onDisk(path),
			pendingBytes: 0,
			remainingBytes: 0,
			rowOrderReset: false,
		});
		assert.equal(pages(path).freePages, 0);
		assert.ok(before - onDisk(path) >= 4 * MIB, `${before} → ${onDisk(path)} bytes`);
	});

	test("the space a reader outside Atomic keeps in the log as pending", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const { freePages, pageSize } = pages(path);
		const fileBefore = statSync(path).size;
		const reader = new DatabaseSync(path);
		try {
			reader.exec("BEGIN");
			reader.prepare("SELECT count(*) AS n FROM kept").get();
			const started = Date.now();
			const result = await cleanUpSqliteStore(path, { steps: [] });
			const elapsed = Date.now() - started;
			assert.equal(result.kind, "cleaned");
			if (result.kind !== "cleaned") return;
			assert.equal(statSync(path).size, fileBefore, "the reader keeps the file from shrinking");
			assert.equal(result.pendingBytes, freePages * pageSize);
			assert.equal(result.remainingBytes, 0);
			// The final checkpoint gives up at once instead of waiting out the connection's 5-second busy timeout.
			assert.ok(elapsed < 3_000, `took ${elapsed} ms`);
		} finally {
			reader.exec("ROLLBACK");
			reader.close();
		}
	});

	test("its progress after each step, up to all the free pages there were", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const { freePages } = pages(path);
		const progress: { freedPages: number; totalPages: number }[] = [];
		await cleanUpSqliteStore(path, { steps: [], onProgress: (step) => progress.push(step) });
		assert.ok(progress.length > 0, "at least one step reports");
		assert.deepEqual(progress.at(-1), { freedPages: freePages, totalPages: freePages });
		for (const step of progress) assert.equal(step.totalPages, freePages);
	});

	test("stopping before the first step once aborted, with every free page still to return", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const { freePages, pageSize } = pages(path);
		const result = await cleanUpSqliteStore(path, { steps: [], signal: AbortSignal.abort() });
		assert.equal(result.kind, "cleaned");
		if (result.kind !== "cleaned") return;
		assert.deepEqual([result.stopped, result.remainingBytes], ["aborted", freePages * pageSize]);
		assert.equal(pages(path).freePages, freePages);
	});

	test("stopping when another writer keeps the lock past the busy limit it was given", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const { freePages, pageSize } = pages(path);
		const writer = new DatabaseSync(path);
		try {
			writer.exec("BEGIN IMMEDIATE");
			const started = Date.now();
			const result = await cleanUpSqliteStore(path, { steps: [], busyLimitMs: 300 });
			const elapsed = Date.now() - started;
			assert.equal(result.kind, "cleaned");
			if (result.kind !== "cleaned") return;
			assert.deepEqual([result.stopped, result.remainingBytes], ["busy", freePages * pageSize]);
			assert.ok(elapsed < 5_000, `stopped after ${elapsed} ms, not the 10-second default`);
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
	});
});

describe("the one-time rewrite of an older store", () => {
	test("says what it rewrites before it starts: exactly the store's live and free bytes", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "NONE");
		const { pageCount, freePages, pageSize } = pages(path);
		const planned: { liveBytes: number; freeBytes: number }[] = [];
		const result = await cleanUpSqliteStore(path, {
			steps: [],
			onRewrite: ({ liveBytes, freeBytes }) => planned.push({ liveBytes, freeBytes }),
		});
		assert.equal(result.kind, "cleaned");
		assert.deepEqual(planned, [{ liveBytes: (pageCount - freePages) * pageSize, freeBytes: freePages * pageSize }]);
	});

	test("with no reader, returns the space at once: nothing pending and the log emptied", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "NONE");
		const before = onDisk(path);
		const result = await cleanUpSqliteStore(path, { steps: [] });
		assert.equal(result.kind, "cleaned");
		if (result.kind !== "cleaned") return;
		assert.deepEqual([result.method, result.pendingBytes, result.remainingBytes], ["rewrite", 0, 0]);
		assert.equal(onDisk(path), statSync(path).size, "the write-ahead log is empty");
		assert.deepEqual([result.beforeBytes, result.afterBytes], [before, onDisk(path)]);
		assert.equal(pages(path).freePages, 0);
	});

	test("waits briefly for a reader that is about to finish, so the space doesn't stay pending", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "NONE");
		const reader = new DatabaseSync(path);
		reader.exec("BEGIN");
		reader.prepare("SELECT count(*) AS n FROM kept").get();
		// The reader ends a moment after the rewrite starts, well inside the second its checkpoint keeps trying.
		let finish: ReturnType<typeof setTimeout> | undefined;
		let result: Awaited<ReturnType<typeof cleanUpSqliteStore>>;
		try {
			result = await cleanUpSqliteStore(path, {
				steps: [],
				onRewrite: () => {
					finish = setTimeout(() => reader.exec("COMMIT"), 300);
				},
			});
		} finally {
			clearTimeout(finish);
			if (reader.isTransaction) reader.exec("COMMIT");
			reader.close();
		}
		assert.equal(result.kind, "cleaned");
		if (result.kind !== "cleaned") return;
		assert.equal(result.pendingBytes, 0);
		assert.equal(onDisk(path), statSync(path).size, "the write-ahead log is empty");
	});

	test("is refused as busy, changing nothing, while a process outside Atomic holds the write lock", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "NONE");
		const before = pages(path);
		const writer = new DatabaseSync(path);
		try {
			writer.exec("BEGIN IMMEDIATE");
			writer.exec("INSERT INTO kept VALUES (2)");
			const result = await cleanUpSqliteStore(path, { steps: [] });
			assert.deepEqual(result, { steps: [], kind: "busy" });
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
		assert.deepEqual(pages(path), before, "the file keeps every page, free ones included");
	});

	test("starts over the progress kept by row order when SQLite gives the entries new row orders", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 2, "NONE");
		const database = new DatabaseSync(path);
		// A table with no index: VACUUM may number its rows afresh, closing the gap the deleted rows left.
		database.exec("CREATE TABLE session_entries (data TEXT)");
		for (let row = 1; row <= 10; row += 1) database.exec(`INSERT INTO session_entries VALUES ('entry ${row}')`);
		database.exec("DELETE FROM session_entries WHERE rowid BETWEEN 2 AND 9");
		database.exec(
			"CREATE TABLE snapshot_index_sources (source TEXT PRIMARY KEY, backfilled_through INTEGER, watermark INTEGER)",
		);
		database.exec(
			"INSERT INTO snapshot_index_sources VALUES ('atomic-legacy-sweep:blobs', 10, 10), ('session-entries', 3, 10), ('other', 1, 2)",
		);
		database.close();
		const result = await cleanUpSqliteStore(path, { steps: [] });
		assert.equal(result.kind, "cleaned");
		if (result.kind !== "cleaned") return;
		const reader = new DatabaseSync(path, { readOnly: true });
		try {
			assert.deepEqual(
				reader
					.prepare("SELECT rowid, data FROM session_entries ORDER BY rowid")
					.all()
					.map((row) => ({ ...row })),
				[
					{ rowid: 1, data: "entry 1" },
					{ rowid: 2, data: "entry 10" },
				],
				"VACUUM numbered the rows afresh",
			);
			assert.equal(result.rowOrderReset, true);
			assert.deepEqual(
				reader
					.prepare("SELECT source, backfilled_through FROM snapshot_index_sources ORDER BY source")
					.all()
					.map((row) => ({ ...row })),
				[
					{ source: "other", backfilled_through: 1 },
					{ source: "session-entries", backfilled_through: 0 },
				],
				"the legacy cleanup's place is gone and the unfinished backfill starts over; other rows stay",
			);
		} finally {
			reader.close();
		}
	});
});

describe("a store whose write-ahead log still holds pages", () => {
	/** `path` with deleted rows still in its log, kept there by an idle connection that stays open. */
	function withPagesInTheLog(path: string): DatabaseSync {
		storeWithDeletedRows(path, 0, "INCREMENTAL");
		const holder = new DatabaseSync(path);
		holder.exec("PRAGMA wal_autocheckpoint=0");
		const insert = holder.prepare("INSERT INTO filler VALUES (?)");
		for (let row = 0; row < 4; row += 1) insert.run(new Uint8Array(MIB));
		holder.exec("DELETE FROM filler");
		return holder;
	}

	test("counts the log in the bytes a cleanup started from", async () => {
		const path = join(root, "store.sqlite");
		const holder = withPagesInTheLog(path);
		try {
			const log = statSync(`${path}-wal`).size;
			assert.ok(log > MIB, `${log} bytes in the log`);
			const before = statSync(path).size + log;
			const result = await cleanUpSqliteStore(path, { steps: [] });
			assert.equal(result.kind, "cleaned");
			if (result.kind !== "cleaned") return;
			assert.equal(result.beforeBytes, before);
		} finally {
			holder.close();
		}
	});

	test("is planned by a dry run on a connection that refuses writes, adding nothing beside it", async () => {
		const path = join(root, "store.sqlite");
		const holder = withPagesInTheLog(path);
		try {
			const listed = readdirSync(root).sort();
			let refused: unknown;
			const result = await cleanUpSqliteStore(path, {
				dryRun: true,
				steps: [
					{
						label: "a write attempt",
						async plan(context: StorageCleanupContext) {
							// The connection a dry run plans on reads only: a write through it is refused.
							refused = await context.database.exec("INSERT INTO kept VALUES (3)").then(
								() => undefined,
								(error: unknown) => error,
							);
							return { count: 0 };
						},
						async run() {
							return { count: 0 };
						},
					},
				],
			});
			assert.equal(result.kind, "planned");
			assert.match(String(refused), /readonly|read-only|read only/i);
			assert.deepEqual(readdirSync(root).sort(), listed);
		} finally {
			holder.close();
		}
	});
});

describe("how long a rewrite may take", () => {
	test("is its live bytes at 40 MiB a second on a fast disk and 20 on a slow one, in whole seconds", () => {
		assert.deepEqual(rewriteDuration(400 * MIB), { fastestSeconds: 10, slowestSeconds: 20 });
		assert.deepEqual(rewriteDuration(1), { fastestSeconds: 1, slowestSeconds: 1 });
		assert.deepEqual(rewriteDuration(0), { fastestSeconds: 0, slowestSeconds: 0 });
	});
});

describe("the removal steps of a cleanup", () => {
	test("run on a connection that writes to the store, with the tables' prefix", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 0, "INCREMENTAL");
		const seen: { prefix: string; kept: number }[] = [];
		const step: StorageCleanupStep = {
			label: "kept rows",
			async plan() {
				return { count: 0 };
			},
			async run(context: StorageCleanupContext) {
				await context.database.exec("INSERT INTO kept VALUES (2)");
				const rows = await context.database.all<{ n: number }>("SELECT count(*) AS n FROM kept");
				seen.push({ prefix: context.prefix, kept: Number(rows[0]?.n) });
				return { count: 1 };
			},
		};
		const result = await cleanUpSqliteStore(path, { steps: [step], prefix: "team_" });
		assert.deepEqual(seen, [{ prefix: "team_", kept: 2 }]);
		assert.deepEqual(result.steps, [{ label: "kept rows", count: 1 }]);
		const reader = new DatabaseSync(path, { readOnly: true });
		try {
			assert.equal(Number(reader.prepare("SELECT count(*) AS n FROM kept").get()?.n), 2);
		} finally {
			reader.close();
		}
	});
});
