import assert from "node:assert/strict";
import { linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { createFindToolDefinition } from "../../packages/coding-agent/src/core/tools/find.js";
import { createGrepToolDefinition } from "../../packages/coding-agent/src/core/tools/grep.js";
import { makeTempDirectory, removeTempDirectory, spawnSyncCollect } from "../helpers/runtime.js";

// No rg or fd: PATH names an empty folder, the isolated agent home has no tools, and offline mode stops downloads.
const saved = { PATH: process.env.PATH, ATOMIC_OFFLINE: process.env.ATOMIC_OFFLINE };
let emptyPath = "";
beforeAll(() => {
	emptyPath = makeTempDirectory("atomic-no-search-tools-");
	process.env.PATH = emptyPath;
	process.env.ATOMIC_OFFLINE = "1";
});
afterAll(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	removeTempDirectory(emptyPath);
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Whether another process's write has to wait for this process's lock on the store. */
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

const text = (result: { content: readonly { readonly type: string; readonly text?: string }[] }) =>
	result.content.map((part) => part.text ?? "").join("\n");

test.runIf(process.platform !== "win32")(
	"without rg and fd, grep and find run the native search in a child process and keep the store's locks when ignore files link to its -shm (#7493)",
	async () => {
		const root = makeTempDirectory("atomic-open-store-offline-");
		cleanups.push(() => removeTempDirectory(root));
		const store = join(root, "store");
		mkdirSync(store);
		const database = await openNodeSqliteDatabase(join(store, "store.sqlite"));
		cleanups.push(() => database.close());
		await database.exec("CREATE TABLE items (n INTEGER NOT NULL)");
		await database.run("INSERT INTO items VALUES (?)", 1);
		const shm = join(store, "store.sqlite-shm");
		const repository = join(root, "repository");
		mkdirSync(join(repository, ".git"), { recursive: true });
		mkdirSync(join(repository, "nested"));
		writeFileSync(join(repository, "notes.txt"), "a needle in the notes\n");
		writeFileSync(join(repository, "nested", "more.txt"), "a needle further down\n");
		symlinkSync(shm, join(repository, ".gitignore"));
		linkSync(shm, join(repository, "nested", ".ignore"));
		await assert.rejects(
			createGrepToolDefinition(repository).execute(
				"offline-literal",
				{ pattern: "needle", path: repository, literal: true },
				undefined,
				undefined,
				{} as never,
			),
			/Atomic runs this search with ripgrep \(`rg`\), which isn't installed, and Atomic didn't download it \(.*Offline mode.*\)\. Install ripgrep so `rg` is on PATH, for example with `brew install ripgrep` on macOS or `sudo apt install ripgrep` on Debian and Ubuntu, then search again\./,
		);
		let found = "";
		let paths = "";
		await database.transaction(async (transaction) => {
			await transaction.run("INSERT INTO items VALUES (?)", 2);
			found = text(
				await createGrepToolDefinition(repository).execute(
					"offline-grep",
					{ pattern: "needle", path: repository },
					undefined,
					undefined,
					{} as never,
				),
			);
			paths = text(
				await createFindToolDefinition(repository).execute(
					"offline-find",
					{ paths: ["**/*.txt"] },
					undefined,
					undefined,
					{} as never,
				),
			);
			assert.equal(writeWaitsForLock(join(store, "store.sqlite")), true);
			if (process.platform === "linux") assert.equal(holdsLockOn(shm), true);
		});
		assert.match(found, /notes\.txt:1: a needle in the notes/);
		assert.match(found, /more\.txt:1: a needle further down/);
		assert.match(paths, /notes\.txt/);
		assert.match(paths, /more\.txt/);
	},
);

test.runIf(process.platform !== "win32")(
	"without rg, a native search whose child process exits before it reads the request fails with the child's exit (#7493)",
	async () => {
		const root = makeTempDirectory("atomic-open-store-offline-exit-");
		cleanups.push(() => removeTempDirectory(root));
		mkdirSync(join(root, "store"));
		const database = await openNodeSqliteDatabase(join(root, "store", "store.sqlite"));
		cleanups.push(() => database.close());
		await database.exec("CREATE TABLE items (n INTEGER NOT NULL)");
		writeFileSync(join(root, "notes.txt"), "a needle in the notes\n");
		const exit = join(root, "exit.cjs");
		writeFileSync(exit, "process.stderr.write('stopped before the request'); process.exit(3);\n");
		const nodeOptions = process.env.NODE_OPTIONS;
		process.env.NODE_OPTIONS = `--require ${exit}`;
		try {
			await assert.rejects(
				createGrepToolDefinition(root).execute(
					"offline-early-exit",
					{ pattern: "needle", path: root },
					undefined,
					undefined,
					{} as never,
				),
				/The native search process exited with code 3: stopped before the request/,
			);
		} finally {
			if (nodeOptions === undefined) delete process.env.NODE_OPTIONS;
			else process.env.NODE_OPTIONS = nodeOptions;
		}
	},
);
