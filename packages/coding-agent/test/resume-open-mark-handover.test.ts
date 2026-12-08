/**
 * A resume that admits its session in the same process keeps the open mark its read put, and the admission takes it
 * over: no delete between the read and the admission, no second put and no second revision read. The admission puts
 * the mark again and reads the revision when the read's put is not plainly younger than the window by both clocks,
 * when it admits for another agent directory, or when the read's hold went back.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { releaseSessionReadHold } from "../src/core/session-manager-core.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import type { StorageSelection } from "../src/core/storage/provider.ts";
import { admitSessionManagerOpen } from "../src/core/storage/session/session-open-fence.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import { openCliSession } from "../src/main-session.ts";

const STEPS = Symbol.for("atomic.test.resume-open-mark-handover");

/** An adapter over a SQLite file that records each read of a session's revision. */
const ADAPTER_SOURCE = `import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
const record = (step) => globalThis[Symbol.for("atomic.test.resume-open-mark-handover")].push(step);
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		const database = await openNodeSqliteDatabase(String(options.path));
		const get = database.get.bind(database);
		database.get = (sql, ...params) => {
			if (/^SELECT revision FROM \\S+ WHERE id = \\?$/.test(sql)) record("revision");
			return get(sql, ...params);
		};
		return database;
	},
};
`;

const WINDOW_MS = 15_000;

let root: string;
let agentDir: string;
let cwd: string;
let databasePath: string;
let adapterPath: string;
let steps: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "atomic-open-mark-handover-"));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	databasePath = join(root, "shared.sqlite");
	adapterPath = join(root, "adapter.mjs");
	writeFileSync(adapterPath, ADAPTER_SOURCE);
	steps = [];
	(globalThis as Record<symbol, unknown>)[STEPS] = steps;
});

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[STEPS];
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const selection = (): StorageSelection => ({ kind: "adapter", module: adapterPath, options: { path: databasePath } });

/** A saved session, and spies that record each put and each removal of an open mark. */
async function savedSession(): Promise<string> {
	const store = await SqlSessionStore.open(await openNodeSqliteDatabase(databasePath));
	try {
		const markers = Object.getPrototypeOf(store.openMarkers) as {
			put: (...args: unknown[]) => Promise<void>;
			remove: (...args: unknown[]) => Promise<void>;
		};
		const put = markers.put;
		const remove = markers.remove;
		vi.spyOn(markers, "put").mockImplementation(function (this: unknown, ...args: unknown[]) {
			steps.push("put");
			return put.apply(this, args);
		});
		vi.spyOn(markers, "remove").mockImplementation(function (this: unknown, ...args: unknown[]) {
			steps.push("remove");
			return remove.apply(this, args);
		});
		const session = await SessionManager.create(store, cwd);
		await session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		return session.getSessionId();
	} finally {
		await store.close();
	}
}

async function resume(id: string): Promise<{ manager: SessionManager; releaseClaim: () => Promise<void> }> {
	const opened = await openCliSession(parseArgs(["--session", id]), cwd, SettingsManager.inMemory(), {
		agentDir,
		sessionStorage: selection(),
		trusted: () => false,
		keepReadHold: true,
	});
	if (opened === "cancelled") throw new Error("cancelled");
	return { manager: opened.sessionManager, releaseClaim: opened.releaseClaim };
}

/** The steps from the read's put up to now. */
function stepsSinceResume(): string[] {
	return steps.slice(steps.indexOf("put"));
}

async function finish(manager: SessionManager, releaseClaim: () => Promise<void>, release?: () => Promise<void>) {
	await release?.();
	await releaseClaim();
	await manager.getSessionStore().close();
}

describe("a resume that admits its session in the same process", () => {
	test("takes the read's open mark over: one put, no removal and one revision read until the session closes", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision"]);
		await release();
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove"]);
		await finish(manager, releaseClaim);
	});

	test("puts the mark again and reads the revision when the wall clock went back since the read", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now - 1_000);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});

	test("puts the mark again when the wall clock passed the window while the monotonic clock stood still", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now + WINDOW_MS);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});

	test("puts the mark again when the monotonic clock passed the window", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		const now = performance.now();
		vi.spyOn(performance, "now").mockReturnValue(now + WINDOW_MS);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});

	test("puts the mark again when it admits the session for another agent directory", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		const other = join(root, "other-agent");
		mkdirSync(other, { recursive: true });
		const release = await admitSessionManagerOpen(manager, other);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});

	test("removes the mark when the resume stops before the admission", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { manager, releaseClaim } = await resume(id);
		await releaseSessionReadHold(manager);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove"]);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});

	test("gives the mark back when nothing admits the session within the window", async () => {
		const id = await savedSession();
		steps.length = 0;
		const deadlines: (() => void)[] = [];
		const setTimer = globalThis.setTimeout;
		// The read hold's deadline is held back, so the test fires it; the resume's own lookup deadline runs as usual.
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
			const readHoldDeadline = ms === WINDOW_MS && String(callback).includes("releaseSessionReadHold");
			if (readHoldDeadline) deadlines.push(callback);
			return setTimer(callback, readHoldDeadline ? 2 ** 31 - 1 : ms);
		}) as typeof setTimeout);
		const { manager, releaseClaim } = await resume(id);
		vi.mocked(globalThis.setTimeout).mockRestore();
		assert.equal(deadlines.length, 1, "one deadline for the read's hold");
		deadlines[0]!();
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove"]);
		const release = await admitSessionManagerOpen(manager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove", "put", "revision"]);
		await finish(manager, releaseClaim, release);
	});
});
