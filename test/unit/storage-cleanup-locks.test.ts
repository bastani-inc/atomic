import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test } from "vitest";
import { fileIdentity } from "../../packages/coding-agent/src/core/storage/file-identity.js";
import {
	openNodeSqliteDatabase,
	sqliteOpenLockPath,
	sqliteWriterProcesses,
	takeExclusiveSqliteOpenLock,
} from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

let root: string;
const children: ChildProcess[] = [];

beforeEach(() => {
	root = realpathSync(makeTempDirectory("storage-cleanup-locks-"));
});

afterEach(() => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	removeTempDirectory(root);
});

function store(name = "store.sqlite"): string {
	const path = join(root, name);
	const database = new DatabaseSync(path);
	database.exec("PRAGMA journal_mode=WAL; CREATE TABLE t (x)");
	database.close();
	return path;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** A process that keeps running until the test ends, for a pid that is alive. */
function liveProcess(): number {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
	children.push(child);
	assert.ok(child.pid !== undefined);
	return child.pid;
}

describe("the exclusive open lock a rewrite takes", () => {
	test("tells nothing about a file that isn't there, or an in-memory store", async () => {
		assert.equal(await takeExclusiveSqliteOpenLock(join(root, "missing.sqlite")), undefined);
		assert.equal(await takeExclusiveSqliteOpenLock(":memory:"), undefined);
	});

	test("once released, removes its lock file and lets Atomic open the store again; releasing twice is harmless", async () => {
		const path = store();
		const lock = await takeExclusiveSqliteOpenLock(path);
		assert.ok(lock);
		assert.equal(lock.target, path);
		assert.equal(lock.file, fileIdentity(path));
		assert.equal(existsSync(sqliteOpenLockPath(path)), true);
		await assert.rejects(openNodeSqliteDatabase(path, { busyTimeoutMs: 200 }), /locked/);
		await lock.release();
		await lock.release();
		assert.equal(existsSync(sqliteOpenLockPath(path)), false);
		const database = await openNodeSqliteDatabase(path, { busyTimeoutMs: 200 });
		await database.close();
		const again = await takeExclusiveSqliteOpenLock(path);
		assert.ok(again, "nothing holds it any more");
		await again.release();
	});
});

describe("the other processes a cleanup names as writing to the store", () => {
	test("are the live processes with a writer's record beside it, sorted, never this process or an exited one", async () => {
		const path = store();
		const holders = `${path}-holders`;
		mkdirSync(holders, { recursive: true });
		const live = [liveProcess(), liveProcess(), liveProcess(), liveProcess(), liveProcess()];
		// A live pid with fewer digits whose record sorts after the others as text, though first as a number, so that only
		// a numeric sort puts it first; Linux's kernel threads have such pids.
		const smallest = Math.min(...live);
		for (let pid = 2; pid < smallest; pid += 1) {
			const distinct = pid !== process.pid && !live.includes(pid);
			if (distinct && `${pid}-1` > `${smallest}-1` && isAlive(pid)) {
				live.push(pid);
				break;
			}
		}
		const sorted = [...live].sort((left, right) => left - right);
		const asText = [...live].sort((left, right) => (`${left}-1` < `${right}-1` ? -1 : 1));
		if (live.length === 6)
			assert.notDeepEqual(asText, sorted, "the records list in an order only a numeric sort fixes");
		// Written largest first, so a folder that lists entries in the order they were made lists them unsorted.
		for (const pid of [...live].sort((left, right) => right - left)) writeFileSync(join(holders, `${pid}-1`), "");
		writeFileSync(join(holders, `${process.pid}-1`), "");
		writeFileSync(join(holders, "999999999-1"), "");
		writeFileSync(join(holders, "not-a-record"), "");
		assert.deepEqual(await sqliteWriterProcesses(path), sorted);
	});

	test("are none for an in-memory store or a file that isn't there", async () => {
		assert.deepEqual(await sqliteWriterProcesses(":memory:"), []);
		assert.deepEqual(await sqliteWriterProcesses(join(root, "missing.sqlite")), []);
	});

	test("leave out this process's own writer", async () => {
		const path = store();
		const database = await openNodeSqliteDatabase(path);
		try {
			await database.exec("INSERT INTO t VALUES (1)");
			assert.deepEqual(await sqliteWriterProcesses(path), []);
		} finally {
			await database.close();
		}
	});
});

describe("opening a store bound to the file a cleanup planned for", () => {
	test("is refused through another hard link of that file, though it is the same file", async () => {
		const path = store();
		const other = join(root, "other-name.sqlite");
		linkSync(path, other);
		await assert.rejects(
			openNodeSqliteDatabase(other, { expectedFile: { target: path, file: fileIdentity(path) } }),
			/no longer the file this open expects/,
		);
	});
});

describe("a store file that is there but empty", () => {
	test("is created in incremental auto-vacuum mode, as a new store is", async () => {
		const path = join(root, "empty.sqlite");
		writeFileSync(path, "");
		const database = await openNodeSqliteDatabase(path);
		try {
			await database.exec("CREATE TABLE t (x)");
			const row = await database.get<{ auto_vacuum: number }>("PRAGMA auto_vacuum");
			assert.equal(Number(row?.auto_vacuum), 2);
		} finally {
			await database.close();
		}
	});
});
