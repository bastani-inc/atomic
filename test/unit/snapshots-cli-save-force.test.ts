import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const saves = vi.hoisted(() => ({
	options: [] as Record<string, unknown>[],
	outcomes: [] as unknown[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		saveSnapshotInternal: async (options: Record<string, unknown>) => {
			saves.options.push(options);
			return saves.outcomes.shift();
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const SAVED = {
	saved: true,
	partial: false,
	snapshotId: "s1",
	chain: "c1",
	generation: 2,
	engine: "content",
	uploadedBytes: 0,
	omitted: [],
	notPreserved: [],
	ms: 1,
};

describe("atomic snapshots save --force", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-save-force-"));
	});

	afterEach(async () => {
		saves.options = [];
		saves.outcomes = [];
		await rm(tempDir, { recursive: true, force: true });
	});

	const run = async (args: string[]) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env: {},
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	it("gives a Windows folder that wouldn't refuse new files in the JSON report, and as a warning otherwise", async () => {
		const unprotectedFolder = { folder: "C:\\work\\repo", reason: "icacls exited 5: Access is denied." };
		saves.outcomes.push({ ...SAVED, unprotectedFolder });
		const json = await run(["save", "--json"]);
		assert.equal(json.code, 0);
		assert.deepEqual(JSON.parse(json.stdout).unprotectedFolder, unprotectedFolder);

		saves.outcomes.push({ ...SAVED, unprotectedFolder });
		const text = await run(["save"]);
		assert.equal(
			text.stderr,
			'Warning: Windows wouldn\'t make "C:\\work\\repo" refuse new files while the worktree is detached (icacls exited 5: Access is denied.), so a program can still write there while a save has it detached; the save then keeps what it finds beside the worktree and says so.',
		);
	});

	it("warns once that programs using the worktree will fail their writes, then saves with force", async () => {
		saves.outcomes.push(SAVED);

		const result = await run(["save", "--force", "--json"]);

		assert.equal(result.code, 0);
		assert.equal(
			result.stderr,
			"--force: where this save detaches the worktree (on Windows without a shadow copy, or on macOS when the image folder can't clone files), it detaches it even if programs are using it, and those programs lose their open files and fail their writes." +
				" A save from a clone, a shadow copy or a quick copy doesn't detach the worktree, so --force changes nothing there.",
		);
		assert.equal(JSON.parse(result.stdout).saved, true);
		assert.deepEqual(
			saves.options.map((options) => options.force),
			[true],
		);
	});

	it("keeps force when a save without a quick copy is retried by detaching the image", async () => {
		saves.outcomes.push(
			{
				saved: false,
				omitted: [],
				error: new SnapshotError({ code: "no-quick-copy", message: "no quick copy here" }),
				ms: 1,
			},
			SAVED,
		);

		const result = await run(["save", "--force"]);

		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(
			saves.options.map((options) => [options.reason, options.force]),
			[
				["manual", true],
				["release", true],
			],
		);
	});

	it("names the programs a forced save cut off", async () => {
		saves.outcomes.push({ ...SAVED, forcedWhileInUse: ["node.exe (pid 4396)", "ping.exe (pid 5784)"] });

		const result = await run(["save", "--force"]);

		assert.equal(result.code, 0);
		assert.equal(
			result.stderr.split("\n")[1],
			"--force detached the worktree while these programs used it; they lost their open files: node.exe (pid 4396), ping.exe (pid 5784).",
		);
	});

	it("saves without force, and without the warning, when --force is not given", async () => {
		saves.outcomes.push(SAVED);

		const result = await run(["save"]);

		assert.equal(result.code, 0);
		assert.equal(result.stderr, "");
		assert.equal(saves.options[0]?.force, undefined);
	});
});
