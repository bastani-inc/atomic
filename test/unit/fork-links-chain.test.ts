import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@bastani/atomic-ai";
import { afterEach, test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase, SqliteStatement } from "../../packages/coding-agent/src/core/storage/database.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";
import { type StorageBackend, storageBackends } from "../helpers/storage-backends.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10 });
});

function random(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function assistant(text: string, call: string): AssistantMessage {
	return {
		role: "assistant",
		content: [
			{ type: "text", text },
			{ type: "toolCall", id: call, name: "bash", arguments: { command: "true" } },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 1,
	};
}

const records = ["task-completion-intent", "task-completion-ack", "subagent-child", "intercom_sent", "usage-note"];

/** Turns interleaved with records a subagent fork drops, so a fork stores runs of rows. */
async function appendTurns(store: SqlSessionStore, session: SessionManager, seed: number, turns: number) {
	const next = random(seed);
	const ids: string[] = [];
	const record = async () => {
		if (next() < 0.5)
			ids.push(
				await session.appendCustomEntry(records[Math.floor(next() * records.length)]!, {
					completionId: `c-${seed}-${ids.length}`,
				}),
			);
	};
	for (let turn = 0; turn < turns; turn++) {
		await record();
		ids.push(await session.appendMessage({ role: "user", content: `request ${seed} ${turn}`, timestamp: turn }));
		await record();
		const call = `call-${seed}-${turn}`;
		ids.push(await session.appendMessage(assistant(`turn ${turn}`, call)));
		await record();
		ids.push(
			await session.appendMessage({
				role: "toolResult",
				toolCallId: call,
				toolName: "bash",
				content: [{ type: "text", text: `output ${turn}` }],
				isError: false,
				timestamp: turn,
			}),
		);
		const roll = next();
		if (roll < 0.1) {
			const bytes = Buffer.from(`saved ${seed} ${turn}`);
			await store.putBlob(session.getSessionId(), bytes);
			ids.push(
				await session.appendCustomEntry("atomic.tool-output", {
					hash: createHash("sha256").update(bytes).digest("hex"),
					toolCallId: call,
					bytes: bytes.length,
				}),
			);
		} else if (roll < 0.18)
			ids.push(await session.appendLabelChange(ids[Math.floor(next() * ids.length)]!, `l${turn}`));
	}
	return ids;
}

async function openBackend(backend: StorageBackend) {
	const dir = await mkdtemp(join(tmpdir(), "fork-links-"));
	dirs.push(dir);
	const scope = await backend.openScope();
	const database = await scope.connect();
	const store = await SqlSessionStore.open(database, { prefix: scope.prefix });
	const table = (name: string) => `${scope.prefix}${name}`;
	const close = async () => {
		await store.close();
		await scope.close();
	};
	return { dir, database, store, table, close };
}

type Table = (name: string) => string;

/** The rows a fork wrote for `child`, by its own seqs: entries (without its own start entry), segments and links. */
async function forkRows(database: SqliteDatabase, table: Table, child: string) {
	const entries = await database.all<{ seq: number; entry_json: string }>(
		`SELECT seq, entry_json FROM ${table("session_entries")} WHERE session_id = ? ORDER BY seq`,
		child,
	);
	const segments = await database.all(
		`SELECT source_id, from_seq, to_seq, base_seq FROM ${table("session_fork_segments")} WHERE session_id = ? ORDER BY base_seq`,
		child,
	);
	const links = await database.all<{ seq: number }>(
		`SELECT seq, entry_id, parent_id, anchor_seq, children, broken FROM ${table("snapshot_session_links")} WHERE session_id = ? ORDER BY seq`,
		child,
	);
	const start = new Set(
		entries.filter((row) => row.entry_json.includes('"subagent-fork-start"')).map((row) => Number(row.seq)),
	);
	// A copied label is a new entry with an ID of its own: name each by its place instead.
	const labels = entries
		.map((row) => JSON.parse(row.entry_json) as SessionEntry)
		.filter((entry) => entry.type === "label")
		.map((entry) => entry.id);
	const named = (text: string) =>
		labels.reduce((out, id, index) => out.replaceAll(`"${id}"`, `"label ${index}"`), text);
	return {
		entries: entries
			.filter((row) => !start.has(Number(row.seq)))
			.map((row) => JSON.stringify({ seq: Number(row.seq), entry_json: named(row.entry_json) })),
		segments: segments.map((row) => JSON.stringify(row)),
		links: links.filter((row) => !start.has(Number(row.seq))).map((row) => named(JSON.stringify(row))),
	};
}

function sameRows(
	actual: Awaited<ReturnType<typeof forkRows>>,
	expected: Awaited<ReturnType<typeof forkRows>>,
	label: string,
) {
	for (const part of ["entries", "segments", "links"] as const) {
		const a = actual[part];
		const b = expected[part];
		const at = a.findIndex((row, index) => row !== b[index]);
		if (at >= 0 || a.length !== b.length)
			assert.fail(
				`${label} ${part}: row ${at} of ${a.length}/${b.length}\nchained ${a[at]?.slice(0, 300)}\ntoday   ${b[at]?.slice(0, 300)}`,
			);
	}
}

/** Today's links of a fork's stored rows: one statement for each. */
function linkEachRow(store: SqlSessionStore) {
	Object.defineProperty(store, "storedForkLinks", {
		configurable: true,
		value: function* (
			this: { forkLinks(): { entry(child: string, seq: number): SqliteStatement } },
			child: string,
			entries: readonly SessionEntry[],
			places: readonly (number | undefined)[],
		) {
			for (const [index] of entries.entries())
				if (places[index] === undefined) yield this.forkLinks().entry(child, index + 1);
		},
	});
	return () => Reflect.deleteProperty(store, "storedForkLinks");
}

/** A subagent fork of `session` at its leaf, its stored rows linked a run at a time or (`eachRow`) one by one. */
async function forkOf(store: SqlSessionStore, session: SessionManager, eachRow: boolean) {
	const restore = eachRow ? linkEachRow(store) : () => true;
	try {
		const child = await createForkContextResolver(session, "fork").sessionManagerForIndex(0);
		assert.ok(child);
		return child;
	} finally {
		restore();
	}
}

/** Both forks of `session` wrote the same rows, the session's own links are as they were, and no link lies past the child. */
async function forksAgree(
	database: SqliteDatabase,
	table: Table,
	store: SqlSessionStore,
	session: SessionManager,
	label: string,
) {
	const sessionLinks = () =>
		database.all(
			`SELECT seq, entry_id, parent_id, anchor_seq, children, broken FROM ${table("snapshot_session_links")} WHERE session_id = ? ORDER BY seq`,
			session.getSessionId(),
		);
	const before = JSON.stringify(await sessionLinks());
	const today = await forkOf(store, session, true);
	const chained = await forkOf(store, session, false);
	sameRows(
		await forkRows(database, table, chained.getSessionId()),
		await forkRows(database, table, today.getSessionId()),
		label,
	);
	assert.equal(JSON.stringify(await sessionLinks()), before, `${label}: the forked session's links changed`);
	const beyond = await database.get<{ n: number }>(
		`SELECT count(*) AS n FROM ${table("snapshot_session_links")} WHERE session_id = ? AND seq > ?`,
		chained.getSessionId(),
		chained.getEntries().length,
	);
	assert.equal(Number(beyond?.n), 0, `${label}: a link past the child's last entry`);
	return chained;
}

for (const backend of storageBackends) {
	test.skipIf(backend.skipReason !== undefined)(
		`${backend.name}: a fork links its stored runs as linking each stored row on its own does`,
		async () => {
			for (let seed = 1; seed <= 6; seed++) {
				const { dir, database, store, table, close } = await openBackend(backend);
				try {
					const parent = await SessionManager.create(store, dir);
					await parent.appendModelChange("anthropic", "claude-test");
					const ids = await appendTurns(store, parent, seed, 24);
					await forksAgree(database, table, store, parent, `seed ${seed} at the leaf`);
					// A side branch from an entry right after a record, forked at its own leaf.
					await parent.branch(ids.find((_, i) => i > 3 && i % 7 === 0)!);
					await appendTurns(store, parent, seed + 100, 4);
					await forksAgree(database, table, store, parent, `seed ${seed} on a side branch`);
					// The first entry alone: a path of one stored row.
					await parent.branch(ids[0]!);
					await forksAgree(database, table, store, parent, `seed ${seed} at the first entry`);
					// A fork of a fork: the child's own turns after the rows it shares with its parent.
					const child = await forkOf(store, parent, false);
					await appendTurns(store, child, seed + 200, 6);
					await forksAgree(database, table, store, child, `seed ${seed}, a fork of a fork`);
				} finally {
					await close();
				}
			}
		},
		120_000,
	);

	test.skipIf(backend.skipReason !== undefined)(
		`${backend.name}: a fork's stored runs take the break and anchor their copied history has in the parent's links`,
		async () => {
			for (let seed = 21; seed <= 25; seed++) {
				const { dir, database, store, table, close } = await openBackend(backend);
				try {
					const parent = await SessionManager.create(store, dir);
					await parent.appendModelChange("anthropic", "claude-test");
					await appendTurns(store, parent, seed, 24);
					const id = parent.getSessionId();
					// Links as a damaged history, or one with a saved snapshot anchor, leaves them: from a seq on, every
					// link is broken, and every link after another seq names that seq as its anchor.
					const links = table("snapshot_session_links");
					const last = Number(
						(await database.get<{ n: number }>(`SELECT max(seq) AS n FROM ${links} WHERE session_id = ?`, id))!.n,
					);
					const broken = 2 + (seed % 5) * Math.floor(last / 8);
					const anchor = 1 + ((seed * 7) % Math.floor(last / 2));
					await database.run(`UPDATE ${links} SET broken = 1 WHERE session_id = ? AND seq >= ?`, id, broken);
					await database.run(
						`UPDATE ${links} SET anchor_seq = ? WHERE session_id = ? AND seq > ?`,
						anchor,
						id,
						anchor,
					);
					await forksAgree(database, table, store, parent, `seed ${seed}`);
				} finally {
					await close();
				}
			}
		},
		120_000,
	);
}
