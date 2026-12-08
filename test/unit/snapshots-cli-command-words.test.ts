import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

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
		rollbackSnapshotInternal: stub("rollback"),
		restoreSnapshotInternal: stub("restore"),
		forkSnapshotInternal: stub("fork"),
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

const STOPPED =
	"Stopped by SIGTERM before it finished. Any checkpoint it held was released and nothing was reported as done; if it got as far as updating the chain head, `atomic snapshots head` shows it.";
/**
 * Prefixes in the messages the linear-time test rewrites: rewriting them takes milliseconds, while the backtracking
 * regular expressions this rewrite replaced took tens of seconds on them.
 */
const REPEATED_PREFIXES = 60_000;
/** Generous headroom for a loaded CI runner, far below the backtracking cost. */
const LINEAR_REWRITE_BUDGET_MS = 2_000;
const failed = (message: string) => ({
	saved: false,
	omitted: [],
	error: new SnapshotError({ code: "busy", message, retryable: true }),
	ms: 1,
});

describe("atomic snapshots words its messages for the command line", () => {
	let root: string;
	let cwd: string;
	let agentDir: string;
	let listeners: ((signal: "SIGTERM" | "SIGINT") => void)[];

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), "atomic-command-words-"));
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

	const run = async (args: readonly string[]) => {
		const out: string[] = [];
		const err: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir,
			env: {},
			stdout: (line) => out.push(line),
			stderr: (line) => err.push(line),
			signals: { on: (_event, listener) => listeners.push(listener), off: () => undefined },
		});
		return { code, out, err };
	};
	const stopDuringTheCall = () => {
		stubs.during = () => {
			for (const listener of listeners) listener("SIGTERM");
		};
	};

	it("save, restore and rollback name only the flag; other commands drop the SDK's way to force", async () => {
		stubs.results.save = [failed("Programs are using it (force: true in the SDK). Close them.")];
		assert.deepEqual((await run(["save"])).err, ["Error (busy): Programs are using it. Close them."]);
		assert.deepEqual((await run(["host", "save"])).err, ["Error (busy): Programs are using it. Close them."]);

		const forkFails = (message: string) => [new SnapshotError({ code: "io", message, retryable: false })];
		const forkSays = async (message: string) => {
			stubs.results.fork = forkFails(message);
			return (await run(["fork", "--from-chain", "c1"])).err;
		};
		assert.deepEqual(await forkSays("It's in use, or pass --force (force: true) to detach it anyway."), [
			"Error (io): It's in use.",
		]);
		assert.deepEqual(await forkSays("It's in use or pass --force (force: true in the SDK) to detach it anyway."), [
			"Error (io): It's in use.",
		]);
		assert.deepEqual(await forkSays("It's in use. Pass --force (force: true) to detach it anyway."), [
			"Error (io): It's in use.",
		]);
		assert.deepEqual(await forkSays("Pass --force (force: true) to detach it anyway. It's in use."), [
			"Error (io):  It's in use.",
		]);
		assert.deepEqual(
			await forkSays("Restore it with `atomic snapshots restore --chain c1` (force: true in the SDK) first."),
			["Error (io): Restore it with `atomic snapshots restore --chain c1` first."],
		);
	});

	it("restore and rollback suggest the command that was run, with --force once and without --json", async () => {
		stubs.results.rollback = [
			new SnapshotError({
				code: "busy",
				message:
					"Unsaved changes. Run `atomic snapshots rollback --generation 2 --force` (force: true) to drop them.",
				retryable: false,
			}),
		];
		assert.deepEqual((await run(["rollback", "--generation", "2", "--chain", "c1"])).err, [
			"Error (busy): Unsaved changes. Run `atomic snapshots rollback --generation 2 --chain c1 --force` to drop them.",
		]);
		assert.deepEqual((await run(["rollback", "--force", "--generation", "2"])).err, [
			"Error (busy): Unsaved changes. Run `atomic snapshots rollback --force --generation 2` to drop them.",
		]);
		const json = await run(["rollback", "--generation", "2", "--json"]);
		assert.equal(
			(JSON.parse(json.out.join("\n")) as { error: { message: string } }).error.message,
			"Unsaved changes. Run `atomic snapshots rollback --generation 2 --force` to drop them.",
		);

		stubs.results.rollback = [
			new SnapshotError({
				code: "busy",
				message:
					"Run `atomic snapshots rollback --generation 2 --force` now, or `atomic snapshots rollback --generation 2 --force` once you've copied them.",
				retryable: false,
			}),
		];
		assert.deepEqual((await run(["rollback", "--generation", "2", "--chain", "c1"])).err, [
			"Error (busy): Run `atomic snapshots rollback --generation 2 --chain c1 --force` now, or `atomic snapshots rollback --generation 2 --chain c1 --force` once you've copied them.",
		]);
	});

	it("rewrites only the message fields of a JSON report", async () => {
		stubs.results.init = [
			{
				chain: "c1",
				base: { baseId: "b1" },
				mountPoint: "/srv/wt",
				note: "In use, or pass --force (force: true) to detach.",
				detail: { message: "In use, or pass --force (force: true) to detach." },
				count: { message: 42 },
			},
		];
		assert.deepEqual(JSON.parse((await run(["init", "--base", "b1", "--json"])).out.join("\n")), {
			chain: "c1",
			base: { baseId: "b1" },
			mountPoint: "/srv/wt",
			note: "In use, or pass --force (force: true) to detach.",
			detail: { message: "In use." },
			count: { message: 42 },
		});
	});

	it("reads --expect from a file as text when it isn't JSON", async () => {
		stubs.results.init = [{ chain: "c1", base: { baseId: "b1" }, mountPoint: "/srv/wt" }];
		await writeFile(join(cwd, "record.txt"), "slot s1 at generation 0");
		await run(["host", "init", "--base", "b1", "--expect", "record.txt"]);
		assert.equal(stubs.calls[0]![1].expect, "slot s1 at generation 0");
	});

	it("--json-events reports a refusal or failure as one result line, and a stop as stopped", async () => {
		const usage = await run(["host", "save", "--json", "--json-events", "--bogus"]);
		assert.deepEqual(usage, {
			code: 2,
			out: [
				JSON.stringify({
					type: "result",
					error: {
						code: "usage",
						message:
							'Unknown option for "atomic snapshots host save": --bogus. Run "atomic snapshots host --help" for usage.',
						retryable: false,
					},
				}),
			],
			err: [],
		});
		assert.deepEqual((await run(["host", "save", "--json-events", "--bogus"])).err, [
			'Error: Unknown option for "atomic snapshots host save": --bogus. Run "atomic snapshots host --help" for usage.',
		]);

		stubs.results.save = [new Error("the store went away")];
		assert.deepEqual(await run(["host", "save", "--json-events"]), {
			code: 1,
			out: [
				JSON.stringify({
					type: "result",
					error: { code: "error", message: "the store went away", retryable: false },
				}),
			],
			err: [],
		});
		stopDuringTheCall();
		assert.deepEqual(await run(["host", "save", "--json-events"]), {
			code: 143,
			out: [JSON.stringify({ type: "result", error: { code: "aborted", message: STOPPED, retryable: true } })],
			err: [],
		});
		assert.deepEqual(await run(["save"]), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });
	});

	it("a command stopped by a signal reports the stop, not what it finished", async () => {
		stopDuringTheCall();
		stubs.results.fork = [
			{
				chain: "c2",
				generation: 1,
				snapshotId: "s1",
				baseId: "b1",
				forkedFrom: { chain: "c1", generation: 3, snapshotId: "s0" },
				ms: 1,
			},
		];
		assert.deepEqual(await run(["fork", "--from-chain", "c1"]), {
			code: 143,
			out: [],
			err: [`Error (aborted): ${STOPPED}`],
		});
		stubs.results.rollback = [{ status: "restored", chain: "c1", generation: 2, snapshotId: "s2", ms: 1 }];
		assert.deepEqual(await run(["rollback", "--generation", "2"]), {
			code: 143,
			out: [],
			err: [`Error (aborted): ${STOPPED}`],
		});
		stubs.results.restore = [
			{ status: "restored", chain: "c1", generation: 2, snapshotId: "s2", baseId: "b1", bytes: 0, ms: 1 },
		];
		assert.deepEqual(await run(["restore"]), { code: 143, out: [], err: [`Error (aborted): ${STOPPED}`] });
	});

	it("a second SIGTERM from the process while the first stop waits exits 143 with the result event of --json-events", async () => {
		const others = process.listeners("SIGTERM");
		process.removeAllListeners("SIGTERM");
		const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
		try {
			stubs.during = () => {
				process.emit("SIGTERM", "SIGTERM");
				process.emit("SIGTERM", "SIGTERM");
			};
			stubs.results.save = [{ saved: true, snapshotId: "s1", generation: 1, chain: "c1", omitted: [], ms: 1 }];
			const out: string[] = [];
			await runSnapshotsCommand(["host", "save", "--json-events"], {
				cwd,
				agentDir,
				env: {},
				stdout: (line) => out.push(line),
				stderr: () => undefined,
			});
			assert.deepEqual(exit.mock.calls, [[143]]);
			assert.deepEqual(JSON.parse(out[0] ?? ""), {
				type: "result",
				error: {
					code: "aborted",
					message:
						"Stopped by a second SIGTERM, before it finished and before it released any checkpoint it held: the mount helper keeps that copy until it lets it go. If it got as far as updating the chain head, `atomic snapshots head` shows it.",
					retryable: true,
				},
			});
		} finally {
			exit.mockRestore();
			process.removeAllListeners("SIGTERM");
			for (const listener of others) process.on("SIGTERM", listener);
		}
	});

	it("host help is printed for host, host -h and host help, and host actions aren't status options", async () => {
		const hostHelp = (await run(["host", "--help"])).out;
		for (const args of [["host"], ["host", "-h"], ["host", "help"]]) {
			assert.deepEqual(await run(args), { code: 0, out: hostHelp, err: [] }, args.join(" "));
		}
		assert.deepEqual((await run(["status", "ensure"])).err, [
			'Error: Unknown option for "atomic snapshots status": ensure. Run "atomic snapshots --help" for usage.',
		]);
		assert.deepEqual((await run(["status", "--worktree"])).err, [
			'Error: --worktree requires a value. Run "atomic snapshots --help" for usage.',
		]);
	});

	it("handles multiple --force clauses and repeated unclosed prefixes in linear time", async () => {
		const forkSays = async (message: string) => {
			stubs.results.fork = [new SnapshotError({ code: "io", message, retryable: false })];
			return (await run(["fork", "--from-chain", "c1"])).err;
		};

		assert.deepEqual(
			await forkSays(
				"First, or pass --force (force: true) to override. Second or pass --force (force: true in the SDK) to retry.",
			),
			["Error (io): First. Second."],
		);
		assert.deepEqual(await forkSays("No period, or pass --force (force: true) to finish"), [
			"Error (io): No period, or pass --force (force: true) to finish",
		]);
		assert.deepEqual(await forkSays("No period. Pass --force (force: true) to finish"), [
			"Error (io): No period. Pass --force (force: true) to finish",
		]);

		for (const repeated of [
			" or pass --force (force: true) to ".repeat(REPEATED_PREFIXES),
			" or pass --force (force: true in the SDK) to ".repeat(REPEATED_PREFIXES),
			"Pass --force (force: true) to ".repeat(REPEATED_PREFIXES),
		]) {
			const start = performance.now();
			const err = await forkSays(repeated);
			const elapsedMs = performance.now() - start;
			assert.deepEqual(err, [`Error (io): ${repeated}`]);
			assert.ok(
				elapsedMs < LINEAR_REWRITE_BUDGET_MS,
				`Expected linear-time rewrite, took ${elapsedMs.toFixed(1)} ms`,
			);
		}
	});
});
