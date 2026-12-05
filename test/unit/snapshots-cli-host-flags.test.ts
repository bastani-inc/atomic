import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ restore: [] as unknown[], init: [] as unknown[], unmount: [] as unknown[] }));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		restoreSnapshotInternal: async (options: unknown) => {
			calls.restore.push(options);
			return { status: "none" };
		},
		initSnapshotWorktreeInternal: async (options: unknown) => {
			calls.init.push(options);
			return { chain: "c1", base: { baseId: "b1" }, imagePath: "/img", mountPoint: "/mnt" };
		},
		resolveMountController: () => ({
			mount: async () => {},
			unmount: async (context: unknown) => {
				calls.unmount.push(context);
			},
		}),
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

describe("atomic snapshots flags a host passes", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-host-flags-"));
		calls.restore.length = 0;
		calls.init.length = 0;
		calls.unmount.length = 0;
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env,
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	it("restore reads --expect from a file and passes the head and generation checks", async () => {
		const record = { payload: "eyJnIjozfQ", signature: "c2ln" };
		await writeFile(join(tempDir, "record.json"), JSON.stringify(record));
		const result = await run([
			"restore",
			"--chain",
			"c1",
			"--generation",
			"3",
			"--expect",
			"record.json",
			"--expect-generation",
			"3",
			"--head-must-be",
			"4",
			"--skip-unacknowledged",
		]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(calls.restore.length, 1);
		const options = calls.restore[0] as Record<string, unknown>;
		assert.deepEqual(options.expect, record);
		assert.equal(options.generation, 3);
		assert.equal(options.expectGeneration, 3);
		assert.equal(options.headMustBe, 4);
		assert.equal(options.skipUnacknowledged, true);
	});

	it("an inline --expect value is still read as JSON, or as text", async () => {
		await run(["restore", "--chain", "c1", "--expect", '{"digest":"abc"}']);
		await run(["restore", "--chain", "c1", "--expect", "sha256:abc"]);
		assert.deepEqual(
			calls.restore.map((options) => (options as { expect: unknown }).expect),
			[{ digest: "abc" }, "sha256:abc"],
		);
	});

	it("restore --skip-unacknowledged without --head-must-be is a usage error", async () => {
		const result = await run(["restore", "--chain", "c1", "--generation", "1", "--skip-unacknowledged"]);
		assert.equal(result.code, 2);
		assert.match(result.stderr, /--skip-unacknowledged needs --head-must-be <n>/u);
		assert.equal(calls.restore.length, 0);
	});

	it("rollback passes --head-must-be and --expect-generation, and flag settings as flags", async () => {
		const result = await run([
			"rollback",
			"--chain",
			"c1",
			"--generation",
			"2",
			"--head-must-be",
			"5",
			"--expect-generation",
			"2",
			"--storage",
			"file:///tmp/store",
		]);
		assert.notEqual(result.code, 2, result.stderr);
		const options = calls.restore[0] as Record<string, unknown>;
		assert.equal(options.rollback, true);
		assert.equal(options.headMustBe, 5);
		assert.equal(options.expectGeneration, 2);
		assert.deepEqual(options.cli, { chain: "c1", storage: "file:///tmp/store" });
	});

	it("init takes the host's flags as command-line settings", async () => {
		const result = await run([
			"init",
			"--base",
			"b1",
			"--worktree",
			join(tempDir, "slot"),
			"--chain",
			"c1",
			"--mount-helper",
			"/run/helper.sock",
			"--expect",
			'{"payload":"x"}',
			"--expect-generation",
			"0",
			"--head-must-be",
			"0",
			"--storage",
			"file:///tmp/store",
		]);
		assert.equal(result.code, 0, result.stderr);
		const options = calls.init[0] as Record<string, unknown>;
		assert.deepEqual(options.expect, { payload: "x" });
		assert.equal(options.headMustBe, 0);
		assert.equal(options.expectGeneration, 0);
		assert.deepEqual(options.cli, { chain: "c1", storage: "file:///tmp/store", mountHelper: "/run/helper.sock" });
	});

	for (const flag of ["--head-must-be", "--expect-generation"]) {
		it(`init ${flag} other than 0 is a usage error`, async () => {
			const result = await run(["init", "--base", "b1", "--worktree", join(tempDir, "slot"), flag, "2"]);
			assert.equal(result.code, 2);
			assert.match(result.stderr, new RegExp(`${flag} on init must be 0`, "u"));
			assert.equal(calls.init.length, 0);
		});
	}

	it("detach asks the mount helper to detach the named image", async () => {
		const result = await run(["detach", "--image", "images/wt1.img", "--mount-helper", "/run/helper.sock", "--json"]);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), { detached: true, imagePath: join(tempDir, "images", "wt1.img") });
		assert.equal((calls.unmount[0] as { imagePath: string }).imagePath, join(tempDir, "images", "wt1.img"));
	});

	it("detach takes the helper from ATOMIC_SNAPSHOTS_MOUNT_HELPER", async () => {
		const result = await run(["detach", "--image", "wt1.img"], { ATOMIC_SNAPSHOTS_MOUNT_HELPER: "/run/helper.sock" });
		assert.equal(result.code, 0, result.stderr);
		assert.equal(calls.unmount.length, 1);
	});

	it("detach without a mount helper is a usage error that says how to name one", async () => {
		const result = await run(["detach", "--image", "wt1.img"]);
		assert.equal(result.code, 2);
		assert.match(result.stderr, /pass --mount-helper <socket> or set ATOMIC_SNAPSHOTS_MOUNT_HELPER/u);
		assert.equal(calls.unmount.length, 0);
	});
});
