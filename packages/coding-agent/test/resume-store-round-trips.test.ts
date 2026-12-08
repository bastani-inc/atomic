/**
 * A resume on a storage adapter, such as PostgreSQL, waits for each round trip to the database in turn. It reads the
 * session's header once, and it opens the store's read connection while the steps before the session's read run.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import type { StorageSelection } from "../src/core/storage/provider.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import { openCliSession } from "../src/main-session.ts";

const STEPS = Symbol.for("atomic.test.resume-store-round-trips");

/** An adapter over a SQLite file that records each header read of the store and each open of its reader. */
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
		database.openReader = () => {
			record("reader");
			return openReader();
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
	rmSync(root, { recursive: true, force: true });
});

const selection = (): StorageSelection => ({ kind: "adapter", module: adapterPath, options: { path: databasePath } });

async function savedSession(): Promise<string> {
	const store = await SqlSessionStore.open(await openNodeSqliteDatabase(databasePath));
	try {
		const session = await SessionManager.create(store, cwd);
		await session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		return session.getSessionId();
	} finally {
		await store.close();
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
});
