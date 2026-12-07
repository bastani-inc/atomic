import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionSearchIndex } from "../src/core/storage/session/types.js";
import { LEASE_MS } from "./history-search-index-stores.js";

describe("the history search index of a SQLite store", () => {
	let dir: string;
	let raw: SqliteDatabase;
	let store: SqlSessionStore;
	let index: SessionSearchIndex;
	/** Called before each transaction the store begins while it is set. */
	let beforeTransaction: (() => Promise<void>) | undefined;
	let storeClosed: boolean;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-search-lease-"));
		raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		beforeTransaction = undefined;
		storeClosed = false;
		const database = new Proxy(raw, {
			get(target, key) {
				if (key === "transaction")
					return async (...args: Parameters<SqliteDatabase["transaction"]>) => {
						await beforeTransaction?.();
						return target.transaction(...args);
					};
				const value = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		store = await SqlSessionStore.open(database);
		index = store.searchIndex!;
	});
	afterEach(async () => {
		if (!storeClosed) await store.close();
		await raw.close();
		rmSync(dir, { recursive: true, force: true });
	});

	describe("its catch-up lease", () => {
		it("goes to one holder at a time, who renews it and gives it up", async () => {
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true);
			assert.equal(await index.claimBackfill!("b", LEASE_MS), false, "a has it");
			assert.equal(await index.claimBackfill!("a", LEASE_MS), true, "a takes it again");
			assert.equal(await index.renewBackfill!("a", LEASE_MS), true);
			assert.equal(await index.renewBackfill!("b", LEASE_MS), false, "b cannot renew a's lease");
			await index.releaseBackfill!("b");
			assert.equal(await index.backfillLeased!(), true, "b cannot give up a's lease");
			await index.releaseBackfill!("a");
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.renewBackfill!("a", LEASE_MS), false, "a renewal never brings a lease back");
			assert.equal(await index.claimBackfill!("b", LEASE_MS), true);
		});

		it("can be taken by another holder once it runs out, and is not renewed then", async () => {
			assert.equal(await index.claimBackfill!("a", 1), true);
			await sleep(20);
			assert.equal(await index.backfillLeased!(), false);
			assert.equal(await index.renewBackfill!("a", LEASE_MS), false);
			assert.equal(await index.claimBackfill!("b", LEASE_MS), true);
		});
	});
});
