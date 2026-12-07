import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { main } from "../../packages/coding-agent/src/main.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

class ExitCalled extends Error {
	constructor(readonly code: number | undefined) {
		super(`process.exit(${code})`);
	}
}

let root: string;
let exitCode: typeof process.exitCode;

beforeEach(() => {
	root = makeTempDirectory("snapshots-main-dispatch-");
	exitCode = process.exitCode;
	vi.stubEnv("ATOMIC_CODING_AGENT_DIR", join(root, "agent"));
	for (const name of [
		"ATOMIC_PROFILE",
		"ATOMIC_STORAGE",
		"ATOMIC_SNAPSHOTS",
		"ATOMIC_SNAPSHOTS_STORAGE",
		"ATOMIC_SNAPSHOTS_SETTINGS_SOURCES",
	])
		vi.stubEnv(name, "");
	vi.spyOn(process, "cwd").mockReturnValue(root);
});

afterEach(() => {
	process.exitCode = exitCode;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

/** Runs `atomic <argv>` in this process; returns its exit code and what it printed. */
async function atomic(...argv: string[]): Promise<{ code: number | undefined; out: string[]; err: string[] }> {
	const out = vi.spyOn(console, "log").mockImplementation(() => {});
	const err = vi.spyOn(console, "error").mockImplementation(() => {});
	out.mockClear();
	err.mockClear();
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new ExitCalled(code);
	}) as typeof process.exit);
	let code: number | undefined;
	await assert.rejects(main(argv), (error: Error) => {
		assert.ok(error instanceof ExitCalled, error.stack);
		code = error.code;
		return true;
	});
	return {
		code,
		out: out.mock.calls.map(([line]) => String(line)),
		err: err.mock.calls.map(([line]) => String(line)),
	};
}

test("atomic snapshots runs the snapshots command with its own arguments, this folder and the agent directory", async () => {
	const status = await atomic("snapshots", "status", "--json");
	assert.equal(status.code, 0, status.err.join("\n"));
	const report = JSON.parse(status.out.join("\n")) as {
		on: boolean;
		imageDir: string;
		baseCacheDir: string;
		worktree: boolean;
	};
	assert.equal(report.on, false);
	assert.equal(report.imageDir, join(root, "agent", "snapshot-images"));
	assert.equal(report.baseCacheDir, join(root, "agent", "snapshot-bases"));
	assert.equal(report.worktree, false);

	const flags = await atomic("snapshots", "status", "--json", "--snapshots", "--storage", "s3://bucket/prefix");
	assert.equal(flags.code, 0, flags.err.join("\n"));
	const flagged = JSON.parse(flags.out.join("\n")) as { on: boolean; source: string; storage: string };
	assert.deepEqual([flagged.on, flagged.source, flagged.storage], [true, "cli", "s3://bucket/prefix"]);

	const unknown = await atomic("snapshots", "frobnicate");
	assert.equal(unknown.code, 2);
	assert.match(unknown.err.join("\n"), /frobnicate/u);
});
