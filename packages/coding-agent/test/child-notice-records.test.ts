/**
 * The records of a subagent's shell notices are written to its session while no session of this process runs it (#7111).
 * A session opened while such a write is in progress reads the session after the write, so its own writes go on after
 * the record instead of failing on it; a write that starts while the session is being opened goes through the manager
 * that open returns.
 */
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, test, vi } from "vitest";
import { storeSessionKey } from "../src/core/session-in-process-writers.ts";
import { SessionManager } from "../src/core/session-manager.js";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { childSessionNoticeRecords } from "../src/core/tasks/child-notice-records.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-child-notice-records-"));
	roots.push(root);
	return root;
}

const intent = { customType: "task-completion-intent", data: { completionId: "completion-1", taskId: "task-1" } };

function intents(entries: readonly SessionEntry[]): number {
	return entries.filter((entry) => entry.type === "custom" && entry.customType === "task-completion-intent").length;
}

function gate() {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: () => released.resolve(),
		hold: async () => {
			entered.resolve();
			await released.promise;
		},
	};
}

function settled(promise: Promise<unknown>): Promise<boolean> {
	return Promise.race([
		promise.then(() => true),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
	]);
}

test("a session opened while a notice record is written to it reads it after the record, and writes after it", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(SessionManager.inMemory(root).getSessionStore(), root);
	const store = child.getSessionStore();
	const id = child.getSessionId();
	const append = store.append.bind(store);
	const writing = gate();
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "task-completion-intent"))
			await writing.hold();
		return append(...args);
	};

	const write = childSessionNoticeRecords({ store }, id, { agentDir: root }).appendCustomEntries([intent]);
	await writing.entered;
	const opening = SessionManager.open(store, id, root, { history: "full" });
	assert.equal(await settled(opening), false, "the session is not read while the record is written");
	writing.release();
	await write;
	const resumed = await opening;

	assert.equal(intents(resumed.getEntries()), 1);
	await resumed.appendCustomEntry("after-resume", {});
	assert.equal(intents((await store.load(id)).entries), 1);
});

test("a notice record written while the session is opened goes through the manager the open returns", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(SessionManager.inMemory(root).getSessionStore(), root);
	const store = child.getSessionStore();
	const id = child.getSessionId();
	const load = store.load.bind(store);
	const reading = gate();
	store.load = async (...args) => {
		await reading.hold();
		return load(...args);
	};

	const opening = SessionManager.open(store, id, root, { history: "full" });
	await reading.entered;
	const write = childSessionNoticeRecords({ store }, id, { agentDir: root }).appendCustomEntries([intent]);
	assert.equal(await settled(write), false, "the record waits for the open");
	reading.release();
	const resumed = await opening;
	await write;

	assert.equal(intents(resumed.getEntries()), 1, "the opened manager holds the record it wrote");
	assert.equal(intents(child.getEntries()), 0, "the record went through the manager the open returned");
	await resumed.appendCustomEntry("after-resume", {});
	assert.equal(intents((await store.load(id)).entries), 1);
});

test("a session file opened while a notice record is written to it is read after the record, and written after it", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(root, join(root, "subagent-sessions"));
	await child.appendCustomEntry("before", {});
	const file = child.getSessionFile();
	assert.ok(file);
	const store = child.getSessionStore();
	const append = store.append.bind(store);
	const writing = gate();
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "task-completion-intent"))
			await writing.hold();
		return append(...args);
	};

	const write = childSessionNoticeRecords({ file }, child.getSessionId(), { agentDir: root }).appendCustomEntries([
		intent,
	]);
	await writing.entered;
	const opening = SessionManager.open(file);
	assert.equal(await settled(opening), false, "the file is not read while the record is written");
	writing.release();
	await write;
	const resumed = await opening;

	assert.equal(intents(resumed.getEntries()), 1);
	await resumed.appendCustomEntry("after-resume", {});
	assert.equal(intents((await SessionManager.open(file)).getEntries()), 1);
});

test("a session opened once and never again leaves no registration behind once its manager is collected", async () => {
	const { inProcessSessionCount } = await import("../src/core/session-in-process-writers.ts");
	const store = SessionManager.inMemory(tempRoot()).getSessionStore();
	const before = inProcessSessionCount();
	for (let index = 0; index < 50; index++) await SessionManager.create(store, process.cwd());
	assert.ok(inProcessSessionCount() >= before + 50);

	await vi.waitFor(
		async () => {
			collectGarbage();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(inProcessSessionCount() <= before, `${inProcessSessionCount()} registrations remain`);
		},
		{ timeout: 10_000, interval: 50 },
	);
});

/** A full collection, which also runs the finalizers of what it frees soon after. */
function collectGarbage(): void {
	v8.setFlagsFromString("--expose-gc");
	try {
		(vm.runInNewContext("gc") as () => void)();
	} finally {
		v8.setFlagsFromString("--no-expose-gc");
	}
}

test("a session file opened through its store while a notice record is written by its file reads it after the record", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(root, join(root, "subagent-sessions"));
	await child.appendCustomEntry("before", {});
	const file = child.getSessionFile();
	assert.ok(file);
	const store = child.getSessionStore();
	const id = child.getSessionId();
	const append = store.append.bind(store);
	const writing = gate();
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "task-completion-intent"))
			await writing.hold();
		return append(...args);
	};

	const location = { file, storeKey: storeSessionKey(store, id) };
	const write = childSessionNoticeRecords(location, id, { agentDir: root }).appendCustomEntries([intent]);
	await writing.entered;
	const opening = SessionManager.open(store, id, root, { history: "full" });
	assert.equal(await settled(opening), false, "the session is not read through its store while the record is written");
	writing.release();
	await write;
	const resumed = await opening;

	assert.equal(intents(resumed.getEntries()), 1);
	await resumed.appendCustomEntry("after-resume", {});
	assert.equal(intents((await SessionManager.open(file)).getEntries()), 1);
});

test("a session file that cannot be read for another reason than being gone leaves its notice record for a retry", async (context) => {
	if (process.platform === "win32" || process.getuid?.() === 0) context.skip();
	const root = tempRoot();
	const folder = join(root, "subagent-sessions");
	const child = await SessionManager.create(root, folder);
	await child.appendCustomEntry("before", {});
	const file = child.getSessionFile();
	assert.ok(file);
	chmodSync(folder, 0o000);
	try {
		await assert.rejects(
			childSessionNoticeRecords({ file }, child.getSessionId(), { agentDir: root }).appendCustomEntries([intent]),
			{ code: "EACCES" },
		);
	} finally {
		chmodSync(folder, 0o755);
	}
	assert.ok(existsSync(file));
});

test("a notice record for a closed session file that is gone makes no file", async () => {
	const root = tempRoot();
	const missing = join(root, "subagent-sessions", "gone.jsonl");
	await childSessionNoticeRecords({ file: missing }, "gone", { agentDir: root }).appendCustomEntries([intent]);
	assert.equal(existsSync(missing), false);
});

/** A session file of its own that no manager of this process holds any more, and its session's id. */
async function closedSessionFile(
	root: string,
	folder: string,
): Promise<{ readonly file: string; readonly id: string }> {
	const { inProcessSessionCount } = await import("../src/core/session-in-process-writers.ts");
	const before = inProcessSessionCount();
	const saved = await (async () => {
		const child = await SessionManager.create(root, join(root, folder));
		await child.appendCustomEntry("before", {});
		const file = child.getSessionFile();
		assert.ok(file);
		return { file, id: child.getSessionId() };
	})();
	await vi.waitFor(
		async () => {
			collectGarbage();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(inProcessSessionCount() <= before, "the manager that created the session is still held");
		},
		{ timeout: 10_000, interval: 50 },
	);
	return saved;
}

test("a notice record for a closed session file is saved in it, and the write's own open is no open of the session", async () => {
	const { inProcessSessionCount } = await import("../src/core/session-in-process-writers.ts");
	const root = tempRoot();
	const { file, id } = await closedSessionFile(root, "subagent-sessions");
	const before = inProcessSessionCount();

	await childSessionNoticeRecords({ file }, id, { agentDir: root }).appendCustomEntries([intent]);

	assert.equal(inProcessSessionCount(), before, "the write noted no manager of the session");
	assert.equal(intents((await SessionManager.open(file)).getEntries()), 1);
});

test("a closed session file deleted as its notice record is written is not made again, even by an open that makes a missing file it opens by path", async () => {
	const root = tempRoot();
	const { file, id } = await closedSessionFile(root, "subagent-sessions");
	const { file: otherFile } = await closedSessionFile(root, "other-sessions");
	const open = SessionManager.open;
	let deleted = false;
	// The file is deleted after the write found it there, as its open starts. A process an in-place update caught may
	// still run an earlier release's session manager, whose open of a missing file by its path makes a session file there.
	const opens = vi.spyOn(SessionManager, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
		if (!deleted) {
			deleted = true;
			rmSync(file);
		}
		const [from] = args as unknown[];
		if (typeof from === "string" && !existsSync(from)) copyFileSync(otherFile, from);
		return open.apply(SessionManager, args);
	});
	try {
		await childSessionNoticeRecords({ file }, id, { agentDir: root }).appendCustomEntries([intent]);
		assert.ok(deleted, "the write opened the session");
	} finally {
		opens.mockRestore();
	}
	assert.equal(existsSync(file), false);
});

test("a record for a session no manager of this process holds is written by opening it with SessionManager.open, and an open meanwhile waits for the record", async () => {
	const { inProcessSessionCount } = await import("../src/core/session-in-process-writers.ts");
	const root = tempRoot();
	const before = inProcessSessionCount();
	// A session file of its own, opened by its store: unlike an in-memory session, writing it first takes its claim, so
	// the write already holds the session when it opens it.
	const [store, id] = await (async () => {
		const creator = await SessionManager.create(root, join(root, "sessions"));
		return [creator.getSessionStore(), creator.getSessionId()] as const;
	})();
	await vi.waitFor(
		async () => {
			collectGarbage();
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.ok(inProcessSessionCount() <= before, "the manager that created the session is still held");
		},
		{ timeout: 10_000, interval: 50 },
	);
	const append = store.append.bind(store);
	const writing = gate();
	let openedByTheWrite: Promise<SessionManager> | undefined;
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "task-completion-intent")) {
			// Started from inside the write, after its own open: like any other open, it waits for the record.
			openedByTheWrite = SessionManager.open(store, id, root, { history: "full" });
			await writing.hold();
		}
		return append(...args);
	};
	// The write opens the session through SessionManager.open, which every release has: a process an in-place update
	// caught, still running an earlier session manager, writes the record the same way.
	const opens = vi.spyOn(SessionManager, "open");
	try {
		const write = childSessionNoticeRecords({ store }, id, { agentDir: root }).appendCustomEntries([intent]);
		await writing.entered;
		assert.ok(openedByTheWrite);
		assert.equal(await settled(openedByTheWrite), false, "an open the write starts waits for the record");
		assert.ok(
			opens.mock.calls.some(([from, sessionId]) => from === store && sessionId === id),
			"the write opened the session with SessionManager.open",
		);
		const opening = SessionManager.open(store, id, root, { history: "full" });
		assert.equal(await settled(opening), false, "another open waits for the record");
		writing.release();
		await write;
		assert.equal(intents((await opening).getEntries()), 1);
		assert.equal(intents((await openedByTheWrite).getEntries()), 1);
	} finally {
		opens.mockRestore();
	}
});

test("a notice record never goes through a manager that moved to another session since it was opened", async () => {
	const root = tempRoot();
	const store = SessionManager.inMemory(root).getSessionStore();
	const child = await SessionManager.create(store, root);
	const id = child.getSessionId();
	await child.newSession();

	await childSessionNoticeRecords({ store }, id, { agentDir: root }).appendCustomEntries([intent]);

	assert.equal(intents(child.getEntries()), 0, "nothing went into the session the manager moved to");
	assert.equal(intents((await store.load(id)).entries), 1);
});

test("a notice record that waits behind its manager's move to another session goes to its own session instead", async () => {
	const root = tempRoot();
	const store = SessionManager.inMemory(root).getSessionStore();
	const child = await SessionManager.create(store, root);
	const id = child.getSessionId();
	const append = store.append.bind(store);
	const holding = gate();
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "hold")) await holding.hold();
		return append(...args);
	};
	const held = child.appendCustomEntry("hold", {});
	await holding.entered;
	// Queued behind the held append: the manager still holds the session when the record's write picks it.
	const moving = child.newSession();
	const write = childSessionNoticeRecords({ store }, id, { agentDir: root }).appendCustomEntries([intent]);
	await new Promise((resolve) => setTimeout(resolve, 20));
	holding.release();
	await Promise.all([held, moving, write]);

	assert.notEqual(child.getSessionId(), id);
	assert.equal(intents(child.getEntries()), 0, "nothing went into the session the manager moved to");
	assert.equal(intents((await store.load(id)).entries), 1);
});

test("a notice record for a session of one store in memory never goes through a manager of another", async () => {
	const root = tempRoot();
	const other = await SessionManager.create(SessionManager.inMemory(root).getSessionStore(), root);
	const store = SessionManager.inMemory(root).getSessionStore();

	await childSessionNoticeRecords({ store }, other.getSessionId(), { agentDir: root }).appendCustomEntries([intent]);

	assert.equal(intents(other.getEntries()), 0, "the other store's session took nothing");
});

test("a notice record for a running session whose manager moves to another session before the write goes to its own session", async () => {
	const root = tempRoot();
	const store = SessionManager.inMemory(root).getSessionStore();
	const child = await SessionManager.create(store, root);
	const id = child.getSessionId();
	const append = store.append.bind(store);
	const holding = gate();
	store.append = async (...args) => {
		if (args[1].some((entry) => entry.type === "custom" && entry.customType === "hold")) await holding.hold();
		return append(...args);
	};
	const held = child.appendCustomEntry("hold", {});
	await holding.entered;
	// Queued behind the held append, ahead of the record: the running session's manager moves first.
	const moving = child.newSession();
	const write = childSessionNoticeRecords({ store }, id, { agentDir: root, live: child }).appendCustomEntries([
		intent,
	]);
	await new Promise((resolve) => setTimeout(resolve, 20));
	holding.release();
	await Promise.all([held, moving, write]);

	assert.notEqual(child.getSessionId(), id);
	assert.equal(intents(child.getEntries()), 0, "nothing went into the session the manager moved to");
	assert.equal(intents((await store.load(id)).entries), 1);
});

test("a notice record for a closed session file never goes through a manager that moved to another session file", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(root, join(root, "subagent-sessions"));
	await child.appendCustomEntry("before", {});
	const file = child.getSessionFile();
	assert.ok(file);
	const id = child.getSessionId();
	await child.newSession();
	assert.notEqual(child.getSessionFile(), file);

	await childSessionNoticeRecords({ file }, id, { agentDir: root }).appendCustomEntries([intent]);

	assert.equal(intents(child.getEntries()), 0, "nothing went into the session the manager moved to");
	assert.equal(intents((await SessionManager.open(file)).getEntries()), 1);
});

test("a notice record for a closed session file never goes through a manager whose file now holds another session", async () => {
	const root = tempRoot();
	const child = await SessionManager.create(root, join(root, "subagent-sessions"));
	await child.appendCustomEntry("before", {});
	const file = child.getSessionFile();
	assert.ok(file);
	const id = child.getSessionId();
	const other = await SessionManager.create(root, join(root, "other-sessions"));
	await other.appendCustomEntry("other", {});
	const otherFile = other.getSessionFile();
	assert.ok(otherFile);
	copyFileSync(otherFile, file);
	await child.setSessionFile(file);
	assert.equal(child.getSessionId(), other.getSessionId());

	await childSessionNoticeRecords({ file }, id, { agentDir: root }).appendCustomEntries([intent]);

	assert.equal(intents(child.getEntries()), 0, "the session now in that file took nothing");
	assert.equal(intents((await SessionManager.open(file)).getEntries()), 0);
});
