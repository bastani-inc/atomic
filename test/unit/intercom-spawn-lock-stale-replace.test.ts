import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { afterAll, describe, test } from "vitest";
import {
	isAbandoned,
	PARKED_FILE_MAX_AGE_MS,
	processStart,
	removeFileIfUnchanged,
	takeOverStaleLock as takeOverWith,
} from "../../packages/intercom/broker/stale-lock-file.js";
import { fileExistsSync, removeTempDirectory, writeTextSync } from "../helpers/runtime.js";
import { leftovers, tempDir } from "./intercom-spawn-lock-stale-fixtures.js";

afterAll(() => removeTempDirectory(tempDir));

let lockCount = 0;

/** A spawn lock whose spawner is long gone: no live process has a pid this large. */
function staleLock(): { readonly path: string; readonly content: string } {
	const path = join(tempDir, `broker.spawn.lock-${lockCount++}`);
	const content = `2147483646\n${Date.now()}\n`;
	writeTextSync(path, content);
	return { path, content };
}

/** A process that is always running: init on POSIX, the System process on Windows. */
const UNSIGNALLABLE_PID = process.platform === "win32" ? 4 : 1;

describe("stale lock file removal (#5132)", () => {
	test("a lock already gone is not reported removed (#5132)", () => {
		assert.equal(removeFileIfUnchanged(join(tempDir, "absent-lock"), undefined), false);
	});

	test("the next takeover removes files a crashed process left parked, and keeps one naming a live holder however old (#5220)", () => {
		const { path, content } = staleLock();
		const parked = (owner: string, parkedAt: number, of = path) => {
			const file = `${of}.${parkedAt}.${randomUUID()}.stale`;
			writeTextSync(file, owner);
			return file;
		};
		const dead = "2147483646\n";
		const live = `${process.pid}\n`;
		parked(dead, Date.now());
		parked(dead, Date.now(), `${path}.takeover`);
		parked("", Date.now() - PARKED_FILE_MAX_AGE_MS - 1);
		const oldLive = parked(live, Date.now() - PARKED_FILE_MAX_AGE_MS - 1);
		const justParked = parked(live, Date.now());
		// A parked file that names no holder is kept until it is old.
		const unreadable = parked("", Date.now());
		const unrelated = `${path}.notes`;
		writeTextSync(unrelated, dead);

		takeOverWith(
			path,
			content,
			() => true,
			() => ({ owned: () => true, release: () => {} }),
		);
		assert.equal(fileExistsSync(path), false);
		assert.deepEqual(
			leftovers(path).sort(),
			[basename(oldLive), basename(justParked), basename(unreadable), basename(unrelated)].sort(),
		);
	});

	test("a lock naming a running pid is its holder's unless that pid is known to have started at another time (#5220)", () => {
		const { path } = staleLock();
		const ownStart = processStart(process.pid);
		assert.equal(isAbandoned(path, `${process.pid}\n${ownStart ?? ""}\n`), false);
		assert.equal(isAbandoned(path, `${UNSIGNALLABLE_PID}\n`), false, "a live process this user may not signal");
		assert.equal(isAbandoned(path, "2147483646\n"), true);
		// A start in the form this platform records, of another process: on Windows and macOS a count, one before this
		// process's own (a start in another form proves nothing there).
		const anotherStart =
			ownStart !== undefined && /^\d+$/u.test(ownStart) ? String(BigInt(ownStart) - 1n) : "another start";
		assert.equal(isAbandoned(path, `${process.pid}\n${anotherStart}\n`), ownStart !== undefined);
	});
});
