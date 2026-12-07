import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, it, vi } from "vitest";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { SESSION_FORMAT_VERSION } from "../src/core/storage/session/types.js";
import { createHistoryRouter } from "../src/core/tools/history-protocol.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

vi.mock("../src/core/tools/history-regex-worker.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/core/tools/history-regex-worker.js")>();
	return { ...original, matchLinesInWorker: async () => ({ matchedIndices: [], timedOut: true }) };
});

const PROJECT = resolve("/projects/history-last-entry-timed-out");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const SESSIONS = ["first", "second"];
const ENTRIES = [1, 2];

function request(): InternalSearchRequest {
	return { pattern: "(?=a)(a+)+b", ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };
}

function continuation(text: string): string | undefined {
	return /continue with (history:\/\/\S+?)\]?$/m.exec(text)?.[1];
}

/** The entry an answer says it gave up on, as `<session>:<entry>`. */
function skippedEntry(text: string): string | undefined {
	const match = /history:\/\/sessions\/([\w.-]+)(?::0: \[[^\n]*?)?; entry (\d+) not searched/.exec(text);
	return match === null ? undefined : `${match[1]}:${match[2]}`;
}

async function storeOfRunawayEntries(): Promise<MemorySessionStore> {
	const store = new MemorySessionStore();
	for (const [index, id] of SESSIONS.entries())
		await store.create(
			{ id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE + index).toISOString(), cwd: PROJECT },
			ENTRIES.map((n) => ({
				type: "message" as const,
				id: `${id}-${n}`,
				parentId: null,
				timestamp: new Date(BASE + n).toISOString(),
				message: { role: "user" as const, content: `${"a".repeat(35)}! ${id} ${n}`, timestamp: BASE + n },
			})),
		);
	return store;
}

async function follow(store: MemorySessionStore, first: string): Promise<string[]> {
	const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
	const answers: string[] = [];
	for (let url: string | undefined = first; url !== undefined; url = continuation(answers.at(-1)!)) {
		assert.ok(answers.length < 10, `${first}: the search ended:\n${answers.join("\n")}`);
		answers.push((await router.search!(url, request())) ?? "");
	}
	return answers;
}

describe("history:// searches that give up on the last entry they have to search", () => {
	it("end there instead of continuing with a link that searches nothing", async () => {
		const store = await storeOfRunawayEntries();
		for (const [first, entries] of [
			["history://", 4],
			["history://sessions", 4],
			["history://sessions/first", 2],
		] as const) {
			const answers = await follow(store, first);
			const skipped = answers.map(skippedEntry);
			assert.ok(
				skipped.every((entry) => entry !== undefined),
				`${first}: every answer gives up on an entry it had not tried:\n${answers.join("\n")}`,
			);
			assert.equal(new Set(skipped).size, entries, `${first}: one answer per entry:\n${answers.join("\n")}`);
			for (const answer of answers) {
				const at = / at entry (\d+) of (\d+) /.exec(answer);
				assert.ok(
					at === null || Number(at[1]) <= Number(at[2]),
					`${first}: names an entry the session has:\n${answer}`,
				);
			}
		}
	});

	it("give up on the last entry of the asked range without searching past it", async () => {
		const store = await storeOfRunawayEntries();
		const answers = await follow(store, "history://sessions/first:1-1");
		assert.deepEqual(
			answers,
			[
				"history://sessions/first:0: [searched entries 1-1 of 2; the time budget ran out; entry 1 not searched: the pattern ran past the time budget on it]",
			],
			answers.join("\n"),
		);
	});
});
