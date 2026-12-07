import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { readableBytes, runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { fileIdentity } from "../../packages/coding-agent/src/core/storage/file-identity.js";
import {
	openNodeSqliteDatabase,
	takeExclusiveSqliteOpenLock,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	cleanUpSqliteStore,
	reclaimFreePagesIncrementally,
	rewriteDiskNeeds,
	type StorageCleanupStep,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup.js";
import {
	CLEANUP_NOTICE_MIN_BYTES,
	recordStorageCleanupNotice,
	takeStorageCleanupNotices,
} from "../../packages/coding-agent/src/core/storage/storage-cleanup-notice.js";
import { createHistoryRouter } from "../../packages/coding-agent/src/core/tools/history-protocol.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];
const MEBIBYTE = 1024 * 1024;

let root: string;
let agentDir: string;
let project: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-cleanup-");
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

async function storage(args: string[]): Promise<{ code: number; out: string; err: string }> {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runStorageCommand(args, {
		cwd: project,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
	});
	return { code, out: out.join("\n"), err: err.join("\n") };
}

const cleanup = (path: string, ...flags: string[]) =>
	storage(["cleanup", ...flags, "--storage", JSON.stringify({ path })]);

const at = "2026-11-01T00:00:00.000Z";

function autoVacuum(path: string): number {
	const reader = new DatabaseSync(path, { readOnly: true });
	try {
		return Number(reader.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum);
	} finally {
		reader.close();
	}
}

/** Writes `megabytes` of rows into `database` and deletes them again, as the cleanup of old snapshot data does. */
async function leaveFreeSpace(database: SqliteDatabase, megabytes: number): Promise<void> {
	await database.exec("CREATE TABLE IF NOT EXISTS filler (data BLOB NOT NULL)");
	for (let row = 0; row < megabytes; row += 1)
		await database.run("INSERT INTO filler VALUES (?)", new Uint8Array(MEBIBYTE));
	await database.exec("DELETE FROM filler");
	await database.all("PRAGMA wal_checkpoint(TRUNCATE)");
}

/**
 * A session store holding one session and 20 MB of free pages, in SQLite's default auto-vacuum mode, as every store
 * that existed before Atomic created new ones in incremental mode is.
 */
async function storeWithFreeSpace(path: string): Promise<void> {
	const raw = new DatabaseSync(path);
	raw.exec("PRAGMA journal_mode=WAL");
	raw.close();
	const database = await openNodeSqliteDatabase(path);
	try {
		const store = await SqlSessionStore.open(database);
		await store.create({ id: "kept", version: 4, createdAt: at, cwd: "/repo" }, [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: at,
				message: { role: "user", content: "still here after the cleanup", timestamp: 1 },
			},
		] as unknown as SessionEntry[]);
		await store.close();
		await leaveFreeSpace(database, 20);
	} finally {
		await database.close();
	}
	assert.equal(autoVacuum(path), 0, "the fixture is a store in the default mode");
}

async function loadsKeptSession(path: string): Promise<void> {
	const database = await openNodeSqliteDatabase(path);
	try {
		const store = await SqlSessionStore.open(database);
		assert.equal((await store.load("kept")).entries.length, 1);
		await store.close();
	} finally {
		await database.close();
	}
}

/** Another process that keeps the store open, as a running Atomic session does, until `release` is called. */
async function holdOpenInAnotherProcess(path: string): Promise<{ pid: number; release(): Promise<void> }> {
	const child: ChildProcess = spawn(
		process.execPath,
		["--import", "jiti/register", "test/fixtures/hold-session-store-open.ts", path],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code) => reject(new Error(`the holder exited with ${code}`)));
		child.stdout!.on("data", (chunk: Buffer) => {
			if (chunk.toString().includes("open")) resolve();
		});
	});
	return {
		pid: child.pid!,
		release: async () => {
			const exited = new Promise((resolve) => child.once("exit", resolve));
			child.stdin!.end();
			await exited;
		},
	};
}

describe("atomic storage cleanup", () => {
	test("rewrites a store in the default mode once, returns its free space, and keeps every session", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		assert.ok(statSync(path).size > 20 * MEBIBYTE);

		const result = await cleanup(path);
		assert.equal(result.code, 0, result.err);
		assert.match(
			result.err,
			/^This is a one-time step: .* rewrites .*sessions\.sqlite .* It may take under a minute;/,
		);
		assert.match(result.out, /^Rewrote .*sessions\.sqlite without its free space; later cleanups/);
		assert.match(result.out, /This operation has freed approximately (19|2\d)(\.\d)? MB of disk space\.$/);
		assert.ok(statSync(path).size < 2 * MEBIBYTE, `still ${statSync(path).size} bytes`);
		assert.equal(autoVacuum(path), 2, "the rewrite leaves the store in incremental mode");
		await loadsKeptSession(path);
	});

	test("once rewritten, returns free space while another connection keeps the store open and writing", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		assert.equal((await cleanup(path)).code, 0);
		const open = await openNodeSqliteDatabase(path);
		try {
			await leaveFreeSpace(open, 12);
			const before = statSync(path).size;
			assert.ok(before > 12 * MEBIBYTE);

			const result = await cleanup(path);
			assert.equal(result.code, 0, result.err);
			assert.doesNotMatch(result.err, /one-time/);
			assert.match(result.out, /^Returned the free space inside .*sessions\.sqlite to the disk\./);
			assert.match(result.out, /This operation has freed approximately 1[12](\.\d)? MB of disk space\.$/);
			assert.ok(statSync(path).size < before - 10 * MEBIBYTE, `still ${statSync(path).size} bytes`);

			await open.run("INSERT INTO filler VALUES (?)", new Uint8Array(16));
			assert.deepEqual(await open.get("SELECT count(*) AS n FROM filler"), { n: 1 });
		} finally {
			await open.close();
		}
		await loadsKeptSession(path);
	});

	test("is refused, with nothing changed, while another process has a store in the default mode open, and says so in a dry run", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const before = statSync(path).size;
		const holder = await holdOpenInAnotherProcess(path);
		try {
			const planned = await cleanup(path, "--dry-run");
			assert.equal(planned.code, 0, planned.err);
			assert.match(planned.out, /^Would rewrite .*sessions\.sqlite once \(SQLite VACUUM\)/);
			assert.match(
				planned.out,
				new RegExp(`It would be refused now: another atomic process has it open \\(pid ${holder.pid}\\)`),
			);
			assert.match(
				planned.out,
				/^Once it can run, this operation would free approximately (19|2\d)(\.\d)? MB of disk space\.$/m,
			);
			assert.match(
				planned.out.split("\n").at(-1) ?? "",
				/^It would be refused now: another atomic process has it open/,
			);

			const refused = await cleanup(path, "--json");
			assert.equal(refused.code, 3);
			assert.match(
				refused.err,
				new RegExp(
					`sessions\\.sqlite was not cleaned up, and nothing changed: another atomic process has it open \\(pid ${holder.pid}\\)\\..*quit those atomic sessions`,
				),
			);
			assert.deepEqual(
				(({ kind, processes, exitCode, dryRun }) => ({ kind, processes, exitCode, dryRun }))(
					JSON.parse(refused.out),
				),
				{ kind: "in-use", processes: [holder.pid], exitCode: 3, dryRun: false },
			);
			assert.equal(statSync(path).size, before);
			assert.equal(autoVacuum(path), 0);
		} finally {
			await holder.release();
		}
		assert.equal((await cleanup(path)).code, 0);
	});

	test("a dry run writes nothing, leaves no file behind, and reports in JSON what it would free", async () => {
		const built = join(root, "built.sqlite");
		await storeWithFreeSpace(built);
		// A store in WAL mode with no log or index beside it, as a cleanly closed store is left: a copy of its file alone.
		const directory = join(root, "store");
		mkdirSync(directory, { mode: 0o700 });
		const path = join(directory, "sessions.sqlite");
		copyFileSync(built, path);
		const files = () => readdirSync(directory).sort();
		const listed = files();
		assert.deepEqual(listed, ["sessions.sqlite"]);
		const before = { size: statSync(path).size, mtime: statSync(path).mtimeMs };
		const planned = await cleanup(path, "--dry-run", "--json");
		assert.equal(planned.code, 0, planned.err);
		const report = JSON.parse(planned.out) as Record<string, unknown>;
		assert.equal(report.kind, "planned", JSON.stringify(report.refusals));
		assert.deepEqual(report.refusals, []);
		assert.equal(report.method, "rewrite");
		assert.equal(report.dryRun, true);
		assert.ok(Number(report.wouldFreeBytes) >= 19 * MEBIBYTE, String(report.wouldFreeBytes));
		assert.deepEqual(report.shortfall, []);
		assert.deepEqual({ size: statSync(path).size, mtime: statSync(path).mtimeMs }, before);
		assert.deepEqual(files(), listed, "no -wal, -shm or lock file appears");
		assert.equal(autoVacuum(path), 0);
	});

	test("stops, says how much is left, and exits 1 when another writer keeps the store busy", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		assert.equal((await cleanup(path)).code, 0);
		const open = await openNodeSqliteDatabase(path);
		try {
			await leaveFreeSpace(open, 4);
		} finally {
			await open.close();
		}
		const reader = new DatabaseSync(path, { readOnly: true });
		const free = Number(reader.prepare("PRAGMA freelist_count").get()?.freelist_count);
		reader.close();
		assert.ok(free > 900, String(free));
		const writer = new DatabaseSync(path);
		try {
			writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
			const result = await cleanup(path, "--json");
			assert.equal(result.code, 1);
			assert.match(
				result.err,
				/Other sessions kept .*sessions\.sqlite busy, so the cleanup stopped .* 4 MB of free space is still inside it/,
			);
			const report = JSON.parse(result.out) as Record<string, unknown>;
			assert.deepEqual(
				{
					kind: report.kind,
					stopped: report.stopped,
					remainingBytes: report.remainingBytes,
					exitCode: report.exitCode,
				},
				{ kind: "cleaned", stopped: "busy", remainingBytes: free * 4096, exitCode: 1 },
			);
		} finally {
			writer.exec("ROLLBACK");
			writer.close();
		}
	}, 30_000);

	test("runs the removal steps before returning space, and only plans them in a dry run", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const calls: string[] = [];
		const step: StorageCleanupStep = {
			label: "filler rows",
			async plan({ database }) {
				calls.push("plan");
				return { count: Number((await database.get<{ n: number }>("SELECT count(*) AS n FROM filler"))?.n) };
			},
			async run() {
				calls.push("run");
				return { count: 0 };
			},
		};
		const planned = await cleanUpSqliteStore(path, { dryRun: true, steps: [step] });
		assert.deepEqual(planned.steps, [{ label: "filler rows", count: 0 }]);
		assert.deepEqual(calls, ["plan"]);
		const cleaned = await cleanUpSqliteStore(path, { steps: [step] });
		assert.equal(cleaned.kind, "cleaned");
		assert.deepEqual(calls, ["plan", "run"]);
	});

	test("a dry run through a link reads the log beside the file the link leads to", async () => {
		const path = join(root, "sessions.sqlite");
		const created = await openNodeSqliteDatabase(path);
		await (await SqlSessionStore.open(created)).close();
		await created.close();
		// A writer whose deleted rows are still only in the write-ahead log beside the file.
		const writer = new DatabaseSync(path);
		writer.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE filler (data BLOB NOT NULL)");
		for (let row = 0; row < 2; row += 1)
			writer.prepare("INSERT INTO filler VALUES (?)").run(new Uint8Array(MEBIBYTE / 2));
		writer.exec("DELETE FROM filler");
		const link = join(root, "linked.sqlite");
		symlinkSync(path, link);
		try {
			const plan = async (target: string) => {
				const result = await cleanup(target, "--dry-run", "--json");
				assert.equal(result.code, 0, result.err);
				const { method, wouldFreeBytes } = JSON.parse(result.out) as { method: string; wouldFreeBytes: number };
				return { method, wouldFreeBytes };
			};
			const direct = await plan(path);
			assert.equal(direct.method, "online");
			assert.ok(direct.wouldFreeBytes >= MEBIBYTE, String(direct.wouldFreeBytes));
			assert.deepEqual(await plan(link), direct);
		} finally {
			writer.close();
		}
	});

	test("a dry run reads the store again when a writer changes it during the read", async () => {
		const built = join(root, "built.sqlite");
		await storeWithFreeSpace(built);
		const directory = join(root, "store");
		mkdirSync(directory, { mode: 0o700 });
		const path = join(directory, "sessions.sqlite");
		copyFileSync(built, path);
		let writer: DatabaseSync | undefined;
		// A step whose planning lets another process write: the store's file alone in its folder gains a log.
		const step: StorageCleanupStep = {
			label: "nothing",
			async plan() {
				if (writer === undefined) {
					writer = new DatabaseSync(path);
					writer.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE more (data BLOB NOT NULL)");
					// New rows take free pages: the free space the plan reports shrinks.
					writer.prepare("INSERT INTO more VALUES (?)").run(new Uint8Array(4 * MEBIBYTE));
				}
				return { count: 0 };
			},
			async run() {
				return { count: 0 };
			},
		};
		try {
			const planned = await cleanUpSqliteStore(path, { dryRun: true, steps: [step] });
			assert.equal(planned.kind, "planned");
			const reader = new DatabaseSync(path, { readOnly: true });
			const free = Number(reader.prepare("PRAGMA freelist_count").get()?.freelist_count);
			reader.close();
			assert.ok(free * 4096 < 17 * MEBIBYTE, String(free));
			assert.equal(planned.kind === "planned" ? planned.freeBytes : -1, free * 4096);
		} finally {
			writer?.close();
		}
	});

	test("a link pointed elsewhere after the plan still rewrites the file the plan checked", async () => {
		const planned = join(root, "planned.sqlite");
		const other = join(root, "other.sqlite");
		await storeWithFreeSpace(planned);
		await storeWithFreeSpace(other);
		const otherBytes = readFileSync(other);
		const link = join(root, "linked.sqlite");
		symlinkSync(planned, link);
		const retarget: StorageCleanupStep = {
			label: "nothing",
			async plan() {
				return { count: 0 };
			},
			async run() {
				unlinkSync(link);
				symlinkSync(other, link);
				return { count: 0 };
			},
		};
		const result = await cleanUpSqliteStore(link, { steps: [retarget] });
		assert.equal(result.kind, "cleaned");
		assert.ok(statSync(planned).size < 2 * MEBIBYTE, `still ${statSync(planned).size} bytes`);
		assert.deepEqual(readFileSync(other), otherBytes, "the file the link leads to now is as it was");
	});

	// Windows refuses to rename a file a connection has open.
	test.skipIf(process.platform === "win32")(
		"a rewrite is refused, changing nothing, when another file took the planned file's place",
		async () => {
			const path = join(root, "sessions.sqlite");
			const replacement = join(root, "replacement.sqlite");
			await storeWithFreeSpace(path);
			await storeWithFreeSpace(replacement);
			const bytes = readFileSync(replacement);
			const replace: StorageCleanupStep = {
				label: "nothing",
				async plan() {
					return { count: 0 };
				},
				async run() {
					renameSync(path, join(root, "moved.sqlite"));
					renameSync(replacement, path);
					return { count: 0 };
				},
			};
			const result = await cleanUpSqliteStore(path, { steps: [replace] });
			assert.equal(result.kind, "changed");
			assert.deepEqual(readFileSync(path), bytes);
		},
	);

	test("a writable open bound to the planned file changes nothing in a file put at its path", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const planned = { target: realpathSync(path), file: fileIdentity(path) };
		const other = join(root, "other.sqlite");
		const raw = new DatabaseSync(other);
		raw.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t (x); INSERT INTO t VALUES (1)");
		raw.close();
		const bytes = readFileSync(other);
		renameSync(path, join(root, "moved.sqlite"));
		renameSync(other, path);
		await assert.rejects(
			openNodeSqliteDatabase(path, { expectedFile: planned }),
			/no longer the file this open expects/,
		);
		assert.deepEqual(
			readFileSync(path),
			bytes,
			"the other file's bytes, its journal mode included, are as they were",
		);
		const opened = await openNodeSqliteDatabase(join(root, "moved.sqlite"), {
			expectedFile: { target: realpathSync(join(root, "moved.sqlite")), file: planned.file },
		});
		await opened.close();
	});

	test("isn't refused while other code in the process opens files at the same moment", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const unrelated = join(root, "unrelated.txt");
		writeFileSync(unrelated, "x");
		const opened: number[] = [];
		const opener = setInterval(() => {
			if (opened.length < 400) opened.push(openSync(unrelated, "r"));
		}, 1);
		let result: Awaited<ReturnType<typeof cleanUpSqliteStore>>;
		try {
			result = await cleanUpSqliteStore(path);
		} finally {
			clearInterval(opener);
			for (const descriptor of opened) closeSync(descriptor);
		}
		assert.equal(result.kind, "cleaned", JSON.stringify(result));
		assert.ok(opened.length > 0);
		assert.ok(statSync(path).size < 2 * MEBIBYTE);
	});

	test("a bound open of a file removed since the plan creates nothing", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const planned = { target: realpathSync(path), file: fileIdentity(path) };
		for (const name of readdirSync(root))
			if (name.startsWith("sessions.sqlite")) rmSync(join(root, name), { recursive: true });
		await assert.rejects(openNodeSqliteDatabase(`${pathToFileURL(path).href}?mode=rw`, { expectedFile: planned }));
		assert.deepEqual(
			readdirSync(root).filter((name) => name.startsWith("sessions.sqlite") && name !== "sessions.sqlite-holders"),
			[],
		);
	});

	test("an open under the lock changes nothing in a file put at the locked path", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const lock = await takeExclusiveSqliteOpenLock(path);
		assert.ok(lock);
		const other = join(root, "other.sqlite");
		const raw = new DatabaseSync(other);
		raw.exec("PRAGMA journal_mode=DELETE; CREATE TABLE t (x); INSERT INTO t VALUES (1)");
		raw.close();
		const bytes = readFileSync(other);
		renameSync(path, join(root, "moved.sqlite"));
		renameSync(other, path);
		try {
			await assert.rejects(
				openNodeSqliteDatabase(path, { openLockHeld: lock }),
				/no longer the file whose open lock is held/,
			);
		} finally {
			await lock.release();
		}
		assert.deepEqual(
			readFileSync(path),
			bytes,
			"the other file's bytes, its journal mode included, are as they were",
		);
	});

	test("cleans up the file a link leads to, and an open under the lock must reach the file the lock is for", async () => {
		const path = join(root, "sessions.sqlite");
		const other = join(root, "other.sqlite");
		await storeWithFreeSpace(path);
		await storeWithFreeSpace(other);
		const link = join(root, "linked.sqlite");
		symlinkSync(path, link);
		const result = await cleanup(link);
		assert.equal(result.code, 0, result.err);
		assert.ok(statSync(path).size < 2 * MEBIBYTE);

		const lock = await takeExclusiveSqliteOpenLock(path);
		assert.ok(lock);
		try {
			await assert.rejects(
				openNodeSqliteDatabase(other, { openLockHeld: lock }),
				/no longer the file whose open lock is held/,
			);
			await assert.rejects(openNodeSqliteDatabase(path, { busyTimeoutMs: 200 }), /locked/);
		} finally {
			await lock.release();
		}
	});

	test("says so, and exits 1, when a reader outside Atomic keeps the old pages in the log", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const reader = new DatabaseSync(path);
		try {
			reader.exec("BEGIN");
			reader.prepare("SELECT count(*) AS n FROM sqlite_schema").get();
			const held = await cleanup(path);
			assert.equal(held.code, 1);
			assert.match(held.err, /Another process is still reading .*sessions\.sqlite, so its write-ahead log .* keeps/);
			reader.exec("COMMIT");
		} finally {
			reader.close();
		}
		const done = await cleanup(path);
		assert.equal(done.code, 0, done.err);
		assert.ok(statSync(path).size < 2 * MEBIBYTE);
		assert.equal(existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0, 0);
	});

	test("keeps row orders, forks, entry links and history search as they were", async () => {
		const path = join(root, "sessions.sqlite");
		const message = (id: string, text: string, parentId: string | null): SessionEntry =>
			({
				type: "message",
				id,
				parentId,
				timestamp: at,
				message: { role: "user", content: text, timestamp: 1 },
			}) as SessionEntry;
		const chain = (prefix: string, count: number, first: string | null) =>
			Array.from({ length: count }, (_, index) =>
				message(`${prefix}${index}`, `${prefix} needle ${index}`, index === 0 ? first : `${prefix}${index - 1}`),
			);
		const raw = new DatabaseSync(path);
		raw.exec("PRAGMA journal_mode=WAL");
		raw.close();
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		await store.create({ id: "parent", version: 4, createdAt: at, cwd: "/repo" }, chain("p", 20, null));
		await store.create({ id: "gone", version: 4, createdAt: at, cwd: "/repo" }, chain("g", 30, null));
		const head = await store.readEntrySizes("parent", 1, 0);
		await store.createFork(
			{ id: "forked", version: 4, createdAt: at, cwd: "/repo" },
			completeSessionForkStream("parent", head.epoch, 10),
			{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
		);
		await store.append("forked", chain("f", 5, "p9"), { expectSeq: 10 });
		await store.delete("gone");
		const read = async (db: SqliteDatabase, opened: SqlSessionStore) => ({
			parent: (await opened.load("parent")).entries.map((entry) => entry.id),
			forked: (await opened.load("forked")).entries.map((entry) => entry.id),
			rows: await db.all("SELECT rowid, session_id, seq FROM session_entries ORDER BY rowid"),
			sources: await db.all("SELECT * FROM snapshot_index_sources ORDER BY source"),
			links: await db.all("SELECT * FROM snapshot_session_links ORDER BY session_id, seq"),
		});
		const before = await read(database, store);
		await store.close();
		await database.close();
		const search = async () => {
			const readOnly = (await openNodeSqliteDatabase(path, { readOnly: true })) as SqliteDatabase & {
				readonly readOnly: true;
			};
			try {
				const transcripts = await SqlSessionStore.openTranscriptReader(readOnly);
				const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => transcripts });
				return await history.search?.("history://sessions/forked", {
					pattern: "needle",
					ignoreCase: false,
					literal: false,
					contextBefore: 0,
					contextAfter: 0,
				});
			} finally {
				await readOnly.close();
			}
		};
		const searchedBefore = await search();
		assert.match(searchedBefore ?? "", /^history:\/\/sessions\/forked:15: f needle 4$/m);

		const result = await cleanup(path);
		assert.equal(result.code, 0, result.err);
		assert.match(result.out, /^Rewrote /);
		assert.doesNotMatch(result.out, /renumbered/);

		assert.equal(await search(), searchedBefore);
		const reopened = await openNodeSqliteDatabase(path);
		const reopenedStore = await SqlSessionStore.open(reopened);
		try {
			const after = await read(reopened, reopenedStore);
			assert.deepEqual(after, before);
			assert.equal(after.forked.length, 15);
		} finally {
			await reopenedStore.close();
			await reopened.close();
		}
	});

	test("has nothing to do for a store that does not exist yet or keeps nothing", async () => {
		const missing = await cleanup(join(root, "none.sqlite"));
		assert.equal(missing.code, 0);
		assert.match(missing.out, /no session store at .* yet/);
		assert.equal(existsSync(join(root, "none.sqlite")), false);
		const memory = await cleanup(":memory:");
		assert.equal(memory.code, 0);
		assert.match(memory.out, /nothing to clean up/);
	});

	test("says its usage for a stray argument, and takes --dry-run for cleanup only", async () => {
		const stray = await storage(["cleanup", "extra"]);
		assert.equal(stray.code, 2);
		assert.match(stray.err, /^Usage: atomic storage cleanup \[/m);
		for (const command of ["status", "index"]) {
			const result = await storage([command, "--dry-run"]);
			assert.notEqual(result.code, 0, command);
			assert.match(result.err, new RegExp(`Unknown option --dry-run for "storage ${command}"`), command);
		}
	});

	test("exits 2 on invalid arguments", async () => {
		assert.equal((await storage(["cleanup", "extra"])).code, 2);
		assert.equal((await storage(["cleanup", "--force"])).code, 2);
		assert.equal((await storage(["cleanup", "--storage"])).code, 2);
		assert.equal((await storage(["cleanup", "-x"])).code, 2);
	});

	test("takes -n as the short form of --dry-run, as brew cleanup does, and its help names both", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const before = readFileSync(path);
		const short = await cleanup(path, "-n", "--json");
		const long = await cleanup(path, "--dry-run", "--json");
		assert.equal(short.code, 0, short.err);
		assert.equal((JSON.parse(short.out) as { dryRun: boolean }).dryRun, true);
		assert.deepEqual(JSON.parse(short.out), JSON.parse(long.out));
		assert.deepEqual(readFileSync(path), before);
		const help = await storage(["cleanup", "--help"]);
		assert.match(help.out, /storage cleanup \[-n \| --dry-run\] \[--trim-tool-output <days> \[--yes\]\] \[--json\]/);
		assert.match(help.out, /^ {2}-n, --dry-run +cleanup: say what it would do/m);
	});
});

describe("which store atomic storage cleanup cleans up", () => {
	test("the default store when nothing selects another, and nothing is created", async () => {
		const result = await storage(["cleanup", "--dry-run"]);
		assert.equal(result.code, 0, result.err);
		assert.equal(
			result.out,
			`There is no session store at ${join(agentDir, "workflows", "journal.sqlite")} yet; there is nothing to clean up.`,
		);
		assert.equal(existsSync(join(agentDir, "workflows")), false);
	});

	test("the store the environment selects", async () => {
		const path = join(root, "selected.sqlite");
		await storeWithFreeSpace(path);
		vi.stubEnv("ATOMIC_SESSIONS_STORAGE", JSON.stringify({ path }));
		const result = await storage(["cleanup", "--dry-run", "--json"]);
		assert.equal(result.code, 0, result.err);
		const report = JSON.parse(result.out) as Record<string, unknown>;
		assert.deepEqual(
			{ location: report.location, kind: report.kind, method: report.method },
			{ location: path, kind: "planned", method: "rewrite" },
		);
	});

	test("the store --storage-file names, over the one the environment selects", async () => {
		const selected = join(root, "selected.sqlite");
		const named = join(root, "named.sqlite");
		await storeWithFreeSpace(named);
		vi.stubEnv("ATOMIC_SESSIONS_STORAGE", JSON.stringify({ path: selected }));
		const file = join(root, "storage.json");
		writeFileSync(file, JSON.stringify({ path: named }));
		const result = await storage(["cleanup", "--dry-run", "--json", "--storage-file", file]);
		assert.equal(result.code, 0, result.err);
		assert.equal((JSON.parse(result.out) as Record<string, unknown>).location, named);
		assert.equal(existsSync(selected), false);
	});

	test("nothing in a JSONL directory or in memory", async () => {
		const directory = join(root, "jsonl");
		vi.stubEnv("ATOMIC_SESSIONS_STORAGE", JSON.stringify({ dir: directory }));
		const jsonl = await storage(["cleanup"]);
		assert.deepEqual(jsonl, {
			code: 0,
			out: `Sessions here use JSONL directory ${directory}, which keeps no free space to return; there is nothing to clean up.`,
			err: "",
		});
		const json = await storage(["cleanup", "--json"]);
		assert.deepEqual(JSON.parse(json.out), {
			storage: `JSONL directory ${directory}`,
			kind: "nothing",
			dryRun: false,
			exitCode: 0,
		});
	});

	test("removal steps get the store's table prefix, and none when it has none", async () => {
		const path = join(root, "sessions.sqlite");
		await storeWithFreeSpace(path);
		const prefixes: string[] = [];
		const step: StorageCleanupStep = {
			label: "rows",
			async plan({ prefix }) {
				prefixes.push(prefix);
				return { count: 0 };
			},
			async run() {
				return { count: 0 };
			},
		};
		await cleanUpSqliteStore(path, { dryRun: true, steps: [step] });
		await cleanUpSqliteStore(path, { dryRun: true, steps: [step], prefix: "team_" });
		assert.deepEqual(prefixes, ["", "team_"]);
	});
});

describe("SQLite stores and incremental auto-vacuum", () => {
	test("a new store is created in incremental mode; an existing one keeps its mode when opened", async () => {
		const created = join(root, "new.sqlite");
		const database = await openNodeSqliteDatabase(created);
		await (await SqlSessionStore.open(database)).close();
		await database.close();
		assert.equal(autoVacuum(created), 2);

		const existing = join(root, "existing.sqlite");
		await storeWithFreeSpace(existing);
		const reopened = await openNodeSqliteDatabase(existing);
		await reopened.close();
		assert.equal(autoVacuum(existing), 0);
	});

	test("online steps return at most the pages asked for, and nothing in the default mode", async () => {
		const path = join(root, "new.sqlite");
		const database = await openNodeSqliteDatabase(path);
		try {
			await leaveFreeSpace(database, 4);
			const free = Number(
				(await database.get<{ n: number }>("SELECT freelist_count AS n FROM pragma_freelist_count"))?.n,
			);
			assert.ok(free > 1000, String(free));
			const progress: number[] = [];
			const some = await reclaimFreePagesIncrementally(database, {
				maxPages: 300,
				stepPages: 100,
				onProgress: ({ freedPages }) => progress.push(freedPages),
			});
			assert.equal(some.freedPages, 300);
			assert.equal(progress.at(-1), 300);
			for (const [index, freed] of progress.entries()) {
				const step = freed - (index === 0 ? 0 : progress[index - 1]!);
				assert.ok(step > 0 && step <= 100, `step ${index} returned ${step} pages`);
			}
			const rest = await reclaimFreePagesIncrementally(database);
			assert.equal(rest.freedPages, free - 300);
			assert.deepEqual(await database.get("SELECT freelist_count AS n FROM pragma_freelist_count"), { n: 0 });
		} finally {
			await database.close();
		}
		const old = join(root, "old.sqlite");
		await storeWithFreeSpace(old);
		const opened = await openNodeSqliteDatabase(old);
		try {
			assert.deepEqual(await reclaimFreePagesIncrementally(opened), { freedPages: 0, pageSize: 4096 });
		} finally {
			await opened.close();
		}
	});

	test("a rewrite asks for room for two copies of the data and a margin, on one file system or split over two", () => {
		const gib = 1024 ** 3;
		const store = { directory: "/store", device: 1, freeBytes: 10 * gib };
		assert.deepEqual(rewriteDiskNeeds(gib, store, { directory: "/tmp", device: 1, freeBytes: 10 * gib }), [
			{ role: "both", directory: "/store", needBytes: 2 * 1248224871, freeBytes: 10 * gib },
		]);
		assert.deepEqual(rewriteDiskNeeds(gib, store, { directory: "/tmp", device: 2, freeBytes: gib }), [
			{ role: "store", directory: "/store", needBytes: 1248224871, freeBytes: 10 * gib },
			{ role: "temporary", directory: "/tmp", needBytes: 1248224871, freeBytes: gib },
		]);
		// Whatever the sizes, each place is asked for at least the data it receives: the copy SQLite builds in the
		// temporary directory, and the same amount in the write-ahead log beside the store.
		for (const live of [0, 1, 4095, 4096, MEBIBYTE, 3 * gib, 90 * gib])
			for (const sameDevice of [true, false]) {
				const needs = rewriteDiskNeeds(live, store, {
					directory: "/tmp",
					device: sameDevice ? 1 : 2,
					freeBytes: 0,
				});
				const total = needs.reduce((sum, need) => sum + need.needBytes, 0);
				assert.ok(total >= 2 * live + 2 * 64 * MEBIBYTE);
				for (const need of needs) assert.ok(need.needBytes >= (sameDevice ? 2 : 1) * live);
			}
	});

	test("sizes read as Homebrew's cleanup prints them", () => {
		assert.deepEqual([0, 1023, 1024, 1536, 20 * MEBIBYTE, 1.5 * 1024 ** 3, 90 * 1024 ** 3].map(readableBytes), [
			"0 B",
			"1023 B",
			"1 KB",
			"1.5 KB",
			"20 MB",
			"1.5 GB",
			"90 GB",
		]);
	});
});

describe("the notice about space the cleanup of old snapshot data freed", () => {
	test("is shown once per store, only for a sizeable amount, and names the dry run for that store", async () => {
		const location = join(root, "sessions.sqlite");
		assert.equal(await recordStorageCleanupNotice(agentDir, location, MEBIBYTE), false);
		assert.deepEqual(takeStorageCleanupNotices(agentDir), []);

		assert.equal(await recordStorageCleanupNotice(agentDir, location, 470 * MEBIBYTE), true);
		// The command form a POSIX shell takes; on Windows the notice names no command with the path in it.
		const shown = takeStorageCleanupNotices(agentDir, "linux");
		assert.equal(shown.length, 1);
		assert.match(shown[0]!, /about 470 MB of free space inside .*sessions\.sqlite/);
		assert.ok(
			shown[0]!.includes(`storage cleanup --dry-run --storage '${JSON.stringify({ path: location })}'`),
			`the notice names the exact command for that store: ${shown[0]}`,
		);
		assert.deepEqual(takeStorageCleanupNotices(agentDir), [], "a second start shows nothing");

		assert.equal(await recordStorageCleanupNotice(agentDir, location, 600 * MEBIBYTE), false, "never again");
		assert.deepEqual(takeStorageCleanupNotices(agentDir), []);
		assert.ok(CLEANUP_NOTICE_MIN_BYTES > MEBIBYTE);
	});

	// The command is checked with a POSIX shell, which Windows doesn't have.
	test.skipIf(process.platform === "win32")(
		"names the store's path literally in the command, whatever characters the path has",
		async () => {
			const location = join(root, `it's $(touch pwned) & \`id\`; "q" | x \\ !`, "sessions.sqlite");
			assert.equal(await recordStorageCleanupNotice(agentDir, location, 100 * MEBIBYTE), true);
			const [notice] = takeStorageCleanupNotices(agentDir, "linux");
			const word = /--storage (.*)\. Then run the same command without --dry-run\.$/s.exec(notice!)?.[1];
			assert.ok(word !== undefined, notice);
			const parsed = execFileSync("sh", ["-c", `printf '%s' ${word}`], { cwd: root, encoding: "utf8" });
			assert.equal(parsed, JSON.stringify({ path: location }));
			assert.equal(existsSync(join(root, "pwned")), false);
		},
	);

	test("on Windows names the store and the command without putting the path in the command", async () => {
		const location = "C:\\Users\\o'brien\\$work & co\\workflows\\journal.sqlite";
		assert.equal(await recordStorageCleanupNotice(agentDir, location, 100 * MEBIBYTE), true);
		assert.deepEqual(takeStorageCleanupNotices(agentDir, "win32"), [
			"atomic removed snapshot data written by older versions, which left about 100 MB of free space inside C:\\Users\\o'brien\\$work & co\\workflows\\journal.sqlite. To see what returning it to the disk takes, run atomic storage cleanup --dry-run with that store selected, or name it with --storage-file. Then run the same command without --dry-run.",
		]);
	});

	// Windows ignores these file modes: a read-only folder still takes new files there.
	test.skipIf(process.platform === "win32")("a notice whose claim fails stays for a later start", async () => {
		const location = join(root, "sessions.sqlite");
		assert.equal(await recordStorageCleanupNotice(agentDir, location, 100 * MEBIBYTE), true);
		const directory = join(agentDir, "storage-notices");
		chmodSync(directory, 0o500);
		try {
			assert.deepEqual(takeStorageCleanupNotices(agentDir), []);
		} finally {
			chmodSync(directory, 0o700);
		}
		assert.ok(readdirSync(directory).some((name) => name.endsWith(".cleanup.json")));
		assert.equal(takeStorageCleanupNotices(agentDir).length, 1);
	});

	test("never keeps Atomic from starting, whatever the notices directory holds", () => {
		const directory = join(agentDir, "storage-notices");
		mkdirSync(join(directory, "a-directory.cleanup.json"), { recursive: true });
		writeFileSync(join(directory, "malformed.cleanup.json"), "{not json");
		// A file this process can't read. Windows ignores the mode: there the first start shows it, and the next finds none.
		const unreadable = join(directory, "unreadable.cleanup.json");
		writeFileSync(unreadable, JSON.stringify({ location: "/x", bytes: 1 }));
		if (process.platform !== "win32") chmodSync(unreadable, 0o000);
		try {
			assert.doesNotThrow(() => takeStorageCleanupNotices(agentDir));
			assert.deepEqual(takeStorageCleanupNotices(agentDir), []);
		} finally {
			if (existsSync(unreadable)) chmodSync(unreadable, 0o600);
		}
	});

	test("the cleanup of a SQLite store reports the space it left free, and where", async () => {
		const path = join(root, "sessions.sqlite");
		const database = await openNodeSqliteDatabase(path);
		try {
			const store = await SqlSessionStore.open(database);
			await database.exec(
				"CREATE TABLE snapshot_blobs (hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL) STRICT",
			);
			const old = Math.floor(Date.now() / 1000) - 7200;
			for (let blob = 0; blob < 8; blob += 1)
				await database.run(
					"INSERT INTO snapshot_blobs VALUES (?, ?, ?, ?)",
					blob.toString(16).padStart(64, "0"),
					MEBIBYTE,
					new Uint8Array(MEBIBYTE),
					old,
				);
			const result = await store.sweepLegacyBackground!({});
			assert.equal(result.deletedBlobs, 8);
			assert.equal(result.done, true);
			assert.equal(result.storeLocation, path);
			assert.ok((result.reclaimableBytes ?? 0) >= 8 * MEBIBYTE, String(result.reclaimableBytes));
			await store.close();
		} finally {
			await database.close();
		}
	});
});
