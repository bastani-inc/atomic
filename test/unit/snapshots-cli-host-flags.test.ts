import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { resolveSnapshotLocalPath } from "../../packages/coding-agent/src/core/snapshot-storage/config.js";
import { parseSnapshotStorageUrl } from "../../packages/coding-agent/src/core/snapshot-storage/url.ts";
import { commandInFolder, quoteShellWord } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { bunExecutable } from "../helpers/runtime.ts";

/** A local storage URL as the settings resolver writes it, on this platform: what a suggested command names. */
const SRV_STORE = parseSnapshotStorageUrl(pathToFileURL(resolve("/srv/store")).href).canonicalUrl;

const calls = vi.hoisted(() => ({
	restore: [] as unknown[],
	rollback: [] as unknown[],
	init: [] as unknown[],
	save: [] as unknown[],
	fork: [] as unknown[],
}));
/** What the stubbed restore reports, when a test sets it. */
const restoreOutcome = vi.hoisted(() => ({ report: undefined as unknown }));
/** What the stubbed fork reports about mounting the new chain. */
const forkOutcome = vi.hoisted(() => ({ restored: undefined as unknown }));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		restoreSnapshotInternal: async (options: unknown) => {
			calls.restore.push(options);
			return (
				restoreOutcome.report ?? { status: "current", snapshotId: "s1", chain: "c1", generation: 1, baseId: "b1" }
			);
		},
		rollbackSnapshotInternal: async (options: unknown) => {
			calls.rollback.push(options);
			return { status: "current", snapshotId: "s1", chain: "c1", generation: 1, baseId: "b1" };
		},
		initSnapshotWorktreeInternal: async (options: unknown) => {
			calls.init.push(options);
			return { chain: "c1", base: { baseId: "b1" }, imagePath: "/img", mountPoint: "/mnt" };
		},
		forkSnapshotInternal: async (options: unknown) => {
			calls.fork.push(options);
			return {
				chain: "c2",
				generation: 1,
				snapshotId: "s1",
				baseId: "b1",
				forkedFrom: { chain: "c1", generation: 3, snapshotId: "s0" },
				ms: 0,
				...(forkOutcome.restored !== undefined ? { restored: forkOutcome.restored } : {}),
			};
		},
		saveSnapshotInternal: async (options: unknown) => {
			calls.save.push(options);
			return {
				saved: false,
				omitted: [],
				error: new actual.SnapshotError({ code: "io", message: "stub", retryable: false }),
				ms: 0,
			};
		},
	};
});

const { FORK_MOUNT_PATH_OPTIONS, runSnapshotsCommand } = await import(
	"../../packages/coding-agent/src/cli/snapshots-command.js"
);
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

describe("atomic snapshots host: the flags a host passes", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-host-flags-"));
		calls.restore.length = 0;
		calls.rollback.length = 0;
		calls.init.length = 0;
		calls.save.length = 0;
		calls.fork.length = 0;
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	const run = async (args: string[], env: NodeJS.ProcessEnv = {}) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(["host", ...args], {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env,
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	it("a wake of a chain with nothing stored exits 0 when the host expects no head, and refuses with no-chain otherwise", async () => {
		restoreOutcome.report = { status: "none", chain: "c1" };
		try {
			const wake = ["restore", "--chain", "c1", "--into", join(tempDir, "slot"), "--storage", "file:///tmp/store"];
			assert.deepEqual(await run([...wake, "--head-must-be", "0"]), {
				code: 0,
				stdout: "no snapshots found for chain c1",
				stderr: "",
			});
			const unexpected = await run(wake);
			assert.equal(unexpected.code, 1);
			assert.match(unexpected.stderr, /^Error \(no-chain\): Chain c1 has no snapshots in /u);
		} finally {
			restoreOutcome.report = undefined;
		}
	});

	it("each base step refuses the options of the other steps with exit 2, before anything runs", async () => {
		const handle = ["--handle", '"h-1"'];
		// [the step and its arguments, the option it refuses]
		const cases: [string[], string][] = [
			[["publish", ...handle, "--image", "/srv/images/b.img"], "--image"],
			[["release", ...handle, "--image", "/srv/images/b.img"], "--image"],
			[["fetch", "base-1", "--image", "/srv/images/b.img"], "--image"],
			[["publish", ...handle, "--mount-helper-image-dir", "/srv/images"], "--mount-helper-image-dir"],
			[["release", ...handle, "--mount-helper-image-dir", "/srv/images"], "--mount-helper-image-dir"],
			[["checkpoint", "--image", "/srv/images/b.img", ...handle], "--handle"],
			[["fetch", "base-1", ...handle], "--handle"],
			[["release", ...handle, "--repo-url", "https://example.com/r.git"], "--repo-url"],
			[["checkpoint", "--image", "/srv/images/b.img", "--scan-secrets-file", "scan.json"], "--scan-secrets-file"],
			[["release", ...handle, "--scan-secrets-file", "scan.json"], "--scan-secrets-file"],
		];
		for (const [args, option] of cases) {
			const result = await run(args);
			assert.equal(result.code, 2, args.join(" "));
			assert.ok(
				result.stderr.startsWith(`Error: Unknown option for "atomic snapshots host ${args[0]}": ${option}.`),
				`${args.join(" ")}\n${result.stderr}`,
			);
		}
	});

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
		const options = calls.rollback[0] as Record<string, unknown>;
		assert.equal(options.generation, 2);
		assert.equal(options.snapshotId, undefined);
		assert.equal(options.headMustBe, 5);
		assert.equal(options.expectGeneration, 2);
		assert.deepEqual(options.cli, { chain: "c1", storage: "file:///tmp/store" });
	});

	it("rollback, host or not, refuses --generation with --snapshot instead of picking one", async () => {
		const both = ["rollback", "--chain", "c1", "--generation", "2", "--snapshot", "snap-1"];
		const stderr: string[] = [];
		const plainCode = await runSnapshotsCommand(both, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env: {},
			stdout: () => {},
			stderr: (line) => stderr.push(line),
		});
		const host = await run(both);
		for (const [code, text] of [
			[plainCode, stderr.join("\n")],
			[host.code, host.stderr],
		] as const) {
			assert.equal(code, 2, text);
			assert.match(text, /takes --generation <n> or --snapshot <id>, not both/u);
		}
		assert.equal(calls.rollback.length, 0);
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
			"--mount-helper-image-dir",
			"/srv/images",
			"--mount-helper-slot-dir",
			"/srv/slots",
		]);
		assert.equal(result.code, 0, result.stderr);
		const options = calls.init[0] as Record<string, unknown>;
		assert.deepEqual(options.expect, { payload: "x" });
		assert.equal(options.headMustBe, 0);
		assert.equal(options.expectGeneration, 0);
		// Path options are made absolute from the folder the command ran in (a drive letter on Windows).
		assert.deepEqual(options.cli, {
			chain: "c1",
			storage: "file:///tmp/store",
			mountHelper: resolve("/run/helper.sock"),
			mountHelperImageDir: resolve("/srv/images"),
			mountHelperSlotDir: resolve("/srv/slots"),
		});
	});

	it("restore --attach-disk passes the disk's image and the record, and no worktree folder", async () => {
		await run([
			"restore",
			"--chain",
			"c1",
			"--attach-disk",
			"--image",
			"/images/disk-1.img",
			"--expect",
			'{"v":1}',
			"--expect-generation",
			"3",
		]);
		const recorded = calls.restore.at(-1) as Record<string, unknown>;
		assert.equal(recorded.attachDisk, true);
		assert.equal(recorded.imagePath, "/images/disk-1.img");
		assert.deepEqual(recorded.expect, { v: 1 });
		assert.equal(recorded.into, undefined);
	});

	it("restore --attach-disk with --into, or without --image or --expect, is a usage error before anything runs", async () => {
		for (const [args, message] of [
			[
				["--into", join(tempDir, "slot"), "--image", "/images/d.img", "--expect", "{}"],
				/--attach-disk attaches a virtual machine's disk, with no worktree folder: leave out --into/u,
			],
			[["--expect", "{}"], /--attach-disk needs --image/u],
			[["--image", "/images/d.img"], /--attach-disk needs --expect/u],
		] as const) {
			const result = await run(["restore", "--chain", "c1", "--attach-disk", ...args]);
			assert.equal(result.code, 2, args.join(" "));
			assert.match(result.stderr, message, args.join(" "));
		}
		assert.deepEqual(calls.restore, []);
	});

	it("init, save, restore and rollback take the document's and the base store's key files, given in full from where they ran", async () => {
		for (const command of [
			["init", "--base", "b1", "--worktree", join(tempDir, "slot")],
			["save", "--worktree", join(tempDir, "slot")],
			["restore", "--into", join(tempDir, "slot")],
			["rollback", "--generation", "1", "--worktree", join(tempDir, "slot")],
		]) {
			const result = await run([
				...command,
				"--encryption-key-file",
				"keys/snapshot.key",
				"--base-encryption-key-file",
				"keys/base.key",
			]);
			const recorded = calls[command[0] as keyof typeof calls].at(-1) as { cli?: Record<string, unknown> };
			assert.ok(recorded, `${command[0]} ran: ${result.stderr}`);
			assert.deepEqual(
				recorded.cli?.encryption,
				{ mode: "aes-256-gcm", keyFile: resolve(tempDir, "keys/snapshot.key") },
				command[0],
			);
			assert.deepEqual(
				recorded.cli?.baseEncryption,
				{ mode: "aes-256-gcm", keyFile: resolve(tempDir, "keys/base.key") },
				command[0],
			);
		}
	});

	it("a sleep save and a wake pass the memory key file and ID, and the wake's memory folder, given in full from where they ran", async () => {
		const id = `mem-${"b".repeat(32)}`;
		await run([
			"save",
			"--worktree",
			join(tempDir, "slot"),
			"--sleep",
			"--memory-encryption-key-file",
			"keys/memory.key",
			"--memory-snapshot",
			id,
		]);
		assert.deepEqual((calls.save.at(-1) as { memory?: unknown }).memory, {
			keyFile: resolve(tempDir, "keys/memory.key"),
			snapshotId: id,
		});
		await run([
			"restore",
			"--into",
			join(tempDir, "slot"),
			"--memory-into",
			"woken.memory",
			"--memory-encryption-key-file",
			"keys/memory.key",
		]);
		assert.deepEqual((calls.restore.at(-1) as { memory?: unknown }).memory, {
			into: resolve(tempDir, "woken.memory"),
			keyFile: resolve(tempDir, "keys/memory.key"),
		});
	});

	it("restore --attach-disk with --memory-into passes both: the memory goes where the helper starts the machine from", async () => {
		const id = `mem-${"c".repeat(32)}`;
		const result = await run([
			"restore",
			"--chain",
			"c1",
			"--attach-disk",
			"--image",
			"/images/vm-1.img",
			"--expect",
			'{"v":1}',
			"--memory-into",
			"/images/vm-1.memory",
			"--memory-encryption-key-file",
			"keys/memory.key",
			"--memory-snapshot",
			id,
		]);
		const recorded = calls.restore.at(-1) as Record<string, unknown> | undefined;
		assert.ok(recorded, result.stderr);
		assert.equal(recorded.attachDisk, true);
		assert.equal(recorded.imagePath, "/images/vm-1.img");
		assert.equal(recorded.into, undefined);
		assert.deepEqual(recorded.memory, {
			into: resolve(tempDir, "/images/vm-1.memory"),
			keyFile: resolve(tempDir, "keys/memory.key"),
			snapshotId: id,
		});
	});

	it("--sleep or --memory-into without the memory key, or a key or an ID without them, is a usage error before anything runs", async () => {
		for (const [args, message] of [
			[
				["save", "--sleep"],
				/--sleep needs --memory-encryption-key-file on "atomic snapshots host save": a memory image is always encrypted under a key of its own/u,
			],
			[["save", "--memory-encryption-key-file", "k"], /--memory-encryption-key-file needs --sleep/u],
			[
				["restore", "--chain", "c1", "--memory-snapshot", `mem-${"c".repeat(32)}`],
				/--memory-snapshot needs --memory-into/u,
			],
			[["restore", "--chain", "c1", "--memory-into", "m"], /--memory-into needs --memory-encryption-key-file/u],
			[
				["save", "--sleep", "--memory-encryption-key-file", "k", "--memory-snapshot", "mem-NOT-HEX"],
				/--memory-snapshot "mem-NOT-HEX" isn't a memory image ID: it must be "mem-" and 32 lowercase hexadecimal digits/u,
			],
			[
				[
					"restore",
					"--chain",
					"c1",
					"--memory-into",
					"m",
					"--memory-encryption-key-file",
					"k",
					"--memory-snapshot",
					"abc",
				],
				/--memory-snapshot "abc" isn't a memory image ID/u,
			],
		] as const) {
			const result = await run([...args]);
			assert.equal(result.code, 2, args.join(" "));
			assert.match(result.stderr, message, args.join(" "));
		}
		assert.deepEqual(calls.save, []);
		assert.deepEqual(calls.restore, []);
	});

	for (const flag of ["--head-must-be", "--expect-generation"]) {
		it(`init ${flag} other than 0 is a usage error`, async () => {
			const result = await run(["init", "--base", "b1", "--worktree", join(tempDir, "slot"), flag, "2"]);
			assert.equal(result.code, 2);
			assert.match(result.stderr, new RegExp(`${flag} on init must be 0`, "u"));
			assert.equal(calls.init.length, 0);
		});
	}

	const EXPECT_BASE = ["--expect-base", "base-1", "--expect-raw-sha256", "a".repeat(64)];

	it("init, restore and rollback pass the base the host expects", async () => {
		await run(["init", "--base", "base-1", "--worktree", join(tempDir, "slot"), ...EXPECT_BASE]);
		await run(["restore", "--chain", "c1", ...EXPECT_BASE, "--expect-compact-sha256", "b".repeat(64)]);
		await run(["rollback", "--chain", "c1", "--generation", "1", ...EXPECT_BASE]);
		const expected = { baseId: "base-1", rawSha256: "a".repeat(64) };
		assert.deepEqual((calls.init[0] as Record<string, unknown>).expectBase, expected);
		assert.deepEqual((calls.restore[0] as Record<string, unknown>).expectBase, {
			...expected,
			compactSha256: "b".repeat(64),
		});
		assert.deepEqual((calls.rollback[0] as Record<string, unknown>).expectBase, expected);
	});

	it("--expect-base without --expect-raw-sha256 is a usage error", async () => {
		const result = await run(["restore", "--chain", "c1", "--expect-base", "base-1"]);
		assert.equal(result.code, 2);
		assert.match(result.stderr, /needs --expect-base <baseId> and --expect-raw-sha256 <hex> together/u);
		assert.equal(calls.restore.length, 0);
	});

	it("host restore says what the mount helper found apart from the memory image Atomic wrote, which attach-disk doesn't name", async () => {
		const memory = {
			snapshotId: `mem-${"d".repeat(32)}`,
			keyId: "af794d8c2307fe97",
			storedBytes: 1024,
			files: [{ name: "memory-ranges", bytes: 4096 }],
		};
		// The folder as the command resolves it from where it ran: on Windows, on that drive.
		const into = resolve(tempDir, "/images/vm-1.memory");
		const args = [
			"restore",
			"--chain",
			"c1",
			"--attach-disk",
			"--image",
			"/images/vm-1.img",
			"--expect",
			'{"v":1}',
			"--memory-into",
			"/images/vm-1.memory",
			"--memory-encryption-key-file",
			"memory.key",
		];
		try {
			for (const [resumesFromMemory, said] of [
				[
					true,
					`The mount helper attached /images/vm-1.img as a virtual machine's disk; the machine resumes from a memory snapshot the helper also verified. attach-disk doesn't name that snapshot, so this doesn't say it's the memory image Atomic wrote into ${into}.`,
				],
				[
					false,
					`The mount helper attached /images/vm-1.img as a virtual machine's disk; the machine boots the disk, with no memory snapshot. The helper didn't use the memory image Atomic wrote into ${into}.`,
				],
			] as const) {
				restoreOutcome.report = {
					status: "current",
					snapshotId: "s1",
					chain: "c1",
					generation: 1,
					baseId: "b1",
					memory,
					attachedDisk: { resumesFromMemory },
				};
				const result = await run(args);
				assert.equal(result.code, 0, result.stderr);
				assert.deepEqual(result.stdout.trim().split("\n"), [
					`restored memory image ${memory.snapshotId} into ${into} (1 files, 1.0 KiB stored, key ID af794d8c2307fe97)`,
					"current s1 (generation 1, base b1)",
					said,
				]);
			}
		} finally {
			restoreOutcome.report = undefined;
		}
	});

	it("host restore --json gives a mount helper's own refusal code as helperCode, beside Atomic's code", async () => {
		restoreOutcome.report = {
			status: "conversation-only",
			why: "error",
			message: "The disk belongs to another document.",
			error: new SnapshotError({
				code: "io",
				message: "The disk belongs to another document.",
				retryable: false,
				helperCode: "other-document",
			}),
		};
		try {
			const result = await run(["restore", "--chain", "c1", "--json"]);
			assert.equal(result.code, 1);
			assert.deepEqual(JSON.parse(result.stdout), {
				error: {
					code: "io",
					message: "The disk belongs to another document.",
					retryable: false,
					helperCode: "other-document",
				},
			});
		} finally {
			restoreOutcome.report = undefined;
		}
	});

	it("host restore reports a restore that couldn't mount as an error, as every refusal is", async () => {
		restoreOutcome.report = {
			status: "conversation-only",
			why: "error",
			message: "Mount helper said it can't attach.",
			error: new SnapshotError({ code: "io", message: "Mount helper said it can't attach.", retryable: false }),
		};
		try {
			const result = await run(["restore", "--chain", "c1", "--json"]);
			assert.equal(result.code, 1);
			assert.deepEqual(JSON.parse(result.stdout), {
				error: { code: "io", message: "Mount helper said it can't attach.", retryable: false },
			});
		} finally {
			restoreOutcome.report = undefined;
		}
	});

	it("host restore doesn't fork, and says which command does", async () => {
		for (const fork of [
			["restore", "--from-chain", "c1", "--new-chain", "--head-must-be", "99", "--expect-generation", "98"],
			["restore", "--from-chain", "c1", "--new-chain", "--expect", '{"digest":"abc"}'],
			["restore", "--new-chain"],
		]) {
			const result = await run(fork);
			assert.equal(result.code, 2, fork.join(" "));
			assert.equal(
				result.stderr,
				`Error: Unknown option for "atomic snapshots host restore": ${fork[1]}. It doesn't fork a chain; to start a new chain from a stored generation, run "atomic snapshots fork --from-chain <chain-id>". Run "atomic snapshots host --help" for usage.`,
			);
		}
		assert.deepEqual(calls.fork, []);
	});

	it("save passes --head-must-be and the helper's folders", async () => {
		await run([
			"save",
			"--chain",
			"c1",
			"--head-must-be",
			"4",
			"--mount-helper-image-dir",
			"/srv/images",
			"--mount-helper-slot-dir",
			"/srv/slots",
			"--json",
		]);
		const options = calls.save[0] as Record<string, unknown>;
		assert.equal(options.headMustBe, 4);
		assert.deepEqual(options.cli, {
			chain: "c1",
			mountHelperImageDir: resolve("/srv/images"),
			mountHelperSlotDir: resolve("/srv/slots"),
		});
	});
});

describe("atomic snapshots without host: the user commands", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-user-flags-"));
		calls.restore.length = 0;
		calls.rollback.length = 0;
		calls.init.length = 0;
		calls.save.length = 0;
		calls.fork.length = 0;
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	const run = async (args: string[]) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	/** The host options, each with a value it would take. */
	const HOST_OPTIONS: readonly (readonly [string, ...string[]])[] = [
		["--expect", '{"digest":"abc"}'],
		["--expect-generation", "1"],
		["--head-must-be", "1"],
		["--skip-unacknowledged"],
		["--expect-base", "base-1"],
		["--expect-raw-sha256", "a".repeat(64)],
		["--expect-compact-sha256", "b".repeat(64)],
		["--scan-secrets-file", "scan.json"],
		["--encryption-key-file", "snapshot.key"],
		["--base-encryption-key-file", "base.key"],
		["--json-events"],
		["--turn", "t1"],
		["--helper-base-id", "hb1"],
		["--mount-helper-image-dir", "/images"],
		["--mount-helper-slot-dir", "/slots"],
		["--attach-disk"],
		["--sleep"],
		["--memory-into", "/memory"],
		["--memory-encryption-key-file", "memory.key"],
		["--memory-snapshot", `mem-${"a".repeat(32)}`],
	];
	const COMMANDS: readonly (readonly string[])[] = [
		["init", "--base", "b1"],
		["save"],
		["restore", "--chain", "c1"],
		["rollback", "--chain", "c1", "--generation", "1"],
	];

	it("refuse every host option with exit 2 and the host command to use, before anything runs", async () => {
		for (const command of COMMANDS) {
			for (const option of HOST_OPTIONS) {
				const args = [...command, ...option];
				const result = await run(args);
				assert.equal(result.code, 2, args.join(" "));
				assert.equal(
					result.stderr,
					`Error: ${option[0]} is a host option. Use "atomic snapshots host ${command[0]} …"`,
					args.join(" "),
				);
			}
		}
		assert.deepEqual(calls, { restore: [], rollback: [], init: [], save: [], fork: [] });
	});

	it("have no other spelling for the host commands", async () => {
		for (const args of [
			["base", "checkpoint", "--image", "/images/a.img"],
			["base", "publish", "--handle", '"h"'],
			["base", "release", "--handle", '"h"'],
			["base", "fetch", "base-1"],
			["base", "ensure", "base-1"],
			["base", "seed", "base-1"],
			["base", "verify"],
			["detach", "--image", "/images/a.img"],
		]) {
			const result = await run(args);
			assert.equal(result.code, 2, args.join(" "));
			assert.match(
				result.stderr,
				/^Error: Unknown (snapshots subcommand|"atomic snapshots base" action) /u,
				args.join(" "),
			);
		}
	});

	it("--help names no host command or host option, and host --help names every host command", async () => {
		const user = (await run(["--help"])).stdout;
		assert.doesNotMatch(user, /\bhost (checkpoint|publish|release|fetch|ensure|seed|verify|detach)\b/u);
		for (const [option] of HOST_OPTIONS) assert.ok(!user.includes(option), option);
		const host = (await run(["host", "--help"])).stdout;
		for (const verb of [
			"checkpoint",
			"publish",
			"release",
			"fetch",
			"ensure",
			"seed",
			"verify",
			"detach",
			"init",
			"save",
			"restore",
			"rollback",
		]) {
			assert.match(host, new RegExp(`^ {2}atomic snapshots host ${verb} `, "mu"), verb);
		}
		for (const verb of ["unknown-verb", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
			const result = await run(["host", verb]);
			assert.equal(result.code, 2, verb);
			assert.equal(
				result.stderr,
				`Error: Unknown snapshots host command "${verb}". Run "atomic snapshots host --help" for usage.`,
			);
		}
	});
});

describe("atomic snapshots fork and restore --from-chain: a fork that can't be mounted", () => {
	let tempDir: string;
	const startedIn = process.cwd();

	beforeEach(async () => {
		// The folder as this process sees it after a chdir (macOS reaches tmpdir() through a link).
		tempDir = await realpath(await mkdtemp(join(tmpdir(), "atomic-snap-fork-mount-")));
		calls.fork.length = 0;
		calls.restore.length = 0;
		forkOutcome.restored = {
			status: "conversation-only",
			why: "error",
			message: "The mount helper can't be reached.",
			error: { code: "io" },
		};
	});

	afterEach(async () => {
		process.chdir(startedIn);
		await rm(tempDir, { recursive: true, force: true });
		forkOutcome.restored = undefined;
	});

	const run = async (args: string[], cwd = tempDir) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir: join(tempDir, "agent"),
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	/** The words of the `atomic snapshots restore WORDS` command a refusal prints to run from `folder`. */
	function printedMount(stderr: string, folder: string): string[] {
		const run = `Fix that, then run \`${commandInFolder(folder, "atomic snapshots ")}`;
		const at = stderr.indexOf(run);
		assert.ok(at >= 0 && stderr.endsWith("`."), stderr);
		return stderr.slice(at + run.length, -2).split(" ");
	}

	it("fails with exit 1, says the chain was published, and how to mount it", async () => {
		const into = join(tempDir, "copy");
		for (const args of [
			["fork", "--from-chain", "c1", "--into", into, "--storage", SRV_STORE],
			["restore", "--from-chain", "c1", "--new-chain", "--into", into, "--storage", SRV_STORE],
		]) {
			const text = await run(args);
			assert.equal(text.code, 1, args.join(" "));
			assert.equal(text.stdout, "");
			const words = ["--snapshots", "--chain", "c2", "--into", into, "--storage", SRV_STORE];
			const mount = commandInFolder(
				tempDir,
				`atomic snapshots restore ${words.map((word) => quoteShellWord(word)).join(" ")}`,
			);
			assert.equal(
				text.stderr,
				`Error (io): Forked chain c1 generation 3 to the new chain c2 (s1), but its files couldn't be put in ${into}: The mount helper can't be reached. Fix that, then run \`${mount}\`.`,
			);
			const json = await run([...args, "--json"]);
			assert.equal(json.code, 1);
			const printed = JSON.parse(json.stdout) as { chain: string; error: { code: string; message: string } };
			assert.equal(printed.chain, "c2");
			assert.equal(printed.error.code, "io");
		}
		// Every fork gets the command's stop signal.
		for (const forked of calls.fork) assert.ok((forked as { signal?: unknown }).signal instanceof AbortSignal);
	});

	it("covers every path option restore takes", async () => {
		const usage = (await run(["--help"])).stdout
			.split("\n")
			.find((line) => line.startsWith("  atomic snapshots restore "));
		assert.ok(usage);
		const pathOptions = [...usage.matchAll(/(--[a-z-]+) <(?:path|dir)>/gu)]
			.map((match) => match[1]!)
			.filter((option) => option !== "--into");
		assert.deepEqual(pathOptions.sort(), Object.keys(FORK_MOUNT_PATH_OPTIONS).sort());
	});

	it("prints a command that, run from its own folder, selects the same files the fork did", async () => {
		const launcher = join(tempDir, "launcher");
		await mkdir(launcher);
		await mkdir(join(tempDir, "worktrees"));
		process.chdir(launcher);
		const relative = {
			"--image": "images/c.img",
			"--mount-helper": "run/helper.sock",
			"--credential-file": "auth/sas.json",
			"--base-credential-file": "~/base-sas.json",
		};
		const fork = await run(
			[
				"restore",
				"--from-chain",
				"c1",
				"--new-chain",
				"--into",
				"../worktrees/copy",
				...Object.entries(relative).flat(),
			],
			launcher,
		);
		assert.equal(fork.code, 1, fork.stderr);
		const original = calls.fork[0] as {
			readonly into: string;
			readonly imagePath: string;
			readonly cli: {
				readonly mountHelper: string;
				readonly credentialFile: string;
				readonly baseCredentialFile: string;
			};
		};
		// As the fork finds them: the image and the helper's socket from this process's folder, credential files (and
		// `~`) from the worktree's folder.
		const forkWorktree = resolve(launcher, original.into);
		const selected = {
			"--image": resolve(launcher, original.imagePath),
			"--mount-helper": resolve(launcher, original.cli.mountHelper),
			"--credential-file": resolveSnapshotLocalPath(original.cli.credentialFile, forkWorktree),
			"--base-credential-file": resolveSnapshotLocalPath(original.cli.baseCredentialFile, forkWorktree),
		};

		// The command runs from the folder that holds the worktree, not the one the fork ran in.
		const folder = dirname(forkWorktree);
		const words = printedMount(fork.stderr, folder);
		process.chdir(folder);
		calls.restore.length = 0;
		assert.equal((await run(words, folder)).code, 0);
		const retry = calls.restore[0] as {
			readonly into: string;
			readonly imagePath: string;
			readonly cli: {
				readonly mountHelper: string;
				readonly credentialFile: string;
				readonly baseCredentialFile: string;
			};
		};
		const retryWorktree = resolve(folder, retry.into);
		assert.deepEqual(
			{
				"--image": resolve(folder, retry.imagePath),
				"--mount-helper": resolve(folder, retry.cli.mountHelper),
				"--credential-file": resolveSnapshotLocalPath(retry.cli.credentialFile, retryWorktree),
				"--base-credential-file": resolveSnapshotLocalPath(retry.cli.baseCredentialFile, retryWorktree),
			},
			selected,
		);
		assert.deepEqual(Object.keys(selected).sort(), Object.keys(FORK_MOUNT_PATH_OPTIONS).sort());
	});
});

describe.skipIf(process.platform === "win32")("a second signal", () => {
	it("stops a command still waiting on its mount helper without waiting for it, with exit 143 and one JSON report", async () => {
		const dir = await realpath(await mkdtemp(join(tmpdir(), "atomic-snap-second-signal-")));
		const images = join(dir, "images");
		await mkdir(images);
		const socketPath = join(dir, "helper.sock");
		// A helper that takes the request and never answers, as one stuck on a large checkpoint does.
		let connected: () => void = () => {};
		const reached = new Promise<void>((resolveReached) => {
			connected = resolveReached;
		});
		const connections: Socket[] = [];
		const server = createServer((socket) => {
			connections.push(socket);
			connected();
		});
		await new Promise<void>((resolveListening) => server.listen(socketPath, resolveListening));
		const cliPath = join(import.meta.dirname, "../../packages/coding-agent/src/cli.ts");
		const child = spawn(
			bunExecutable(),
			[
				cliPath,
				"snapshots",
				"host",
				"checkpoint",
				"--image",
				join(images, "planner-1.img"),
				"--mount-helper",
				socketPath,
				"--mount-helper-image-dir",
				images,
				"--json",
			],
			{
				env: {
					...process.env,
					HOME: dir,
					ATOMIC_CODING_AGENT_DIR: join(dir, "agent"),
					ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		const exited = new Promise<number | null>((resolveExit) => child.on("exit", (code) => resolveExit(code)));
		try {
			const first = await Promise.race([
				reached.then(() => "reached" as const),
				exited.then(() => "exited" as const),
			]);
			assert.equal(first, "reached", `${stdout}\n${stderr}`);
			child.kill("SIGTERM");
			await new Promise((resolveLater) => setTimeout(resolveLater, 300));
			const secondAt = Date.now();
			child.kill("SIGTERM");
			assert.equal(await exited, 143);
			assert.ok(Date.now() - secondAt < 5_000, `stopped ${Date.now() - secondAt} ms after the second signal`);
			const report = JSON.parse(stdout) as { error: { code: string; message: string } };
			assert.equal(report.error.code, "aborted");
			assert.match(report.error.message, /^Stopped by a second SIGTERM/u);
		} finally {
			child.kill("SIGKILL");
			for (const socket of connections) socket.destroy();
			await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
			await rm(dir, { recursive: true, force: true });
		}
	}, 60_000);
});
