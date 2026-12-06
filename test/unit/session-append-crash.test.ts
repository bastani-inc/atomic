import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import {
	bunExecutable,
	decodeStream,
	makeTempDirectory,
	moduleDir,
	removeTempDirectory,
	spawnProcess,
} from "../helpers/runtime.js";

const CHILD = join(moduleDir(import.meta.url), "..", "fixtures", "session-append-crash-child.ts");
/** Appends the child reports saved before it is killed: enough to have both kinds in flight. */
const SAVED_BEFORE_KILL = 60;
/** A child process that loads the session store from source first. */
const CHILD_TIMEOUT_MS = 60_000;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test.runIf(process.platform !== "win32")(
	"every append to a SQLite session store that returned survives the process being killed (#7133)",
	async () => {
		const directory = makeTempDirectory("atomic-append-crash-");
		cleanups.push(() => removeTempDirectory(directory));
		const file = join(directory, "sessions.sqlite");
		const child = spawnProcess([bunExecutable(), CHILD, file], { stdout: "pipe", stderr: "pipe" });
		cleanups.push(() => child.kill("SIGKILL"));
		let session: string | undefined;
		const saved: { readonly id: string; readonly kind: string }[] = [];
		const reader = decodeStream(child.stdout!).getReader();
		let pending = "";
		while (saved.length < SAVED_BEFORE_KILL) {
			const { done, value } = await reader.read();
			if (done) break;
			pending += value;
			const lines = pending.split("\n");
			pending = lines.pop() ?? "";
			for (const line of lines) {
				const [word, id, kind] = line.split(" ");
				if (word === "session") session = id;
				else if (word === "saved" && id !== undefined && kind !== undefined) saved.push({ id, kind });
			}
		}
		// Killed while it keeps appending: the appends it had not reported may or may not be stored.
		child.kill("SIGKILL");
		await child.exited;
		assert.equal(child.signalCode, "SIGKILL", "the child was killed, not ended on its own");
		assert.ok(session !== undefined, "the child named its session");
		assert.ok(saved.length >= SAVED_BEFORE_KILL, `the child reported ${saved.length} appends`);
		assert.ok(saved.some((item) => item.kind === "progress") && saved.some((item) => item.kind === "completion"));

		const database = await openNodeSqliteDatabase(file);
		cleanups.push(() => database.close());
		const store = await SqlSessionStore.open(database);
		cleanups.push(() => store.close());
		const stored = new Set((await store.load(session)).entries.map((entry) => entry.id));
		const lost = saved.filter((item) => !stored.has(item.id));
		assert.deepEqual(lost, [], "no append the child saw return is lost");
	},
	CHILD_TIMEOUT_MS,
);
