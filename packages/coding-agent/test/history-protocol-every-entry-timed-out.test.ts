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

const PROJECT = resolve("/projects/history-every-entry-timed-out");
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

describe("history:// searches whose pattern runs past the time budget on every entry", () => {
	it("say so and continue with the next entry, and answer with nothing only once every entry in scope was tried", async () => {
		const store = await storeOfRunawayEntries();
		for (const [first, scope] of [
			["history://", SESSIONS],
			["history://sessions", SESSIONS],
			["history://sessions/first", ["first"]],
		] as const) {
			const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store });
			const inScope = new Set(scope.flatMap((id) => ENTRIES.map((n) => `${id}:${n}`)));
			const tried = new Set<string>();
			const answers: string[] = [];
			let url: string | undefined = first;
			while (url !== undefined) {
				assert.ok(answers.length < 10, `${first}: the search ended:\n${answers.join("\n")}`);
				const answer: string = (await router.search!(url, request())) ?? "";
				answers.push(answer);
				const skipped = skippedEntry(answer);
				if (skipped !== undefined) tried.add(skipped);
				if (answer === "")
					assert.deepEqual(
						tried,
						inScope,
						`${first}: an empty answer came before every entry in scope was tried:\n${answers.join("\n")}`,
					);
				url = continuation(answer);
			}
			assert.match(answers[0]!, /the time budget ran out/, `${first}: the first answer says the time ran out`);
			assert.match(
				answers[0]!,
				/; entry 1 not searched: the pattern ran past the time budget on it/,
				`${first}: the first answer names the entry it gave up on`,
			);
			assert.ok(continuation(answers[0]!) !== undefined, `${first}: the first answer continues`);
			assert.deepEqual(tried, inScope, `${first}: every entry in scope was tried:\n${answers.join("\n")}`);
		}
	});
});
