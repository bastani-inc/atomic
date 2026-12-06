/**
 * Edges of the history search index that the other indexer tests leave open: failures the indexing of this process's
 * own writes reports, entries a search never reads, and a render on the worker that leaves the caller's buffers
 * whole.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SqliteDatabase } from "../src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionSearchIndex,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { indexStoreHistory, startHistoryIndexing } from "../src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { searchTextsInWorker } from "../src/core/tools/history-regex-worker.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";

const PROJECT = resolve("/projects/history-index-edges");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function user(id: string, content: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: new Date(BASE).toISOString(),
		message: { role: "user", content, timestamp: BASE },
	} as SessionEntry;
}

/** `store` with its index's `extend` replaced by `extend`. */
function withExtend(store: SessionStore, extend: SessionSearchIndex["extend"]): SessionStore {
	const index = store.searchIndex!;
	const replaced = new Proxy(index, {
		get(target, key) {
			if (key === "extend") return extend;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return replaced;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe("history search index edges", () => {
	let dir: string;
	let database: SqliteDatabase;
	let store: SqlSessionStore;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-index-edges-"));
		database = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		store = await SqlSessionStore.open(database);
	});
	afterEach(async () => {
		await store.close();
		await database.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const create = (id: string, entries: SessionEntry[]) =>
		store.create(
			{ id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			entries,
		);

	it("reports a failure to index what this process saved, and indexes its next save", async () => {
		await create("saved", [user("e1", "first"), user("e2", "second")]);
		const errors: string[] = [];
		let fail = true;
		const index = store.searchIndex!;
		const flaky = withExtend(store, async (...args) => {
			if (fail && args[4].length > 0) throw new Error("the index is locked");
			return index.extend(...args);
		});
		const indexing = startHistoryIndexing(flaky, { onError: (error) => errors.push(error.message) })!;
		try {
			await store.append("saved", [user("e3", "third")], { expectSeq: 2 });
			for (const started = performance.now(); errors.length === 0; await sleep(10))
				assert.ok(performance.now() - started < 10_000, "the failure was reported");
			fail = false;
			await store.append("saved", [user("e4", "fourth")], { expectSeq: 3 });
			for (
				const started = performance.now();
				(await index.coverage("saved", HISTORY_TEXT_FORMAT))?.indexedSeq !== 4;
			) {
				assert.ok(performance.now() - started < 10_000, "the next save was indexed");
				await sleep(10);
			}
		} finally {
			await indexing.stop();
		}
		assert.deepEqual(errors, [
			"History search indexing could not index a session this process wrote: the index is locked",
		]);
	});

	it("leaves custom entries out of what a search reads and the index holds", async () => {
		await create("kinds", [
			user("e1", "the needle in a message"),
			{
				type: "custom",
				customType: "note",
				data: { text: "the needle in a custom entry" },
				id: "c1",
				parentId: null,
				timestamp: new Date(BASE).toISOString(),
			} as SessionEntry,
			user("e4", "another message"),
		]);
		assert.equal((await indexStoreHistory(store)).stopped, false);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		const found =
			(await router.search!("history://sessions/kinds", {
				pattern: "needle",
				ignoreCase: false,
				literal: true,
				contextBefore: 0,
				contextAfter: 0,
			})) ?? "";
		assert.deepEqual(
			found.split("\n").filter((line) => /:\d+: /.test(line) && !/:0: /.test(line)),
			["history://sessions/kinds:1: the needle in a message"],
		);
	});

	it("renders entries on the worker without taking the buffer that their bytes are a part of", async () => {
		const encoder = new TextEncoder();
		const first = encoder.encode(JSON.stringify(user("e1", "alpha beta")));
		const second = encoder.encode(JSON.stringify(user("e2", "gamma delta")));
		const shared = new Uint8Array(first.length + second.length);
		shared.set(first, 0);
		shared.set(second, first.length);
		const texts = await searchTextsInWorker(
			[
				{ seq: 1, chunks: [shared.subarray(0, first.length)] },
				{ seq: 2, chunks: [shared.subarray(first.length)] },
			],
			[],
		);
		assert.equal(texts.length, 2);
		assert.equal(shared.byteLength, first.length + second.length, "the shared buffer is still the caller's");
	});
});
