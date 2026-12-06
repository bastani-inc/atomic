import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@bastani/atomic-ai";
import { afterEach, test } from "vitest";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { FORK_UNCOPIED_RECORD_TYPES } from "../../packages/coding-agent/src/core/storage/session/session-resume.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10 });
});

async function sqliteStore() {
	const dir = await mkdtemp(join(tmpdir(), "fork-records-"));
	dirs.push(dir);
	const database = await openNodeSqliteDatabase(join(dir, "sessions.db"));
	// These tests check what a fork copies, not what survives a crash: commits don't wait for the disk, which on a
	// busy Windows machine made the eight-parent test take most of its 30 s.
	await database.exec("PRAGMA synchronous=OFF");
	const store = await SqlSessionStore.open(database);
	// Windows can't remove a database file that is still open.
	const close = async () => {
		await store.close();
		await database.close();
	};
	return { dir, store, close };
}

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

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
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
		stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
		timestamp: 1,
	};
}

const stoppedTitle = "Subagent worker stopped: paused · awaiting resume.";

/** A parent whose history mixes turns with the bookkeeping records a busy parent writes between them. */
async function busyParent(store: SqlSessionStore, dir: string, seed: number, turns: number) {
	const next = random(seed);
	const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
	const parent = await SessionManager.create(store, dir);
	await parent.appendModelChange("anthropic", "claude-test");
	const ids: string[] = [];
	const records = async (count: number) => {
		for (let i = 0; i < count; i++) {
			const type = pick(FORK_UNCOPIED_RECORD_TYPES);
			const completionId = `completion-${seed}-${ids.length}`;
			ids.push(
				await parent.appendCustomEntry(type, { completionId, taskId: `task-${ids.length}`, note: "x".repeat(40) }),
			);
		}
	};
	for (let turn = 0; turn < turns; turn++) {
		await records(Math.floor(next() * 4));
		ids.push(await parent.appendMessage({ role: "user", content: `request ${turn}`, timestamp: turn }));
		await records(Math.floor(next() * 3));
		const call = `call-${seed}-${turn}`;
		ids.push(
			await parent.appendMessage(
				assistant([
					{ type: "text", text: `working on ${turn}` },
					{ type: "toolCall", id: call, name: "bash", arguments: { command: `echo ${turn}` } },
				]),
			),
		);
		await records(Math.floor(next() * 3));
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
		if (roll < 0.12) {
			await records(1);
			const bytes = Buffer.from(`saved output ${seed} ${turn}`);
			const hash = createHash("sha256").update(bytes).digest("hex");
			await store.putBlob(parent.getSessionId(), bytes);
			ids.push(
				await parent.appendCustomEntry("atomic.tool-output", { hash, toolCallId: call, bytes: bytes.length }),
			);
		} else if (roll < 0.2) ids.push(await parent.appendLabelChange(pick(ids), `label ${turn}`));
		else if (roll < 0.24 && turn > 3)
			ids.push(
				await parent.appendCompaction(`summary through ${turn}`, pick(ids.slice(-12)), 1000, {
					strategy: "verbatim-lines",
					promptVersion: 7,
					parameters: { query: "test" },
					stats: {
						linesBefore: 2,
						linesDeleted: 1,
						linesKept: 1,
						rangeCount: 1,
						tokensBefore: 1000,
						tokensAfter: 500,
						percentReduction: 50,
					},
					form: "compacted",
				}),
			);
		else if (roll < 0.27 && seed % 3 === 0)
			ids.push(
				await parent.appendCustomMessageEntry("task-completion", stoppedTitle, true, {
					completionId: `completion-${seed}-${ids.length - 1}`,
					taskId: `task-${ids.length - 1}`,
					notification: {
						taskId: `task-${ids.length - 1}`,
						status: "cancelled",
						preview: "",
						taskKind: "subagent",
						title: stoppedTitle,
					},
				}),
			);
	}
	await records(2);
	return parent;
}

/** A subagent fork of `parent` at its leaf, with the window read told to keep (`full`) or leave out its records. */
async function fork(store: SqlSessionStore, parent: SessionManager, full: boolean) {
	const read = store.readForkWindow.bind(store);
	if (full)
		store.readForkWindow = (sessionId, entryId, options) =>
			read(sessionId, entryId, options && { archivedReceipts: options.archivedReceipts });
	try {
		const child = await createForkContextResolver(parent, "fork").sessionManagerForIndex(0);
		assert.ok(child);
		const saved = await SessionManager.open(store, child.getSessionId());
		return { child, saved };
	} finally {
		store.readForkWindow = read;
	}
}

function sameCopy(lean: readonly SessionEntry[], full: readonly SessionEntry[], label: string) {
	// A copied label is a new entry with an ID of its own: name each by its place instead.
	const lines = (entries: readonly SessionEntry[]) => {
		const labels = new Map(entries.filter((e) => e.type === "label").map((e, index) => [e.id, `label ${index}`]));
		return entries.slice(0, -1).map((entry) =>
			JSON.stringify({
				...entry,
				id: labels.get(entry.id) ?? entry.id,
				parentId: (entry.parentId && labels.get(entry.parentId)) ?? entry.parentId,
			}),
		);
	};
	const a = lines(lean);
	const b = lines(full);
	const at = a.findIndex((line, index) => line !== b[index]);
	if (at >= 0 || a.length !== b.length)
		assert.fail(
			`${label}: entry ${at} of ${a.length}/${b.length}\nlean ${a[at]?.slice(0, 400)}\nfull ${b[at]?.slice(0, 400)}`,
		);
}

test("a subagent fork of a parent full of bookkeeping records copies what a complete window read copies", async () => {
	for (let seed = 1; seed <= 8; seed++) {
		const { store, dir, close } = await sqliteStore();
		try {
			const parent = await busyParent(store, dir, seed, 30);
			const full = await fork(store, parent, true);
			const lean = await fork(store, parent, false);
			sameCopy(lean.child.getEntries(), full.child.getEntries(), `seed ${seed}: live child`);
			sameCopy(lean.saved.getEntries(), full.saved.getEntries(), `seed ${seed}: saved child`);
			assert.deepEqual(lean.saved.buildSessionContext(), full.saved.buildSessionContext(), `seed ${seed}: context`);
			assert.ok(
				lean.saved
					.getEntries()
					.every((entry) => entry.type !== "custom" || !FORK_UNCOPIED_RECORD_TYPES.includes(entry.customType)),
				`seed ${seed}: a record reached the child`,
			);
		} finally {
			await close();
		}
	}
});

test("a subagent fork keeps the boundary of a compaction that starts at a left-out record", async () => {
	const { store, dir, close } = await sqliteStore();
	try {
		const parent = await SessionManager.create(store, dir);
		await parent.appendModelChange("anthropic", "claude-test");
		await parent.appendMessage({ role: "user", content: "one", timestamp: 1 });
		const record = await parent.appendCustomEntry("task-completion-ack", { completionId: "completion-1" });
		await parent.appendMessage({ role: "user", content: "two", timestamp: 2 });
		await parent.appendCompaction("summary", record, 10, {
			strategy: "verbatim-lines",
			promptVersion: 7,
			parameters: { query: "test" },
			stats: {
				linesBefore: 2,
				linesDeleted: 1,
				linesKept: 1,
				rangeCount: 1,
				tokensBefore: 10,
				tokensAfter: 5,
				percentReduction: 50,
			},
			form: "compacted",
		});
		await parent.appendMessage({ role: "user", content: "three", timestamp: 3 });
		const full = await fork(store, parent, true);
		const lean = await fork(store, parent, false);
		sameCopy(lean.saved.getEntries(), full.saved.getEntries(), "compaction boundary");
		assert.ok(
			lean.saved
				.getEntries()
				.some(
					(entry) => entry.id === record && entry.type === "custom" && entry.customType === "atomic.fork-anchor",
				),
		);
	} finally {
		await close();
	}
});

test("a subagent fork at a record the window would leave out keeps that record as its fork point", async () => {
	const { store, dir, close } = await sqliteStore();
	try {
		const parent = await SessionManager.create(store, dir);
		const record = await parent.appendCustomEntry("intercom_inbox", { messageId: "m-1" });
		const read = store.readForkWindow.bind(store);
		const forkWith = async (full: boolean) => {
			if (full)
				store.readForkWindow = (sessionId, entryId, options) =>
					read(sessionId, entryId, options && { archivedReceipts: options.archivedReceipts });
			try {
				const child = await SessionManager.forkContext(store, parent.getSessionId(), record, dir);
				return (await SessionManager.open(store, child.getSessionId())).getEntries();
			} finally {
				store.readForkWindow = read;
			}
		};
		const full = await forkWith(true);
		const lean = await forkWith(false);
		assert.deepEqual(lean, full);
		assert.deepEqual(
			lean.map((entry) => entry.id),
			[record],
		);
	} finally {
		await close();
	}
});

test("a subagent fork's window read leaves out the records its child never copies", async () => {
	const { store, dir, close } = await sqliteStore();
	try {
		const parent = await busyParent(store, dir, 7, 10);
		const records = parent
			.getEntries()
			.filter((entry) => entry.type === "custom" && FORK_UNCOPIED_RECORD_TYPES.includes(entry.customType)).length;
		for (let i = 0; i < 2000; i++)
			await parent.appendCustomEntry("task-completion-ack", { completionId: `bulk-${i}`, note: "y".repeat(60) });
		await parent.appendMessage({ role: "user", content: "after the records", timestamp: 2 });
		const leaf = parent.getLeafId()!;
		const full = await store.readForkWindow(parent.getSessionId(), leaf, { archivedReceipts: true });
		const lean = await store.readForkWindow(parent.getSessionId(), leaf, {
			archivedReceipts: true,
			omitUncopiedRecords: true,
		});
		assert.ok(full && lean);
		assert.equal(full.entries.length - lean.entries.length >= records + 2000 - 10, true);
		assert.ok(lean.entries.length < 120, `read ${lean.entries.length} rows for a 10-turn conversation`);
	} finally {
		await close();
	}
});

test("the records a fork leaves out are only types a subagent fork never copies", () => {
	for (const type of FORK_UNCOPIED_RECORD_TYPES)
		assert.ok(
			![
				"workspace_binding",
				"atomic.tool-deactivation",
				"codemode-store",
				"atomic.tool-output",
				"atomic.fork-anchor",
			].includes(type),
			type,
		);
});
