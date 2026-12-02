import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../../../test/helpers/runtime.js";
import { defaultSessionDatabasePath, resetStorageHomeCacheForTests } from "../src/core/storage/file-identity.ts";

/** Two child processes each start and move an owner 41 times: structural, not a slow test. */
const CHILD_PROCESSES_TIMEOUT_MS = 120_000;
const STARTS = 41;

// Atomic's sources import `.js` specifiers that name `.ts` files; Bun resolves them, and so does this hook for Node.
const RESOLVE_TS_SOURCES = `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
	try { return nextResolve(specifier, context); }
	catch (error) { if (/^\\.\\.?\\//.test(specifier) && specifier.endsWith(".js")) return nextResolve(specifier.slice(0, -3) + ".ts", context); throw error; }
} });`;

const FILE_IDENTITY = pathToFileURL(
	fileURLToPath(new URL("../src/core/storage/file-identity.ts", import.meta.url)),
).href;

/**
 * Renames the owner between `a1` and `a2` before each start, then finds where sessions are stored as a start does,
 * with the blocking lookup and the non-blocking one in turn. Prints the starts that did not find the parent's store.
 */
const STARTS_AND_MOVES = `
import { renameSync } from "node:fs";
import { join } from "node:path";
import { defaultSessionDatabasePath, defaultSessionDatabasePathAsync, resetStorageHomeCacheForTests } from ${JSON.stringify(FILE_IDENTITY)};
const [parent, starts] = [process.argv[1], Number(process.argv[2])];
const store = join(parent, "workflows", "journal.sqlite");
const missed = [];
for (let start = 0; start < starts; start++) {
	const [from, to] = start % 2 === 0 ? ["a1", "a2"] : ["a2", "a1"];
	renameSync(join(parent, from), join(parent, to));
	resetStorageHomeCacheForTests();
	const found = start % 2 === 0
		? defaultSessionDatabasePath(join(parent, to), {})
		: await defaultSessionDatabasePathAsync(join(parent, to), {});
	if (found !== store) missed.push({ start, found });
}
process.stdout.write(JSON.stringify(missed));
`;

let root: string;
let home: string;

beforeEach(() => {
	root = makeTempDirectory("atomic-owner-index-concurrency-");
	// The owners index lives under the home directory, which the child processes share with this one.
	home = join(root, "home");
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	resetStorageHomeCacheForTests();
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetStorageHomeCacheForTests();
	removeTempDirectory(root);
});

/** A parent holding an Atomic store that its agent directory `a1` took over. */
function parentOwnedByA1(name: string): string {
	const parent = join(root, name);
	mkdirSync(join(parent, "a1"), { recursive: true });
	mkdirSync(join(parent, "workflows"));
	writeFileSync(join(parent, "workflows", "journal.sqlite"), "");
	writeFileSync(join(parent, "a1", "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
	assert.equal(defaultSessionDatabasePath(join(parent, "a1"), {}), join(parent, "workflows", "journal.sqlite"));
	return parent;
}

function startAndMove(parent: string): Promise<string> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(
			process.execPath,
			[
				"--import",
				`data:text/javascript,${encodeURIComponent(RESOLVE_TS_SOURCES)}`,
				"--input-type=module",
				"--eval",
				STARTS_AND_MOVES,
				parent,
				String(STARTS),
			],
			{ cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", rejectRun);
		child.on("close", (code) => (code === 0 ? resolveRun(stdout) : rejectRun(new Error(`exit ${code}: ${stderr}`))));
	});
}

test(
	"owners started and moved by two processes at once are each found, and the owners index keeps both where they are (#6975)",
	async () => {
		const parents = [parentOwnedByA1("one"), parentOwnedByA1("two")];

		const missed = await Promise.all(parents.map(startAndMove));

		assert.deepEqual(
			missed.map((output) => JSON.parse(output)),
			[[], []],
		);
		// Each process moved its owner to a2 last, and registered it there.
		const index = join(home, ".atomic", "agent", "storage-owners");
		const recorded = readdirSync(index)
			.filter((name) => !name.endsWith(".tmp"))
			.map((name) => (JSON.parse(readFileSync(join(index, name), "utf8")) as { path: string }).path)
			.sort();
		assert.deepEqual(recorded, parents.map((parent) => realpathSync.native(join(parent, "a2"))).sort());
	},
	CHILD_PROCESSES_TIMEOUT_MS,
);
