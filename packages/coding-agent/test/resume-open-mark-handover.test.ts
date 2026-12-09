/**
 * A resume that admits its session in the same process keeps the open mark its read put. The admission runs one
 * statement that gives the session's revision and the age of that mark by the database's clock: a fresh mark is taken
 * over without a put, and a revision other than the read's reloads. Otherwise the admission puts the mark again and
 * reads the revision, as without the kept mark. Every path that stops before the admission removes the mark before
 * the store closes.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import type { ResourceAdmission } from "../src/core/sdk-types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import type { StorageSelection } from "../src/core/storage/provider.ts";
import {
	admitSessionManagerOpen,
	releaseSessionManagerReadHold,
} from "../src/core/storage/session/session-open-fence.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import { openCliSession, openSessionInCurrentCwdOrExit } from "../src/main-session.ts";

const STEPS = Symbol.for("atomic.test.resume-open-mark-handover");

/** An adapter over a SQLite file that records each revision read and each admission check. */
const ADAPTER_SOURCE = `import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
const record = (step) => globalThis[Symbol.for("atomic.test.resume-open-mark-handover")].push(step);
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		const database = await openNodeSqliteDatabase(String(options.path));
		const get = database.get.bind(database);
		database.get = (sql, ...params) => {
			if (/^SELECT revision FROM \\S+ WHERE id = \\?$/.test(sql)) record("revision");
			if (/AS mark_age_ms/.test(sql)) record("admission");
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
/** How long each removal of an open mark waits before it runs. */
let removeDelayMs: number;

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
	removeDelayMs = 0;
	(globalThis as Record<symbol, unknown>)[STEPS] = steps;
});

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[STEPS];
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const selection = (): StorageSelection => ({ kind: "adapter", module: adapterPath, options: { path: databasePath } });

/** Runs `body` on a store of its own. The store does not close the database it was given, so the database closes after it. */
async function withStore<T>(body: (store: SqlSessionStore) => Promise<T>): Promise<T> {
	const database = await openNodeSqliteDatabase(databasePath);
	try {
		const store = await SqlSessionStore.open(database);
		try {
			return await body(store);
		} finally {
			await store.close();
		}
	} finally {
		await database.close();
	}
}

/** A saved session, and spies that record each put and each removal of an open mark. */
async function savedSession(): Promise<string> {
	return withStore(async (store) => {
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
		vi.spyOn(markers, "remove").mockImplementation(async function (this: unknown, ...args: unknown[]) {
			steps.push("remove");
			if (removeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, removeDelayMs));
			await remove.apply(this, args);
			steps.push("removed");
		});
		const session = await SessionManager.create(store, cwd);
		await session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		return session.getSessionId();
	});
}

async function resume(id: string) {
	const opened = await openCliSession(parseArgs(["--session", id]), cwd, SettingsManager.inMemory(), {
		agentDir,
		sessionStorage: selection(),
		trusted: () => false,
		keepReadHold: true,
	});
	if (opened === "cancelled") throw new Error("cancelled");
	return opened;
}

/** The steps from the read's put up to now, without the end of each removal. */
function stepsSinceResume(): string[] {
	return steps.slice(steps.indexOf("put")).filter((step) => step !== "removed");
}

async function finish(manager: SessionManager, releaseClaim: () => Promise<void>, release?: () => Promise<void>) {
	await release?.();
	await releaseClaim();
	await manager.getSessionStore().close();
}

describe("a resume that admits its session in the same process", () => {
	test("takes over a fresh mark with one statement: no removal, no second put and no second revision read", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "admission"]);
		await release();
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "admission", "remove"]);
		await finish(sessionManager, releaseClaim);
	});

	test("reloads what another writer appended between the read and the admission", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		await withStore(async (store) => {
			const other = await SessionManager.open(store, id);
			await other.appendMessage({ role: "user", content: "written meanwhile", timestamp: Date.now() });
		});
		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		const texts = sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
			);
		assert.deepEqual(texts, ["hello", "written meanwhile"]);
		await finish(sessionManager, releaseClaim, release);
	});

	test("puts the mark again and reads the revision when the database's clock calls the mark stale", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const database = await openNodeSqliteDatabase(databasePath);
		try {
			await database.run("UPDATE session_open SET heartbeat_at = heartbeat_at - 3600000 WHERE session_id = ?", id);
		} finally {
			await database.close();
		}
		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "admission", "put", "revision"]);
		await finish(sessionManager, releaseClaim, release);
	});

	test("does not check, and puts the mark again, when the wall clock went back since the read", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now - 1_000);
		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(sessionManager, releaseClaim, release);
	});

	test("does not check when the monotonic clock passed the window", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const now = performance.now();
		vi.spyOn(performance, "now").mockReturnValue(now + WINDOW_MS);
		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(sessionManager, releaseClaim, release);
	});

	test("does not take the mark over for another agent directory", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const other = join(root, "other-agent");
		mkdirSync(other, { recursive: true });
		const release = await admitSessionManagerOpen(sessionManager, other);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "put", "revision"]);
		await finish(sessionManager, releaseClaim, release);
	});
});

describe("a resume that stops before the admission", () => {
	test("removes the mark when the start fails and the claim goes", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		await releaseClaim();
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove"]);
		await sessionManager.getSessionStore().close();
	});

	test("removes the mark before the SDK's rollback of a failed start closes the store", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const refused = {
			acquire: async () => {
				throw new Error("no permit");
			},
		} as unknown as ResourceAdmission;
		await assert.rejects(
			createAgentSession({ cwd, agentDir, sessionManager, resourceAdmission: refused }),
			/no permit/,
		);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove"]);
		await releaseClaim();
		assert.deepEqual(await withStore((store) => store.openMarkers!.list(id)), []);
	});

	test("removes the first read's mark before it reads the session again for a missing folder", async () => {
		const id = await savedSession();
		steps.length = 0;
		const { sessionManager, releaseClaim } = await resume(id);
		const reopened = await openSessionInCurrentCwdOrExit(
			sessionManager,
			{ sessionCwd: join(root, "gone"), fallbackCwd: cwd },
			"continue",
		);
		assert.deepEqual(stepsSinceResume().slice(0, 4), ["put", "revision", "remove", "put"]);
		const release = await admitSessionManagerOpen(reopened, agentDir);
		await finish(reopened, releaseClaim, release);
	});

	test("gives the mark back at the deadline when nothing admits the session", async () => {
		const id = await savedSession();
		steps.length = 0;
		const deadlines: (() => void)[] = [];
		const setTimer = globalThis.setTimeout;
		// The read hold's deadline is held back, so the test fires it; the resume's own lookup deadline runs as usual.
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((callback: () => void, ms?: number) => {
			const readHoldDeadline = ms === WINDOW_MS && String(callback).includes("releaseReadHold");
			if (readHoldDeadline) deadlines.push(callback);
			return setTimer(callback, readHoldDeadline ? 2 ** 31 - 1 : ms);
		}) as typeof setTimeout);
		const { sessionManager, releaseClaim } = await resume(id);
		vi.mocked(globalThis.setTimeout).mockRestore();
		assert.equal(deadlines.length, 1, "one deadline for the read's hold");

		// The deadline's removal is still running when the resume's cleanup comes: the cleanup waits for it.
		removeDelayMs = 50;
		deadlines[0]!();
		await releaseSessionManagerReadHold(sessionManager);
		assert.equal(steps.at(-1), "removed", `steps: ${steps.join(", ")}`);
		removeDelayMs = 0;

		const release = await admitSessionManagerOpen(sessionManager, agentDir);
		assert.deepEqual(stepsSinceResume(), ["put", "revision", "remove", "put", "revision"]);
		await finish(sessionManager, releaseClaim, release);
	});
});
