/** Sessions and searches for the `history://` read tests. */
import { resolve } from "node:path";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import type { InternalSearchRequest } from "../src/core/tools/resource-selectors.js";

export const PROJECT = resolve("/projects/history-reads");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");

export function header(id: string) {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd: PROJECT };
}

export function message(seq: number, text: string): SessionEntry {
	return {
		type: "message",
		id: `e${seq}`,
		parentId: seq === 1 ? null : `e${seq - 1}`,
		timestamp: new Date(BASE + seq * 1000).toISOString(),
		message: { role: "user", content: text, timestamp: BASE + seq * 1000 },
	} as SessionEntry;
}

export function request(pattern: string): InternalSearchRequest {
	return { pattern, ignoreCase: false, literal: false, contextBefore: 0, contextAfter: 0 };
}

/** A store whose sessions have no search index, so every search reads every page. */
export function withoutSearchIndex(store: SessionStore): SessionStore {
	return new Proxy(store, {
		get(target, key) {
			if (key === "searchIndex") return undefined;
			const value = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
