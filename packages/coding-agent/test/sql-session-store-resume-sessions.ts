import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "../src/core/session-manager-types.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import type { SessionRecordHeader } from "../src/core/storage/session/types.ts";

export const cleanups: (() => Promise<void> | void)[] = [];

/** A resume or fork window with its generation, which every store gives its own way, left out. */
export function normalized(value: unknown): string {
	return JSON.stringify(value, (key, field) => (key === "epoch" ? "<epoch>" : field));
}

export async function session() {
	const directory = mkdtempSync(join(tmpdir(), "atomic-resume-index-column-"));
	const path = join(directory, "sessions.sqlite");
	const database = await openNodeSqliteDatabase(path);
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const at = new Date(0).toISOString();
	const header = { id: crypto.randomUUID(), cwd: "/repo", version: 4, createdAt: at } as SessionRecordHeader;
	const entries: SessionEntry[] = [];
	let last: string | null = null;
	let made = 0;
	const linked = (entry: object, parentId: string | null = last): SessionEntry => {
		const id = `e${++made}`;
		last = id;
		return { ...entry, id, parentId, timestamp: at } as SessionEntry;
	};
	const kinds = {
		user: (n: number) =>
			linked({
				type: "message",
				message: { role: "user", content: [{ type: "text", text: `ask ${n}` }], timestamp: n },
			}),
		assistant: (n: number) =>
			linked({
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: `reply ${n}` }],
					provider: "faux",
					model: "faux-1",
					api: "faux",
					stopReason: "stop",
					usage: {
						input: n,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: n + 1,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: n,
				},
			}),
		child: (n: number, state: "running" | "terminal") =>
			linked({
				type: "custom",
				customType: "subagent-child",
				data: {
					version: 1,
					owner: { sessionId: header.id },
					childId: `child-${n}`,
					runId: `run-${n}`,
					agent: "worker",
					cwd: "/repo",
					index: n,
					state,
					...(state === "terminal" ? { taskId: `task-${n}`, terminalStatus: "completed" } : {}),
				},
			}),
		intent: (n: number) =>
			linked({ type: "custom", customType: "task-completion-intent", data: { completionId: `completion-${n}` } }),
		ack: (n: number) =>
			linked({ type: "custom", customType: "task-completion-ack", data: { completionId: `completion-${n}` } }),
		model: (n: number) => linked({ type: "model_change", provider: "faux", modelId: `faux-${n % 3}` }),
		compaction: () =>
			linked({
				type: "compaction",
				summary: "earlier work",
				firstKeptEntryId: entries.at(-3)?.id ?? entries[0]!.id,
				tokensBefore: 1000,
			}),
		/** A move of the leaf back to an earlier entry, from which the conversation goes on. */
		branch: () => {
			const target = entries.at(-5)?.id ?? entries[0]!.id;
			const move = linked({ type: "custom", customType: "atomic.leaf", data: {} }, target);
			last = target;
			return move;
		},
	};
	const first = kinds.user(0);
	await store.create(header, [first]);
	entries.push(first);
	const append = async (batch: SessionEntry[]) => {
		await store.append(header.id, batch, { expectSeq: entries.length });
		entries.push(...batch);
	};
	const row = async () => {
		const found = (await database.get(
			"SELECT summary_state, resume_index FROM session_sessions WHERE id = ?",
			header.id,
		)) as { summary_state: string; resume_index: string | null };
		return { state: JSON.parse(found.summary_state) as Record<string, unknown>, column: found.resume_index };
	};
	const reader = async () => {
		const opened = await SqlSessionStore.open(database);
		cleanups.push(() => opened.close());
		return opened;
	};
	/** Another connection to the same file, as another process has. */
	const connect = async (options?: { readonly readOnly: true }) => {
		const connection = await openNodeSqliteDatabase(path, options);
		cleanups.push(() => connection.close());
		return connection;
	};
	/** Drops the stored index, so the next resume rebuilds it from every entry. */
	const dropIndex = () =>
		database.run(
			"UPDATE session_sessions SET resume_index = NULL, summary_state = json_remove(summary_state, '$.resumeAt', '$.resumeBytes') WHERE id = ?",
			header.id,
		);
	return { database, store, header, entries, kinds, append, row, reader, connect, dropIndex };
}
