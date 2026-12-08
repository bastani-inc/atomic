/**
 * `atomic snapshots fork --new-chain` saves the worktree, so a busy worktree refuses it with the save's words. Fork
 * rewords them: it doesn't take `save --force`, and the command to run from outside is the fork itself.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const engine = vi.hoisted(() => ({ forkError: undefined as Error | undefined }));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		forkSnapshotInternal: async () => {
			throw engine.forkError;
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { SnapshotError } = await import("../../packages/coding-agent/src/core/snapshots/index.js");

/**
 * Prefixes in the messages the linear-time tests rewrite: rewriting them takes milliseconds, while the backtracking
 * regular expressions this rewrite replaced took tens of seconds on them.
 */
const REPEATED_PREFIXES = 40_000;
/** Generous headroom for a loaded CI runner, far below the backtracking cost. */
const LINEAR_REWRITE_BUDGET_MS = 2_000;

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "atomic-cli-fork-busy-"));
});

afterEach(async () => {
	vi.restoreAllMocks();
	engine.forkError = undefined;
	await rm(root, { recursive: true, force: true });
});

/** `command` run from `folder` as the busy message suggests it: PowerShell's `Set-Location` on Windows, `cd` elsewhere. */
function fromFolder(folder: string, command: string): string {
	return process.platform === "win32"
		? `Set-Location -LiteralPath ${folder} -ErrorAction Stop; ${command}`
		: `cd ${folder} && ${command}`;
}

async function fork(args: readonly string[], shellIn: string, busyMessage: string) {
	engine.forkError = new SnapshotError({ code: "busy", message: busyMessage, retryable: true });
	vi.spyOn(process, "cwd").mockReturnValue(shellIn);
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: shellIn,
		agentDir: join(root, "agent"),
		env: {},
		stdout: () => {},
		stderr: (line) => err.push(line),
	});
	return { code, err };
}

describe("fork --new-chain on a busy worktree", () => {
	test("drops save's --force advice and gives the fork to run from outside the worktree", async () => {
		const worktree = join(root, "wt");
		const mac = `Cannot detach macOS worktree image at "${worktree}" because it is busy (tried 3 times over 2 seconds). Close shells or editors inside the worktree or run \`atomic snapshots save --worktree ${worktree}\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files). (Resource busy)`;
		const run = await fork(["fork", "--new-chain", "--worktree", worktree], root, mac);
		assert.equal(run.code, 1);
		assert.deepEqual(run.err, [
			`Error (busy): Cannot detach macOS worktree image at "${worktree}" because it is busy (tried 3 times over 2 seconds). Close shells or editors inside the worktree or run \`${fromFolder(root, `atomic snapshots fork --new-chain --worktree ${worktree}`)}\` and retry. (Resource busy)`,
		]);

		// The fork to run from outside gives a typed storage URL only in its canonical form, and leaves out one without it.
		const typedStorage = await fork(
			[
				"fork",
				"--new-chain",
				"--worktree",
				worktree,
				"--storage",
				"s3://team-bucket/snaps",
				"--from-storage",
				"https://user:topsecret@example.com/store?sig=LEAKME",
			],
			root,
			mac,
		);
		assert.ok(
			typedStorage.err[0]!.includes(
				`\`${fromFolder(root, `atomic snapshots fork --new-chain --storage s3://team-bucket/snaps --worktree ${worktree}`)}\``,
			),
			typedStorage.err[0],
		);
		assert.doesNotMatch(typedStorage.err[0]!, /topsecret|LEAKME|--from-storage/u);

		const linux =
			"Programs are using the worktree: sleep (pid 7). Stop them (or leave the folder and close them), then save again. To detach anyway, run `atomic snapshots save --force`: they lose their open files.";
		const linuxRun = await fork(["fork", "--new-chain", "--worktree", worktree], root, linux);
		assert.deepEqual(linuxRun.err, [
			"Error (busy): Programs are using the worktree: sleep (pid 7). Stop them (or leave the folder and close them), then run the fork again.",
		]);
	});

	test.runIf(process.platform === "win32")(
		"on Windows, where a shell doesn't keep a folder something is mounted over, a shell inside gets the same advice",
		async () => {
			const worktree = join(root, "wt");
			const busy = `Cannot detach the worktree at "${worktree}" because it is busy. Close shells inside the worktree or run \`atomic snapshots save --worktree ${worktree}\` from outside the worktree and retry.`;
			const run = await fork(["fork", "--new-chain"], worktree, busy);
			assert.deepEqual(run.err, [
				`Error (busy): Cannot detach the worktree at "${worktree}" because it is busy. Close shells inside the worktree or run \`${fromFolder(root, `atomic snapshots fork --new-chain --worktree ${worktree}`)}\` and retry.`,
			]);
		},
	);

	test.skipIf(process.platform !== "linux")(
		"says so first when the shell running fork is inside the worktree",
		async () => {
			const mac = `Cannot detach the worktree at "/proc" because it is busy. Close shells inside the worktree or run \`atomic snapshots save --worktree /proc\` from outside the worktree and retry.`;
			const run = await fork(["fork", "--new-chain"], "/proc", mac);
			assert.deepEqual(run.err, [
				'Error (busy): Cannot detach the worktree at "/proc" because it is busy. Close shells inside the worktree or fork it from outside the worktree and retry. Your shell is inside the worktree; to fork it from outside instead, run `cd / && atomic snapshots fork --new-chain --worktree /proc`.',
			]);
		},
	);

	test("keeps unclosed save --force sentence intact and handles repeated sentence prefixes in linear time", async () => {
		const worktree = join(root, "wt");
		const unclosedSentence = "Busy. To detach anyway, run `atomic snapshots save --force`: no trailing dot";
		assert.deepEqual((await fork(["fork", "--new-chain", "--worktree", worktree], root, unclosedSentence)).err, [
			`Error (busy): ${unclosedSentence}`,
		]);

		const repeatedSentence = "To detach anyway, run `atomic snapshots save --force`: ".repeat(REPEATED_PREFIXES);
		const start = performance.now();
		const res = await fork(["fork", "--new-chain", "--worktree", worktree], root, repeatedSentence);
		const elapsedMs = performance.now() - start;
		assert.deepEqual(res.err, [`Error (busy): ${repeatedSentence}`]);
		assert.ok(
			elapsedMs < LINEAR_REWRITE_BUDGET_MS,
			`Expected linear-time rewrite for sentence prefix, took ${elapsedMs.toFixed(1)} ms`,
		);
	});

	test("keeps unclosed save --force parenthetical intact and handles repeated parenthetical prefixes in linear time", async () => {
		const worktree = join(root, "wt");
		const unclosedParen = "Busy; to detach anyway, run `atomic snapshots save --force` (no closing paren";
		assert.deepEqual((await fork(["fork", "--new-chain", "--worktree", worktree], root, unclosedParen)).err, [
			`Error (busy): ${unclosedParen}`,
		]);

		const repeatedParen = "; to detach anyway, run `atomic snapshots save --force` (".repeat(REPEATED_PREFIXES);
		const start = performance.now();
		const res = await fork(["fork", "--new-chain", "--worktree", worktree], root, repeatedParen);
		const elapsedMs = performance.now() - start;
		assert.deepEqual(res.err, [`Error (busy): ${repeatedParen}`]);
		assert.ok(
			elapsedMs < LINEAR_REWRITE_BUDGET_MS,
			`Expected linear-time rewrite for parenthetical prefix, took ${elapsedMs.toFixed(1)} ms`,
		);
	});
});
