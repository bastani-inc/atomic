import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, it, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionEntriesQuery,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { loadNativeSearchBinding } from "../src/core/tools/search-native.js";

// Which thread matches a history search's batches (#7111): a pattern that matches fast stays on the engine thread, as a
// worker would only add a round trip; one whose batch is slow there goes to a pattern worker from its next batch on.
// This file runs on its own so the engine thread's matching share starts unspent.

const PROJECT = resolve("/projects/matching-on-thread");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function message(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

/**
 * A store whose sessions have no search index, so every search matches every entry it reaches, and that answers raw
 * reads parsed, as a store that ignores them does: a search then turns entries into lines and routes their batches
 * itself, between this thread and a pattern worker, instead of handing whole pages to a worker.
 */
function routedByThisThread(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			if (key === "readEntryRange")
				return (sessionId: string, { raw: _raw, ...query }: SessionEntriesQuery) =>
					target.readEntryRange!(sessionId, query);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Where `performance.now()` starts when a test sets the clock itself: past any time this process has seen. */
const SET_CLOCK_START = 1_000_000;

/**
 * Runs `run` with a search of a session of `entries`, and counts where its batches matched. Each match on the engine
 * thread really runs, but the clock sees it take `matchMs`: the thread a batch goes to then depends on what the rule
 * says of that duration, not on how busy this machine is. With `clock: "set"`, the clock moves only by those durations
 * and by what the test sets through `setClock`, so durations add up exactly.
 */
async function withSession(
	entries: readonly SessionEntry[],
	matchMs: number,
	run: (
		search: (pattern: string) => Promise<string>,
		counts: () => { onEngineThread: number; onWorker: number },
		setClock: (ms: number) => void,
	) => Promise<void>,
	clock: "shifted" | "set" = "shifted",
) {
	const dir = mkdtempSync(join(tmpdir(), "atomic-history-on-thread-"));
	const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
	const store = await SqlSessionStore.open(raw);
	const binding = loadNativeSearchBinding();
	assert.ok(binding?.search, "the native search engine loads");
	const search = binding.search.bind(binding);
	const now = performance.now.bind(performance);
	let shift = 0;
	let setTime = SET_CLOCK_START;
	const clockSpy = vi
		.spyOn(performance, "now")
		.mockImplementation(clock === "set" ? () => setTime : () => now() + shift);
	const onEngineThread = vi.spyOn(binding, "search").mockImplementation((...args: Parameters<typeof search>) => {
		const started = now();
		const result = search(...args);
		shift += matchMs - (now() - started);
		setTime += matchMs;
		return result;
	});
	const sent = vi.spyOn(Worker.prototype, "postMessage");
	try {
		await store.create(
			{ id: "s", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
			[...entries],
		);
		const router = createHistoryRouter({
			cwd: PROJECT,
			sessionStore: () => routedByThisThread(store),
			budget: { timeMs: 120_000 },
		});
		const search = async (pattern: string) =>
			(await router.search!("history://sessions/s", {
				pattern,
				ignoreCase: false,
				literal: false,
				contextBefore: 0,
				contextAfter: 0,
			})) ?? "";
		await run(
			search,
			() => ({
				onEngineThread: onEngineThread.mock.calls.length,
				onWorker: sent.mock.calls.filter(
					([request]) => (request as { op?: string } | undefined)?.op === "native-lines",
				).length,
			}),
			(ms) => {
				setTime = ms;
			},
		);
	} finally {
		onEngineThread.mockRestore();
		clockSpy.mockRestore();
		sent.mockRestore();
		await store.close();
		await raw.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("the thread that matches a history search's batches (#7111)", () => {
	it("matches a fast pattern's batches on the engine thread, with no worker", async () => {
		// 40 entries of about 4 KB of ASCII: several 64 KB batches, each matched in well under half a millisecond.
		const entries = Array.from({ length: 40 }, (_, index) =>
			message(
				index + 1,
				`${index + 1 === 30 ? "dolor 98765 found\n" : ""}${"lorem ipsum dolor 12345 sit amet\n".repeat(120)}`,
			),
		);
		await withSession(
			entries,
			0.05,
			async (search, counts, setClock) => {
				// The clock moves only by each match's 0.05 ms, so no batch looks slow however busy this machine is. It runs
				// before the set times the next test starts from, so that test's window of the share starts at its own first
				// batch.
				const start = SET_CLOCK_START - 10_000;
				setClock(start);
				// The pattern is built once, by a first search; the window of the engine thread's share then starts over.
				await search("dolor 98765");
				setClock(start + 1_100);
				const before = counts();
				assert.equal(await search("dolor 98765"), "history://sessions/s:30: dolor 98765 found");
				const after = counts();
				assert.ok(after.onEngineThread - before.onEngineThread >= 2, "the search matched more than one batch");
				assert.equal(after.onWorker - before.onWorker, 0, "no batch went to a worker");
			},
			"set",
		);
	}, 60_000);

	it("keeps searches on the engine thread until their matching takes a tenth of a second, and again a second after its first", async () => {
		// 24 entries of about 4 KB: two 64 KB batches a search, each taking 0.5 ms on the engine thread, which is not
		// slow, so neither leaves the thread for a slow pattern.
		const entries = Array.from({ length: 24 }, (_, index) =>
			message(
				index + 1,
				`${index + 1 === 10 ? "dolor 98765 found\n" : ""}${"lorem ipsum dolor 12345 sit amet\n".repeat(120)}`,
			),
		);
		await withSession(
			entries,
			0.5,
			async (search, counts, setClock) => {
				// The share's window starts at the first batch, at SET_CLOCK_START; 100 searches then take 100 ms of it.
				for (let index = 0; index < 100; index++)
					assert.equal(await search("dolor 98765"), "history://sessions/s:10: dolor 98765 found");
				assert.deepEqual(counts(), { onEngineThread: 200, onWorker: 0 }, "100 ms of matching, all on the thread");
				await search("dolor 98765");
				assert.deepEqual(counts(), { onEngineThread: 200, onWorker: 2 }, "the share is spent: both batches go out");
				setClock(SET_CLOCK_START + 1_000);
				await search("dolor 98765");
				assert.deepEqual(counts(), { onEngineThread: 202, onWorker: 2 }, "a new window, a second after the first");
			},
			"set",
		);
	}, 120_000);

	it("sends a slow pattern's batches to a worker from the one after its first", async () => {
		// Several batches, each taking 5 ms on the engine thread as the clock sees it.
		const entries = Array.from({ length: 40 }, (_, index) =>
			message(
				index + 1,
				`${index + 1 === 30 ? "code 1234567q\n" : ""}${"lorem ipsum dolor 12345 sit amet\n".repeat(120)}`,
			),
		);
		await withSession(entries, 5, async (search, counts) => {
			assert.equal(await search("\\w+ \\d{7}q"), "history://sessions/s:30: code 1234567q");
			const { onEngineThread, onWorker } = counts();
			assert.equal(onEngineThread, 1, "only the first batch matched on the engine thread");
			assert.ok(onWorker > 0, "the other batches went to a worker");
		});
	}, 120_000);
});
