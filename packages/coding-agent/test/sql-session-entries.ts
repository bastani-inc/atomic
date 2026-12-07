/** Session headers and entries for the SQL session store's entry-range tests. */
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { SESSION_FORMAT_VERSION, type SessionRecordHeader } from "../src/core/storage/session/types.js";

export function header(id: string): SessionRecordHeader {
	return { id, version: SESSION_FORMAT_VERSION, createdAt: "2026-11-01T00:00:00.000Z", cwd: "/project" };
}

export function message(id: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-11-01T00:00:00.000Z",
		message: { role: "user", content: text, timestamp: 0 },
	};
}
