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
import { matchLinesNativeInWorker } from "../src/core/tools/history-regex-worker.js";
import {
	loadNativeSearchBinding,
	type NativeTextSearchOptions,
	nativeSearchBindingPath,
} from "../src/core/tools/search-native.js";
import { cpuMs } from "./helpers/event-loop-turns.js";

// Tests that queue a request behind a busy pattern worker need it to be the only shared one, as on a machine with three
// cores; with more, the request runs on another worker.
vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const availableParallelism = () => 3;
	return { ...actual, availableParallelism, default: { ...actual, availableParallelism } };
});

const PROJECT = resolve("/projects/matching-off-thread");
/** Calls of the native engine compared with one pattern and with a new pattern each. */
const CALLS = 200;
/** Native batches whose answers the engine thread reads late. */
const LATE_BATCHES = 8;
/** Searches run together, as a swarm of subagents runs them. */
const SEARCHES_AT_ONCE = 300;
/** A pattern whose batches stay slow on the text of {@link withSlowSession} even once it is built. */
const SLOW_PATTERN = "\\w+\\b \\d{7}q";
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1_664_525 + 1_013_904_223) >>> 0;
		return state / 2 ** 32;
	};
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

/** A store whose sessions have no search index, so every search matches every entry it reaches. */
function withoutSearchIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/**
 * The store with its history pages read parsed, as a store that ignores raw reads answers: the search then turns them
 * into lines and matches their batches itself, as this file's engine-thread tests need.
 */
function withParsedReads(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "readEntryRange")
				return (sessionId: string, { raw: _raw, ...query }: SessionEntriesQuery) =>
					target.readEntryRange!(sessionId, query);
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

const ALPHABET = ["a", "b", "z", "Q", "0", "7", "٣", "Ⅻ", "é", "ß", " ", "\t", "-", "_", "😀", "\u2028"];
const PATTERNS = [
	"\\d{3}",
	"\\w+\\s\\d",
	"^a",
	"b$",
	"(?i)q\\d",
	"[٣Ⅻ]+",
	"z|7",
	"\\bab",
	"é\\w",
	"(",
	"(?-u)\\d{2}",
	"😀.",
];

describe("history:// pattern matching off the engine thread (#7111)", () => {
	it("matches one pattern against batch after batch for a fraction of building it each time", () => {
		const native = loadNativeSearchBinding();
		assert.ok(native?.search, "the native search engine is installed");
		const text = "lorem ipsum dolor 12345 sit amet\n".repeat(120);
		const timed = (pattern: (call: number) => string) => {
			const started = performance.now();
			for (let call = 0; call < CALLS; call++)
				native.search(text, { pattern: pattern(call), multiline: false, contextBefore: 0, contextAfter: 0 });
			return performance.now() - started;
		};
		// Patterns with Unicode classes, as `\d` is, take longest to build.
		const fresh = timed((call) => `amet${call}\\d{3}`);
		const repeated = timed(() => "amet\\d{3}");
		assert.ok(
			repeated * 4 < fresh,
			`${CALLS} calls took ${repeated.toFixed(1)} ms with one pattern, ${fresh.toFixed(1)} ms with a new one each`,
		);
	});

	it("keeps one pattern worker for native batches of long searches, however late the engine thread reads its answers", async () => {
		const nativePath = nativeSearchBindingPath();
		assert.ok(nativePath, "the native search engine is installed");
		const ended = vi.spyOn(Worker.prototype, "terminate");
		try {
			const text = "lorem ipsum dolor 12345\n".repeat(400);
			const options = {
				pattern: "dolor \\d+",
				ignoreCase: false,
				multiline: false,
				contextBefore: 0,
				contextAfter: 0,
			};
			for (let batch = 0; batch < LATE_BATCHES; batch++) {
				// A background search's batch: its call has minutes left.
				const answer = matchLinesNativeInWorker(text, options, nativePath, 120_000);
				// The engine thread is busy past the worker's answer, as under a swarm's load.
				const busyUntil = performance.now() + 250;
				while (performance.now() < busyUntil);
				const outcome = await answer;
				assert.ok(
					"lineNumbers" in outcome && outcome.lineNumbers.length === 400,
					JSON.stringify(outcome).slice(0, 200),
				);
			}
			assert.equal(
				ended.mock.calls.length,
				0,
				`${ended.mock.calls.length} pattern workers were ended for ${LATE_BATCHES} batches`,
			);
		} finally {
			ended.mockRestore();
		}
	}, 120_000);

	it("lets go of a native batch its caller stopped waiting for as soon as its worker answers", async () => {
		const nativePath = nativeSearchBindingPath();
		assert.ok(nativePath, "the native search engine is installed");
		const text = "lorem ipsum dolor 12345\n".repeat(400);
		const options = { pattern: "dolor \\d+", ignoreCase: false, multiline: false, contextBefore: 0, contextAfter: 0 };
		const ended = vi.spyOn(Worker.prototype, "terminate");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const controller = new AbortController();
			const stopped = matchLinesNativeInWorker(text, options, nativePath, 120_000, controller.signal);
			controller.abort(new Error("stopped by the caller"));
			await assert.rejects(stopped, /stopped by the caller/);
			// The next batch runs on the same worker once it has answered the stopped one.
			const next = await matchLinesNativeInWorker(text, options, nativePath, 120_000);
			assert.ok("lineNumbers" in next && next.lineNumbers.length === 400);
			assert.equal(vi.getTimerCount(), 0, "a timer still holds the stopped batch");
			assert.equal(ended.mock.calls.length, 0, "a worker finishing a short batch was ended rather than kept");
		} finally {
			vi.useRealTimers();
			ended.mockRestore();
		}
	});

	it("runs a batch that waited behind a stopped one once the grace ends the worker that never answered", async () => {
		const nativePath = nativeSearchBindingPath();
		assert.ok(nativePath, "the native search engine is installed");
		const text = "lorem ipsum dolor 12345\n".repeat(400);
		const options = { pattern: "dolor \\d+", ignoreCase: false, multiline: false, contextBefore: 0, contextAfter: 0 };
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		let next: ReturnType<typeof matchLinesNativeInWorker> | undefined;
		try {
			const controller = new AbortController();
			const stopped = matchLinesNativeInWorker(text, options, nativePath, 120_000, controller.signal);
			// Queued behind the batch the worker is matching.
			next = matchLinesNativeInWorker(text, options, nativePath, 120_000);
			controller.abort(new Error("stopped by the caller"));
			// The grace passes before the worker's answer is read: the worker is ended, and the waiting batch goes on.
			vi.advanceTimersByTime(10_000);
			await assert.rejects(stopped, /stopped by the caller/);
		} finally {
			vi.useRealTimers();
		}
		const outcome = await Promise.race([
			next!,
			new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 10_000).unref()),
		]);
		assert.ok(typeof outcome === "object" && "lineNumbers" in outcome && outcome.lineNumbers.length === 400);
	}, 30_000);

	it("ends the worker of a stopped native batch that has not answered after the grace, and the next batch runs", async () => {
		const nativePath = nativeSearchBindingPath();
		assert.ok(nativePath, "the native search engine is installed");
		const text = "lorem ipsum dolor 12345\n".repeat(400);
		const options = { pattern: "dolor \\d+", ignoreCase: false, multiline: false, contextBefore: 0, contextAfter: 0 };
		const ended = vi.spyOn(Worker.prototype, "terminate");
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			const controller = new AbortController();
			const stopped = matchLinesNativeInWorker(text, options, nativePath, 120_000, controller.signal);
			controller.abort(new Error("stopped by the caller"));
			// Ten seconds pass before the engine thread reads the worker's answer.
			vi.advanceTimersByTime(10_000);
			await assert.rejects(stopped, /stopped by the caller/);
			assert.equal(ended.mock.calls.length, 1, "the busy worker is ended once its grace is over");
			const next = await matchLinesNativeInWorker(text, options, nativePath, 120_000);
			assert.ok("lineNumbers" in next && next.lineNumbers.length === 400);
		} finally {
			vi.useRealTimers();
			ended.mockRestore();
		}
	});

	it("gives exactly the line numbers the engine thread gives, for the same text and pattern", async () => {
		const native = loadNativeSearchBinding();
		const nativePath = nativeSearchBindingPath();
		assert.ok(native?.search && nativePath, "the native search engine is installed");
		const random = seeded(7111);
		for (let round = 0; round < 60; round++) {
			const lines = Array.from({ length: 1 + Math.floor(random() * 40) }, () =>
				Array.from(
					{ length: Math.floor(random() * 30) },
					() => ALPHABET[Math.floor(random() * ALPHABET.length)],
				).join(""),
			);
			const text = lines.join("\n");
			for (const pattern of PATTERNS) {
				const options: NativeTextSearchOptions = {
					pattern,
					ignoreCase: random() < 0.3,
					multiline: false,
					contextBefore: 0,
					contextAfter: 0,
				};
				let expected: readonly number[] | "error";
				try {
					const result = native.search(text, options);
					expected = result.error ? "error" : result.matches.map((match) => match.lineNumber);
				} catch {
					expected = "error";
				}
				const offThread = await matchLinesNativeInWorker(text, options, nativePath, 10_000);
				const actual =
					"lineNumbers" in offThread ? offThread.lineNumbers : "nativeError" in offThread ? "error" : offThread;
				assert.deepEqual(actual, expected, `pattern ${JSON.stringify(pattern)} on ${JSON.stringify(text)}`);
			}
		}
	});

	async function withSlowSession(run: (search: (signal?: AbortSignal) => Promise<string>) => Promise<void>) {
		const dir = mkdtempSync(join(tmpdir(), "atomic-history-off-thread-"));
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const store = await SqlSessionStore.open(raw);
		try {
			// 150 entries of 2,000 lines; entries 40 and 140 hold the only line the pattern matches. The text is not all
			// ASCII, so the pattern's word boundary keeps the regex engine off its fast path: each batch stays slow even
			// once the pattern is built.
			await store.create(
				{ id: "slow", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				Array.from({ length: 150 }, (_, index) =>
					message(
						index + 1,
						`${index + 1 === 40 || index + 1 === 140 ? "code 1234567q\n" : ""}${"lörem ipsum dolor 12345\n".repeat(2_000)}`,
					),
				),
			);
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutSearchIndex(store),
				budget: { timeMs: 120_000 },
			});
			await run(
				async (signal) =>
					(await router.search!("history://sessions/slow", {
						pattern: SLOW_PATTERN,
						ignoreCase: false,
						literal: false,
						contextBefore: 0,
						contextAfter: 0,
						...(signal === undefined ? {} : { signal }),
					})) ?? "",
			);
		} finally {
			await store.close();
			await raw.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("sends batches to a worker once many searches together take their share of the engine thread", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-history-off-thread-share-"));
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const store = await SqlSessionStore.open(raw);
		const sent = vi.spyOn(Worker.prototype, "postMessage");
		try {
			// One short entry: each search matches a single batch, so no search reaches a second batch that its own
			// first one could send to a worker.
			await store.create(
				{ id: "busy", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				[message(1, "lorem ipsum dolor 12345 sit amet\n".repeat(40))],
			);
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withParsedReads(withoutSearchIndex(store)),
				budget: { timeMs: 120_000 },
			});
			// Each search has its own pattern, as searches for different words do, so each builds its pattern anew.
			const search = async (_: unknown, index: number) =>
				(await router.search!("history://sessions/busy", {
					pattern: `dolor ${index}\\d+ \\w*amet`,
					ignoreCase: false,
					literal: false,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			const outputs = await Promise.all(Array.from({ length: SEARCHES_AT_ONCE }, search));
			assert.ok(outputs.every((output) => !output.includes("history://sessions/busy:1:")));
			const offThread = sent.mock.calls.filter(
				([message]) => (message as { op?: string } | undefined)?.op === "native-lines",
			).length;
			assert.ok(offThread > 0, `all ${SEARCHES_AT_ONCE} searches were matched on the engine thread`);
		} finally {
			sent.mockRestore();
			await store.close();
			await raw.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);

	const SLOW_MATCHES = [
		"history://sessions/slow:40: code 1234567q",
		"history://sessions/slow:140: code 1234567q",
	].join("\n");

	it("matches a slow pattern on a worker, so the engine thread stays mostly free during the search", async () => {
		await withSlowSession(async (search) => {
			const wallStart = performance.now();
			const cpuStart = cpuMs();
			const output = await search();
			const share = (cpuMs() - cpuStart) / (performance.now() - wallStart);
			assert.equal(output, SLOW_MATCHES);
			assert.ok(share < 0.6, `the engine thread was busy ${Math.round(100 * share)}% of the search`);
		});
	}, 120_000);

	it("matches on the engine thread when a pattern worker cannot take the batch", async () => {
		const send = Worker.prototype.postMessage;
		const refused = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (
			this: Worker,
			message: unknown,
			transfer?: readonly Transferable[],
		) {
			const op = (message as { op?: string } | undefined)?.op;
			if (op === "native-lines" || op === "match-entries") throw new Error("the worker refused it");
			return send.call(this, message, transfer as never);
		});
		try {
			await withSlowSession(async (search) => {
				assert.equal(await search(), SLOW_MATCHES);
			});
			const tried = new Set(refused.mock.calls.map(([message]) => (message as { op?: string } | undefined)?.op));
			assert.ok(tried.has("match-entries"), "the search tried a worker for its pages");
			assert.ok(tried.has("native-lines"), "the search tried a worker for its slow batches");
		} finally {
			refused.mockRestore();
		}
	}, 120_000);

	it("stops a search whose signal aborts while a worker matches its batch", async () => {
		await withSlowSession(async (search) => {
			const controller = new AbortController();
			const searching = search(controller.signal);
			setTimeout(() => controller.abort(new Error("stopped by kill")), 150);
			await assert.rejects(searching, /stopped by kill/);
		});
	}, 120_000);
});
