import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";

// Keeps the SQLite file at argv[2] open, as another Atomic process does, until stdin closes.
const database = await openNodeSqliteDatabase(process.argv[2]!);
process.stdout.write("open\n");
process.stdin.resume();
process.stdin.on("end", () => {
	void database.close().then(() => process.exit(0));
});
