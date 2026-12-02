import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, test } from "vitest";
import {
	installRealHomeOwnersIndexGuard,
	RealHomeOwnersIndexWriteError,
	realHomeOwnersIndexDirectories,
} from "../helpers/real-home-owners-index-guard.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

let scratch: string;
beforeAll(() => {
	scratch = makeTempDirectory("owners-index-guard-");
});
afterAll(() => {
	removeTempDirectory(scratch);
});

test("the shared setup installed it for the owners index of every real home", () => {
	assert.deepEqual(installRealHomeOwnersIndexGuard([]).directories, realHomeOwnersIndexDirectories());
});

describe("once a home's owners index is protected", () => {
	let index: string;
	let guard: ReturnType<typeof installRealHomeOwnersIndexGuard>;
	beforeAll(() => {
		index = join(scratch, "home", ".atomic", "agent", "storage-owners");
		guard = installRealHomeOwnersIndexGuard([index]);
	});

	test("refuses making it, writing into it and renaming into it, blocking or not, and fails the check once", async () => {
		const isRefusal = (error: unknown) => error instanceof RealHomeOwnersIndexWriteError;
		assert.throws(() => mkdirSync(index, { recursive: true }), isRefusal);
		assert.throws(() => fs.writeFileSync(join(index, "id"), "{}"), isRefusal);
		assert.throws(() => renameSync(join(scratch, "staged"), join(index, "id")), isRefusal);
		await assert.rejects(mkdir(index, { recursive: true }), isRefusal);
		await assert.rejects(writeFile(join(index, "id"), "{}"), isRefusal);
		await assert.rejects(rename(join(scratch, "staged"), join(index, "id")), isRefusal);
		assert.throws(() => guard.assertNoViolations(), AggregateError);
		guard.assertNoViolations();
	});

	test("refuses writing the notices beside it", () => {
		const notices = join(scratch, "home", ".atomic", "agent", "storage-notices");
		installRealHomeOwnersIndexGuard([notices]);
		assert.throws(() => writeFileSync(join(notices, "key"), "1"), RealHomeOwnersIndexWriteError);
		assert.throws(() => guard.assertNoViolations(), RealHomeOwnersIndexWriteError);
	});

	test("leaves writes elsewhere under the home directory working", () => {
		const agent = join(scratch, "home", ".atomic", "agent");
		mkdirSync(agent, { recursive: true });
		writeFileSync(join(agent, "settings.json"), "{}");
		writeFileSync(join(scratch, "staged"), "{}");
		renameSync(join(scratch, "staged"), join(agent, "storage-owners.json"));
		guard.assertNoViolations();
	});
});
