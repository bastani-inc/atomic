/**
 * The records of a subagent's shell notices are written to its session while no session of this process runs it (#7111).
 * A session opened while such a write is in progress reads the session after the write, so its own writes go on after
 * the record instead of failing on it; a write that starts while the session is being opened goes through the manager
 * that open returns.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, test, vi } from "vitest";
import { storeSessionKey } from "../src/core/session-in-process-writers.ts";
import { SessionManager } from "../src/core/session-manager.js";
import { openStoredSessionFile } from "../src/core/session-manager-core.ts";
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

test("a closed session file opened for one write is never made again once it is gone", async () => {
	const root = tempRoot();
	const missing = join(root, "subagent-sessions", "gone.jsonl");
	await assert.rejects(openStoredSessionFile(missing, undefined, undefined, undefined, false), {
		name: "SessionNotFoundError",
	});
	assert.equal(existsSync(missing), false);
});
