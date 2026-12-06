// One Atomic-like process for the read tool's SQLite selector lock test. It runs under Bun, as Atomic does, with the
// SQLite library the macOS binary ships when ATOMIC_TEST_SQLITE_BINARY_DIR names a directory holding it as
// `lib/libsqlite3.dylib`, as the binary's own directory does.
//   <cwd> <selector> <immediate|exclusive>: opens a connection of its own to the database file the selector names and
//   holds its lock in a `BEGIN IMMEDIATE` or `BEGIN EXCLUSIVE` transaction, as Atomic's store holds its file while it
//   writes. It then asks the read tool's selector about <selector> from <cwd> and prints "probed <table>" (or
//   "probed none" when the selector doesn't take the path), waits for a line, commits and exits.
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { useBundledSqlite } from "../../packages/coding-agent/src/bun/bundled-sqlite.js";
import { parseSqliteSelector, sqliteSelectorForPath } from "../../packages/coding-agent/src/core/tools/resource-selectors.js";

const [cwd, selector, lock] = process.argv.slice(2);
if (cwd === undefined || selector === undefined || (lock !== "immediate" && lock !== "exclusive"))
	throw new Error("usage: sqlite-selector-lock-child.ts <cwd> <selector> immediate|exclusive");
const binaryDir = process.env.ATOMIC_TEST_SQLITE_BINARY_DIR;
if (binaryDir)
	useBundledSqlite(binaryDir, (message) => {
		throw new Error(message);
	});

const databasePath = parseSqliteSelector(selector)?.databasePath;
if (databasePath === undefined) throw new Error(`not a SQLite selector: ${selector}`);
const holder = new DatabaseSync(join(cwd, databasePath));
holder.exec(lock === "exclusive" ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
holder.exec("INSERT INTO items VALUES (2)");
const found = await sqliteSelectorForPath(selector, cwd);
process.stdout.write(`probed ${found?.table ?? "none"}\n`);
await createInterface({ input: process.stdin })[Symbol.asyncIterator]().next();
holder.exec("COMMIT");
holder.close();
process.exit(0);
