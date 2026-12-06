import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "vitest";
import { fileExistsSync, makeTempDirectory, removeTempDirectory, spawnProcess } from "../helpers/runtime.js";

/** Holds a SQLite database open in WAL mode, says so, and exits without closing it a moment later. */
const HOLDER = `
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1]);
database.exec("PRAGMA journal_mode = WAL; CREATE TABLE held (x); INSERT INTO held VALUES (1);");
process.stdout.write("held\\n");
setTimeout(() => process.exit(0), 300);
`;

test("removeTempDirectory removes a directory that a process held until just after the removal started", async () => {
	const directory = makeTempDirectory("remove-retries-");
	const holder = spawnProcess([process.execPath, "-e", HOLDER, join(directory, "held.sqlite")], {
		stdout: "pipe",
		stderr: "pipe",
	});
	assert.ok(holder.stdout !== null);
	const reader = holder.stdout.getReader();
	let said = "";
	while (!said.includes("held")) {
		const chunk = await reader.read();
		assert.equal(chunk.done, false, `the holder ended before it held the database: ${said}`);
		said += new TextDecoder().decode(chunk.value);
	}
	reader.releaseLock();
	removeTempDirectory(directory);
	assert.equal(fileExistsSync(directory), false);
	assert.equal(await holder.exited, 0);
});
