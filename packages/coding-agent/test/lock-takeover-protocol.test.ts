import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { exitedProcess } from "../../../test/helpers/exited-process.js";
import {
	guardLockRemoval,
	guardLockRemovalSync,
	putBack,
	removeStaleLock,
	setNativeLocksForTesting,
	TAKEOVER_MUTEX_STALE_MS,
	takeoverLockPath,
	takeoverMutexPath,
	takeTakeoverMutex,
} from "../src/core/lock-takeover.js";
import { lockHolder } from "../src/core/lock-wait.ts";
import { processStartToken } from "../src/core/process-start-token.js";
import { exitedPid, STALE_MS, staleLock } from "./lock-takeover-fixtures.js";

let directory: string;

let lockPath: string;

/** Another process removed the stale lock and took a new one; made beside the old one so it never reuses its inode. */
function anotherProcessTakesTheLock(): string | undefined {
	mkdirSync(`${lockPath}.fresh`);
	rmSync(lockPath, { recursive: true, force: true });
	const fresh = `${lockPath}.fresh`;
	mkdirSync(lockPath);
	rmSync(fresh, { recursive: true });
	return lockHolder(lockPath);
}

/** A takeover mutex another process took and named itself the owner of, `ageMs` ago. */
function mutexOf(owner: Record<string, unknown> | undefined, ageMs = 0): void {
	const mutex = takeoverMutexPath(lockPath);
	mkdirSync(mutex);
	if (owner !== undefined) writeFileSync(join(mutex, "owner"), JSON.stringify(owner));
	const at = new Date(Date.now() - ageMs);
	utimesSync(mutex, at, at);
}

beforeEach(() => {
	directory = realpathSync(mkdtempSync(join(tmpdir(), "atomic-lock-takeover-")));
	lockPath = join(directory, "settings.json.lock");
});

afterEach(() => {
	setNativeLocksForTesting(undefined);
	rmSync(directory, { recursive: true, force: true });
});

describe("removing a stale lock (#5161)", () => {
	it("removes a lock that is still stale, and releases the takeover mutex (#5161)", () => {
		staleLock(lockPath);
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), false);
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
	});

	it("keeps a lock taken since it was judged stale (#5161)", () => {
		mkdirSync(lockPath);
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), true, "a fresh lock is never removed");
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
	});

	it("keeps a stale lock while another takeover holds the advisory mutex (#5193)", () => {
		staleLock(lockPath);
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		try {
			removeStaleLock(lockPath, STALE_MS);
			assert.equal(existsSync(lockPath), true);
		} finally {
			mutex.release();
		}
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), false, "once the mutex is released, the stale lock is removed");
	});

	it("without the native lock, keeps a stale lock while another process holds the takeover mutex (#5161)", () => {
		setNativeLocksForTesting(null);
		staleLock(lockPath);
		mkdirSync(takeoverMutexPath(lockPath));
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), true);
		assert.equal(existsSync(takeoverMutexPath(lockPath)), true, "another process's mutex is left alone");
	});

	it("does nothing for a lock that is already gone (#5161)", () => {
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), false);
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
	});
});

describe("proper-lockfile's removal of a stale lock (#5161)", () => {
	it("never removes the lock another process took after both judged the old one stale (#5161)", () => {
		staleLock(lockPath);
		const first = guardLockRemovalSync(lockPath, STALE_MS);
		const second = guardLockRemovalSync(lockPath, STALE_MS);
		// Both judged the lock stale; the first removes it and another process takes the lock.
		first.fs.rmdirSync(lockPath);
		assert.equal(existsSync(lockPath), false);
		const taken = anotherProcessTakesTheLock();
		second.fs.rmdirSync(lockPath);
		assert.equal(lockHolder(lockPath), taken, "the second removal leaves the live lock");
		const third = guardLockRemoval(lockPath, STALE_MS);
		const done = new Promise<NodeJS.ErrnoException | null>((settle) => third.fs.rmdir(lockPath, settle));
		return done.then((error) => {
			assert.equal(error, null);
			assert.equal(lockHolder(lockPath), taken, "so does an asynchronous removal");
		});
	});

	it("removes a stale lock through the asynchronous removal too (#5161)", async () => {
		staleLock(lockPath);
		const guard = guardLockRemoval(lockPath, STALE_MS);
		const error = await new Promise<NodeJS.ErrnoException | null>((settle) => guard.fs.rmdir(lockPath, settle));
		assert.equal(error, null);
		assert.equal(existsSync(lockPath), false);
	});

	it("lets the holder release its own fresh lock once it is taken (#5161)", async () => {
		const syncGuard = guardLockRemovalSync(lockPath, STALE_MS);
		mkdirSync(lockPath);
		syncGuard.done();
		syncGuard.fs.rmdirSync(lockPath);
		assert.equal(existsSync(lockPath), false);
		const guard = guardLockRemoval(lockPath, STALE_MS);
		mkdirSync(lockPath);
		guard.done();
		const error = await new Promise<NodeJS.ErrnoException | null>((settle) => guard.fs.rmdir(lockPath, settle));
		assert.equal(error, null);
		assert.equal(existsSync(lockPath), false);
	});
});

describe("the directory takeover mutex, without the native lock (#5161)", () => {
	beforeEach(() => setNativeLocksForTesting(null));

	it("is owned by the process that took it until it gives it up (#5161)", () => {
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		assert.equal(mutex.owned(), true);
		assert.equal(takeTakeoverMutex(lockPath), undefined, "a mutex is taken once");
		mutex.release();
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
		assert.equal(mutex.owned(), false);
	});

	it("is taken over at once from an owner that has exited, however fresh (#5161)", () => {
		mutexOf({ host: hostname(), ...exitedProcess(), id: "dead" });
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		assert.equal(mutex.owned(), true);
		mutex.release();
		assert.deepEqual(
			readdirSync(directory).filter((name) => name.endsWith(".dead")),
			[],
		);
	});

	it("is kept by a live owner however old, and by an owner on another host (#5161)", () => {
		mutexOf(
			{ host: hostname(), pid: process.pid, started: processStartToken(process.pid), id: "live" },
			TAKEOVER_MUTEX_STALE_MS * 3,
		);
		assert.equal(takeTakeoverMutex(lockPath), undefined);
		rmSync(takeoverMutexPath(lockPath), { recursive: true });
		mutexOf({ host: `${hostname()}-other`, pid: exitedPid(), id: "remote" }, TAKEOVER_MUTEX_STALE_MS * 3);
		assert.equal(takeTakeoverMutex(lockPath), undefined);
	});

	it("is not given up by a process that no longer owns it (#5161)", () => {
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		writeFileSync(
			join(takeoverMutexPath(lockPath), "owner"),
			JSON.stringify({ host: hostname(), pid: 1, id: "other" }),
		);
		assert.equal(mutex.owned(), false);
		mutex.release();
		assert.equal(existsSync(takeoverMutexPath(lockPath)), true);
	});

	it("removes a stale lock though a process that exited left the takeover mutex behind (#5161)", () => {
		staleLock(lockPath);
		mutexOf({ host: hostname(), ...exitedProcess(), id: "dead" });
		removeStaleLock(lockPath, STALE_MS);
		assert.equal(existsSync(lockPath), false, "a dead owner's mutex does not stop the removal");
	});
});

describe("the advisory takeover mutex (#5193)", () => {
	it("is held by one taker at a time until released, and its file is kept (#5193)", () => {
		const mutex = takeTakeoverMutex(lockPath);
		assert.ok(mutex);
		assert.equal(mutex.owned(), true);
		assert.equal(takeTakeoverMutex(lockPath, 0), undefined, "a held mutex is not taken again");
		mutex.release();
		assert.equal(mutex.owned(), false);
		mutex.release();
		assert.equal(existsSync(takeoverLockPath(lockPath)), true, "the lock file is never removed");
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false, "no directory mutex is made");
		const again = takeTakeoverMutex(lockPath, 0);
		assert.ok(again, "a released mutex is taken at once");
		again.release();
	});

	it("is not taken while a process without the native lock holds the directory mutex (#5193)", () => {
		mutexOf({ host: hostname(), pid: process.pid, started: processStartToken(process.pid), id: "fallback" });
		assert.equal(takeTakeoverMutex(lockPath, 0), undefined, "a live fallback holder keeps it");
		const again = takeTakeoverMutex(lockPath, 0);
		assert.equal(again, undefined, "and the advisory lock is not kept by the refused taker");
	});

	it("also holds the owner-checked directory mutex, freed once its owner is dead (#5193)", () => {
		const mutex = takeTakeoverMutex(lockPath, 0);
		assert.ok(mutex);
		assert.equal(
			existsSync(join(takeoverMutexPath(lockPath), "owner")),
			true,
			"the directory mutex names this process",
		);
		mutex.release();
		assert.equal(existsSync(takeoverMutexPath(lockPath)), false);
		mutexOf({ host: hostname(), ...exitedProcess(), id: "killed" });
		const after = takeTakeoverMutex(lockPath, 0);
		assert.ok(after, "a killed holder's directory mutex is freed by its owner check");
		after.release();
	});
});

describe("putting back a moved item that is not the one judged (#5193)", () => {
	it("links a file back only while nothing is at its path (#5193)", () => {
		const path = join(directory, "claim.json");
		const aside = `${path}.moved.dead`;
		writeFileSync(aside, "live");
		assert.equal(putBack(aside, path), true);
		assert.equal(readFileSync(path, "utf8"), "live");
		assert.equal(existsSync(aside), false);
		writeFileSync(aside, "moved");
		assert.equal(putBack(aside, path), false, "a file at the path is never replaced");
		assert.equal(readFileSync(path, "utf8"), "live");
		assert.equal(readFileSync(aside, "utf8"), "moved");
	});

	it("renames a directory back only while nothing is at its path (#5193)", () => {
		const aside = `${lockPath}.moved.dead`;
		mkdirSync(aside);
		const moved = lockHolder(aside);
		assert.equal(putBack(aside, lockPath), true);
		assert.equal(lockHolder(lockPath), moved);
		assert.equal(existsSync(aside), false);
		mkdirSync(aside);
		assert.equal(putBack(aside, lockPath), false, "an empty directory at the path is never replaced");
		assert.equal(lockHolder(lockPath), moved);
		assert.equal(existsSync(aside), true);
	});

	it("links a file back without the native module (#5193)", () => {
		setNativeLocksForTesting(null);
		const path = join(directory, "claim.json");
		writeFileSync(`${path}.moved.dead`, "live");
		assert.equal(putBack(`${path}.moved.dead`, path), true);
		assert.equal(readFileSync(path, "utf8"), "live");
	});

	it("leaves a directory aside without the native rename (#5193)", () => {
		setNativeLocksForTesting(null);
		const aside = `${lockPath}.moved.dead`;
		mkdirSync(aside);
		assert.equal(putBack(aside, lockPath), false);
		assert.equal(existsSync(aside), true);
		assert.equal(existsSync(lockPath), false);
	});

	it("puts back nothing that is gone (#5193)", () => {
		assert.equal(putBack(join(directory, "missing.dead"), lockPath), false);
	});
});
