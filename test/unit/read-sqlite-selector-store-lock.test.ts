import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import { sqliteSelectorForPath } from "../../packages/coding-agent/src/core/tools/resource-selectors.js";
import {
	bunExecutable,
	decodeStream,
	makeTempDirectory,
	moduleDir,
	readStreamText,
	removeTempDirectory,
	type SpawnedProcess,
	spawnProcess,
	spawnSyncCollect,
} from "../helpers/runtime.js";

const fixture = join(moduleDir(import.meta.url), "../fixtures/sqlite-selector-lock-child.ts");
const repoRoot = resolve(import.meta.dirname, "../..");
const directories: string[] = [];
const running: SpawnedProcess[] = [];

/** Downloading SQLite on a cold cache and compiling it, under CI load. */
const LIBRARY_BUILD_TIMEOUT_MS = 300_000;
/**
 * On macOS the binary loads the SQLite it ships in `lib/libsqlite3.dylib` (`useBundledSqlite`), whose locks end when
 * the process closes any descriptor of the file, as stock SQLite's do everywhere; the system's keeps them. The child
 * loads the same library, built as the release builds it, from this directory. Elsewhere Bun's own SQLite is the one
 * the binary runs.
 */
let binaryDir: string | undefined;

beforeAll(() => {
	if (process.platform !== "darwin") return;
	binaryDir = makeTempDirectory("atomic-selector-lock-sqlite-");
	const built = spawnSyncCollect(
		[
			"bash",
			join(repoRoot, "scripts/build-macos-sqlite.sh"),
			process.arch === "arm64" ? "arm64" : "x64",
			join(binaryDir, "lib", "libsqlite3.dylib"),
		],
		{
			cwd: repoRoot,
			timeout: LIBRARY_BUILD_TIMEOUT_MS,
			// A download of its own: another test file builds the library at the same moment, into the shared cache.
			env: { ...process.env, ATOMIC_SQLITE_CACHE_DIR: join(binaryDir, "cache") },
		},
	);
	assert.equal(built.exitCode, 0, built.stderr.toString());
}, LIBRARY_BUILD_TIMEOUT_MS);

afterAll(() => {
	if (binaryDir !== undefined) removeTempDirectory(binaryDir);
});

afterEach(async () => {
	for (const child of running.splice(0)) {
		child.kill();
		await child.exited.catch(() => {});
	}
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

function tempDirectory(): string {
	const directory = makeTempDirectory("atomic-selector-lock-");
	directories.push(directory);
	return directory;
}

/** A workspace holding `store.sqlite`, a database still in the rollback journal with one row in `items`. */
function workspaceWithStore(): string {
	const directory = tempDirectory();
	const database = new DatabaseSync(join(directory, "store.sqlite"));
	database.exec("CREATE TABLE items (n INTEGER NOT NULL); INSERT INTO items VALUES (1)");
	database.close();
	return directory;
}

/**
 * Starts `sqlite-selector-lock-child.ts` under Bun, the runtime Atomic ships on, and resolves once it has asked the
 * selector, with what it printed.
 */
async function probeWhileLocked(
	cwd: string,
	selector: string,
	lock: "immediate" | "exclusive",
): Promise<{ readonly probed: string; readonly finish: () => Promise<void> }> {
	const child = spawnProcess([bunExecutable(), fixture, cwd, selector, lock], {
		env: { ...process.env, ATOMIC_TEST_SQLITE_BINARY_DIR: binaryDir },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	running.push(child);
	const stderr = readStreamText(child.stderr);
	const reader = decodeStream(child.stdout!).getReader();
	let stdout = "";
	while (!stdout.includes("\n")) {
		const { done, value } = await reader.read();
		if (done) assert.fail(`the child exited with ${await child.exited} before it probed:\n${stdout}${await stderr}`);
		stdout += value;
	}
	return {
		probed: stdout.trim(),
		async finish() {
			child.stdin!.write("\n");
			child.stdin!.end();
			const code = await child.exited;
			assert.equal(code, 0, `${stdout}${await stderr}`);
		},
	};
}

/** Whether a write from this process would wait for another process's lock on the file. */
function writeWaitsForLock(path: string): boolean {
	const database = new DatabaseSync(path);
	try {
		database.exec("PRAGMA busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
		database.exec("ROLLBACK");
		return false;
	} catch (error) {
		if ((error as { errcode?: number }).errcode === 5) return true;
		throw error;
	} finally {
		database.close();
	}
}

test.each(["immediate", "exclusive"] as const)(
	"asking the read tool's SQLite selector about a file the process holds a %s lock on keeps that lock (#7482)",
	async (lock) => {
		const workspace = workspaceWithStore();
		const probe = await probeWhileLocked(workspace, "store.sqlite:items", lock);
		// The file is SQLite even while its lock keeps the selector's own connection from reading it.
		assert.equal(probe.probed, "probed items");
		assert.equal(writeWaitsForLock(join(workspace, "store.sqlite")), true);
		await probe.finish();
		assert.equal(writeWaitsForLock(join(workspace, "store.sqlite")), false);
	},
);

test("the SQLite selector takes a database, and leaves an empty file and a file that isn't SQLite to a plain read (#7482)", async () => {
	const workspace = workspaceWithStore();
	writeFileSync(join(workspace, "empty.sqlite"), "");
	writeFileSync(join(workspace, "notes.db"), "SQLite format 2, which is not a database file\n");
	assert.equal((await sqliteSelectorForPath("store.sqlite:items", workspace))?.table, "items");
	assert.equal(
		(await sqliteSelectorForPath("store.sqlite", workspace))?.databasePath,
		join(workspace, "store.sqlite"),
	);
	assert.equal(await sqliteSelectorForPath("empty.sqlite", workspace), undefined);
	assert.equal(await sqliteSelectorForPath("notes.db:2-2", workspace), undefined);
	assert.equal(await sqliteSelectorForPath("missing.sqlite:items", workspace), undefined);
});
