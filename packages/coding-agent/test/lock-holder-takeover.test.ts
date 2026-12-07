import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { keptExitedPid } from "../../../test/helpers/exited-process.js";
import { lockHolderPath, takeOverDeadHolder } from "../src/core/lock-holder.ts";
import { lockHolder } from "../src/core/lock-wait.ts";
import { processStartToken } from "../src/core/process-start-token.js";
import { exitedPid } from "./lock-holder-records.js";

let directory: string;

let file: string;

let lockPath: string;

function writeRecord(record: Record<string, unknown>): void {
	writeFileSync(lockHolderPath(lockPath), JSON.stringify(record));
}

beforeEach(() => {
	directory = realpathSync(mkdtempSync(join(tmpdir(), "atomic-lock-holder-")));
	file = join(directory, "settings.json");
	lockPath = `${file}.lock`;
	writeFileSync(file, "{}");
});

afterEach(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("taking over the lock of a dead holder (#5161)", () => {
	it("takes over a lock whose holder has exited, at once (#5161)", () => {
		mkdirSync(lockPath);
		writeRecord({ host: hostname(), pid: exitedPid(), started: "000000000000", lock: lockHolder(lockPath) });
		assert.equal(takeOverDeadHolder(lockPath), true);
		assert.equal(existsSync(lockPath), false);
		assert.deepEqual(
			readdirSync(directory).filter((name) => name.includes(".dead")),
			[],
			"the lock moved aside is removed",
		);
	});

	it("takes over a lock whose holder's pid now names a later process (#5161)", (context) => {
		if (processStartToken(process.pid) === undefined) context.skip();
		mkdirSync(lockPath);
		writeRecord({ host: hostname(), pid: process.pid, started: "000000000000", lock: lockHolder(lockPath) });
		assert.equal(takeOverDeadHolder(lockPath), true);
		assert.equal(existsSync(lockPath), false);
	});

	it("takes over a lock whose exited holder recorded no start (#5161)", async () => {
		mkdirSync(lockPath);
		const exited = await keptExitedPid();
		try {
			writeRecord({ host: hostname(), pid: exited.pid, lock: lockHolder(lockPath) });
			assert.equal(takeOverDeadHolder(lockPath), true);
			assert.equal(existsSync(lockPath), false);
		} finally {
			await exited.release();
		}
	});

	it("keeps a lock taken after the dead holder's, which the record does not name (#5161)", () => {
		mkdirSync(lockPath);
		writeRecord({ host: hostname(), pid: exitedPid(), lock: "1:2" });
		assert.equal(takeOverDeadHolder(lockPath), false);
		assert.equal(existsSync(lockPath), true);
		rmSync(lockPath, { recursive: true });
		writeRecord({ host: hostname(), pid: exitedPid(), lock: "1:2" });
		assert.equal(takeOverDeadHolder(lockPath), false, "no lock to take over");
	});
});
