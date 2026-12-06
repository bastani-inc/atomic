import assert from "node:assert/strict";
import { test } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionPage,
	type SessionRecordHeader,
	type SessionStore,
} from "../../packages/coding-agent/src/core/storage/session/types.js";
import { indexStoreHistory } from "../../packages/coding-agent/src/core/tools/history-indexer.js";
import { indexLiterals } from "../../packages/coding-agent/src/core/tools/history-literals.js";
import {
	createHistoryRouter,
	KEYS_MODE_SESSIONS,
} from "../../packages/coding-agent/src/core/tools/history-protocol.js";
import { originalHistoryNote } from "../../packages/coding-agent/src/core/tools/history-search-wire.js";
import { HISTORY_TEXT_FORMAT } from "../../packages/coding-agent/src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../../packages/coding-agent/src/core/tools/resource-selectors.js";
import { type StorageBackendScope, storageBackends } from "../helpers/storage-backends.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

/**
 * A multi-session `history://` search on a SQL store reads one ordered page of sessions at a time and searches only the
 * sessions the search index says may hold a match. These tests compare it, on random stores of every backend, with the
 * same search over the same store read the way any store is read: every session listed, every entry scanned. Following
 * every continuation must give the same matches, each once.
 */

useTemporaryAgentDir();

const PROJECT = "/projects/session-pages";
const OTHER = "/projects/session-pages-other";
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const WORDS = ["alpha", "beta", "gamma7", "delta", "camelCaseName", "STRASSE", "straße", "kappa", "omega", "x_y-z"];
const TIME_MS = 120_000;
const TEST_TIMEOUT_MS = 900_000;

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function header(id: string, at: number, cwd = PROJECT, internal = false): SessionRecordHeader {
	return {
		id,
		version: SESSION_FORMAT_VERSION,
		createdAt: new Date(at).toISOString(),
		cwd,
		...(internal ? { internal: true } : {}),
	};
}

/** Entries of plain words, now and then a needle numbered by session, so each session holds few matches of one. */
function entries(next: () => number, prefix: string, count: number, start: number, needle: number): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (let index = 0; index < count; index++) {
		const id = `${prefix}-e${index + 1}`;
		const at = start + index * 1_000;
		const words = Array.from({ length: 3 + Math.floor(next() * 8) }, () => WORDS[Math.floor(next() * WORDS.length)]!);
		if (next() < 0.06) words.push(`needle-${needle}`);
		if (next() < 0.02) words.push("rare-marker");
		const text = words.join(next() < 0.2 ? "\n" : " ");
		out.push(
			next() < 0.15
				? ({
						type: "custom",
						id,
						parentId: null,
						timestamp: new Date(at).toISOString(),
						customType: "note",
						data: { text },
					} as SessionEntry)
				: {
						type: "message",
						id,
						parentId: out.at(-1)?.id ?? null,
						timestamp: new Date(at).toISOString(),
						message: { role: next() < 0.5 ? "user" : "toolResult", content: text, timestamp: at } as never,
					},
		);
	}
	return out;
}

/** `store` read as any store is: without pages of sessions and without a search index. */
function listedAndScanned(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "listPage" || key === "matchSessions" || key === "searchIndex") return undefined;
			const value = Reflect.get(target, key);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function request(pattern: string, ignoreCase = false): InternalSearchRequest {
	return { pattern, ignoreCase, literal: false, contextBefore: 0, contextAfter: 0 };
}

/** The continuation of a search's page: on its coverage line, never on a session's own note. */
function continuation(text: string): string | undefined {
	for (const line of text.split("\n")) {
		if (!line.startsWith("history://sessions") || line.startsWith("history://sessions/")) continue;
		const found = /; continue with (history:\/\/sessions(?:[?:][^\s\]]*)?)\]$/.exec(line);
		if (found) return found[1];
	}
	return undefined;
}

/** Every session row of every page of the chain from `url`, and its coverage lines. */
async function follow(
	store: SessionStore,
	url: string,
	search: InternalSearchRequest,
	bytes: number,
	current?: string,
): Promise<{ readonly rows: string[]; readonly coverage: string[]; readonly calls: number }> {
	const router = createHistoryRouter({
		cwd: PROJECT,
		...(current === undefined ? {} : { currentSessionId: current }),
		sessionStore: () => store,
		budget: { bytes, rows: 50_000_000, timeMs: TIME_MS },
	});
	const rows: string[] = [];
	const coverage: string[] = [];
	let next: string | undefined = url;
	let calls = 0;
	while (next !== undefined) {
		calls++;
		assert.ok(calls < 2_000, `the chain from ${url} does not end`);
		const text = (await router.search!(next, search)) ?? "";
		for (const line of text.split("\n")) {
			if (line.startsWith("history://sessions/")) rows.push(line);
			else if (line.startsWith("history://sessions")) coverage.push(line);
		}
		next = continuation(text);
	}
	return { rows, coverage, calls };
}

/** Sessions of both projects: forks, rewrites, deletes, internal ones, one-entry ones, and some indexed in part. */
async function randomStore(store: SqlSessionStore, next: () => number, sessions: number): Promise<string[]> {
	const ids: string[] = [];
	const add = async (id: string, cwd: string, count: number, internal = false) => {
		const created = BASE + Math.floor(next() * 50) * 60_000;
		await store.create(header(id, created, cwd, internal), entries(next, id, count, created + 1_000, ids.length));
		ids.push(id);
	};
	for (let n = 0; n < sessions; n++) {
		await add(
			`s${n}`,
			next() < 0.75 ? PROJECT : OTHER,
			next() < 0.15 ? 1 : 2 + Math.floor(next() * 60),
			next() < 0.1,
		);
	}
	const parent = ids.find((id) => id !== "s0") ?? "s0";
	const head = await store.readEntrySizes!(parent, 1, 0);
	if (head.lastSeq >= 2) {
		await store.createFork!(
			header("fork", BASE + 7 * 60_000),
			completeSessionForkStream(parent, head.epoch, head.lastSeq - 1),
			{ store, sessionId: parent, epoch: head.epoch, hashes: [], receipts: new Map() },
		);
		await store.append("fork", entries(next, "fork", 5, BASE + 90 * 60_000, 99), { expectSeq: head.lastSeq - 1 });
		ids.push("fork");
	}
	await indexStoreHistory(store);
	// After the index: a rewrite, a delete, new activity on old sessions and new sessions the index has not reached.
	const rewritten = ids[1]!;
	const before = await store.readEntrySizes!(rewritten, 1, 0);
	await store.replace(rewritten, header(rewritten, BASE), entries(next, `${rewritten}-v2`, 9, BASE + 1_000, 7), {
		expectSeq: before.lastSeq,
	});
	await store.delete(ids[2]!);
	for (const id of ids.slice(3, 6)) {
		const sizes = await store.readEntrySizes!(id, 1, 0);
		await store.append(id, entries(next, `${id}-late`, 3, BASE + 200 * 60_000 + ids.indexOf(id), 42), {
			expectSeq: sizes.lastSeq,
		});
	}
	for (let n = 0; n < 4; n++) await add(`late${n}`, PROJECT, 2 + Math.floor(next() * 20));
	return ids.filter((id) => id !== ids[2]);
}

const PATTERNS: readonly InternalSearchRequest[] = [
	request("needle-1\\b"),
	request("needle-\\d+"),
	request("rare-marker"),
	request("gamma\\d"),
	request("alpha.*gamma"),
	request("delta|omega"),
	request("strasse", true),
	request("camelCase(Name|Thing)"),
	request("absent-literal-xyz"),
	request("\\d{2}x"),
	request("kappa\\nomega"),
];

async function onBackend(name: string, run: (store: SqlSessionStore, scope: StorageBackendScope) => Promise<void>) {
	const backend = storageBackends.find((candidate) => candidate.name === name)!;
	const scope = await backend.openScope();
	try {
		const store = await SqlSessionStore.open(await scope.connect(), { prefix: scope.prefix });
		try {
			await run(store, scope);
		} finally {
			await store.close();
		}
	} finally {
		await scope.close();
	}
}

for (const backend of storageBackends) {
	const run = backend.skipReason === undefined ? test : test.skip;

	run(
		`a paged multi-session search finds what listing and scanning every session finds, each match once, on ${backend.name}`,
		{ timeout: TEST_TIMEOUT_MS },
		async () => {
			for (const seed of [11, 12]) {
				await onBackend(backend.name, async (store) => {
					const next = random(seed);
					const ids = await randomStore(store, next, 36);
					const current = ids[4];
					const reference = listedAndScanned(store);
					for (const pattern of PATTERNS) {
						for (const url of ["history://sessions?limit=2", "history://sessions?limit=3&project=all"]) {
							for (const bytes of [8_000_000, 1_500]) {
								const scanned = await follow(reference, url, pattern, bytes, current);
								// A session's matches past its first ten are a note, counted from where each call resumed in
								// it: under a small budget that differs with the pages, whatever chose the sessions.
								if (bytes < 8_000_000 && scanned.rows.some((row) => row.includes(" more in this session;")))
									continue;
								const paged = await follow(store, url, pattern, bytes, current);
								const label = `seed ${seed}, ${pattern.pattern} from ${url} in ${bytes} bytes`;
								assert.deepEqual([...paged.rows].sort(), [...scanned.rows].sort(), label);
							}
						}
					}
				});
			}
		},
	);

	run(
		`pages of sessions cover each session once, in order, and keep every session that may hold a match, on ${backend.name}`,
		{ timeout: TEST_TIMEOUT_MS },
		async () => {
			await onBackend(backend.name, async (store) => {
				const next = random(21);
				await randomStore(store, next, 30);
				const listed: string[] = [];
				for await (const summary of store.list({ cwd: PROJECT, withoutSearchText: true })) listed.push(summary.id);
				for (const limit of [1, 2, 5]) {
					// By offset and by position, the pages list the scope once, in the order a full listing sorts it.
					const byOffset: string[] = [];
					const byPosition: string[] = [];
					let page: SessionPage | undefined;
					for (let offset = 0; ; offset += limit) {
						page = await store.listPage!({ cwd: PROJECT, offset, limit });
						assert.ok(page !== undefined);
						assert.equal(page.total, listed.length);
						byOffset.push(...page.items.map((item) => item.position.id));
						if (page.end >= page.total) break;
					}
					page = await store.listPage!({ cwd: PROJECT, limit });
					for (;;) {
						assert.ok(page !== undefined);
						for (const [index, item] of page.items.entries()) assert.equal(item.place, page.start + index);
						byPosition.push(...page.items.map((item) => item.position.id));
						if (page.last === undefined || page.end >= page.total) break;
						const after: SessionPage | undefined = await store.listPage!({
							cwd: PROJECT,
							after: page.last,
							limit,
						});
						assert.equal(after?.start, page.end, "the next page starts where the last one ended");
						page = after;
					}
					assert.deepEqual(byOffset, byPosition);
					assert.deepEqual([...byOffset].sort(), [...listed].sort());
					assert.equal(new Set(byOffset).size, byOffset.length);
				}
				// With a pattern, the pages pass over each session once and keep each session the index cannot rule out.
				for (const pattern of PATTERNS) {
					const anyOf = indexLiterals(pattern.pattern, pattern.ignoreCase, false);
					if (anyOf === undefined) continue;
					const match = { anyOf, format: HISTORY_TEXT_FORMAT };
					const kept = new Set<string>();
					let page = await store.listPage!({ cwd: PROJECT, limit: 2, match });
					let passed = 0;
					for (;;) {
						assert.ok(page !== undefined);
						assert.equal(page.start, passed);
						for (const item of page.items) kept.add(item.position.id);
						passed = page.end;
						if (page.last === undefined || page.end >= page.total) break;
						page = await store.listPage!({ cwd: PROJECT, after: page.last, limit: 2, match });
					}
					assert.equal(passed, listed.length);
					const asked = await store.matchSessions!(listed, match);
					assert.deepEqual([...asked!.keys()].sort(), [...listed].sort(), "an answer for each session");
					assert.deepEqual(
						[...kept].sort(),
						[...asked!]
							.filter(([, verdict]) => verdict.mayMatch)
							.map(([id]) => id)
							.sort(),
						pattern.pattern,
					);
					for (const id of listed) {
						const coverage = await store.searchIndex!.coverage(id, HISTORY_TEXT_FORMAT);
						const indexed = coverage !== undefined && coverage.indexedSeq === coverage.lastSeq;
						const hits = indexed
							? await store.searchIndex!.candidates(id, anyOf, 1, coverage.lastSeq, 1_000_000)
							: undefined;
						if (coverage !== undefined && coverage.lastSeq > 0 && (!indexed || (hits?.length ?? 0) > 0))
							assert.ok(kept.has(id), `${pattern.pattern}: session ${id} may hold a match but was ruled out`);
					}
				}
			});
		},
	);

	run(
		`a search over more than ${KEYS_MODE_SESSIONS} sessions pages them by position and passes over those that cannot match, on ${backend.name}`,
		{ timeout: TEST_TIMEOUT_MS },
		async () => {
			await onBackend(backend.name, async (store) => {
				const next = random(31);
				const sessions = KEYS_MODE_SESSIONS + 60;
				let planted = 0;
				for (let n = 0; n < sessions; n++) {
					const created = BASE + n * 60_000;
					const id = `bulk-${String(n).padStart(5, "0")}`;
					const plant = n % 300 === 7;
					if (plant) planted++;
					const body = entries(next, id, 2, created + 1_000, n).map((entry, index) =>
						plant && index === 1 && entry.type === "message"
							? ({
									...entry,
									message: { ...entry.message, content: `the bulk-needle of ${id}` },
								} as SessionEntry)
							: entry,
					);
					await store.create(header(id, created), body);
				}
				await indexStoreHistory(store);
				const reference = listedAndScanned(store);
				for (const pattern of [
					request("bulk-needle"),
					request("bulk-needle of bulk-0\\d+7"),
					request("needle-\\d+"),
				]) {
					// The scan lists every session at each call, so it takes the largest pages; the matches don't depend on that.
					const scanned = await follow(reference, "history://sessions?limit=200", pattern, 8_000_000);
					for (const bytes of [8_000_000, 2_000]) {
						const paged = await follow(store, "history://sessions?limit=4", pattern, bytes);
						assert.deepEqual([...paged.rows].sort(), [...scanned.rows].sort(), pattern.pattern);
						if (pattern.pattern === "bulk-needle") {
							assert.equal(paged.rows.length, planted);
							// Pages of 4 over 2,108 sessions would take 527 calls; the index leaves a few.
							assert.ok(paged.calls <= 2 * Math.ceil(planted / 4) + 2, `${paged.calls} calls`);
							assert.ok(
								paged.coverage.some((line) => / \(\d+ ruled out by the search index\)/.test(line)),
								paged.coverage.join("\n"),
							);
						}
					}
				}
			});
		},
	);
}

test("a page that the index thinned names what it ruled out, and keeps its search position", async () => {
	await onBackend("SQLite file", async (store) => {
		const next = random(41);
		for (let n = 0; n < 14; n++) {
			const created = BASE + n * 60_000;
			const id = `kept-${String(n).padStart(2, "0")}`;
			const body = entries(next, id, 3, created + 1_000, n);
			if (n === 3 || n === 8)
				body.push({
					type: "message",
					id: `${id}-hit`,
					parentId: null,
					timestamp: new Date(created + 30_000).toISOString(),
					message: { role: "user", content: `only-here-marker in ${id}`, timestamp: created + 30_000 },
				});
			await store.create(header(id, created), body);
		}
		await indexStoreHistory(store);
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		const first = (await router.search!("history://sessions?limit=1", request("only-here-marker")))!;
		const line = first.split("\n").find((candidate) => /^history:\/\/sessions[?:]/.test(candidate));
		assert.ok(line !== undefined, first);
		// Of the newest sessions, 13 to 9 hold no marker, 8 holds one, and 7 to 4 hold none: the page searches 8 and
		// covers the sessions up to the next one that holds the marker, 3, the eleventh newest.
		assert.match(
			line,
			/^history:\/\/sessions\?limit=1:0: \[searched sessions 1-10 of 14 \(9 ruled out by the search index\); continue with history:\/\/sessions\?offset=10&limit=1&after=[^&]+\.kept-04&o=c!*\]$/,
		);
		assert.ok(originalHistoryNote(line) !== undefined, "the wire check accepts the line");
		assert.match(first, /^history:\/\/sessions\/kept-08:\d+: only-here-marker in kept-08$/m);
		const second = (await router.search!(continuation(first)!, request("only-here-marker")))!;
		// Copied with the `]` that closes its line, the continuation names the same position.
		assert.equal(await router.search!(`${continuation(first)!}]`, request("only-here-marker")), second);
		assert.match(second, /^history:\/\/sessions\/kept-03:\d+: only-here-marker in kept-03$/m);
		assert.equal(continuation(second), undefined, second);
	});
});

test("a scope with a session time not in ISO 8601 form is listed and scanned as before", async () => {
	await onBackend("SQLite file", async (store) => {
		const next = random(51);
		for (let n = 0; n < 6; n++) {
			const created = BASE + n * 60_000;
			await store.create(header(`plain-${n}`, created), entries(next, `plain-${n}`, 4, created + 1_000, n));
		}
		await store.create(
			{ id: "odd", version: SESSION_FORMAT_VERSION, createdAt: "2026-11-01T00:00:00Z", cwd: PROJECT },
			[],
		);
		await indexStoreHistory(store);
		assert.equal(await store.listPage!({ cwd: PROJECT, limit: 2 }), undefined);
		for (const pattern of PATTERNS.slice(0, 4)) {
			const paged = await follow(store, "history://sessions?limit=2", pattern, 1_500);
			const scanned = await follow(listedAndScanned(store), "history://sessions?limit=2", pattern, 1_500);
			assert.deepEqual(paged.rows, scanned.rows, pattern.pattern);
		}
	});
});

test("a paged listing reads the same lines as a full listing", async () => {
	await onBackend("SQLite file", async (store) => {
		const next = random(61);
		await randomStore(store, next, 20);
		const paged = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
		const listed = createHistoryRouter({ cwd: PROJECT, sessionStore: () => listedAndScanned(store) });
		for (const url of [
			"history://sessions",
			"history://sessions?limit=3",
			"history://sessions?limit=3&offset=6",
			"history://sessions?project=all&limit=7&offset=2",
			"history://sessions?offset=500",
		])
			assert.equal(await paged.read!(url), await listed.read!(url), url);
	});
});
