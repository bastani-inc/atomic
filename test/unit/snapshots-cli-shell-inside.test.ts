/**
 * Restore and rollback detach the worktree's image to replace it, which a shell inside the worktree keeps busy. Run
 * there, they refuse at once and give the same command to run from the parent folder. `/proc` stands in for a mounted
 * worktree: it is a mount point on every Linux host.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";

let agentRoot: string;

beforeEach(async () => {
	agentRoot = await mkdtemp(join(tmpdir(), "atomic-cli-shell-inside-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(agentRoot, { recursive: true, force: true });
});

async function runInside(args: readonly string[], shellIn: string) {
	vi.spyOn(process, "cwd").mockReturnValue(shellIn);
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: shellIn,
		agentDir: join(agentRoot, "agent"),
		env: {},
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

const inside = (command: string) =>
	`Error (busy): Your shell is inside the worktree /proc, so its image can't be detached for this. Run it from outside instead: \`${command}\`.`;

describe.skipIf(process.platform !== "linux")("restore and rollback from a shell inside the worktree", () => {
	test("rollback of the folder the shell is in names it with --worktree", async () => {
		const run = await runInside(["rollback", "--generation", "2", "--chain", "c1"], "/proc");
		assert.deepEqual(run, {
			code: 1,
			out: [],
			err: [inside("cd / && atomic snapshots rollback --generation 2 --chain c1 --worktree /proc")],
		});
	});

	test("rollback into a folder the shell is inside names it with --into, and gives typed paths in full", async () => {
		const run = await runInside(
			["rollback", "--generation", "2", "--into", "/proc", "--image", "img/w.img"],
			"/proc/self",
		);
		assert.deepEqual(run.err, [
			inside("cd / && atomic snapshots rollback --generation 2 --image /proc/self/img/w.img --into /proc"),
		]);
	});

	test("restore into the folder the shell is in names it with --into", async () => {
		const run = await runInside(["restore", "--chain", "c1"], "/proc");
		assert.deepEqual(run.err, [inside("cd / && atomic snapshots restore --chain c1 --into /proc")]);
		const into = await runInside(["restore", "--into", "/proc", "--chain", "c1"], "/proc/self");
		assert.deepEqual(into.err, [inside("cd / && atomic snapshots restore --chain c1 --into /proc")]);
	});

	test("a folder that isn't a mount point, or a shell outside the folder, is not refused for this", async () => {
		const notMounted = await runInside(["rollback", "--generation", "2", "--chain", "c1"], agentRoot);
		assert.ok(
			!notMounted.err.some((line) => line.includes("Your shell is inside the worktree")),
			notMounted.err.join("\n"),
		);
		const gone = await runInside(["rollback", "--generation", "2", "--chain", "c1"], join(agentRoot, "gone"));
		assert.ok(!gone.err.some((line) => line.includes("Your shell is inside the worktree")), gone.err.join("\n"));
		vi.restoreAllMocks();
		const outside = await runInside(["restore", "--into", "/proc", "--chain", "c1"], agentRoot);
		assert.ok(
			!outside.err.some((line) => line.includes("Your shell is inside the worktree")),
			outside.err.join("\n"),
		);
		vi.restoreAllMocks();
		const rollbackOutside = await runInside(["rollback", "--generation", "2", "--worktree", "/proc"], agentRoot);
		assert.ok(
			!rollbackOutside.err.some((line) => line.includes("Your shell is inside the worktree")),
			rollbackOutside.err.join("\n"),
		);
	});

	test("with --json the refusal is a busy error that running again won't fix", async () => {
		const run = await runInside(["rollback", "--generation", "2", "--json"], "/proc");
		assert.equal(run.code, 1);
		assert.deepEqual(JSON.parse(run.out.join("\n")), {
			error: {
				code: "busy",
				message:
					"Your shell is inside the worktree /proc, so its image can't be detached for this. Run it from outside instead: `cd / && atomic snapshots rollback --generation 2 --json --worktree /proc`.",
				retryable: false,
			},
		});
	});

	test("a value that names a file in the shell's folder, after an option that isn't a path, is kept as typed", async () => {
		const run = await runInside(["rollback", "--generation", "2", "--chain", "version"], "/proc");
		assert.deepEqual(run.err, [
			inside("cd / && atomic snapshots rollback --generation 2 --chain version --worktree /proc"),
		]);
	});
});
