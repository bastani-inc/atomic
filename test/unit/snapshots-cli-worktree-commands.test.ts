import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

type Call = Record<string, unknown>;

const stubs = vi.hoisted(() => ({
	calls: [] as [string, Record<string, unknown>][],
	results: {} as Record<string, unknown[]>,
	during: undefined as (() => void) | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	const stub = (name: string) => async (options: Record<string, unknown>) => {
		stubs.calls.push([name, options]);
		stubs.during?.();
		const queue = stubs.results[name] ?? [];
		const result = queue.length > 1 ? queue.shift() : queue[0];
		if (result instanceof Error) throw result;
		return result;
	};
	return {
		...actual,
		initSnapshotWorktreeInternal: stub("init"),
		saveSnapshotInternal: stub("save"),
		snapshotHeadInternal: stub("head"),
		listSnapshotsInternal: stub("list"),
		rollbackSnapshotInternal: stub("rollback"),
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotError, lowDiskSpaceNotice, writtenWhileDetachedNotice } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);

const USAGE = 'Run "atomic snapshots --help" for usage.';
const HOST_USAGE = 'Run "atomic snapshots host --help" for usage.';
const RAW = "a".repeat(64);
const COMPACT = "b".repeat(64);
const STOPPED_BY_SIGTERM =
	"Error (aborted): Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.";

function withoutFunctions(options: Call): Call {
	return Object.fromEntries(
		Object.entries(options).filter(([, value]) => typeof value !== "function" && !(value instanceof AbortSignal)),
	);
}

describe("atomic snapshots without its own output functions", () => {
	it("prints to the console", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
		try {
			const context = { cwd: tmpdir(), agentDir: join(tmpdir(), "atomic-no-agent"), env: {} };
			assert.equal(await runSnapshotsCommand(["host"], context), 0);
			assert.equal(await runSnapshotsCommand(["--help"], context), 0);
			assert.equal(await runSnapshotsCommand(["bogus"], context), 2);
			assert.equal(await runSnapshotsCommand(["bogus", "--json"], context), 2);
			assert.equal(await runSnapshotsCommand(["on"], context), 1);
			assert.equal(log.mock.calls.length, 3);
			assert.ok(String(log.mock.calls[0]![0]).includes("atomic snapshots host checkpoint"));
			assert.ok(String(log.mock.calls[1]![0]).startsWith("Usage:"));
			assert.deepEqual(JSON.parse(String(log.mock.calls[2]![0])), {
				error: {
					code: "usage",
					message: 'Unknown snapshots subcommand "bogus". Run "atomic snapshots --help" for usage.',
				},
			});
			assert.deepEqual(error.mock.calls.slice(0, 1), [
				['Error: Unknown snapshots subcommand "bogus". Run "atomic snapshots --help" for usage.'],
			]);
			assert.equal(error.mock.calls.length, 2);
			assert.match(String(error.mock.calls[1]![0]), /^Snapshots weren't turned on\. No snapshot storage is set/u);
		} finally {
			log.mockRestore();
			error.mockRestore();
		}
	});
});

describe("atomic snapshots worktree commands: what they pass and what they print", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let listeners: ((signal: "SIGTERM" | "SIGINT") => void)[];

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-worktree-cli-"));
		cwd = join(root, "wt");
		agentDir = join(root, "agent");
		await mkdir(cwd, { recursive: true });
		await mkdir(agentDir, { recursive: true });
		stubs.calls.length = 0;
		stubs.results = {};
		stubs.during = undefined;
		listeners = [];
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	const run = async (args: readonly string[], env: NodeJS.ProcessEnv = {}) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir,
			env,
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
			signals: {
				on: (_event, listener) => listeners.push(listener),
				off: () => undefined,
			},
		});
		return { code, out, err };
	};
	const usage = (message: string, pointer = USAGE) => ({ code: 2, out: [], err: [`Error: ${message}. ${pointer}`] });
	const callsTo = (name: string) => stubs.calls.filter(([step]) => step === name).map(([, options]) => options);

	describe("init", () => {
		const INIT = { chain: "c1", base: { baseId: "b1" }, imagePath: "/img/wt.img", mountPoint: "/srv/wt" };

		it("passes every host option it was given, and only those", async () => {
			stubs.results.init = [INIT];
			const result = await run([
				"host",
				"init",
				"--base",
				"b1",
				"--chain",
				"c1",
				"--image",
				"/img/wt.img",
				"--force",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
				"--mount-helper",
				"/run/helper.sock",
				"--mount-helper-image-dir",
				"images",
				"--mount-helper-slot-dir",
				"slots",
				"--expect",
				'{"slot":"s1"}',
				"--expect-generation",
				"0",
				"--head-must-be",
				"0",
				"--expect-base",
				"b1",
				"--expect-raw-sha256",
				RAW,
				"--expect-compact-sha256",
				COMPACT,
			]);
			assert.deepEqual(result, {
				code: 0,
				out: ["initialized worktree on chain c1 from base b1 at /srv/wt"],
				err: [],
			});
			assert.deepEqual(withoutFunctions(callsTo("init")[0]!), {
				cwd,
				baseId: "b1",
				imagePath: "/img/wt.img",
				force: true,
				agentDir,
				env: {},
				expect: { slot: "s1" },
				expectGeneration: 0,
				headMustBe: 0,
				expectBase: { baseId: "b1", rawSha256: RAW, compactSha256: COMPACT },
				cli: {
					chain: "c1",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
					mountHelperImageDir: join(cwd, "images"),
					mountHelperSlotDir: join(cwd, "slots"),
				},
			});
			assert.ok(callsTo("init")[0]!.signal instanceof AbortSignal);
		});

		it("passes nothing it wasn't given, and prints the report as JSON with --json", async () => {
			stubs.results.init = [INIT];
			const result = await run(["init", "--base", "b1", "--json"]);
			assert.deepEqual(JSON.parse(result.out.join("\n")), INIT);
			assert.deepEqual(withoutFunctions(callsTo("init")[0]!), {
				cwd,
				baseId: "b1",
				imagePath: undefined,
				agentDir,
				env: {},
				cli: {},
			});
			await run(["host", "init", "--base", "b1", "--expect-generation", "0"]);
			await run(["host", "init", "--base", "b1", "--head-must-be", "0"]);
			assert.deepEqual(
				callsTo("init")
					.slice(1)
					.map((options) => [options.expectGeneration, options.headMustBe]),
				[
					[0, undefined],
					[undefined, 0],
				],
			);
		});

		it("refuses a generation or head other than 0, a missing base, and half an expected base", async () => {
			for (const flag of ["--expect-generation", "--head-must-be"]) {
				assert.deepEqual(
					await run(["host", "init", "--base", "b1", flag, "1"]),
					usage(
						`${flag} on init must be 0: a new worktree starts at generation 0, before its chain has a head`,
						HOST_USAGE,
					),
					flag,
				);
			}
			assert.deepEqual(await run(["init"]), usage('"atomic snapshots init" needs --base <baseId>'));
			const half = usage(
				'"atomic snapshots host init" needs --expect-base <baseId> and --expect-raw-sha256 <hex> together',
				HOST_USAGE,
			);
			for (const flags of [
				["--expect-base", "b1"],
				["--expect-raw-sha256", RAW],
				["--expect-compact-sha256", COMPACT],
				["--expect-base", "b1", "--expect-compact-sha256", COMPACT],
			]) {
				assert.deepEqual(await run(["host", "init", "--base", "b1", ...flags]), half, flags.join(" "));
			}
			assert.deepEqual(
				await run(["init", "--base", "b1", "--bogus"]),
				usage('Unknown option for "atomic snapshots init": --bogus'),
			);
			assert.equal(callsTo("init").length, 0);
		});

		it("-h prints the help", async () => {
			const help = (await run(["--help"])).out;
			assert.deepEqual(await run(["init", "-h"]), { code: 0, out: help, err: [] });
			assert.deepEqual(await run(["init", "--base", "b1", "--help"]), { code: 0, out: help, err: [] });
		});

		it("a stop signal during init reports it as stopped, and a second signal changes nothing", async () => {
			stubs.results.init = [INIT];
			stubs.during = () => {
				for (const listener of listeners) listener("SIGTERM");
				for (const listener of listeners) listener("SIGINT");
			};
			assert.deepEqual(await run(["init", "--base", "b1"]), { code: 143, out: [], err: [STOPPED_BY_SIGTERM] });
			assert.deepEqual(JSON.parse((await run(["init", "--base", "b1", "--json"])).out.join("\n")), {
				error: {
					code: "aborted",
					message:
						"Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.",
					retryable: true,
				},
			});
		});
	});

	describe("save", () => {
		const SAVED = {
			saved: true,
			chain: "c1",
			generation: 3,
			snapshotId: "s3",
			engine: "clone-base",
			uploadedBytes: 2 * 1024 * 1024,
			omitted: [],
			ms: 10,
		};

		it("passes every option it was given, and only those", async () => {
			stubs.results.save = [SAVED];
			await writeFile(join(cwd, "scan.json"), "{}");
			const result = await run([
				"host",
				"save",
				"--chain",
				"c1",
				"--new-chain",
				"--force",
				"--base",
				"b1",
				"--image",
				"/img/wt.img",
				"--base-image",
				"/img/base.img",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
				"--mount-helper",
				"/run/helper.sock",
				"--mount-helper-image-dir",
				"images",
				"--mount-helper-slot-dir",
				"slots",
				"--turn",
				"turn-1",
				"--helper-base-id",
				"hb-1",
				"--head-must-be",
				"2",
				"--scan-secrets-file",
				"scan.json",
				"--snapshots",
			]);
			assert.equal(result.code, 0, result.err.join("\n"));
			assert.deepEqual(withoutFunctions(callsTo("save")[0]!), {
				cwd,
				newChain: true,
				force: true,
				baseId: "b1",
				imagePath: "/img/wt.img",
				baseImagePath: "/img/base.img",
				turn: "turn-1",
				helperBaseId: "hb-1",
				headMustBe: 2,
				agentDir,
				env: {},
				scanSecretsFile: join(cwd, "scan.json"),
				cli: {
					on: true,
					chain: "c1",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
					mountHelperImageDir: join(cwd, "images"),
					mountHelperSlotDir: join(cwd, "slots"),
				},
				reason: "manual",
			});
			assert.deepEqual(result.err, [
				"--force: where this save detaches the worktree (on Windows without a shadow copy, or on macOS when the image folder can't clone files), it detaches it even if programs are using it, and those programs lose their open files and fail their writes. A save from a clone, a shadow copy or a quick copy doesn't detach the worktree, so --force changes nothing there.",
			]);

			await run(["save", "--no-snapshots"]);
			assert.deepEqual(withoutFunctions(callsTo("save")[1]!), {
				cwd,
				newChain: false,
				baseId: undefined,
				imagePath: undefined,
				baseImagePath: undefined,
				agentDir,
				env: {},
				cli: { on: false },
				reason: "manual",
			});
			assert.equal("onEvent" in callsTo("save")[1]!, false);
		});

		it("without a quick copy, saves again keeping the worktree mounted", async () => {
			stubs.results.save = [
				{
					saved: false,
					omitted: [],
					error: new SnapshotError({ code: "no-quick-copy", message: "no quick copy", retryable: false }),
					ms: 1,
				},
				SAVED,
			];
			assert.equal((await run(["save"])).code, 0);
			assert.deepEqual(
				callsTo("save").map((options) => [options.reason, options.keepMounted]),
				[
					["manual", undefined],
					["release", true],
				],
			);
		});

		it("prints what it saved, what it found unchanged, and each warning the report carries", async () => {
			const restoreHint = "restore elsewhere with: atomic snapshots restore --chain c1 --into <empty-folder>";
			stubs.results.save = [SAVED];
			assert.deepEqual(await run(["save"]), {
				code: 0,
				out: [`saved s3 on chain c1 generation 3 (clone-base), 2 MiB uploaded; ${restoreHint}`],
				err: [],
			});
			stubs.results.save = [{ ...SAVED, engine: "content", fallbackReason: "no FIEMAP" }];
			assert.deepEqual((await run(["save"])).out, [
				`saved s3 on chain c1 generation 3 (content: this file system can't report which blocks changed, so Atomic compared them all), 2 MiB uploaded; ${restoreHint}`,
			]);
			stubs.results.save = [{ ...SAVED, unchanged: true }];
			assert.deepEqual((await run(["save"])).out, [
				"Nothing changed since generation 3 on chain c1; nothing uploaded. Restore elsewhere with: atomic snapshots restore --chain c1 --into <empty-folder>",
			]);
			stubs.results.save = [{ ...SAVED, forcedWhileInUse: ["vim (pid 1)", "node (pid 2)"] }];
			assert.deepEqual((await run(["save"])).err, [
				"--force detached the worktree while these programs used it; they lost their open files: vim (pid 1), node (pid 2).",
			]);
			stubs.results.save = [{ ...SAVED, forcedWhileInUse: [] }];
			assert.deepEqual((await run(["save"])).err, []);

			const lowDiskSpace = { dir: "/srv", freeBytes: 1024, neededBytes: 4096 };
			const writtenWhileDetached = { keptIn: { folder: "/srv/wt.kept", entries: ["notes.md"] } };
			stubs.results.save = [{ ...SAVED, lowDiskSpace, writtenWhileDetached }];
			assert.deepEqual((await run(["save"])).err, [
				`Warning: ${lowDiskSpaceNotice(lowDiskSpace)}`,
				`Warning: ${writtenWhileDetachedNotice(writtenWhileDetached)}`,
			]);
		});

		it("--json prints the report, --json-events prints each event and then the result, and a failure exits 1", async () => {
			const failure = {
				saved: false,
				omitted: [],
				error: new SnapshotError({ code: "io", message: "the disk is full", retryable: false }),
				ms: 2,
			};
			stubs.results.save = [failure];
			assert.deepEqual(await run(["save"]), { code: 1, out: [], err: ["Error (io): the disk is full"] });
			assert.equal(callsTo("save").length, 1);
			const json = await run(["save", "--json"]);
			assert.equal(json.code, 1);
			assert.deepEqual(JSON.parse(json.out.join("\n")), {
				saved: false,
				omitted: [],
				error: { code: "io", message: "the disk is full", name: "SnapshotError", retryable: false },
				ms: 2,
			});

			stubs.results.save = [SAVED];
			stubs.during = () => {
				const onEvent = stubs.calls.at(-1)![1].onEvent as (event: unknown) => void;
				onEvent({ type: "checkpoint-captured", generation: 3, attestation: { slot: "s1" } });
				onEvent({ type: "checkpoint-captured", generation: 4 });
			};
			const events = await run(["host", "save", "--json-events"]);
			assert.deepEqual(events, {
				code: 0,
				out: [
					JSON.stringify({
						type: "event",
						event: "checkpoint-captured",
						generation: 3,
						attestation: { slot: "s1" },
					}),
					JSON.stringify({ type: "event", event: "checkpoint-captured", generation: 4 }),
					JSON.stringify({ type: "result", ...SAVED }),
				],
				err: [],
			});
		});

		it("a save stopped by a signal reports it was stopped even when the save finished, keeping a stop it reported itself", async () => {
			const stopped = {
				code: "aborted",
				message:
					"Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.",
				name: "SnapshotError",
				retryable: true,
			};
			stubs.during = () => {
				for (const listener of listeners) listener("SIGTERM");
			};
			const cases: [unknown, unknown][] = [
				[SAVED, { saved: false, omitted: [], error: stopped, ms: 10 }],
				[
					{
						saved: false,
						omitted: [],
						error: new SnapshotError({ code: "io", message: "io", retryable: false }),
						ms: 4,
					},
					{ saved: false, omitted: [], error: stopped, ms: 4 },
				],
				[
					{
						saved: false,
						omitted: ["x"],
						error: new SnapshotError({ code: "aborted", message: "stopped while copying", retryable: true }),
						ms: 5,
					},
					{
						saved: false,
						omitted: ["x"],
						error: { code: "aborted", message: "stopped while copying", name: "SnapshotError", retryable: true },
						ms: 5,
					},
				],
			];
			for (const [report, shown] of cases) {
				stubs.results.save = [report];
				const result = await run(["save", "--json"]);
				assert.equal(result.code, 143);
				assert.deepEqual(JSON.parse(result.out.join("\n")), shown);
			}
		});

		it.skipIf(process.platform === "win32")(
			"a save that can't detach while the shell is inside the worktree says how to save it from outside (a Windows shell doesn't keep a covered folder)",
			async () => {
				const noQuickCopy = {
					saved: false,
					omitted: [],
					error: new SnapshotError({ code: "no-quick-copy", message: "no quick copy", retryable: false }),
					ms: 1,
				};
				const busy = {
					saved: false,
					omitted: [],
					error: new SnapshotError({ code: "busy", message: "The worktree is busy.", retryable: true }),
					ms: 1,
				};
				stubs.results.save = [noQuickCopy, busy];
				const before = process.cwd();
				process.chdir(cwd);
				let inside: Awaited<ReturnType<typeof run>>;
				let savedInside: Awaited<ReturnType<typeof run>>;
				let failedInside: Awaited<ReturnType<typeof run>>;
				try {
					inside = await run(["save"]);
					stubs.results.save = [noQuickCopy, SAVED];
					savedInside = await run(["save"]);
					stubs.results.save = [
						noQuickCopy,
						{ ...busy, error: new SnapshotError({ code: "io", message: "The disk is full.", retryable: false }) },
					];
					failedInside = await run(["save"]);
				} finally {
					process.chdir(before);
				}
				assert.equal(savedInside.code, 0, savedInside.err.join("\n"));
				assert.deepEqual(
					failedInside.err,
					["Error (io): The disk is full."],
					"only a busy worktree gets the advice",
				);
				assert.equal(inside.code, 1);
				assert.equal(inside.err.length, 1);
				assert.ok(
					inside.err[0]!.startsWith(
						"Error (busy): The worktree is busy. Your shell is inside the worktree; to save it from outside instead, run `",
					),
					inside.err[0],
				);
				assert.ok(inside.err[0]!.includes("atomic snapshots save --worktree "), inside.err[0]);

				stubs.results.save = [noQuickCopy, busy];
				assert.deepEqual((await run(["save"])).err, ["Error (busy): The worktree is busy."]);
			},
		);

		it.skipIf(process.platform === "win32")(
			"a shell inside the worktree gets that advice when the worktree's path goes through a link, as the temporary folder's does on macOS",
			async () => {
				await mkdir(join(root, "real", "wt"), { recursive: true });
				await symlink(join(root, "real"), join(root, "link"));
				cwd = join(root, "link", "wt");
				stubs.results.save = [
					{
						saved: false,
						omitted: [],
						error: new SnapshotError({ code: "no-quick-copy", message: "no quick copy", retryable: false }),
						ms: 1,
					},
					{
						saved: false,
						omitted: [],
						error: new SnapshotError({ code: "busy", message: "The worktree is busy.", retryable: true }),
						ms: 1,
					},
				];
				const before = process.cwd();
				process.chdir(cwd);
				let inside: Awaited<ReturnType<typeof run>>;
				try {
					inside = await run(["save"]);
				} finally {
					process.chdir(before);
				}
				assert.equal(inside.code, 1);
				assert.ok(
					inside.err[0]?.startsWith(
						"Error (busy): The worktree is busy. Your shell is inside the worktree; to save it from outside instead, run `",
					),
					inside.err[0],
				);
			},
		);
	});

	describe("head", () => {
		it("passes the options it was given, and only those", async () => {
			stubs.results.head = [{ saved: true, snapshotId: "s3", chain: "c1", generation: 3 }];
			await run([
				"head",
				"--snapshots",
				"--chain",
				"c1",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
			]);
			await run(["head", "--no-snapshots"]);
			await run(["head"]);
			assert.deepEqual(callsTo("head"), [
				{
					cwd,
					agentDir,
					env: {},
					cli: {
						on: true,
						chain: "c1",
						storage: "file:///srv/store",
						credentialFile: "/creds/store.json",
						baseStorage: "file:///srv/bases",
						baseCredentialFile: "/creds/bases.json",
					},
				},
				{ cwd, agentDir, env: {}, cli: { on: false } },
				{ cwd, agentDir, env: {}, cli: {} },
			]);
		});

		it("prints the head in each state, and exits 0 only when the head is saved", async () => {
			const cases: [unknown, number, string][] = [
				[
					{ saved: false, snapshotId: null, chain: "", omitted: [], changedPaths: [], changedCount: 0 },
					1,
					"head: unknown (no snapshot chain).",
				],
				[
					{ saved: true, snapshotId: null, chain: "c1", generation: 0, baseId: "b1" },
					0,
					"head: nothing saved yet (chain c1), and nothing to save: this worktree still holds base b1 as `atomic snapshots init` set it up.",
				],
				[
					{ saved: true, snapshotId: null, chain: "c1", generation: 0 },
					0,
					"head: nothing saved yet (chain c1), and nothing to save: this worktree still holds base its base as `atomic snapshots init` set it up.",
				],
				[
					{ saved: true, snapshotId: "s3", chain: "c1", generation: 3 },
					0,
					"head: saved (chain c1, generation 3, snapshot s3)",
				],
				[
					{
						saved: false,
						snapshotId: "s3",
						chain: "c1",
						omitted: [{ reason: "unverified" }],
						changedPaths: [],
						changedCount: 0,
						head: { generation: 3 },
					},
					1,
					"head: unknown (chain c1, store head gen 3): Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed. Save it to be sure.",
				],
				[
					{
						saved: false,
						snapshotId: null,
						chain: "c1",
						omitted: [{ reason: "unverified" }],
						changedPaths: [],
						changedCount: 0,
					},
					1,
					"head: unknown (chain c1, nothing saved yet): Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed. Save it to be sure.",
				],
				[
					{
						saved: false,
						snapshotId: null,
						chain: "c1",
						omitted: [{ reason: "unverified" }],
						changedPaths: [],
						changedCount: 0,
						error: new SnapshotError({ code: "io", message: "the store failed", retryable: true }),
					},
					1,
					"head: unsaved (chain c1, error: the store failed)",
				],
				[
					{
						saved: false,
						snapshotId: null,
						chain: "c1",
						omitted: [{ reason: "too-large" }],
						changedPaths: [],
						changedCount: 1,
						baseId: "b1",
					},
					1,
					"head: unsaved (chain c1, nothing saved yet): files changed since `atomic snapshots init` set this worktree up from base b1. Run `atomic snapshots save` to save them as generation 1.",
				],
				[
					{ saved: false, snapshotId: null, chain: "c1", omitted: [], changedPaths: [], changedCount: 1 },
					1,
					"head: unsaved (chain c1, nothing saved yet): files changed since `atomic snapshots init` set this worktree up from base its base. Run `atomic snapshots save` to save them as generation 1.",
				],
				[
					{ saved: false, snapshotId: "s3", chain: "c1", omitted: [], changedPaths: [], changedCount: 1 },
					1,
					"head: unsaved (chain c1)",
				],
				[
					{
						saved: false,
						snapshotId: null,
						chain: "c1",
						omitted: [],
						changedPaths: [],
						changedCount: 1,
						head: { generation: 4 },
					},
					1,
					"head: unsaved (chain c1, store head gen 4)",
				],
			];
			for (const [report, code, line] of cases) {
				stubs.results.head = [report];
				assert.deepEqual(await run(["head"]), { code, out: [line], err: [] }, line);
			}
			const noChain = { saved: false, snapshotId: null, chain: "", omitted: [], changedPaths: [], changedCount: 0 };
			stubs.results.head = [noChain];
			const noChainJson = await run(["head", "--json"]);
			assert.deepEqual([noChainJson.code, noChainJson.err], [1, []]);
			assert.deepEqual(JSON.parse(noChainJson.out.join("\n")), noChain);
			stubs.results.head = [{ saved: true, snapshotId: "s3", chain: "c1", generation: 3 }];
			assert.deepEqual(JSON.parse((await run(["head", "--json"])).out.join("\n")), {
				saved: true,
				snapshotId: "s3",
				chain: "c1",
				generation: 3,
			});
		});
	});

	describe("list", () => {
		it("passes the options it was given, and prints each generation with where it came from", async () => {
			stubs.results.list = [
				{
					chain: "c1",
					generations: [
						{ generation: 1, snapshotId: "s1", createdAt: "2026-12-06T01:00:00Z", dataBytes: 1024, baseId: "b1" },
						{
							generation: 2,
							snapshotId: "s2",
							createdAt: "2026-12-06T02:00:00Z",
							dataBytes: 2 * 1024 * 1024,
							baseId: "b1",
							rolledBackFromGeneration: 5,
						},
						{
							generation: 3,
							snapshotId: "s3",
							createdAt: "2026-12-06T03:00:00Z",
							dataBytes: 0,
							baseId: "b1",
							forkedFrom: { chain: "c0", generation: 7 },
						},
					],
				},
			];
			const result = await run([
				"list",
				"--chain",
				"c1",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
			]);
			assert.deepEqual(result, {
				code: 0,
				out: [
					"gen 1\ts1\t2026-12-06T01:00:00Z\t1.0 KiB\tb1",
					"gen 2\ts2\t2026-12-06T02:00:00Z\t2 MiB\tb1 (rolled back from gen 5)",
					"gen 3\ts3\t2026-12-06T03:00:00Z\t0 B\tb1 (forked from c0 gen 7)",
				],
				err: [],
			});
			await run(["list"]);
			assert.deepEqual(callsTo("list"), [
				{
					cwd,
					chain: "c1",
					agentDir,
					env: {},
					cli: {
						chain: "c1",
						storage: "file:///srv/store",
						credentialFile: "/creds/store.json",
						baseStorage: "file:///srv/bases",
						baseCredentialFile: "/creds/bases.json",
					},
				},
				{ cwd, chain: undefined, agentDir, env: {}, cli: {} },
			]);
		});

		it("says a chain has no generations, prints JSON with --json, and reports a failure", async () => {
			stubs.results.list = [{ chain: "c1", generations: [] }];
			assert.deepEqual(await run(["list"]), { code: 0, out: ["no generations found on chain c1"], err: [] });
			assert.deepEqual(JSON.parse((await run(["list", "--json"])).out.join("\n")), { chain: "c1", generations: [] });
			stubs.results.list = [new SnapshotError({ code: "no-chain", message: "No chain here.", retryable: false })];
			assert.deepEqual(await run(["list"]), { code: 1, out: [], err: ["Error (no-chain): No chain here."] });
		});
	});

	describe("rollback", () => {
		const RESTORED = { status: "restored", chain: "c1", generation: 2, snapshotId: "s2", ms: 1500 };

		it("passes every option it was given, and only those", async () => {
			stubs.results.rollback = [RESTORED];
			const result = await run([
				"host",
				"rollback",
				"--generation",
				"2",
				"--snapshots",
				"--verify-base",
				"--force",
				"--chain",
				"c1",
				"--into",
				"/srv/into",
				"--image",
				"/img/wt.img",
				"--expect",
				'{"slot":"s1"}',
				"--mount-helper",
				"/run/helper.sock",
				"--mount-helper-image-dir",
				"images",
				"--mount-helper-slot-dir",
				"slots",
				"--storage",
				"file:///srv/store",
				"--credential-file",
				"/creds/store.json",
				"--base-storage",
				"file:///srv/bases",
				"--base-credential-file",
				"/creds/bases.json",
				"--head-must-be",
				"12",
				"--expect-generation",
				"2",
				"--expect-base",
				"b1",
				"--expect-raw-sha256",
				RAW,
			]);
			assert.deepEqual(result, { code: 0, out: ["rolled back chain c1 -> generation 2 (s2 in 1.5 s)"], err: [] });
			assert.deepEqual(withoutFunctions(callsTo("rollback")[0]!), {
				cwd,
				generation: 2,
				into: "/srv/into",
				imagePath: "/img/wt.img",
				expect: { slot: "s1" },
				expectCliValue: '{"slot":"s1"}',
				hostSurface: true,
				verifyBase: true,
				force: true,
				agentDir,
				env: {},
				headMustBe: 12,
				expectGeneration: 2,
				expectBase: { baseId: "b1", rawSha256: RAW },
				cli: {
					on: true,
					chain: "c1",
					storage: "file:///srv/store",
					credentialFile: "/creds/store.json",
					baseStorage: "file:///srv/bases",
					baseCredentialFile: "/creds/bases.json",
					mountHelper: "/run/helper.sock",
					mountHelperImageDir: join(cwd, "images"),
					mountHelperSlotDir: join(cwd, "slots"),
				},
			});

			await run(["rollback", "--snapshot", "s2", "--no-snapshots"]);
			assert.deepEqual(withoutFunctions(callsTo("rollback")[1]!), {
				cwd,
				snapshotId: "s2",
				into: undefined,
				imagePath: undefined,
				expect: undefined,
				verifyBase: false,
				force: false,
				agentDir,
				env: {},
				cli: { on: false },
			});
		});

		it("needs a generation or snapshot, reads counts as whole numbers, and says what happened", async () => {
			assert.deepEqual(
				await run(["rollback"]),
				usage('"atomic snapshots rollback" needs --generation <n> or --snapshot <id>'),
			);
			for (const raw of ["x", "1x", "x1", "1.0", " 1", "-1"]) {
				assert.deepEqual(
					await run(["host", "rollback", "--generation", "2", "--head-must-be", raw]),
					usage(`Invalid --head-must-be value "${raw}": expected a whole number`, HOST_USAGE),
					raw,
				);
			}
			assert.deepEqual(
				await run(["host", "rollback", "--generation", "2", "--expect-generation"]),
				usage("--expect-generation requires a value", HOST_USAGE),
			);
			assert.deepEqual(await run(["rollback", "--generation"]), usage("--generation requires a value"));
			assert.equal(callsTo("rollback").length, 0);

			stubs.results.rollback = [{ ...RESTORED, ms: 250 }];
			assert.deepEqual((await run(["rollback", "--generation", "2"])).out, [
				"rolled back chain c1 -> generation 2 (s2 in 250 ms)",
			]);
			stubs.results.rollback = [{ ...RESTORED, ms: 1000 }];
			assert.deepEqual((await run(["rollback", "--generation", "2"])).out, [
				"rolled back chain c1 -> generation 2 (s2 in 1.0 s)",
			]);
			stubs.results.rollback = [{ status: "current", chain: "c1", generation: 2, snapshotId: "s2" }];
			assert.deepEqual(await run(["rollback", "--generation", "2"]), {
				code: 1,
				out: [],
				err: ["Rollback status: current"],
			});
			stubs.results.rollback = [
				{ status: "conversation-only", why: "unmounted", message: "The image couldn't be mounted.", chain: "c1" },
			];
			assert.deepEqual(await run(["rollback", "--generation", "2"]), {
				code: 1,
				out: [],
				err: ["Error (unmounted): The image couldn't be mounted."],
			});
			const json = await run(["rollback", "--generation", "2", "--json"]);
			assert.equal(json.code, 1);
			stubs.results.rollback = [RESTORED];
			assert.equal((await run(["rollback", "--generation", "2", "--json"])).code, 0);
			stubs.results.rollback = [
				new SnapshotError({ code: "no-chain", message: "No chain here.", retryable: false }),
			];
			assert.deepEqual(await run(["rollback", "--generation", "2"]), {
				code: 1,
				out: [],
				err: ["Error (no-chain): No chain here."],
			});
		});

		it("rolls back a folder the shell is in when it isn't mounted there", async () => {
			stubs.results.rollback = [RESTORED];
			const before = process.cwd();
			process.chdir(cwd);
			try {
				assert.equal((await run(["rollback", "--generation", "2"])).code, 0);
			} finally {
				process.chdir(before);
			}
			assert.equal(callsTo("rollback").length, 1);
		});
	});
});
