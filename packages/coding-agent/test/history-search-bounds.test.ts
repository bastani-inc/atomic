import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { searchStoredSession } from "../src/cli/storage-search-session.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { splitSearchTextParts } from "../src/core/storage/session/session-search-index.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { createHistoryRouter, type HistoryBudget } from "../src/core/tools/history-protocol.js";
import { HISTORY_TEXT_FORMAT, renderedLines } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";
import {
	assertFewStalls,
	measurableTurnLimitMs,
	turnBlockedMs,
	type WatchedTurn,
	type WatchedTurns,
	watchEventLoopTurns,
} from "./helpers/event-loop-turns.js";

const PROJECT = resolve("/projects/search-bounds");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
/** The longest event-loop turn history work may hold, as the other history event-loop tests allow. */
const TURN_LIMIT_MS = 10;
/**
 * The turn limit the CPU clock can check here: {@link TURN_LIMIT_MS}, or one clock step on Windows, where a turn
 * charged one 15.6 ms step may be a few milliseconds of work and a wait for another process.
 */
const MEASURED_TURN_LIMIT_MS = measurableTurnLimitMs(TURN_LIMIT_MS);
const LARGE_SESSION_TIMEOUT_MS = 120_000;
/** How long the searches may take to reach their first pages, one store read at a time, on a slow machine. */
const HELD_READS_WAIT_MS = 60_000;
/** History calls running at once in one process: 8 sessions' worth at 4 each. */
const CONCURRENT_SEARCHES = 32;

function header(id: string) {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
}

function message(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: null,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

/** A store whose sessions have no search index, as most sessions of a large store have none yet. */
function withoutSearchIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A store whose entry reads never answer, so a search's time budget runs out before it searches any entry. */
function withHungEntryReads(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			if (key === "readEntryRange")
				return (sessionId: string, query: { readonly fromSeq: number; readonly toSeq: number }) =>
					query.toSeq >= query.fromSeq
						? new Promise(() => {})
						: target.readEntryRange!(
								sessionId,
								query as Parameters<NonNullable<SessionStore["readEntryRange"]>>[1],
							);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** A small deterministic generator, so each seed places its needles the same way on every run. */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
}

/**
 * The URL a search's output says to go on with: its note of more matches', which goes on at the first match it did not
 * show, or else its stop line's.
 */
function nextUrl(output: string): string | undefined {
	return (
		/; search (history:\/\/\S+?) for them\]$/m.exec(output)?.[1] ??
		/continue with (history:\/\/\S+?)\]$/m.exec(output)?.[1]
	);
}

/** Follows a search through every URL it gives, and returns each call's output. */
async function searchToTheEnd(
	router: ReturnType<typeof createHistoryRouter>,
	url: string,
	pattern: string,
): Promise<string[]> {
	return (await callsToTheEnd(router, url, pattern)).map((call) => call.output);
}

/** Follows a search through every URL it gives, and returns each URL it searched with that call's output. */
async function callsToTheEnd(
	router: ReturnType<typeof createHistoryRouter>,
	url: string,
	pattern: string,
): Promise<{ readonly url: string; readonly output: string }[]> {
	const calls: { url: string; output: string }[] = [];
	for (let next: string | undefined = url; next !== undefined; next = nextUrl(calls.at(-1)!.output)) {
		assert.ok(
			calls.length < 2_000,
			`the search did not end:\n${calls
				.slice(-3)
				.map((call) => call.output)
				.join("\n---\n")}`,
		);
		calls.push({ url: next, output: (await router.search!(next, request(pattern))) ?? "" });
	}
	return calls;
}

function matchRows(outputs: readonly string[], id: string): string[] {
	return outputs.flatMap((output) =>
		output
			.split("\n")
			.filter(
				(line) => line.startsWith(`history://sessions/${id}:`) && !line.startsWith(`history://sessions/${id}:0:`),
			),
	);
}

function request(pattern: string, signal?: AbortSignal): InternalSearchRequest {
	return {
		pattern,
		ignoreCase: false,
		literal: false,
		contextBefore: 0,
		contextAfter: 0,
		...(signal === undefined ? {} : { signal }),
	};
}

describe("history:// searches stay bounded however many run at once (#7111)", () => {
	let dir: string;
	let store: SqlSessionStore;
	let close: () => Promise<void>;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "atomic-history-search-bounds-"));
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		await raw.exec("PRAGMA synchronous=OFF");
		store = await SqlSessionStore.open(raw);
		close = async () => {
			await store.close();
			await raw.close();
		};
	});
	afterEach(async () => {
		await close();
		rmSync(dir, { recursive: true, force: true });
	});

	function routerOver(budget: Partial<HistoryBudget>, over: SessionStore = store) {
		return createHistoryRouter({ cwd: PROJECT, sessionStore: () => over, budget });
	}

	it(
		"keeps event-loop turns short while many searches with no time limit scan a large session at once",
		async () => {
			// 120 entries of 4,000 short lines each, about 13 MB of text: the search renders and matches each entry
			// line by line on this thread.
			await store.create(
				header("large"),
				Array.from({ length: 120 }, (_, index) =>
					message(index + 1, `${index + 1}\n${"lorem ipsum dolor sit amet\n".repeat(4000)}`),
				),
			);
			const router = routerOver({ timeMs: 2_000, rows: 10_000_000 }, withoutSearchIndex(store));
			const stopWatching = watchEventLoopTurns(MEASURED_TURN_LIMIT_MS);
			let turns: WatchedTurns;
			let found: (string | undefined)[];
			try {
				// Calls start a turn apart, as calls of different sessions do. The pattern has no literal an index could
				// use, so each call renders and matches every entry it reaches.
				const calls: Promise<string | undefined>[] = [];
				for (let index = 0; index < CONCURRENT_SEARCHES; index++) {
					calls.push(router.search!("history://sessions/large", request("\\d{7}q")));
					await new Promise((resolve) => setImmediate(resolve));
				}
				found = await Promise.all(calls);
			} finally {
				turns = await stopWatching();
			}
			for (const output of found) assert.doesNotMatch(output ?? "", /^history:\/\/sessions\/large:[1-9]\d*: /m);
			assertFewStalls(turns, MEASURED_TURN_LIMIT_MS, `${CONCURRENT_SEARCHES} concurrent searches`);
		},
		LARGE_SESSION_TIMEOUT_MS,
	);
	it(
		"keeps event-loop turns short when the store answers many searches on the same turn",
		async () => {
			// 12 entries of 2,000 short lines each: every page is one entry the search renders and matches.
			await store.create(
				header("answered"),
				Array.from({ length: 12 }, (_, index) =>
					message(index + 1, `${index + 1}\n${"lorem ipsum dolor sit amet\n".repeat(2_000)}`),
				),
			);
			let held = 0;
			let answer!: () => void;
			const answered = new Promise<void>((resolve) => {
				answer = resolve;
			});
			// Each search's first page is read, then held, so the store answers them all on one turn.
			const holding = new Proxy(store, {
				get(target, key) {
					if (key === "searchIndex") return undefined;
					if (key === "readEntryRange")
						return async (...args: Parameters<SqlSessionStore["readEntryRange"]>) => {
							const page = await target.readEntryRange(...args);
							if (args[1].toSeq >= args[1].fromSeq && args[1].fromSeq === 1) {
								held++;
								await answered;
							}
							return page;
						};
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const router = routerOver({ timeMs: 60_000, rows: 10_000_000 }, holding);
			const calls = Array.from({ length: CONCURRENT_SEARCHES }, () =>
				router.search!("history://sessions/answered", request("\\d{7}q")),
			);
			let turns: WatchedTurns | undefined;
			try {
				// The store reads each search's header and first page on a thread of its own, one read at a time.
				const until = performance.now() + HELD_READS_WAIT_MS;
				while (held < CONCURRENT_SEARCHES && performance.now() < until)
					await new Promise((resolve) => setTimeout(resolve, 5));
				assert.equal(held, CONCURRENT_SEARCHES, "every search waits for its first page");
				const stopWatching = watchEventLoopTurns(MEASURED_TURN_LIMIT_MS);
				try {
					answer();
					await Promise.all(calls);
				} finally {
					turns = await stopWatching();
				}
			} finally {
				answer();
				await Promise.allSettled(calls);
			}
			assert.ok(turns);
			assertFewStalls(turns, MEASURED_TURN_LIMIT_MS, `${CONCURRENT_SEARCHES} searches answered on one turn`);
		},
		LARGE_SESSION_TIMEOUT_MS,
	);

	it("stops a search at its scan budget with the entries it searched and a URL that goes on exactly there", async () => {
		const entries: SessionEntry[] = [];
		for (let seed = 1; seed <= 3; seed++) {
			const random = seeded(seed);
			const id = `scan-${seed}`;
			entries.length = 0;
			for (let seq = 1; seq <= 400; seq++) {
				const needle = random() < 0.04 ? `NEEDLE-${seq}\n` : "";
				entries.push(message(seq, `entry ${seq}\n${needle}${"filler text ".repeat(80)}`));
			}
			await store.create(header(id), entries);
			const unbounded = matchRows(
				await searchToTheEnd(routerOver({}, withoutSearchIndex(store)), `history://sessions/${id}`, "NEEDLE-\\d+"),
				id,
			);
			assert.ok(unbounded.length > 0);
			for (const scanChars of [1, 3_000, 50_000, 150_000]) {
				const calls = await callsToTheEnd(
					routerOver({ scanChars }, withoutSearchIndex(store)),
					`history://sessions/${id}`,
					"NEEDLE-\\d+",
				);
				assert.deepEqual(
					matchRows(
						calls.map((call) => call.output),
						id,
					),
					unbounded,
					`seed ${seed}, scan budget ${scanChars}`,
				);
				const stopLine = new RegExp(
					`^history://sessions/${id}:0: \\[searched entries (\\d+)-(\\d+) of 400; the scan budget ran out; continue with history://sessions/${id}\\?cursor=(\\d+)\\]$`,
					"m",
				);
				let stops = 0;
				for (const call of calls) {
					const stop = stopLine.exec(call.output);
					if (stop === null) continue;
					stops++;
					const [from, through, cursor] = stop.slice(1).map(Number) as [number, number, number];
					const startedAt = Number(/\?cursor=(\d+)/.exec(call.url)?.[1] ?? 1);
					assert.equal(from, startedAt, `the stop line starts at the entry its URL named: ${call.url}`);
					assert.ok(through >= from, "each call searches at least one entry");
					assert.equal(cursor, through + 1, "the URL goes on at the first entry not searched");
				}
				assert.ok(stops > 0, `seed ${seed}, scan budget ${scanChars}: no call stopped at the scan budget`);
			}
		}
	});

	it("stops a multi-line search at its scan budget and goes on exactly there", async () => {
		const random = seeded(7);
		await store.create(
			header("multi"),
			Array.from({ length: 300 }, (_, index) =>
				message(
					index + 1,
					`entry ${index + 1}\n${random() < 0.05 ? "NEEDLE\nfollows" : "plain\nline"}\n${"filler ".repeat(60)}`,
				),
			),
		);
		const pattern = "NEEDLE\\nfollows";
		const unbounded = matchRows(await searchToTheEnd(routerOver({}), "history://sessions/multi", pattern), "multi");
		assert.ok(unbounded.length > 0);
		for (const scanChars of [1, 20_000]) {
			const outputs = await searchToTheEnd(routerOver({ scanChars }), "history://sessions/multi", pattern);
			assert.deepEqual(matchRows(outputs, "multi"), unbounded, `scan budget ${scanChars}`);
			assert.ok(outputs.some((output) => output.includes("; the scan budget ran out; continue with ")));
		}
	});

	it("does not spend the scan budget on entries the search index rules out", async () => {
		const entries = Array.from({ length: 400 }, (_, index) =>
			message(
				index + 1,
				`entry ${index + 1}\n${index + 1 === 123 || index + 1 === 345 ? "RARE-TOKEN here\n" : ""}${"filler text ".repeat(80)}`,
			),
		);
		await store.create(header("indexed"), entries);
		const texts = entries.map((entry, index) => ({
			seq: index + 1,
			parts: splitSearchTextParts(renderedLines(entry).join("\n")),
		}));
		assert.ok(await store.searchIndex!.extend("indexed", HISTORY_TEXT_FORMAT, 0, entries.length, texts));
		const budget = { scanChars: 2_000 };
		const indexed = (await routerOver(budget).search!("history://sessions/indexed", request("RARE-TOKEN"))) ?? "";
		assert.deepEqual(matchRows([indexed], "indexed"), [
			"history://sessions/indexed:123: RARE-TOKEN here",
			"history://sessions/indexed:345: RARE-TOKEN here",
		]);
		assert.doesNotMatch(indexed, /budget ran out/);
		const scanned =
			(await routerOver(budget, withoutSearchIndex(store)).search!(
				"history://sessions/indexed",
				request("RARE-TOKEN"),
			)) ?? "";
		assert.match(
			scanned,
			/^history:\/\/sessions\/indexed:0: \[searched entries 1-\d+ of 400; the scan budget ran out; /m,
		);
	});

	it("says it searched no entries when its time budget ran out before the first one", async () => {
		await store.create(header("hung"), [message(1, "one"), message(2, "two"), message(3, "three")]);
		const output =
			(await routerOver({ timeMs: 20 }, withHungEntryReads(store)).search!(
				"history://sessions/hung",
				request("two"),
			)) ?? "";
		assert.equal(
			output,
			"history://sessions/hung:0: [searched no entries from entry 1 of 3; the time budget ran out; continue with history://sessions/hung?cursor=1]",
		);
	});

	it("says it searched part of an entry when it stopped among that entry's matches", async () => {
		const many = Array.from({ length: 40 }, (_, line) => `NEEDLE ${line} ${"x".repeat(60)}`).join("\n");
		await store.create(header("partial"), [
			message(1, "nothing"),
			message(2, "nothing"),
			message(3, many),
			message(4, "NEEDLE late"),
		]);
		const router = routerOver({ bytes: 1_500 }, withoutSearchIndex(store));
		const first = (await router.search!("history://sessions/partial", request("NEEDLE"))) ?? "";
		assert.match(
			first,
			/^history:\/\/sessions\/partial:0: \[searched entries 1-2 of 4 and part of entry 3; the byte budget ran out; continue with history:\/\/sessions\/partial\?cursor=3\.\d+\]$/m,
		);
		const second = (await router.search!(nextUrl(first)!, request("NEEDLE"))) ?? "";
		assert.match(
			second,
			/^history:\/\/sessions\/partial:0: \[searched part of entry 3 of 4; the byte budget ran out; continue with history:\/\/sessions\/partial\?cursor=3\.\d+\]$/m,
		);
	});
	it(
		"pages the offline session search past a scan budget stop",
		async () => {
			const file = join(dir, "offline.sqlite");
			const raw = await openNodeSqliteDatabase(file);
			const offline = await SqlSessionStore.open(raw);
			// 360 entries of about 100,000 characters: more text than one call's scan budget matches.
			await offline.create(
				{ ...header("big"), cwd: dir },
				Array.from({ length: 360 }, (_, index) =>
					message(
						index + 1,
						`${index === 0 || index === 359 ? "NEEDLE " : ""}entry ${index + 1}\n${"filler words ".repeat(7_700)}`,
					),
				),
			);
			await offline.close();
			await raw.close();
			const pages: string[] = [];
			await searchStoredSession(
				{ kind: "search-session", file, sessionId: "big", pattern: "NEEDLE" },
				dir,
				(text) => {
					pages.push(text);
				},
			);
			assert.ok(pages.length >= 2, `the search printed ${pages.length} page(s):\n${pages.join("\n---\n")}`);
			assert.match(pages[0]!, /; the scan budget ran out; continue with /);
			assert.match(pages.join("\n"), /^history:\/\/sessions\/big:1: NEEDLE entry 1$/m);
			assert.match(pages.join("\n"), /^history:\/\/sessions\/big:360: NEEDLE entry 360$/m);
		},
		LARGE_SESSION_TIMEOUT_MS,
	);
});

describe("the event-loop turn limit a test can check on its CPU clock", () => {
	function watched(turns: readonly WatchedTurn[], cpuClockStepMs: number, keptOverMs: number): WatchedTurns {
		const kept = turns.map((turn) => ({
			atMs: turn.start,
			wallMs: turn.end - turn.start,
			cpuMs: turn.cpu,
			collectedMs: 0,
			blockedMs: turnBlockedMs(turn, [], cpuClockStepMs),
		}));
		return {
			count: 690_440,
			keptOverMs,
			blockedMs: kept.map((turn) => turn.blockedMs),
			kept,
			window: { wallMs: 2_013, threadCpuMs: 1_953, processCpuMs: 3_945 },
		};
	}

	it("passes turns of 11 to 13 ms that a 15 ms Windows CPU clock charged one step each", () => {
		// The five turns a Windows CI run of the concurrent-searches test read past 10 ms.
		const chargedOneStep = [
			{ start: 96, end: 109, cpu: 15 },
			{ start: 201, end: 214, cpu: 15 },
			{ start: 166, end: 178, cpu: 16 },
			{ start: 214, end: 225, cpu: 16 },
			{ start: 384, end: 395, cpu: 16 },
		];
		const limit = measurableTurnLimitMs(TURN_LIMIT_MS, 15);
		assertFewStalls(watched(chargedOneStep, 15, limit), limit, "searches on a 15 ms CPU clock");
	});

	it("fails the same turns when a precise CPU clock shows they were 11 to 13 ms of work", () => {
		const worked = [
			{ start: 96, end: 109, cpu: 13 },
			{ start: 201, end: 214, cpu: 13 },
			{ start: 166, end: 178, cpu: 12 },
			{ start: 214, end: 225, cpu: 11 },
			{ start: 384, end: 395, cpu: 11 },
		];
		const limit = measurableTurnLimitMs(TURN_LIMIT_MS, 0.001);
		assert.equal(limit, TURN_LIMIT_MS);
		assert.throws(
			() => assertFewStalls(watched(worked, 0.001, limit), limit, "searches on a precise CPU clock"),
			/held the event loop for more than 10 ms 5 times/,
		);
	});

	it("still fails turns of 25 ms of work on a Windows CPU clock", () => {
		const windowsTick = 15.625;
		const busy = [0, 100, 200, 300].map((start) => ({ start, end: start + 25, cpu: windowsTick }));
		const limit = measurableTurnLimitMs(TURN_LIMIT_MS, windowsTick);
		assert.throws(
			() => assertFewStalls(watched(busy, windowsTick, limit), limit, "25 ms busy turns"),
			/held the event loop for more than 15\.625 ms 4 times/,
		);
	});

	it("allows at most one clock step past the limit, and none where the clock steps no further than the limit", () => {
		for (const limit of [1, 3, 10, 12, 20])
			for (const step of [0.001, 1, 4, 10, 15, 15.625]) {
				const measured = measurableTurnLimitMs(limit, step);
				assert.ok(measured >= limit, `limit ${limit} ms, step ${step} ms: ${measured} ms is below the limit`);
				assert.ok(measured <= limit + step, `limit ${limit} ms, step ${step} ms: ${measured} ms is past one step`);
				if (step <= limit) assert.equal(measured, limit, `limit ${limit} ms, step ${step} ms`);
			}
	});
});
