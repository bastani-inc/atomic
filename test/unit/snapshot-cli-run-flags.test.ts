import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotStatus } from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { restoreStdout } from "../../packages/coding-agent/src/core/output-guard.js";
import { main } from "../../packages/coding-agent/src/main.ts";

class ExitCalled extends Error {
	constructor(readonly code: number | string | null | undefined) {
		super(`process.exit(${code})`);
	}
}

/** Runs `atomic <args> --version` in this process: it reads its flags, prints the version and exits. */
async function runAtomicVersion(args: readonly string[]): Promise<void> {
	const exit = vi.spyOn(process, "exit").mockImplementation(((code) => {
		throw new ExitCalled(code);
	}) as typeof process.exit);
	const log = vi.spyOn(console, "log").mockImplementation(() => {});
	try {
		await assert.rejects(main(["--no-extensions", "--no-builtin-extensions", ...args, "--version"]), ExitCalled);
	} finally {
		exit.mockRestore();
		log.mockRestore();
	}
}

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	// A run without snapshot flags leaves this process without a command-line layer again.
	await runAtomicVersion([]);
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("the snapshot flags of an atomic run", () => {
	test("turn snapshots on or off over what the environment and settings say", async () => {
		const root = tempDir("atomic-run-on-off-");
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);

		await runAtomicVersion(["--snapshots"]);
		const on = await snapshotStatus({ cwd, agentDir, env: { ATOMIC_SNAPSHOTS: "0" } });
		assert.equal(on.on, true);
		assert.equal(on.source, "cli");

		await runAtomicVersion(["--no-snapshots"]);
		const off = await snapshotStatus({ cwd, agentDir, env: { ATOMIC_SNAPSHOTS: "1" } });
		assert.equal(off.on, false);
		assert.equal(off.source, "cli");

		await runAtomicVersion([]);
		const unset = await snapshotStatus({ cwd, agentDir, env: { ATOMIC_SNAPSHOTS: "1" } });
		assert.equal(unset.on, true);
		assert.equal(unset.source, "env", "a run without the flags leaves on and off to the environment");
	});

	test("turn snapshots on for an `atomic -p` run, which says once at startup that nothing is saved without a storage", async () => {
		const root = tempDir("atomic-run-print-open-");
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		const extension = join(root, "noop.ts");
		writeFileSync(
			extension,
			'export default (atomic) => { atomic.registerCommand("noop", { description: "does nothing", handler: async () => {} }); };\n',
		);
		vi.stubEnv("ATOMIC_CODING_AGENT_DIR", agentDir);
		for (const name of ["ATOMIC_SNAPSHOTS", "ATOMIC_SNAPSHOTS_STORAGE", "ATOMIC_SNAPSHOTS_SETTINGS_SOURCES"]) {
			vi.stubEnv(name, undefined);
		}
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		let printed: string[];
		try {
			await main([
				"-p",
				"--offline",
				"--no-mcp",
				"--no-session",
				"--no-extensions",
				"--no-builtin-extensions",
				"--snapshots",
				"-e",
				extension,
				"/noop",
			]);
		} finally {
			printed = errors.mock.calls.map(([line]) => String(line));
			restoreStdout();
			errors.mockRestore();
			vi.unstubAllEnvs();
		}
		const snapshotLines = printed.filter((line) => line.includes("snapshot"));
		assert.equal(snapshotLines.length, 1, snapshotLines.join("\n"));
		assert.match(
			snapshotLines[0]!,
			/^Warning: Snapshots are turned on by --snapshots, but no snapshot storage is set, so no snapshots are being saved \(no-storage\)\. /,
		);
	});
});
