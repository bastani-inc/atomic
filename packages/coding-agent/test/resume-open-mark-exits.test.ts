/**
 * A resume keeps its read's open mark until the session starts. The CLI's two exits between the open and the start
 * that call `process.exit` themselves, which skips `finally`, remove the mark first.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import { removeTempDirs, runCliProcess } from "./cli-test-helpers.ts";

/** Real CLI processes transpile the CLI graph before they open the session. */
const TEST_TIMEOUT_MS = 120_000;

const tempDirs: string[] = [];
let agentDir: string;
let cwd: string;
let storePath: string;

beforeEach(() => {
	const root = mkdtempSync(join(tmpdir(), "atomic-open-mark-exits-"));
	tempDirs.push(root);
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	storePath = join(root, "sessions.sqlite");
});

afterEach(() => {
	removeTempDirs(tempDirs);
});

/** Runs `body` on a store of its own. The store does not close the database it was given, so the database closes after it. */
async function withStore<T>(body: (store: SqlSessionStore) => Promise<T>): Promise<T> {
	const database = await openNodeSqliteDatabase(storePath);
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

async function savedSession(sessionCwd: string): Promise<string> {
	return withStore(async (store) => {
		const session = await SessionManager.create(store, sessionCwd);
		await session.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		return session.getSessionId();
	});
}

async function runCli(args: string[]) {
	return runCliProcess(["--session-store", storePath, "--mode", "rpc", ...args], {
		cwd,
		env: {
			...process.env,
			[ENV_AGENT_DIR]: agentDir,
			ATOMIC_OFFLINE: "1",
			TSX_TSCONFIG_PATH: resolve(__dirname, "../../../tsconfig.json"),
		},
	});
}

describe("a resume that exits between the open and the start", () => {
	test(
		"removes its open mark when --name is empty",
		async () => {
			const id = await savedSession(cwd);
			const result = await runCli(["--session", id, "--name", " "]);
			assert.equal(result.code, 1, result.stderr);
			assert.match(result.stderr, /--name requires a non-empty value/);
			assert.deepEqual(await withStore((store) => store.openMarkers!.list(id)), []);
		},
		TEST_TIMEOUT_MS,
	);

	test(
		"removes its open mark when the session's folder is gone and there is no terminal to ask on",
		async () => {
			const id = await savedSession(join(cwd, "gone"));
			const result = await runCli(["--session", id]);
			assert.equal(result.code, 1, result.stderr);
			assert.deepEqual(await withStore((store) => store.openMarkers!.list(id)), []);
		},
		TEST_TIMEOUT_MS,
	);
});
