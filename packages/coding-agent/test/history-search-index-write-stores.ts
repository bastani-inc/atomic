import { resolve } from "node:path";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import type { SessionSearchText } from "../src/core/storage/session/types.js";

export const PROJECT = resolve("/projects/history-search-index-writes");

export const BASE = Date.parse("2026-12-01T00:00:00.000Z");

export function entries(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1000).toISOString(),
		message: { role: "user", content: `entry ${index + 1} needle-${index + 1}`, timestamp: BASE + index * 1000 },
	}));
}

/** Search texts for entries `from` to `through`. */
export function texts(from: number, through: number): SessionSearchText[] {
	return Array.from({ length: through - from + 1 }, (_, index) => ({
		seq: from + index,
		text: `entry ${from + index} needle-${from + index}`,
	}));
}
