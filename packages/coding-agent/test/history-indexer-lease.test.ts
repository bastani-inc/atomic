import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { historyBackfillState, startHistoryIndexing } from "../src/core/tools/history-indexer.js";
import { BASE, coverageOf, header, random, randomSession } from "./history-indexer-stores.js";

describe("the history search indexer", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-indexer-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	it("stops indexing and gives up the catch-up lease when its store closes", async () => {
		const next = random(43);
		await store.create(header("closing", BASE), randomSession(next, "closing", 3_000, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		try {
			startHistoryIndexing(other, { backfill: true, backOffWhenBusy: false });
			const started = performance.now();
			while ((await historyBackfillState(store)) !== "running") {
				assert.ok(performance.now() - started < 30_000, "the catch-up started");
				await sleep(20);
			}
			await other.close();
			assert.equal(await historyBackfillState(store), "idle", "closing the store gave up the lease");
			const stoppedAt = (await coverageOf(store, "closing"))!.indexedSeq;
			assert.ok(stoppedAt < 3_000, `the catch-up was stopped part way, at ${stoppedAt}`);
			await sleep(1_500);
			assert.equal(
				(await coverageOf(store, "closing"))!.indexedSeq,
				stoppedAt,
				"nothing was indexed after the close",
			);
		} finally {
			await otherDatabase.close();
		}
	});

	it("renews only a live lease of its own, so a late renewal never brings a released lease back", async () => {
		const index = store.searchIndex!;
		assert.equal(await index.renewBackfill!("a", 60_000), false, "no lease to renew");
		assert.equal(await index.claimBackfill!("a", 60_000), true);
		assert.equal(await index.renewBackfill!("b", 60_000), false, "another holder's lease");
		assert.equal(await index.renewBackfill!("a", 60_000), true);
		await index.releaseBackfill!("a");
		assert.equal(await index.renewBackfill!("a", 60_000), false, "a released lease");
		assert.equal(await index.backfillLeased!(), false);
		assert.equal(await index.claimBackfill!("b", 1), true);
		await sleep(20);
		assert.equal(await index.renewBackfill!("b", 60_000), false, "a lease that ran out");
		assert.equal(await index.claimBackfill!("a", 60_000), true, "a lease that ran out can be taken");
	});

	it("waits for a renewal in flight before it gives the lease up as its store closes", async () => {
		const next = random(53);
		await store.create(header("renewing", BASE), randomSession(next, "renewing", 600, BASE));
		const otherDatabase = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const other = await SqlSessionStore.open(otherDatabase);
		let reached!: () => void;
		let release!: () => void;
		const atRenewal = new Promise<void>((resolve) => {
			reached = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const index = other.searchIndex!;
		// Every write is refused, so the catch-up checks its lease at once; that renewal is slow to answer.
		const slowRenewal = new Proxy(other, {
			get(target, key) {
				if (key === "searchIndex")
					return new Proxy(index, {
						get(inner, name) {
							if (name === "extend") return async () => false;
							if (name === "renewBackfill")
								return async (holder: string, ttlMs: number) => {
									reached();
									await gate;
									return inner.renewBackfill(holder, ttlMs);
								};
							const value = Reflect.get(inner, name, inner);
							return typeof value === "function" ? value.bind(inner) : value;
						},
					});
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		startHistoryIndexing(slowRenewal, { backfill: true, backOffWhenBusy: false });
		try {
			await atRenewal;
			let closed = false;
			const closing = other.close().then(() => {
				closed = true;
			});
			await sleep(200);
			assert.equal(closed, false, "the close waits for the renewal in flight");
			release();
			await closing;
			assert.equal(await historyBackfillState(store), "idle", "the close gave the lease up after the renewal");
			await sleep(500);
			assert.equal(await historyBackfillState(store), "idle", "no late renewal brought it back");
		} finally {
			release();
			await otherDatabase.close();
		}
	});
});
