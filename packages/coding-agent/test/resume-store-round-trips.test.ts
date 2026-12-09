/**
 * A resume on a storage adapter, such as PostgreSQL, waits for each round trip to the database in turn. It reads the
 * session's header once, and it opens the store's read connection while the steps before the session's read run. A
 * resume that fails before that read does not wait for the read connection.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { SessionAlreadyOpenError, SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import type { StorageSelection } from "../src/core/storage/provider.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import { openCliSession } from "../src/main-session.ts";

const STEPS = Symbol.for("atomic.test.resume-store-round-trips");
const READER_GATE = Symbol.for("atomic.test.resume-store-round-trips.reader-gate");
const CLOSE_GATE = Symbol.for("atomic.test.resume-store-round-trips.close-gate");
const NO_READER = Symbol.for("atomic.test.resume-store-round-trips.no-reader");

/**
 * An adapter over a SQLite file that records each header read of the store, each open of its reader and its close. A
 * reader opens only once the reader gate, when the test sets one, settles, and the database closes only once the close
 * gate settles. With the no-reader flag set, the database has no reader.
 */
const ADAPTER_SOURCE = `import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
const record = (step) => globalThis[Symbol.for("atomic.test.resume-store-round-trips")].push(step);
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		const database = await openNodeSqliteDatabase(String(options.path));
		const get = database.get.bind(database);
		database.get = (sql, ...params) => {
			if (/^SELECT header_json FROM \\S+ WHERE id = \\?$/.test(sql)) record("header");
			return get(sql, ...params);
		};
		const openReader = database.openReader.bind(database);
		database.openReader = async () => {
			record("reader");
			await globalThis[Symbol.for("atomic.test.resume-store-round-trips.reader-gate")];
			return openReader();
		};
		if (globalThis[Symbol.for("atomic.test.resume-store-round-trips.no-reader")]) delete database.openReader;
		const close = database.close.bind(database);
		database.close = async () => {
			await globalThis[Symbol.for("atomic.test.resume-store-round-trips.close-gate")];
			await close();
			record("closed");
		};
		return database;
	},
};
`;

let root: string;
let agentDir: string;
let cwd: string;
let databasePath: string;
let adapterPath: string;
let steps: string[];

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "atomic-resume-round-trips-"));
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
	delete (globalThis as Record<symbol, unknown>)[READER_GATE];
	delete (globalThis as Record<symbol, unknown>)[CLOSE_GATE];
	delete (globalThis as Record<symbol, unknown>)[NO_READER];
	rmSync(root, { recursive: true, force: true });
});

const selection = (): StorageSelection => ({ kind: "adapter", module: adapterPath, options: { path: databasePath } });

/** A saved session. The store does not close the database it was given, so the database closes after it. */
async function savedSession(): Promise<string> {
	const database = await openNodeSqliteDatabase(databasePath);
	try {
		const store = await SqlSessionStore.open(database);
		try {
			const session = await SessionManager.create(store, cwd);
			await session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
			return session.getSessionId();
		} finally {
			await store.close();
		}
	} finally {
		await database.close();
	}
}

/** Writes the claim of another live process, the one that started this test, for session `id`. */
function claimedElsewhere(id: string): void {
	mkdirSync(join(agentDir, "session-claims"), { recursive: true });
	writeFileSync(
		join(agentDir, "session-claims", `${id}.json`),
		JSON.stringify({ token: "another-process", pid: process.ppid, host: hostname() }),
	);
}

async function stepRecorded(step: string): Promise<void> {
	for (let waited = 0; !steps.includes(step); waited += 10) {
		if (waited >= 5_000) throw new Error(`no ${step} step: ${steps.join(", ")}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function resume(args: string[]): Promise<SessionManager> {
	const opened = await openCliSession(parseArgs(args), cwd, SettingsManager.inMemory(), {
		agentDir,
		sessionStorage: selection(),
		trusted: () => false,
	});
	if (opened === "cancelled") throw new Error("cancelled");
	await opened.releaseClaim();
	return opened.sessionManager;
}

describe("a resume by session id on a storage adapter", () => {
	test("reads the session's header from the store once", async () => {
		const id = await savedSession();
		const manager = await resume(["--session", id]);
		try {
			assert.equal(manager.getSessionId(), id);
			assert.deepEqual(
				steps.filter((step) => step === "header"),
				["header"],
			);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("opens the store's read connection before it reads the session's header", async () => {
		const id = await savedSession();
		const manager = await resume(["--session", id]);
		try {
			assert.equal(manager.getSessionId(), id);
			assert.deepEqual(
				steps.filter((step) => step === "reader"),
				["reader"],
			);
			assert.ok(steps.indexOf("reader") < steps.indexOf("header"), `steps: ${steps.join(", ")}`);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("refuses at once when another process holds the session, while the read connection still opens", async () => {
		const id = await savedSession();
		claimedElsewhere(id);
		const reader = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[READER_GATE] = reader.promise;
		try {
			const outcome = await Promise.race([
				resume(["--session", id]).then(
					() => "opened",
					(error: unknown) => error,
				),
				new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5_000)),
			]);
			assert.ok(outcome instanceof SessionAlreadyOpenError, `outcome: ${String(outcome)}`);
			assert.ok(steps.includes("reader"), "the read connection was still opening");
			assert.equal(steps.includes("closed"), false);
		} finally {
			reader.resolve();
		}
		// The store still closes, once its read connection has opened.
		await stepRecorded("closed");
	});

	test("closes the store before it refuses, when it opened no read connection early", async () => {
		const id = await savedSession();
		claimedElsewhere(id);
		(globalThis as Record<symbol, unknown>)[NO_READER] = true;
		const close = Promise.withResolvers<void>();
		(globalThis as Record<symbol, unknown>)[CLOSE_GATE] = close.promise;
		let settled = false;
		const resuming = resume(["--session", id]).finally(() => {
			settled = true;
		});
		await stepRecorded("header");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.equal(settled, false, "the refusal waits for the store to close");
		close.resolve();
		await assert.rejects(resuming, SessionAlreadyOpenError);
		assert.ok(steps.includes("closed"), `steps: ${steps.join(", ")}`);
	});
});
