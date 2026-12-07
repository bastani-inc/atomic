/** A store that keeps its text as UTF-16 still hands entries over as UTF-8 JSON. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { header, message } from "./sql-session-entries.js";

describe("SQL session entry ranges read as stored JSON", () => {
	it("hands entries over as UTF-8 from a store that keeps its text as UTF-16", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-utf16-store-"));
		const path = join(dir, "sessions.sqlite");
		// SQLite fixes a database's text encoding when its first table is made.
		const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
		const setup = new DatabaseSync(path);
		setup.exec("PRAGMA encoding = 'UTF-16le'; CREATE TABLE made_first (x INTEGER)");
		setup.close();
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		const entries = [message("small", "größe 日本語 🙂"), message("large", `größe ${"日本語 ".repeat(200)}🙂`)];
		try {
			assert.equal((await database.get<{ encoding: string }>("PRAGMA encoding"))?.encoding, "UTF-16le");
			await store.create(header("s"), entries);
			// The small entry comes in the page; the one over largeEntryBytes is read on its own.
			const page = await store.readEntryRange("s", { fromSeq: 1, toSeq: 2, largeEntryBytes: 1_024, raw: true });
			assert.deepEqual(
				page.entries.map((item) => ({ seq: item.seq, json: Buffer.concat(item.rawChunks ?? []).toString("utf8") })),
				entries.map((entry, index) => ({ seq: index + 1, json: JSON.stringify(entry) })),
			);
		} finally {
			await store.close();
			await database.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
