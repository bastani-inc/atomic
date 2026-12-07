/** A search finds an entry its store started appending before the search began. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { header, message, PROJECT, request, withoutSearchIndex } from "./history-reads.js";

describe("history:// reads beside appends (#7111)", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-reads-"));
	});
	afterEach(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	for (const indexed of [false, true])
		it(`finds an entry this store started appending before the search began${indexed ? ", through the search index" : ""}`, async () => {
			const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
			const store = await SqlSessionStore.open(raw);
			try {
				await store.create(header("own"), [message(1, "first")]);
				const router = createHistoryRouter({
					cwd: PROJECT,
					sessionStore: () => (indexed ? store : withoutSearchIndex(store)),
				});
				for (let seq = 2; seq <= 21; seq++) {
					const appended = store.append("own", [message(seq, `marker-${seq}`)], { expectSeq: seq - 1 });
					// A literal the index can look up, and a pattern it cannot.
					const pattern = indexed ? `marker-${seq}` : `marker-${seq}\\b`;
					const found = (await router.search!("history://sessions/own", request(pattern))) ?? "";
					await appended;
					assert.match(found, new RegExp(`^history://sessions/own:${seq}: marker-${seq}$`, "m"));
				}
			} finally {
				await store.close();
				await raw.close();
			}
		});
});
