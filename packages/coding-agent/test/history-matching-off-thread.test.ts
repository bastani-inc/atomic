import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import { matchLinesNativeInWorker } from "../src/core/tools/history-regex-worker.js";
import {
	loadNativeSearchBinding,
	type NativeTextSearchOptions,
	nativeSearchBindingPath,
} from "../src/core/tools/search-native.js";
import { cpuMs } from "./helpers/event-loop-turns.js";

const PROJECT = resolve("/projects/matching-off-thread");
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

	it("matches a slow pattern on a worker, so the engine thread stays mostly free during the search", async () => {
		const dir = mkdtempSync(join(tmpdir(), "atomic-history-off-thread-"));
		const raw = await openNodeSqliteDatabase(join(dir, "sessions.sqlite"));
		const store = await SqlSessionStore.open(raw);
		try {
			// 150 entries of 2,000 lines; entries 40 and 140 hold the only line the pattern matches.
			await store.create(
				{ id: "slow", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT },
				Array.from({ length: 150 }, (_, index) =>
					message(
						index + 1,
						`${index + 1 === 40 || index + 1 === 140 ? "code 1234567q\n" : ""}${"lorem ipsum dolor 12345\n".repeat(2_000)}`,
					),
				),
			);
			const router = createHistoryRouter({
				cwd: PROJECT,
				sessionStore: () => withoutSearchIndex(store),
				budget: { timeMs: 120_000 },
			});
			const wallStart = performance.now();
			const cpuStart = cpuMs();
			const output =
				(await router.search!("history://sessions/slow", {
					pattern: "\\d{7}q",
					ignoreCase: false,
					literal: false,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			const share = (cpuMs() - cpuStart) / (performance.now() - wallStart);
			assert.equal(
				output,
				["history://sessions/slow:40: code 1234567q", "history://sessions/slow:140: code 1234567q"].join("\n"),
			);
			assert.ok(share < 0.6, `the engine thread was busy ${Math.round(100 * share)}% of the search`);
		} finally {
			await store.close();
			await raw.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}, 120_000);
});
