import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import type { SqliteDatabase } from "../../packages/coding-agent/src/core/storage/database.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { createEditToolDefinition } from "../../packages/coding-agent/src/core/tools/edit.js";
import { createGrepToolDefinition } from "../../packages/coding-agent/src/core/tools/grep.js";
import { createReadToolDefinition } from "../../packages/coding-agent/src/core/tools/read.js";
import { createWriteToolDefinition } from "../../packages/coding-agent/src/core/tools/write.js";
import { makeTempDirectory, removeTempDirectory, spawnSyncCollect } from "../helpers/runtime.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A folder holding `store.sqlite`, open in this process as Atomic opens its store, and a text file with a match. */
async function folderWithOpenStore(): Promise<{ readonly dir: string; readonly database: SqliteDatabase }> {
	const dir = makeTempDirectory("atomic-open-store-tools-");
	cleanups.push(() => removeTempDirectory(dir));
	writeFileSync(join(dir, "notes.txt"), "a needle in the notes\n");
	const database = await openNodeSqliteDatabase(join(dir, "store.sqlite"));
	cleanups.push(() => database.close());
	await database.exec("CREATE TABLE items (n INTEGER NOT NULL)");
	await database.run("INSERT INTO items VALUES (?)", 1);
	assert.equal(existsSync(join(dir, "store.sqlite-shm")), true);
	return { dir, database };
}

/**
 * Whether another process's write has to wait for this process's lock on the store: SQLite in a child process tries to
 * start a write at once.
 */
function writeWaitsForLock(path: string): boolean {
	const child = spawnSyncCollect([
		process.execPath,
		"-e",
		`const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(${JSON.stringify(path)});
database.exec("PRAGMA busy_timeout = 0");
try {
	database.exec("BEGIN IMMEDIATE");
	database.exec("ROLLBACK");
	process.stdout.write("free");
} catch (error) {
	process.stdout.write(error.errcode === 5 ? "locked" : String(error.message));
}`,
	]);
	const answer = child.stdout.toString();
	assert.ok(answer === "free" || answer === "locked", `${answer}${child.stderr.toString()}`);
	return answer === "locked";
}

const text = (result: { content: readonly { readonly type: string; readonly text?: string }[] }) =>
	result.content.map((part) => part.text ?? "").join("\n");

test("searching a folder that holds this process's open store keeps the store's locks (#7484)", async () => {
	const { dir, database } = await folderWithOpenStore();
	let output = "";
	await database.transaction(async (transaction) => {
		await transaction.run("INSERT INTO items VALUES (?)", 2);
		output = text(
			await createGrepToolDefinition(dir).execute(
				"open-store-grep",
				{ pattern: "needle", path: dir },
				undefined,
				undefined,
				{} as never,
			),
		);
		assert.equal(writeWaitsForLock(join(dir, "store.sqlite")), true);
	});
	assert.match(output, /notes\.txt:1: a needle in the notes/);
});

test("reading the -shm of this process's open store is refused and keeps the store's locks (#7484)", async () => {
	const { dir, database } = await folderWithOpenStore();
	await database.transaction(async (transaction) => {
		await transaction.run("INSERT INTO items VALUES (?)", 2);
		await assert.rejects(
			createReadToolDefinition(dir).execute(
				"open-store-read",
				{ path: "store.sqlite-shm" },
				undefined,
				undefined,
				{} as never,
			),
			/store\.sqlite-shm belongs to the SQLite database .*store\.sqlite that this Atomic process has open/,
		);
		assert.equal(writeWaitsForLock(join(dir, "store.sqlite")), true);
	});
});

test("writing or editing the -shm of this process's open store is refused and leaves it unchanged (#7484)", async () => {
	const { dir } = await folderWithOpenStore();
	const shm = join(dir, "store.sqlite-shm");
	const before = readFileSync(shm);
	await assert.rejects(
		createWriteToolDefinition(dir).execute(
			"open-store-write",
			{ path: "store.sqlite-shm", content: "overwritten" },
			undefined,
			undefined,
			{} as never,
		),
		/store\.sqlite-shm belongs to the SQLite database .*store\.sqlite that this Atomic process has open/,
	);
	await assert.rejects(
		createEditToolDefinition(dir).execute(
			"open-store-edit",
			{ path: "store.sqlite-shm", edits: [{ oldText: "a", newText: "b" }] },
			undefined,
			undefined,
			{} as never,
		),
		/store\.sqlite-shm belongs to the SQLite database .*store\.sqlite that this Atomic process has open/,
	);
	assert.deepEqual(readFileSync(shm), before);
});
