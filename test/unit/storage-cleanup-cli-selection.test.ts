import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const MIB = 1024 * 1024;
const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];

let root: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-cleanup-cli-");
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

/** Runs `atomic storage cleanup <flags>` for the store `storage` selects; `onDiagnostic` sees each stderr line. */
async function cleanup(
	storage: Record<string, unknown>,
	flags: string[] = [],
	onDiagnostic: (line: string) => void = () => {},
): Promise<{ code: number; out: string[]; err: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true, mode: 0o700 });
	const code = await runStorageCommand(["cleanup", ...flags, "--storage", JSON.stringify(storage)], {
		cwd: root,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => {
			err.push(line);
			onDiagnostic(line);
		},
	});
	return { code, out, err };
}

/** A store in the write-ahead log mode Atomic uses, with `mebibytes` of rows written and deleted again. */
function storeWithDeletedRows(path: string, mebibytes: number, mode: "INCREMENTAL" | "NONE"): void {
	const database = new DatabaseSync(path);
	database.exec(`PRAGMA auto_vacuum=${mode}; PRAGMA journal_mode=WAL; CREATE TABLE filler (data BLOB NOT NULL)`);
	const insert = database.prepare("INSERT INTO filler VALUES (?)");
	for (let row = 0; row < mebibytes; row += 1) insert.run(new Uint8Array(MIB));
	database.exec("DELETE FROM filler");
	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	database.close();
}

describe("a store atomic storage cleanup has nothing to do for", () => {
	test("a storage adapter other than PostgreSQL's: nothing is loaded or vacuumed", async () => {
		const result = await cleanup({ adapter: "@example/other-session-store" }, ["--json"]);
		assert.equal(result.code, 0, result.err.join("\n"));
		const report = JSON.parse(result.out.join("\n")) as { kind: string; storage: string };
		assert.equal(report.kind, "nothing");
		assert.match(report.storage, /@example\/other-session-store/);
	});
});

describe("what atomic storage cleanup says while it runs", () => {
	test("a short online cleanup prints no progress line: progress comes at most every few seconds", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 4, "INCREMENTAL");
		const result = await cleanup({ path });
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.deepEqual(
			result.err.filter((line) => line.startsWith("Returned ")),
			[],
		);
		assert.match(result.out.at(-1) ?? "", /^This operation has freed approximately /);
	});

	test("a rewrite says each minute that it is still rewriting, and stops saying it once it has finished", async () => {
		const path = join(root, "store.sqlite");
		storeWithDeletedRows(path, 24, "NONE");
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const result = await cleanup({ path }, [], (line) => {
			// A minute passes while the rewrite runs: let its once-a-minute line come.
			if (line.startsWith("This is a one-time step:")) setImmediate(() => vi.advanceTimersByTime(60_000));
		});
		assert.equal(result.code, 0, result.err.join("\n"));
		assert.deepEqual(
			result.err.filter((line) => line.startsWith("Still rewriting")),
			[`Still rewriting ${path}: 0 minutes so far (estimated: under a minute).`],
		);
		vi.advanceTimersByTime(5 * 60_000);
		assert.equal(result.err.filter((line) => line.startsWith("Still rewriting")).length, 1, "nothing after it ends");
	});
});
