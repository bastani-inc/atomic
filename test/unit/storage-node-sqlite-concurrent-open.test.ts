import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, test } from "vitest";
import {
	databaseRealPath,
	databaseRealPathSync,
} from "../../packages/coding-agent/src/core/storage/database-real-path.js";
import { StorageUnavailableError } from "../../packages/coding-agent/src/core/storage/errors.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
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
import { interceptConnectionRequests, type RequestInterception } from "../helpers/sqlite-connection-requests.js";

const fixture = join(moduleDir(import.meta.url), "../fixtures/sqlite-store-open-child.ts");
const repoRoot = resolve(import.meta.dirname, "../..");
const directories: string[] = [];
const running: SpawnedProcess[] = [];
const interceptions: RequestInterception[] = [];

/** Downloading SQLite on a cold cache and compiling it, under CI load. */
const LIBRARY_BUILD_TIMEOUT_MS = 300_000;
/**
 * On macOS the binary loads the SQLite it ships in `lib/libsqlite3.dylib` (`useBundledSqlite`), not the system's, and
 * its locks behave differently: the children load the same library, built as the release builds it, from this
 * directory. Elsewhere Bun's own SQLite is the one the binary runs.
 */
let binaryDir: string | undefined;

beforeAll(() => {
	if (process.platform !== "darwin") return;
	binaryDir = makeTempDirectory("atomic-store-open-sqlite-");
	const built = spawnSyncCollect(
		[
			"bash",
			join(repoRoot, "scripts/build-macos-sqlite.sh"),
			process.arch === "arm64" ? "arm64" : "x64",
			join(binaryDir, "lib", "libsqlite3.dylib"),
		],
		{ cwd: repoRoot, timeout: LIBRARY_BUILD_TIMEOUT_MS },
	);
	assert.equal(built.exitCode, 0, built.stderr.toString());
}, LIBRARY_BUILD_TIMEOUT_MS);

afterAll(() => {
	if (binaryDir !== undefined) removeTempDirectory(binaryDir);
});

afterEach(async () => {
	for (const interception of interceptions.splice(0)) interception.restore();
	for (const child of running.splice(0)) {
		child.kill();
		await child.exited.catch(() => {});
	}
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

interface Child {
	/** Resolves once the child has printed `line`; fails with its output if it exits first. */
	waitFor(line: string): Promise<void>;
	send(line: string): void;
	/** Ends the child's stdin and resolves with how it exited and what it printed. */
	finish(): Promise<{ readonly code: number; readonly output: string }>;
}

/** Starts one process of `sqlite-store-open-child.ts` under Bun, the runtime Atomic ships on, with its SQLite. */
function startChild(args: readonly string[]): Child {
	const child = spawnProcess([bunExecutable(), fixture, ...args], {
		env: { ...process.env, ATOMIC_TEST_SQLITE_BINARY_DIR: binaryDir },
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	running.push(child);
	const stderr = readStreamText(child.stderr);
	const reader = decodeStream(child.stdout!).getReader();
	let stdout = "";
	let ended = false;
	const read = async (): Promise<boolean> => {
		if (ended) return false;
		const { done, value } = await reader.read();
		if (done) ended = true;
		else stdout += value;
		return !done;
	};
	return {
		async waitFor(line) {
			while (!stdout.split("\n").includes(line)) {
				if (!(await read())) {
					const code = await child.exited;
					assert.fail(`the child exited with ${code} before it printed "${line}":\n${stdout}${await stderr}`);
				}
			}
		},
		send(line) {
			child.stdin!.write(`${line}\n`);
		},
		async finish() {
			child.stdin!.end();
			while (await read()) {}
			const code = await child.exited;
			return { code, output: `${stdout}${await stderr}` };
		},
	};
}

function tempDirectory(): string {
	const directory = makeTempDirectory("atomic-store-open-");
	directories.push(directory);
	return directory;
}

/** A store path whose directory is reached through a symbolic link, as `/tmp` is on macOS. */
function linkedStorePath(): string {
	const directory = tempDirectory();
	mkdirSync(join(directory, "real"));
	symlinkSync(join(directory, "real"), join(directory, "link"), process.platform === "win32" ? "junction" : "dir");
	return join(directory, "link", "store.sqlite");
}

function count(path: string, table: string): number {
	const database = new DatabaseSync(path, { readOnly: true });
	try {
		return Number((database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count);
	} finally {
		database.close();
	}
}

const PROCESSES = 8;
const ROUNDS = 8;

test("processes that open a new store at the same moment all open it and create its tables once", async () => {
	for (let round = 1; round <= ROUNDS; round++) {
		const path = linkedStorePath();
		const children = Array.from({ length: PROCESSES }, () => startChild(["create", path]));
		await Promise.all(children.map((child) => child.waitFor("ready")));
		for (const child of children) child.send("go");
		const results = await Promise.all(children.map((child) => child.finish()));
		const failed = results.filter((result) => result.code !== 0 || !result.output.includes("done"));
		assert.deepEqual(
			failed.map((result) => result.output),
			[],
			`round ${round}: ${failed.length} of ${PROCESSES} opens of a new store failed`,
		);
		assert.equal(count(path, "items"), PROCESSES, `round ${round}: every process added its row`);
		assert.equal(count(path, "creations"), 1, `round ${round}: one process created the tables`);
	}
});

for (const how of ["open", "read"] as const) {
	const opening = how === "open" ? "opening a store" : "opening a store read-only";
	test(`${opening} keeps the write lock another connection of the same process holds on its file`, async () => {
		const path = join(tempDirectory(), "store.sqlite");
		const child = startChild(["hold", path, how]);
		await child.waitFor("opening");
		// The child's own connection is in the middle of a write: another process can neither write nor take over its
		// journal.
		const other = new DatabaseSync(path);
		try {
			other.exec("PRAGMA busy_timeout = 0");
			let began = false;
			try {
				other.exec("BEGIN IMMEDIATE");
				began = true;
				other.exec("ROLLBACK");
			} catch (error) {
				assert.equal((error as { errcode?: unknown }).errcode, 5, String(error));
			}
			assert.equal(began, false, "another process took the write lock the child's connection holds");
		} finally {
			other.close();
		}
		child.send("go");
		const { code, output } = await child.finish();
		assert.equal(code, 0, output);
		assert.equal(output, how === "open" ? "opening\n1\n" : "opening\n");
	});
}

/** A store in WAL mode with an `items` table holding one row, made and closed by this process. */
function storeWithOneRow(): string {
	const path = join(tempDirectory(), "store.sqlite");
	const database = new DatabaseSync(path);
	database.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (pid INTEGER NOT NULL); INSERT INTO items VALUES (0)");
	database.close();
	return path;
}

/**
 * Whether this process can take the store for itself, as offline chunk maintenance does before it rewrites the file
 * (`withOfflineSnapshotFile`): it can only while no other process has the store open.
 */
function takesStoreForItself(path: string): boolean {
	const other = new DatabaseSync(path);
	try {
		other.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE");
		try {
			other.exec("BEGIN EXCLUSIVE; COMMIT");
			return true;
		} catch (error) {
			assert.equal((error as { errcode?: unknown }).errcode, 5, String(error));
			return false;
		}
	} finally {
		other.close();
	}
}

for (const how of ["open", "wrap"] as const) {
	const opening = how === "open" ? "opens its store again" : "wraps a connection to its store";
	test(`a process that ${opening} still has it open: no other process can take the store for itself`, async () => {
		const path = storeWithOneRow();
		const child = startChild(["reopen", path, how]);
		await child.waitFor("reopened");
		assert.equal(takesStoreForItself(path), false, "another process took the store the child has open");
		child.send("go");
		const { code, output } = await child.finish();
		assert.equal(code, 0, output);
		assert.equal(takesStoreForItself(path), true, "the store is free once the child closed it");
	});
}

/**
 * Makes the first read of every read-only open fail with SQLITE_CANTOPEN (code 14), as Apple's SQLite fails it for a
 * WAL-mode file without its `-wal` (#6622). Later reads run as usual.
 */
function refuseFirstReadOnlyRead(): void {
	let refused = false;
	interceptions.push(
		interceptConnectionRequests((request, send) => {
			if (refused || request.kind !== "exec" || !request.sql.includes("FROM sqlite_master")) return send(request);
			refused = true;
			return Promise.reject(
				Object.assign(new Error("unable to open database file"), {
					code: "ERR_SQLITE_ERROR",
					errcode: 14,
					errstr: "unable to open database file",
				}),
			);
		}),
	);
}

/** Whether another process gets the write lock of the file at `path` at once. */
function writeLockFreeElsewhere(path: string): boolean {
	const script = `const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1]);
database.exec("PRAGMA busy_timeout = 0");
try { database.exec("BEGIN IMMEDIATE"); database.exec("ROLLBACK"); process.stdout.write("free"); }
catch (error) { process.stdout.write(error.errcode === 5 ? "busy" : String(error)); }
database.close();`;
	const result = spawnSyncCollect([process.execPath, "-e", script, path]);
	const answer = result.stdout.toString();
	assert.ok(answer === "free" || answer === "busy", answer + result.stderr.toString());
	return answer === "free";
}

// Under Bun on macOS a refused read creates the missing -wal: storage-status-closed-wal.test.ts and
// macos-bundled-sqlite.test.ts cover that with Apple's SQLite. This process runs under Node, where nothing is created.
test("a read-only open SQLite refuses fails as SQLite failed it, creating nothing and leaving this process's locks in place", async () => {
	const path = join(tempDirectory(), "store.sqlite");
	// A connection of this process in the middle of a write, in the rollback journal: no -wal, no -shm.
	const writer = new DatabaseSync(path);
	try {
		writer.exec("CREATE TABLE items (pid INTEGER NOT NULL); BEGIN IMMEDIATE; INSERT INTO items VALUES (1)");
		refuseFirstReadOnlyRead();
		await assert.rejects(openNodeSqliteDatabase(path, { readOnly: true }), (error: unknown) => {
			assert.ok(error instanceof StorageUnavailableError);
			assert.equal((error.cause as { errcode?: unknown }).errcode, 14);
			return true;
		});
		assert.equal(existsSync(`${path}-wal`), false, "no -wal was created");
		assert.equal(writeLockFreeElsewhere(path), false, "another process took the write lock this process holds");
	} finally {
		writer.exec("ROLLBACK");
		writer.close();
	}
});

// Only under Bun on macOS, where Bun loads Apple's SQLite unless Atomic ships its own, does a refused read create the -wal.
test.skipIf(process.platform !== "darwin")(
	"under Bun on macOS, a read-only open refused for a WAL-mode store's missing -wal creates it and reads the store",
	async () => {
		const path = storeWithOneRow();
		chmodSync(path, 0o640);
		const { code, output } = await startChild(["refused-read", path]).finish();
		assert.equal(code, 0, output);
		assert.equal(output, "opened 1\n");
		const wal = lstatSync(`${path}-wal`);
		assert.equal(wal.isFile(), true);
		assert.equal(wal.mode & 0o777, 0o640, "the -wal takes the database file's permissions");
	},
);

test.skipIf(process.platform !== "darwin")(
	"under Bun on macOS, a refused read-only open leaves whatever is at the -wal's path to SQLite, never following a link there",
	async () => {
		const path = storeWithOneRow();
		const elsewhere = join(dirname(path), "elsewhere");
		symlinkSync(elsewhere, `${path}-wal`);
		const { code, output } = await startChild(["refused-read", path]).finish();
		assert.equal(code, 0, output);
		assert.equal(existsSync(elsewhere), false, "nothing was created where the link points");
		assert.equal(lstatSync(`${path}-wal`).isSymbolicLink(), true, "the link is still there");
	},
);

// Creating a symbolic link to a file needs a privilege on Windows that test runners do not have; there the path is
// resolved by `realpath` itself.
test.skipIf(process.platform === "win32")(
	"a database file's real path is found by following its links as the system follows them",
	async () => {
		const directory = realpathSync.native(tempDirectory());
		// Paths are joined by hand: `join` would resolve each `..` before the links ahead of it, as the system doesn't.
		const at = (...parts: string[]) => [directory, ...parts].join(sep);
		for (const folder of ["data", "data/inner", "links"]) mkdirSync(at(folder));
		// Three different files, so a `..` resolved too early names one of the others.
		writeFileSync(at("data", "store.sqlite"), "data");
		writeFileSync(at("links", "store.sqlite"), "links");
		writeFileSync(at("store.sqlite"), "top");
		symlinkSync(at("data"), at("linked-data"), "dir");
		symlinkSync(at("data", "inner"), at("links", "jump"), "dir");
		symlinkSync(at("data", "inner"), at("jump"), "dir");
		// links/first -> second -> ../linked-data/store.sqlite, each relative to the folder it is in.
		symlinkSync(["..", "linked-data", "store.sqlite"].join(sep), at("links", "second"));
		symlinkSync("second", at("links", "first"));
		symlinkSync(at("links", "first"), at("absolute"));
		// links/through -> jump/../store.sqlite: jump is data/inner, so this is data/store.sqlite, not links/store.sqlite.
		symlinkSync(["jump", "..", "store.sqlite"].join(sep), at("links", "through"));
		// links/past-file -> store.sqlite/../store.sqlite: links/store.sqlite is a file, so nothing is inside it.
		symlinkSync(["store.sqlite", "..", "store.sqlite"].join(sep), at("links", "past-file"));
		symlinkSync("loop-b", at("links", "loop-a"));
		symlinkSync("loop-a", at("links", "loop-b"));
		const dataStore = at("data", "store.sqlite");
		const cases = [
			[dataStore, dataStore],
			[at("linked-data", "store.sqlite"), dataStore],
			[at("links", "first"), dataStore],
			[at("absolute"), dataStore],
			[at("links", "..", "links", "second"), dataStore],
			[at("links", "through"), dataStore],
			// jump is data/inner, so jump/.. is data.
			[at("jump", "..", "store.sqlite"), dataStore],
			[at("links", "store.sqlite"), at("links", "store.sqlite")],
		] as const;
		for (const [path, expected] of cases) {
			assert.equal(realpathSync.native(path), expected, `the system resolves ${path}`);
			assert.equal(await databaseRealPath(path), expected, path);
			assert.equal(databaseRealPathSync(path), expected, path);
		}
		// On a volume that ignores case, as macOS's do by default, another spelling of the file resolves to the name its
		// folder lists, as realpath gives it.
		const respelled = at("data", "STORE.sqlite");
		if (existsSync(respelled)) {
			assert.equal(await databaseRealPath(respelled), dataStore);
			assert.equal(databaseRealPathSync(respelled), dataStore);
		}
		const failures = [
			[at("data", "missing.sqlite"), "ENOENT"],
			[at("missing", "store.sqlite"), "ENOENT"],
			[at("links", "loop-a"), "ELOOP"],
			// A file, or a link to one, on the way to something else: the system refuses to look inside it.
			[at("data", "store.sqlite", "x"), "ENOTDIR"],
			[at("data", "store.sqlite", "..", "store.sqlite"), "ENOTDIR"],
			[at("links", "first", ".."), "ENOTDIR"],
			[`${at("data", "store.sqlite")}${sep}`, "ENOTDIR"],
			[at("links", "past-file"), "ENOTDIR"],
		] as const;
		for (const [path, code] of failures) {
			// The kernel's lookup is the reference: macOS's realpath(3) takes `file/..` as the folder the file is in.
			assert.throws(() => statSync(path), { code }, `the system refuses ${path}`);
			await assert.rejects(databaseRealPath(path), { code }, path);
			assert.throws(() => databaseRealPathSync(path), { code }, path);
		}
		// Under Bun, whose `realpath` drops `link/..` before it follows `link`, the same paths and the same failures.
		const child = startChild(["resolve", ...cases.map(([path]) => path), ...failures.map(([path]) => path)]);
		const { code, output } = await child.finish();
		assert.equal(code, 0, output);
		assert.deepEqual(JSON.parse(output), [
			...cases.map(([, expected]) => [expected, expected]),
			...failures.map(([, failure]) => [failure, failure]),
		]);
	},
);
