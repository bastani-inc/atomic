import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { indexSessionHistory, indexStoreHistory } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import {
	BASE,
	coverageOf,
	header,
	PROJECT,
	random,
	randomSession,
	search,
	WIDE_BUDGET,
	withoutIndex,
	withoutIndexNotes,
} from "./history-indexer-stores.js";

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

	/** Searches every session in `ids` for each of `searches` with and without the index; both must answer alike. */
	async function assertSearchesMatchScans(ids: readonly string[], searches: readonly string[]): Promise<void> {
		const withIndex = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: WIDE_BUDGET });
		const scanning = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => withoutIndex(store),
			budget: WIDE_BUDGET,
		});
		for (const pattern of searches)
			for (const id of ids) {
				const url = `history://sessions/${id}`;
				const expected = (await scanning.search?.(url, search(pattern))) ?? "";
				const actual = (await withIndex.search?.(url, search(pattern))) ?? "";
				assert.equal(withoutIndexNotes(actual), expected, `${pattern} in ${id}`);
			}
	}

	it("resumes where a stopped run left off, and its watermark only moves forward", async () => {
		const next = random(7);
		await store.create(header("long", BASE), randomSession(next, "long", 1_200, BASE));
		const seen: number[] = [];
		const controller = new AbortController();
		const first = await indexStoreHistory(store, {
			signal: controller.signal,
			afterWrite: async () => {
				seen.push((await coverageOf(store, "long"))!.indexedSeq);
				if (seen.length === 2) controller.abort(new Error("stop"));
			},
		});
		assert.equal(first.stopped, true);
		const stoppedAt = (await coverageOf(store, "long"))!.indexedSeq;
		assert.ok(stoppedAt > 0 && stoppedAt < 1_200, `the first run stopped part way, at ${stoppedAt}`);
		assert.equal(stoppedAt, first.addedEntries, "what the first run reported is what the index holds");
		const second = await indexStoreHistory(store, {
			afterWrite: async () => {
				seen.push((await coverageOf(store, "long"))!.indexedSeq);
			},
		});
		assert.equal(second.addedEntries, 1_200 - stoppedAt, "the second run indexed only the entries the first did not");
		assert.deepEqual(
			seen,
			[...seen].sort((a, b) => a - b),
			"each write moved the watermark forward",
		);
		assert.equal((await coverageOf(store, "long"))!.indexedSeq, 1_200);
		assert.equal((await indexStoreHistory(store)).sessions, 0, "a third run finds nothing to do");
		await assertSearchesMatchScans(["long"], ["needle", "gamma\\d+", "σοφίας"]);
	});

	it("starts again when the session is rewritten while it indexes, and keeps no text of the old version", async () => {
		const next = random(17);
		await store.create(header("rewritten", BASE), randomSession(next, "rewritten", 700, BASE));
		const replacement = Array.from({ length: 400 }, (_, index) => ({
			type: "message" as const,
			id: `new-${index}`,
			parentId: null,
			timestamp: new Date(BASE + index).toISOString(),
			message: {
				role: "user" as const,
				content: `replacement ${index} ${index % 7 === 0 ? "needle" : ""}`,
				timestamp: BASE,
			},
		}));
		let rewritten = false;
		const result = await indexSessionHistory(store, "rewritten", {
			afterWrite: async () => {
				if (rewritten) return;
				rewritten = true;
				await store.replace("rewritten", header("rewritten", BASE), replacement, { expectSeq: 700 });
			},
		});
		assert.equal(result.outcome, "complete");
		assert.equal((await coverageOf(store, "rewritten"))!.indexedSeq, 400);
		// "gamma" and "alpha" occur only in the old version: an index that kept its text would offer stale candidates,
		// which a search filters out, but must still answer exactly as a scan does.
		await assertSearchesMatchScans(["rewritten"], ["needle", "replacement 39\\b", "gamma", "alpha"]);
	});

	it("leaves no index behind for a session deleted while it indexes", async () => {
		const next = random(19);
		await store.create(header("doomed", BASE), randomSession(next, "doomed", 700, BASE));
		const result = await indexSessionHistory(store, "doomed", {
			afterWrite: async () => {
				await store.delete("doomed");
			},
		});
		assert.equal(result.outcome, "gone");
		assert.equal(await coverageOf(store, "doomed"), undefined);
		assert.deepEqual((await store.searchIndex!.backlog!(HISTORY_TEXT_FORMAT)).items, []);
	});
});
