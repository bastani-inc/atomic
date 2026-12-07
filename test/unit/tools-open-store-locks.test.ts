import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
	const root = makeTempDirectory("atomic-open-store-tools-");
	cleanups.push(() => removeTempDirectory(root));
	const dir = join(root, "store");
	mkdirSync(dir);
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

/** On Windows a lock belongs to the handle that took it, so closing another handle of the file ends nothing to refuse. */
const posixLocks = process.platform !== "win32";

/**
 * A workspace beside the store's folder, holding a text file with a match and hard links to the store's `-shm` under
 * other names, shaped like a SQLite database and like an archive.
 */
function workspaceLinkingStore(storeDir: string): string {
	const workspace = join(storeDir, "..", "workspace");
	mkdirSync(workspace);
	writeFileSync(join(workspace, "notes.txt"), "a needle in the notes\n");
	linkSync(join(storeDir, "store.sqlite-shm"), join(workspace, "shared-memory.bin"));
	linkSync(join(storeDir, "store.sqlite-shm"), join(workspace, "alias.sqlite"));
	linkSync(join(storeDir, "store.sqlite-shm"), join(workspace, "alias.zip"));
	return workspace;
}

const text = (result: { content: readonly { readonly type: string; readonly text?: string }[] }) =>
	result.content.map((part) => part.text ?? "").join("\n");

test("searching a folder that holds this process's open store keeps the store's locks (#7493)", async () => {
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

test.runIf(posixLocks)(
	"searching a folder that holds a hard link to this process's open store keeps the store's locks (#7493)",
	async () => {
		const { dir, database } = await folderWithOpenStore();
		const workspace = workspaceLinkingStore(dir);
		let output = "";
		await database.transaction(async (transaction) => {
			await transaction.run("INSERT INTO items VALUES (?)", 2);
			output = text(
				await createGrepToolDefinition(workspace).execute(
					"open-store-grep-link",
					{ pattern: "needle", path: workspace },
					undefined,
					undefined,
					{} as never,
				),
			);
			assert.equal(writeWaitsForLock(join(dir, "store.sqlite")), true);
		});
		assert.match(output, /notes\.txt:1: a needle in the notes/);
	},
);

test.runIf(posixLocks)(
	"reading a hard link to this process's open store's -shm named like a database is refused and keeps the store's locks (#7493)",
	async () => {
		const { dir, database } = await folderWithOpenStore();
		const workspace = workspaceLinkingStore(dir);
		await database.transaction(async (transaction) => {
			await transaction.run("INSERT INTO items VALUES (?)", 2);
			for (const path of ["alias.sqlite", "alias.sqlite:items", "shared-memory.bin", "alias.zip:member.txt"])
				await assert.rejects(
					createReadToolDefinition(workspace).execute(
						"open-store-alias",
						{ path },
						undefined,
						undefined,
						{} as never,
					),
					/(?:alias\.sqlite|shared-memory\.bin|alias\.zip) is the -shm file of the SQLite database .*store\.sqlite that this Atomic process has open, .*`sqlite3 -readonly '.*store\.sqlite'` in bash/,
					path,
				);
			assert.equal(writeWaitsForLock(join(dir, "store.sqlite")), true);
		});
	},
);

test.runIf(posixLocks)(
	"the files the store holds stay protected under a new name after the store's file is renamed (#7493)",
	async () => {
		const { dir, database } = await folderWithOpenStore();
		await database.run("INSERT INTO items VALUES (?)", "needle-in-store");
		await database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		renameSync(join(dir, "store.sqlite"), join(dir, "renamed.bin"));
		await assert.rejects(
			createReadToolDefinition(dir).execute(
				"open-store-renamed",
				{ path: "renamed.bin" },
				undefined,
				undefined,
				{} as never,
			),
			/renamed\.bin is the file of a SQLite database that this Atomic process has open, .*`sqlite3 -readonly '.*renamed\.bin'` in bash/,
		);
		const output = text(
			await createGrepToolDefinition(dir).execute(
				"open-store-renamed-grep",
				{ pattern: "needle-in-store", path: dir },
				undefined,
				undefined,
				{} as never,
			),
		);
		assert.equal(output, "No matches found");
		writeFileSync(join(dir, "store.sqlite"), "another file at the store's old name\n");
		const refusal = await createReadToolDefinition(dir)
			.execute("open-store-renamed-shm", { path: "store.sqlite-shm" }, undefined, undefined, {} as never)
			.then(
				() => assert.fail("reading the -shm was not refused"),
				(error: Error) => error.message,
			);
		assert.match(
			refusal,
			/store\.sqlite-shm is the -shm file of a SQLite database that this Atomic process has open/,
		);
		assert.doesNotMatch(refusal, /store\.sqlite[^-]/);
	},
);

/** Whether this process holds a POSIX lock on the file at `path`, as Linux lists locks in /proc/locks. */
function holdsLockOn(path: string): boolean {
	const inode = statSync(path, { bigint: true }).ino.toString();
	return readFileSync("/proc/locks", "utf8")
		.split("\n")
		.some((line) => {
			const fields = line.trim().split(/\s+/);
			const file = fields.findIndex((field) => /^[0-9a-f]+:[0-9a-f]+:\d+$/.test(field));
			return file > 0 && fields[file - 1] === String(process.pid) && fields[file]?.split(":")[2] === inode;
		});
}

test.runIf(posixLocks)(
	"a -shm the store opens after it registered stays protected under a new name, and a file put at its old name is not taken for it (#7493)",
	async () => {
		const { dir } = await folderWithOpenStore();
		renameSync(join(dir, "store.sqlite-shm"), join(dir, "moved.bin"));
		writeFileSync(join(dir, "store.sqlite-shm"), "a file put in its place\n");
		const lockedBefore = process.platform === "linux" && holdsLockOn(join(dir, "moved.bin"));
		await assert.rejects(
			createReadToolDefinition(dir).execute(
				"open-store-moved",
				{ path: "moved.bin" },
				undefined,
				undefined,
				{} as never,
			),
			/moved\.bin is open in this Atomic process/,
		);
		await assert.rejects(
			createWriteToolDefinition(dir).execute(
				"open-store-moved-write",
				{ path: "moved.bin", content: "overwritten" },
				undefined,
				undefined,
				{} as never,
			),
			/moved\.bin is open in this Atomic process/,
		);
		const replacement = text(
			await createReadToolDefinition(dir).execute(
				"open-store-replacement",
				{ path: "store.sqlite-shm" },
				undefined,
				undefined,
				{} as never,
			),
		);
		assert.match(replacement, /a file put in its place/);
		const output = text(
			await createGrepToolDefinition(dir).execute(
				"open-store-moved-grep",
				{ pattern: "needle", path: dir },
				undefined,
				undefined,
				{} as never,
			),
		);
		assert.match(output, /notes\.txt:1: a needle in the notes/);
		if (process.platform === "linux") {
			assert.equal(lockedBefore, true);
			assert.equal(holdsLockOn(join(dir, "moved.bin")), true);
		}
	},
);

test.runIf(posixLocks)(
	"reading the -shm of this process's open store is refused and keeps the store's locks (#7493)",
	async () => {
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
				/store\.sqlite-shm is the -shm file of the SQLite database .*store\.sqlite that this Atomic process has open/,
			);
			assert.equal(writeWaitsForLock(join(dir, "store.sqlite")), true);
		});
	},
);

test.runIf(posixLocks)(
	"writing or editing the -shm of this process's open store is refused and leaves it unchanged (#7493)",
	async () => {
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
			/store\.sqlite-shm is the -shm file of the SQLite database .*store\.sqlite that this Atomic process has open/,
		);
		await assert.rejects(
			createEditToolDefinition(dir).execute(
				"open-store-edit",
				{ path: "store.sqlite-shm", edits: [{ oldText: "a", newText: "b" }] },
				undefined,
				undefined,
				{} as never,
			),
			/store\.sqlite-shm is the -shm file of the SQLite database .*store\.sqlite that this Atomic process has open/,
		);
		assert.deepEqual(readFileSync(shm), before);
	},
);
