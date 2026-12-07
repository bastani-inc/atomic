import { resolve } from "node:path";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import {
	SESSION_FORMAT_VERSION,
	type SessionRecordHeader,
	type SessionStore,
} from "../src/core/storage/session/types.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

export const PROJECT = resolve("/projects/history-indexer");

export const BASE = Date.parse("2026-11-01T00:00:00.000Z");

export function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export const WORDS = [
	"alpha",
	"Beta",
	"gamma42",
	"délta",
	"STRASSE",
	"straße",
	"ΣΟΦΙΑ",
	"σοφίας",
	"naïve",
	"日本語テキスト",
	"emoji🙂ok",
	"x_y-z",
	"path/to/file.ts",
	"error:",
	"TODO",
	"needle",
	"hay",
	"0x1F",
	"camelCaseName",
	"tab\there",
];

export function words(next: () => number, count: number): string {
	const out: string[] = [];
	for (let i = 0; i < count; i++) out.push(WORDS[Math.floor(next() * WORDS.length)]!);
	return out.join(next() < 0.1 ? "\n" : " ");
}

export function header(id: string, createdAt: number): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(createdAt).toISOString(), cwd: PROJECT };
}

/** A random entry of the kinds a history search renders, and some it skips. */
export function randomEntry(next: () => number, id: string, at: number): SessionEntry {
	const timestamp = new Date(at).toISOString();
	const base = { id, parentId: null, timestamp };
	const kind = next();
	if (kind < 0.25)
		return {
			...base,
			type: "message",
			message: { role: "user", content: words(next, 3 + Math.floor(next() * 30)), timestamp: at },
		};
	if (kind < 0.45)
		return {
			...base,
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: words(next, 5 + Math.floor(next() * 60)) },
					{ type: "toolCall", id: `${id}-call`, name: "bash", arguments: { command: words(next, 4) } },
				],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "test",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: at,
			},
		} as SessionEntry;
	if (kind < 0.7) {
		// Tool output: escape sequences, carriage returns, a NUL, lines longer than a rendered line, several index parts.
		// Some outputs are longer than an entry the index keeps in small parts, a few far longer.
		const pick = next();
		const size =
			pick < 0.01
				? 12_000 + Math.floor(next() * 30_000)
				: pick < 0.15
					? 3_000 + Math.floor(next() * 4_000)
					: 5 + Math.floor(next() * 80);
		let text = words(next, size);
		if (next() < 0.3) text = `\u001b[31m${text}\u001b[0m\rprogress 50%\rdone ${words(next, 2)}`;
		if (next() < 0.05) text += " before\u0000after";
		return {
			...base,
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: `${id}-call`,
				toolName: "bash",
				content: [{ type: "text", text }],
				isError: false,
				timestamp: at,
			},
		} as SessionEntry;
	}
	if (kind < 0.8)
		return {
			...base,
			type: "message",
			message: {
				role: "bashExecution",
				command: words(next, 3),
				output: words(next, 10 + Math.floor(next() * 40)),
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: at,
			},
		} as SessionEntry;
	if (kind < 0.9)
		return { ...base, type: "custom", customType: "filler", data: { note: words(next, 6) } } as SessionEntry;
	return {
		...base,
		type: "compaction",
		summary: words(next, 20),
		firstKeptEntryId: id,
		tokensBefore: 10,
	} as SessionEntry;
}

export function randomSession(next: () => number, id: string, count: number, start: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => randomEntry(next, `${id}-e${index + 1}`, start + index * 1000));
}

export function search(
	pattern: string,
	ignoreCase = false,
	contextBefore = 0,
	contextAfter = 0,
): InternalSearchRequest {
	return { pattern, ignoreCase, literal: false, contextBefore, contextAfter };
}

export async function coverageOf(store: SessionStore, id: string) {
	return store.searchIndex!.coverage(id, HISTORY_TEXT_FORMAT);
}

export const WIDE_BUDGET = { bytes: 8_000_000, rows: 50_000_000, timeMs: 120_000 };

/**
 * A search's output without the lines about the search index, which only storage with an index adds: why it can't
 * narrow a pattern, or how many entries it scanned that the index doesn't cover yet.
 */
export function withoutIndexNotes(output: string): string {
	return output
		.split("\n")
		.filter(
			(line) => !/^history:\/\/sessions\/[^:\s]+:0: \[(?:the search index can't|this search scanned)/.test(line),
		)
		.join("\n");
}

/** The same store without its search index: every search scans every entry. */
export function withoutIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
