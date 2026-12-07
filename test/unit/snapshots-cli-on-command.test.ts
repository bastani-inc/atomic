/**
 * `atomic snapshots on`: what it writes and prints, with the storage check and the mount check stood in for, so each
 * outcome of those checks can be set.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const stubs = vi.hoisted(() => ({
	probe: undefined as unknown,
	openError: undefined as Error | undefined,
	opened: 0,
	closed: 0,
	mountCalls: [] as unknown[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.js", () => ({
	checkSnapshotMounting: async (options: unknown) => {
		stubs.mountCalls.push(options);
		return { ok: true, ms: 2, message: "mounted a test image" };
	},
}));

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	return {
		...actual,
		openSnapshotObjectStore: async () => {
			if (stubs.openError !== undefined) throw stubs.openError;
			stubs.opened += 1;
			return {
				close: async () => {
					stubs.closed += 1;
				},
			};
		},
		probeSnapshotStorage: async () => stubs.probe,
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

const MOUNTED = "Mount check: ok (2 ms) - mounted a test image";
const CHECK_AGAIN = "Check again with `atomic snapshots status --check`.";

describe("atomic snapshots on", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let storage: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-snapshots-on-"));
		cwd = join(root, "work");
		agentDir = join(root, "agent");
		storage = pathToFileURL(join(root, "store")).href;
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		stubs.probe = { ok: true, latencyMs: 1, message: "wrote and read the check record" };
		stubs.openError = undefined;
		stubs.opened = 0;
		stubs.closed = 0;
		stubs.mountCalls.length = 0;
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const on = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(["on", ...args], {
			cwd,
			agentDir,
			env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
		});
		return { code, out, err };
	};
	const globalSnapshots = () =>
		existsSync(join(agentDir, "settings.json"))
			? (JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")) as { snapshots?: unknown }).snapshots
			: undefined;
	const checking = () =>
		`Checking that this machine can mount a worktree image in "${join(agentDir, "snapshot-images")}"${process.platform === "win32" ? " (about 10 seconds on Windows)" : ""}...`;

	it("checks that it can write to the storage it turned on, and closes it", async () => {
		assert.deepEqual(await on(["--storage", storage]), {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${storage}).`, MOUNTED],
			err: [checking()],
		});
		assert.deepEqual([stubs.opened, stubs.closed], [1, 1]);
		assert.deepEqual(globalSnapshots(), { on: true, storage });
	});

	it("still turns snapshots on, and warns with the reason, when the storage check fails or the storage won't open", async () => {
		stubs.probe = { ok: false, latencyMs: 1, message: "The storage refused the write." };
		assert.deepEqual(await on(["--storage", storage]), {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${storage}).`, MOUNTED],
			err: [
				`Warning: Atomic can't use this storage yet, so nothing is saved until it can: The storage refused the write. ${CHECK_AGAIN}`,
				checking(),
			],
		});
		assert.equal(stubs.closed, 1, "the store is closed after a failed check");

		stubs.openError = new Error("The storage didn't answer.");
		assert.deepEqual((await on(["--storage", storage])).err, [
			`Warning: Atomic can't use this storage yet, so nothing is saved until it can: The storage didn't answer. ${CHECK_AGAIN}`,
			checking(),
		]);
		assert.deepEqual(globalSnapshots(), { on: true, storage });
	});

	it("leaves the mount check to a mount helper when one is set, without saying it is checking", async () => {
		const result = await on(["--storage", storage], { ATOMIC_SNAPSHOTS_MOUNT_HELPER: "/usr/local/bin/mount-helper" });
		assert.deepEqual(result, {
			code: 0,
			out: [`Snapshots turned on in global settings (storage: ${storage}).`, MOUNTED],
			err: [],
		});
		assert.deepEqual(stubs.mountCalls, [
			{ imageDir: join(agentDir, "snapshot-images"), mountHelper: "/usr/local/bin/mount-helper" },
		]);
	});

	it("without --storage uses the storage the environment sets, names where it comes from, and writes only on: true", async () => {
		assert.deepEqual((await on([], { ATOMIC_SNAPSHOTS_STORAGE: storage })).out, [
			`Snapshots turned on in global settings (storage: ${storage}, from environment variable).`,
			MOUNTED,
		]);
		assert.deepEqual(globalSnapshots(), { on: true });
	});

	it("without any storage turns nothing on, and says how to set storage, even when the environment turns snapshots on", async () => {
		assert.deepEqual(await on([], { ATOMIC_SNAPSHOTS: "1" }), {
			code: 1,
			out: [],
			err: [
				"Snapshots weren't turned on. No snapshot storage is set (no-storage). Set an az://, s3://, gs://, or file:// URL with ATOMIC_SNAPSHOTS_STORAGE=<url>. Other ways to set it: `atomic snapshots on --storage <url>` (snapshots.storage in settings.json); --snapshots-storage <url>; the SDK option snapshots.storage; or the RPC command set_snapshots. See https://docs.bastani.ai/worktree-snapshots/cloud-storage",
			],
		});
		assert.equal(globalSnapshots(), undefined);
		assert.deepEqual([stubs.opened, stubs.mountCalls.length], [0, 0]);
	});

	it("saves the setting while the environment keeps snapshots off, checks no storage, and ends with what applies", async () => {
		stubs.probe = { ok: false, latencyMs: 1, message: "The storage refused the write." };
		assert.deepEqual(await on(["--storage", storage], { ATOMIC_SNAPSHOTS: "0" }), {
			code: 0,
			out: [
				`Saved snapshots on in global settings (storage: ${storage}). ATOMIC_SNAPSHOTS=0 in this shell keeps snapshots off here; unset it to use the setting.`,
				MOUNTED,
				"Snapshots: off (environment variable)",
			],
			err: [checking()],
		});
		assert.equal(stubs.opened, 0);
		assert.deepEqual(globalSnapshots(), { on: true, storage });
	});

	it("writes global settings when the settings sources leave out only project settings", async () => {
		const result = await on(["--storage", storage], { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "global" });
		assert.deepEqual(
			[result.code, result.out[0]],
			[0, `Snapshots turned on in global settings (storage: ${storage}).`],
		);
		assert.deepEqual(globalSnapshots(), { on: true, storage });
	});

	it("writes project settings when the settings sources leave out only global settings", async () => {
		const result = await on(["--project", "--storage", storage], { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "project" });
		assert.deepEqual(
			[result.code, result.out[0]],
			[0, `Snapshots turned on in project settings (storage: ${storage}).`],
		);
		assert.deepEqual(
			(JSON.parse(readFileSync(join(cwd, ".atomic", "settings.json"), "utf8")) as { snapshots?: unknown }).snapshots,
			{ on: true, storage },
		);
	});

	it("doesn't take the storage from the settings of a project that isn't trusted", async () => {
		await mkdir(join(cwd, ".atomic"), { recursive: true });
		writeFileSync(join(cwd, ".atomic", "settings.json"), JSON.stringify({ snapshots: { storage } }));
		const result = await on([]);
		assert.equal(result.code, 1);
		assert.match(result.err[0] ?? "", /^Snapshots weren't turned on\. No snapshot storage is set \(no-storage\)\./u);
		assert.equal(globalSnapshots(), undefined);
	});
});
