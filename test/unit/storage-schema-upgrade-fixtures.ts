import type { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.ts";
import { SESSION_FORMAT_VERSION } from "../../packages/coding-agent/src/core/storage/session/types.js";

export async function createSession(store: SqlSessionStore, id: string, entries: readonly [] = []): Promise<void> {
	await store.create(
		{ id, version: SESSION_FORMAT_VERSION, createdAt: "2026-11-01T00:00:00.000Z", cwd: "/project" },
		entries,
	);
}

export const closers: Array<() => Promise<void>> = [];
