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
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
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

/** A parent whose turns are interleaved with records a subagent fork drops, so the child stores runs of rows. */
async function parentWithRecords(store: SqlSessionStore, dir: string, seed: number) {
	const next = random(seed);
	const parent = await SessionManager.create(store, dir);
	await parent.appendModelChange("anthropic", "claude-test");
	const ids: string[] = [];
	for (let turn = 0; turn < 30; turn++) {
		const record = async () => {
			if (next() < 0.5)
				ids.push(
					await parent.appendCustomEntry(records[Math.floor(next() * records.length)]!, {
						completionId: `c-${seed}-${ids.length}`,
					}),
				);
		};
		await record();
		ids.push(await parent.appendMessage({ role: "user", content: `request ${turn}`, timestamp: turn }));
		await record();
		const call = `call-${seed}-${turn}`;
		ids.push(await parent.appendMessage(assistant(`turn ${turn}`, call)));
		await record();
		ids.push(
			await parent.appendMessage({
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
			await store.putBlob(parent.getSessionId(), bytes);
			ids.push(
				await parent.appendCustomEntry("atomic.tool-output", {
					hash: createHash("sha256").update(bytes).digest("hex"),
					toolCallId: call,
					bytes: bytes.length,
				}),
			);
		} else if (roll < 0.18)
			ids.push(await parent.appendLabelChange(ids[Math.floor(next() * ids.length)]!, `l${turn}`));
	}
	return { parent, ids };
}

/** The rows a fork wrote for child `child`, by the child's own seqs: entries (without the child's own start entry), segments and links. */
async function forkRows(database: SqliteDatabase, child: string) {
	const entries = await database.all<{ seq: number; entry_json: string }>(
		"SELECT seq, entry_json FROM session_entries WHERE session_id = ? ORDER BY seq",
		child,
	);
	const segments = await database.all(
		"SELECT source_id, from_seq, to_seq, base_seq FROM session_fork_segments WHERE session_id = ? ORDER BY base_seq",
		child,
	);
	const links = await database.all<{ seq: number }>(
		"SELECT seq, entry_id, parent_id, anchor_seq, children, broken FROM snapshot_session_links WHERE session_id = ? ORDER BY seq",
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
			.map((row) => JSON.stringify({ ...row, entry_json: named(row.entry_json) })),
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

async function forkAt(store: SqlSessionStore, parent: SessionManager, leaf: string | undefined, eachRow: boolean) {
	const restore = eachRow ? linkEachRow(store) : () => true;
	try {
		if (leaf) await parent.branch(leaf);
		const child = await createForkContextResolver(parent, "fork").sessionManagerForIndex(0);
		assert.ok(child);
		return child.getSessionId();
	} finally {
		restore();
	}
}

test("a fork links its stored runs as linking each stored row on its own does", async () => {
	for (let seed = 1; seed <= 10; seed++) {
		const dir = await mkdtemp(join(tmpdir(), "fork-links-"));
		dirs.push(dir);
		const database = await openNodeSqliteDatabase(join(dir, "sessions.db"));
		const store = await SqlSessionStore.open(database);
		try {
			const { parent, ids } = await parentWithRecords(store, dir, seed);
			// The leaf, then a point right after a record, then the first entry, whose path is one stored row.
			const points = [undefined, ids.find((_, i) => i > 3 && i % 7 === 0), ids[0]];
			for (const point of points) {
				const today = await forkAt(store, parent, point, true);
				const chained = await forkAt(store, parent, point, false);
				sameRows(await forkRows(database, chained), await forkRows(database, today), `seed ${seed} at ${point}`);
			}
		} finally {
			await store.close();
		}
	}
});

test("a fork's stored runs take the break and anchor their copied history has in the parent's links", async () => {
	for (let seed = 21; seed <= 26; seed++) {
		const dir = await mkdtemp(join(tmpdir(), "fork-links-"));
		dirs.push(dir);
		const database = await openNodeSqliteDatabase(join(dir, "sessions.db"));
		const store = await SqlSessionStore.open(database);
		try {
			const { parent } = await parentWithRecords(store, dir, seed);
			const id = parent.getSessionId();
			// Links as a damaged history, or one with a saved snapshot anchor, leaves them: from a seq on, every link is
			// broken, and every link after another seq names that seq as its anchor.
			const last = Number(
				(await database.get<{ n: number }>(
					"SELECT max(seq) AS n FROM snapshot_session_links WHERE session_id = ?",
					id,
				))!.n,
			);
			const broken = 2 + (seed % 5) * Math.floor(last / 8);
			const anchor = 1 + ((seed * 7) % Math.floor(last / 2));
			await database.run(
				"UPDATE snapshot_session_links SET broken = 1 WHERE session_id = ? AND seq >= ?",
				id,
				broken,
			);
			await database.run(
				"UPDATE snapshot_session_links SET anchor_seq = ? WHERE session_id = ? AND seq > ?",
				anchor,
				id,
				anchor,
			);
			const today = await forkAt(store, parent, undefined, true);
			const chained = await forkAt(store, parent, undefined, false);
			sameRows(await forkRows(database, chained), await forkRows(database, today), `seed ${seed}`);
		} finally {
			await store.close();
		}
	}
});
