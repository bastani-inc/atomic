/**
 * A subagent's chat asks on every frame whether its child is stopped or read-only. Each answer reads the child records
 * of the session that launched it; the session's entries are folded once per session state, not once per question.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionNotFoundError } from "@bastani/atomic";
import { test, vi } from "vitest";
import {
	SUBAGENT_CHILD_RECORD_TYPE,
	type SubagentChildRecord,
} from "../../packages/subagents/src/runs/foreground/subagent-child-records.ts";
import { subagentChildOfTask } from "../../packages/subagents/src/runs/foreground/subagent-run-control.ts";

/** A long owner session: folding it per frame was the cost. */
const OWNER_ENTRIES = 5_000;
/** Frames of an open subagent chat, each asking about its child. */
const FRAMES = 200;

test("a subagent chat's per-frame child lookups fold the owner session once per session state", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < OWNER_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const record = (taskId: string, state: SubagentChildRecord["state"]): SubagentChildRecord => ({
		version: 1,
		childId: "run-1:0",
		runId: "run-1",
		index: 0,
		agent: "worker",
		state,
		cwd: "/project",
		owner: { kind: "session", sessionId: manager.getSessionId() },
		taskId,
		...(state === "terminal" ? { terminalStatus: "killed" } : {}),
	});
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("task-1", "running"));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	const reads = vi.spyOn(manager, "getEntries");

	for (let frame = 0; frame < FRAMES; frame++) {
		assert.deepEqual(subagentChildOfTask(ctx, "task-1"), { childId: "run-1:0" });
	}
	assert.equal(reads.mock.calls.length, 1, "an unchanged session is folded once");

	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("task-1", "terminal"));
	for (let frame = 0; frame < FRAMES; frame++) {
		assert.equal(subagentChildOfTask(ctx, "task-1")?.readOnlyReason !== undefined, true);
	}
	assert.equal(reads.mock.calls.length, 1, "an appended record is folded on its own on the next question");
});

test("a session manager without sequence, leaf or history accessors still answers from its current entries", () => {
	const entries: Array<{ type: string; id: string; customType?: string; data?: unknown }> = [];
	const manager = { getSessionId: () => "owner-session", getEntries: () => entries };
	const record = (taskId: string, state: SubagentChildRecord["state"]): SubagentChildRecord => ({
		version: 1,
		childId: "run-1:0",
		runId: "run-1",
		index: 0,
		agent: "worker",
		state,
		cwd: "/project",
		owner: { kind: "session", sessionId: "owner-session" },
		taskId,
		...(state === "terminal" ? { terminalStatus: "killed" } : {}),
	});
	const append = (data: SubagentChildRecord) =>
		entries.push({ type: "custom", id: `entry-${entries.length}`, customType: SUBAGENT_CHILD_RECORD_TYPE, data });
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];

	append(record("task-1", "running"));
	assert.deepEqual(subagentChildOfTask(ctx, "task-1"), { childId: "run-1:0" });

	append(record("task-1", "terminal"));
	assert.equal(subagentChildOfTask(ctx, "task-1")?.readOnlyReason !== undefined, true);
});

/** Subagents whose checks ask about a task no current record names, as hundreds of finished ones do on every change. */
const UNNAMED_TASKS = 100;

test("questions about tasks no current record names read the owner session once per session state", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < OWNER_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const record = (childId: string, taskId: string, state: SubagentChildRecord["state"]): SubagentChildRecord => ({
		version: 1,
		childId,
		runId: childId.split(":")[0]!,
		index: 0,
		agent: "worker",
		state,
		cwd: "/project",
		owner: { kind: "session", sessionId: manager.getSessionId() },
		taskId,
		...(state === "terminal" ? { terminalStatus: "killed" } : {}),
	});
	// A resumed child runs as a new task: its records keep only the latest task id, and the earlier task's chat still
	// asks about it.
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("run-1:0", "task-first", "running"));
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("run-1:0", "task-resumed", "terminal"));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	const reads = vi.spyOn(manager, "getEntries");

	for (let frame = 0; frame < 3; frame++) {
		assert.equal(subagentChildOfTask(ctx, "task-first")?.childId, "run-1:0");
		assert.equal(subagentChildOfTask(ctx, "task-first")?.readOnlyReason !== undefined, true);
		for (let task = 0; task < UNNAMED_TASKS; task++)
			assert.equal(subagentChildOfTask(ctx, `task-${task}`), undefined);
	}
	assert.ok(
		reads.mock.calls.length <= 2,
		`the session's records and its earlier tasks are each read once, not once per task: ${reads.mock.calls.length} reads`,
	);

	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record("run-2:0", "task-7", "running"));
	const before = reads.mock.calls.length;
	assert.deepEqual(subagentChildOfTask(ctx, "task-7"), { childId: "run-2:0" });
	assert.equal(subagentChildOfTask(ctx, "task-first")?.childId, "run-1:0");
	for (let task = 0; task < UNNAMED_TASKS; task++)
		if (task !== 7) assert.equal(subagentChildOfTask(ctx, `task-${task}`), undefined);
	assert.ok(reads.mock.calls.length - before <= 2, "an appended record is read once more, not once per task");
});

test("a child recorded only in memory after the session was deleted is found after the leaf moves back", async () => {
	const manager = SessionManager.inMemory("/project");
	const record = (child: number): SubagentChildRecord => ({
		version: 1,
		childId: `run-${child}:0`,
		runId: `run-${child}`,
		index: 0,
		agent: "worker",
		state: "running",
		cwd: "/project",
		owner: { kind: "session", sessionId: manager.getSessionId() },
		taskId: `task-${child}`,
	});
	const leaf = await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(1));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	assert.equal(subagentChildOfTask(ctx, "task-1")?.childId, "run-1:0");
	await manager.getSessionStore().delete(manager.getSessionId());
	await assert.rejects(manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(2)));
	// Kept only in memory: the last saved sequence number stays where it was.
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(3));
	await manager.branch(leaf);
	assert.equal(manager.getLeafId(), leaf);
	assert.equal(subagentChildOfTask(ctx, "task-3")?.childId, "run-3:0");
});

/** Records a session with hundreds of subagents appends while their chats keep asking about them. */
const APPENDS = 100;

test("records appended to a long session are folded on their own, not with the whole session again", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < OWNER_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const owner = { kind: "session" as const, sessionId: manager.getSessionId() };
	const record = (index: number, state: SubagentChildRecord["state"]): SubagentChildRecord => ({
		version: 1,
		childId: `run-${index}:0`,
		runId: `run-${index}`,
		index: 0,
		agent: "worker",
		state,
		cwd: "/project",
		owner,
		taskId: `task-${index}`,
		...(state === "terminal" ? { terminalStatus: "killed" } : {}),
	});
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(0, "running"));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	assert.deepEqual(subagentChildOfTask(ctx, "task-0"), { childId: "run-0:0" });
	// A finished subagent whose task no current record names, as a resumed one's earlier task.
	assert.equal(subagentChildOfTask(ctx, "task-earlier"), undefined);
	const reads = vi.spyOn(manager, "getEntries");
	for (let index = 1; index <= APPENDS; index++) {
		await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(index, "running"));
		await manager.appendMessage({ role: "user", content: `notice ${index}`, timestamp: index });
		assert.deepEqual(subagentChildOfTask(ctx, `task-${index}`), { childId: `run-${index}:0` });
		assert.equal(subagentChildOfTask(ctx, "task-earlier"), undefined);
		await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(index - 1, "terminal"));
		assert.equal(subagentChildOfTask(ctx, `task-${index - 1}`)?.readOnlyReason !== undefined, true);
	}
	assert.equal(reads.mock.calls.length, 0, "appended records are folded without reading the session's entries again");
});

const COMPACTION_DETAILS = {
	strategy: "verbatim-lines",
	promptVersion: 7,
	parameters: { query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	form: "compacted",
} as const;

test("the children a session launched follow its appends, moves, resets, compactions, reopening, deletion and replaced histories", async () => {
	// mulberry32: a seeded generator whose low bits are as random as its high ones.
	let seed = 11;
	const random = (n: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	const tasks = Array.from({ length: 8 }, (_, index) => `task-${index}`);
	const directory = await mkdtemp(join(tmpdir(), "child-records-sequences-"));
	let files = 0;
	try {
		for (let run = 0; run < 15; run++) {
			// setSessionFile switches the manager from InMemorySessionStore to a real disk JsonlSessionStore for
			// every remaining step of that run. Limit disk-backed replacements to three runs so all 15 runs keep
			// full in-memory action coverage without hundreds of NTFS fsyncs timing out loaded Windows CI runners.
			const allowDiskReplacement = run < 3;
			let manager = SessionManager.inMemory("/project");
			const ctx = { sessionManager: manager } as { sessionManager: SessionManager };
			const asked = ctx as unknown as Parameters<typeof subagentChildOfTask>[0];
			const appendRecord = () => {
				const child = random(5);
				const terminal = random(2) === 0;
				const data: SubagentChildRecord = {
					version: 1,
					childId: `run-${child}:0`,
					runId: `run-${child}`,
					index: 0,
					agent: "worker",
					state: terminal ? "terminal" : "running",
					cwd: "/project",
					owner: { kind: "session", sessionId: random(5) === 0 ? "another-session" : manager.getSessionId() },
					taskId: tasks[random(tasks.length)]!,
					...(terminal ? { terminalStatus: ["killed", "ok", "error"][random(3)]! } : {}),
				};
				return manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, data);
			};
			const ids: string[] = [];
			let deleted = false;
			let replaced = false;
			const branch = async (id: string) => {
				try {
					await manager.branch(id);
				} catch (error) {
					// A session deleted from its store can't read an entry outside its loaded window back from it.
					if (!(deleted && error instanceof SessionNotFoundError)) throw error;
				}
			};
			for (let step = 0; step < 100; step++) {
				const action = random(15);
				if (action < 4) await appendRecord();
				else if (action < 6)
					await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
				else if (action < 8 && ids.length > 0) await branch(ids[random(ids.length)]!);
				else if (action === 8 && random(3) === 0) await manager.resetLeaf();
				else if (action === 9) await manager.appendCompaction(`summary ${step}`, null, 100, COMPACTION_DETAILS);
				else if (action === 10) await manager.appendCustomEntry("other-extension", { step });
				else if (action === 11 && !deleted && random(3) === 0) {
					// The same session opened again, with only the tail of its history loaded.
					manager = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), undefined, {
						history: "tail",
					});
					ctx.sessionManager = manager;
				} else if (action === 13 && allowDiskReplacement && random(3) === 0) {
					// Another file of the same session replaces the history: its entries are other objects, some with records.
					const path = join(directory, `replaced-${files++}.jsonl`);
					const lines: object[] = [
						{
							type: "session",
							version: 4,
							id: manager.getSessionId(),
							createdAt: "2026-12-06T00:00:00Z",
							cwd: "/project",
						},
					];
					let parentId: string | null = null;
					for (let index = 0; index < 1 + random(4); index++) {
						const id = `replaced-${files}-${index}`;
						const child = random(5);
						lines.push(
							random(2) === 0
								? {
										type: "message",
										id,
										parentId,
										timestamp: "2026-12-06T00:00:01Z",
										message: { role: "user", content: "x", timestamp: 1 },
									}
								: {
										type: "custom",
										id,
										parentId,
										timestamp: "2026-12-06T00:00:01Z",
										customType: SUBAGENT_CHILD_RECORD_TYPE,
										data: {
											version: 1,
											childId: `run-${child}:0`,
											runId: `run-${child}`,
											index: 0,
											agent: "worker",
											state: "running",
											cwd: "/project",
											owner: { kind: "session", sessionId: manager.getSessionId() },
											taskId: tasks[random(tasks.length)]!,
										},
									},
						);
						parentId = id;
					}
					await writeFile(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
					await manager.setSessionFile(path);
					ids.length = 0;
					deleted = false;
					replaced = true;
				} else if (action === 14) {
					if (!deleted && !replaced && random(3) === 0) {
						// Deleted from its store: the next append fails, and later ones are kept only in memory.
						await manager.getSessionStore().delete(manager.getSessionId());
						await assert.rejects(appendRecord());
						deleted = true;
					} else {
						// An append, then a move back to where the leaf was, with no question between.
						const before = manager.getLeafId();
						await appendRecord();
						if (before !== null) await branch(before);
					}
				} else if (action === 12 && ids.length > 0) {
					// Several changes between two questions, one of them off the branch the leaf ends on.
					await appendRecord();
					await branch(ids[random(ids.length)]!);
					await appendRecord();
				}
				const leaf = manager.getLeafId();
				if (leaf !== null && !ids.includes(leaf)) ids.push(leaf);
				// A view of the same session that no earlier question read: its answers come from a fold of every entry.
				const fresh = { sessionManager: Object.create(manager) } as unknown as Parameters<
					typeof subagentChildOfTask
				>[0];
				for (const task of tasks)
					assert.deepEqual(
						subagentChildOfTask(asked, task),
						subagentChildOfTask(fresh, task),
						`run ${run}, step ${step}, ${task}: the answer equals a fold of every entry`,
					);
			}
		}
		assert.ok(files > 0, "expected at least one disk-backed history replacement");
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 60_000);

test("an earlier task two children's records named belongs to the first", async () => {
	const manager = SessionManager.inMemory("/project");
	const owner = { kind: "session" as const, sessionId: manager.getSessionId() };
	const record = (child: number, taskId: string): SubagentChildRecord => ({
		version: 1,
		childId: `run-${child}:0`,
		runId: `run-${child}`,
		index: 0,
		agent: "worker",
		state: "running",
		cwd: "/project",
		owner,
		taskId,
	});
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(1, "task-shared"));
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(1, "task-1-resumed"));
	assert.equal(subagentChildOfTask(ctx, "task-shared")?.childId, "run-1:0");
	// Appended after the last question, so its earlier task is folded on its own.
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(2, "task-shared"));
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(2, "task-2-resumed"));
	assert.equal(subagentChildOfTask(ctx, "task-shared")?.childId, "run-1:0");
});

test("a history that replaced the session's under the same id is folded anew", async () => {
	const directory = await mkdtemp(join(tmpdir(), "child-records-replaced-"));
	try {
		const manager = SessionManager.inMemory(directory);
		await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "run-1:0",
			runId: "run-1",
			index: 0,
			agent: "worker",
			state: "running",
			cwd: directory,
			owner: { kind: "session", sessionId: manager.getSessionId() },
			taskId: "task-1",
		} satisfies SubagentChildRecord);
		const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
		assert.equal(subagentChildOfTask(ctx, "task-1")?.childId, "run-1:0");
		// Another file of the same session, one entry longer, with no child record.
		const path = join(directory, "replaced.jsonl");
		const header = {
			type: "session",
			version: 4,
			id: manager.getSessionId(),
			createdAt: "2026-12-06T00:00:00Z",
			cwd: directory,
		};
		const message = (id: string, parentId: string | null, n: number) => ({
			type: "message",
			id,
			parentId,
			timestamp: `2026-12-06T00:00:0${n}Z`,
			message: { role: "user", content: `turn ${n}`, timestamp: n },
		});
		await writeFile(
			path,
			`${[header, message("m1", null, 1), message("m2", "m1", 2)].map((line) => JSON.stringify(line)).join("\n")}\n`,
		);
		await manager.setSessionFile(path);
		assert.equal(manager.getSessionId(), header.id);
		assert.equal(subagentChildOfTask(ctx, "task-1"), undefined);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a history replaced by one as long, with the same leaf id, is read anew", async () => {
	const directory = await mkdtemp(join(tmpdir(), "child-records-same-leaf-"));
	try {
		const manager = SessionManager.inMemory(directory);
		const leaf = await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, {
			version: 1,
			childId: "run-1:0",
			runId: "run-1",
			index: 0,
			agent: "worker",
			state: "running",
			cwd: directory,
			owner: { kind: "session", sessionId: manager.getSessionId() },
			taskId: "task-1",
		} satisfies SubagentChildRecord);
		const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
		assert.equal(subagentChildOfTask(ctx, "task-1")?.childId, "run-1:0");
		// The same session id, the same last sequence and leaf id, but the leaf is an ordinary message.
		const path = join(directory, "same-leaf.jsonl");
		const header = {
			type: "session",
			version: 4,
			id: manager.getSessionId(),
			createdAt: "2026-12-06T00:00:00Z",
			cwd: directory,
		};
		const message = {
			type: "message",
			id: leaf,
			parentId: null,
			timestamp: "2026-12-06T00:00:01Z",
			message: { role: "user", content: "turn", timestamp: 1 },
		};
		await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
		await manager.setSessionFile(path);
		assert.equal(manager.getLeafId(), leaf);
		assert.equal(subagentChildOfTask(ctx, "task-1"), undefined);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a record kept only in memory after the session was deleted from its store is read", async () => {
	const manager = SessionManager.inMemory("/project");
	const record = (child: number): SubagentChildRecord => ({
		version: 1,
		childId: `run-${child}:0`,
		runId: `run-${child}`,
		index: 0,
		agent: "worker",
		state: "running",
		cwd: "/project",
		owner: { kind: "session", sessionId: manager.getSessionId() },
		taskId: `task-${child}`,
	});
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(1));
	const ctx = { sessionManager: manager } as unknown as Parameters<typeof subagentChildOfTask>[0];
	assert.equal(subagentChildOfTask(ctx, "task-1")?.childId, "run-1:0");
	await manager.getSessionStore().delete(manager.getSessionId());
	await assert.rejects(manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(2)));
	const lastSeq = manager.getLastSeq();
	// The session goes on in memory: the record moves the leaf, and no sequence number is taken.
	await manager.appendCustomEntry(SUBAGENT_CHILD_RECORD_TYPE, record(3));
	assert.equal(manager.getLastSeq(), lastSeq);
	const fresh = { sessionManager: Object.create(manager) } as unknown as Parameters<typeof subagentChildOfTask>[0];
	for (const task of ["task-1", "task-2", "task-3"])
		assert.deepEqual(subagentChildOfTask(ctx, task), subagentChildOfTask(fresh, task), task);
	assert.equal(subagentChildOfTask(ctx, "task-3")?.childId, "run-3:0");
});
