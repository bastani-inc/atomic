import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { sweepLegacySessionInSql } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { createLegacySqlSweepAdapter } from "../../packages/coding-agent/src/core/snapshots/legacy-sql-adapter.js";
import type {
	SqliteDatabase,
	SqliteExecutor,
	SqliteTransactionOptions,
} from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import {
	blobHash,
	countLegacyEntries,
	countRows,
	insertLegacySession,
	insertLegacySnapshotEntry,
	insertMessageEntry,
	LEGACY_SNAPSHOT_SQLITE_SCHEMA,
} from "../helpers/legacy-snapshot-store.js";

/** Times every statement a database runs, inside transactions too. */
function timed(db: SqliteDatabase) {
	const durations: number[] = [];
	const wrap = (executor: SqliteExecutor): SqliteExecutor => ({
		exec: async (sql) => {
			const t = performance.now();
			try {
				return await executor.exec(sql);
			} finally {
				durations.push(performance.now() - t);
			}
		},
		run: async (sql, ...params) => {
			const t = performance.now();
			try {
				return await executor.run(sql, ...params);
			} finally {
				durations.push(performance.now() - t);
			}
		},
		get: async (sql, ...params) => {
			const t = performance.now();
			try {
				return await executor.get(sql, ...params);
			} finally {
				durations.push(performance.now() - t);
			}
		},
		all: async (sql, ...params) => {
			const t = performance.now();
			try {
				return await executor.all(sql, ...params);
			} finally {
				durations.push(performance.now() - t);
			}
		},
	});
	const pages: number[] = [];
	const hooked: SqliteDatabase = Object.assign(Object.create(Object.getPrototypeOf(db)), db, wrap(db), {
		transaction: async <R>(fn: (tx: SqliteExecutor) => Promise<R>, options?: SqliteTransactionOptions) => {
			const t = performance.now();
			try {
				return await db.transaction((tx) => fn(wrap(tx)), options);
			} finally {
				pages.push(performance.now() - t);
			}
		},
	});
	return { hooked, durations, pages };
}

const stats = (values: readonly number[]) => {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
	const sum = sorted.reduce((a, b) => a + b, 0);
	return `n ${sorted.length}, sum ${sum.toFixed(0)}, mean ${(sum / Math.max(1, sorted.length)).toFixed(1)}, p50 ${at(0.5).toFixed(1)}, p95 ${at(0.95).toFixed(1)}, max ${at(1).toFixed(1)} ms`;
};

test("diagnostic: where the six-page sweep test spends its time", { timeout: 600_000 }, async () => {
	// Event-loop lateness of this process: how late a 10 ms timer fires.
	const lateness: number[] = [];
	let last = performance.now();
	const sampler = setInterval(() => {
		const now = performance.now();
		lateness.push(now - last - 10);
		last = now;
	}, 10);
	const t0 = performance.now();
	const raw = await openNodeSqliteDatabase(join(mkdtempSync(join(tmpdir(), "atomic-diag-")), "s.sqlite"));
	const tOpen = performance.now();
	const { hooked: db, durations, pages } = timed(raw);
	try {
		await db.exec(LEGACY_SNAPSHOT_SQLITE_SCHEMA);
		const tSchema = performance.now();
		durations.length = 0;
		// Control: statements that involve none of the sweep's code.
		for (let i = 0; i < 50; i += 1) await db.get("SELECT 1 AS x");
		const control = stats(durations);
		const tControl = performance.now();
		durations.length = 0;
		await db.transaction(async (tx) => {
			await insertLegacySession(tx, "long", new Date().toISOString(), { lastSeq: 12 });
			for (let seq = 1; seq <= 12; seq += 1) {
				if (seq % 3 === 0) await insertLegacySnapshotEntry(tx, "long", seq, [blobHash(seq)]);
				else await insertMessageEntry(tx, "long", seq);
			}
		});
		const setup = stats(durations);
		const tSetup = performance.now();
		durations.length = 0;
		pages.length = 0;
		const result = await sweepLegacySessionInSql(createLegacySqlSweepAdapter(db), "long", { scanLimit: 2 });
		const sweep = stats(durations);
		const pageStats = stats(pages);
		const tSweep = performance.now();
		assert.equal(result.tombstonedEntries, 4);
		assert.equal(await countLegacyEntries(db), 0);
		assert.equal(await countRows(db, "snapshot_session_records"), 0);
		const tChecks = performance.now();
		clearInterval(sampler);
		process.stderr.write(
			[
				`DIAG total ${(tChecks - t0).toFixed(0)} ms: open ${(tOpen - t0).toFixed(0)}, schema ${(tSchema - tOpen).toFixed(0)}, control ${(tControl - tSchema).toFixed(0)}, setup ${(tSetup - tControl).toFixed(0)}, sweep ${(tSweep - tSetup).toFixed(0)}, checks ${(tChecks - tSweep).toFixed(0)}`,
				`DIAG control SELECT 1 statements: ${control}`,
				`DIAG setup statements: ${setup}`,
				`DIAG sweep statements: ${sweep}`,
				`DIAG sweep pages (transactions): ${pageStats}`,
				`DIAG event-loop lateness of a 10 ms timer: ${stats(lateness)}`,
				`DIAG cpus ${(await import("node:os")).availableParallelism()}, loadavg n/a on Windows`,
			].join("\n") + "\n",
		);
	} finally {
		clearInterval(sampler);
		await raw.close();
	}
});
