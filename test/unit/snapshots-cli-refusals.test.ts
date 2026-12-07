import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

const restore = vi.hoisted(() => ({
	outcome: undefined as unknown,
	initCalls: 0,
	inits: [] as Record<string, unknown>[],
	restores: [] as Record<string, unknown>[],
	saves: [] as Record<string, unknown>[],
	saveOutcomes: [] as unknown[],
	baseProgress: [] as unknown[],
	prepares: [] as Record<string, unknown>[],
	forks: [] as Record<string, unknown>[],
	forkOutcomes: [] as unknown[],
	statusReport: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	const answer = async () => {
		if (restore.outcome instanceof Error) throw restore.outcome;
		return restore.outcome;
	};
	const init = async (options: Record<string, unknown>) => {
		restore.initCalls += 1;
		restore.inits.push(options);
		return answer();
	};
	const preparing = async (options: { onProgress?: (step: unknown) => void }) => {
		restore.prepares.push(options);
		for (const step of restore.baseProgress) options.onProgress?.(step);
		return answer();
	};
	return {
		...actual,
		restoreSnapshotInternal: async (options: Record<string, unknown>) => {
			restore.restores.push(options);
			return answer();
		},
		rollbackSnapshot: answer,
		rollbackSnapshotInternal: answer,
		initSnapshotWorktree: init,
		initSnapshotWorktreeInternal: init,
		saveSnapshotInternal: async (options: Record<string, unknown>) => {
			restore.saves.push(options);
			return restore.saveOutcomes.length > 0 ? restore.saveOutcomes.shift() : answer();
		},
		snapshotStatusInternal: async (...statusArgs: Parameters<typeof actual.snapshotStatusInternal>) =>
			restore.statusReport ?? actual.snapshotStatusInternal(...statusArgs),
		forkSnapshot: answer,
		forkSnapshotInternal: async (options: Record<string, unknown>) => {
			restore.forks.push(options);
			const outcome = restore.forkOutcomes.length > 0 ? restore.forkOutcomes.shift() : undefined;
			if (outcome instanceof Error) throw outcome;
			return outcome ?? answer();
		},
		prepareSnapshotBase: preparing,
		prepareSnapshotBaseInternal: preparing,
		ensureSnapshotBase: answer,
		ensureSnapshotBaseInternal: answer,
		listSnapshots: answer,
		listSnapshotsInternal: answer,
		snapshotHeadInternal: answer,
	};
});

// `status --check` and `on` end with a mount check that, on a Windows runner, makes and mounts a real VHDX (about 9 s
// each). These tests are about the commands' words, so the check answers at once.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/mount-check.js")>()),
	checkSnapshotMounting: async () => ({ ok: true, ms: 0, message: "not run in these tests" }),
}));

vi.mock("../../packages/coding-agent/src/core/snapshot-storage/index.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshot-storage/index.js")>();
	return {
		...actual,
		collectSnapshotStoreGarbage: async (...collectArgs: Parameters<typeof actual.collectSnapshotStoreGarbage>) => {
			if (restore.outcome instanceof Error) throw restore.outcome;
			return actual.collectSnapshotStoreGarbage(...collectArgs);
		},
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");
const { commandInFolder, quoteShellWord, SnapshotError, toSnapshotError } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { SnapshotStoreError } = await import("../../packages/coding-agent/src/core/snapshot-storage/index.js");
const { unconfirmedHeadUpdateError } = await import("../../packages/coding-agent/src/core/snapshots/capture.js");
const { assertMountPointEmptyBeforeFreshMount } = await import(
	"../../packages/coding-agent/src/core/snapshots/capture.js"
);

/** Every reason a restore or rollback can refuse by throwing, with the message the engine gives for it. */
const THROWN_REFUSALS = [
	{
		code: "chain-conflict",
		message:
			"The local worktree image has unsaved changes. Save them with `atomic snapshots save`, or run `atomic snapshots restore --force` to discard them and restore.",
	},
	{ code: "no-chain", message: "This checkout has no snapshot chain yet. Pass --chain <chain-id>." },
	{ code: "base-unavailable", message: "The prepared base for this snapshot is missing from storage." },
	{ code: "wrong-base", message: "The cached base does not match the snapshot's base." },
	{ code: "corrupt", message: "A stored chunk failed its checksum." },
	{ code: "privileges", message: "Mounting the image needs privileges this user does not have." },
	{
		code: "credentials-missing",
		message: "No AWS/S3 credentials found for s3://bucket/prefix (credentials-missing).",
	},
	{ code: "access-denied", message: "Storage refused the request (access-denied)." },
	{ code: "unreachable", message: "Snapshot storage could not be reached (unreachable)." },
	{ code: "restore-incomplete", message: "An earlier restore of this worktree did not finish." },
	{
		code: "target-not-empty",
		message:
			'The folder "/work/repo" is not empty (my-work.txt), and a worktree image mounted there would hide those files. Empty the folder or choose another one, or pass --force to mount over it anyway.',
	},
] as const;

/** Every reason a restore can come back conversation-only instead of restoring. */
const REPORTED_REFUSALS = [
	{ why: "snapshots-off", code: undefined, message: "Worktree snapshots are turned off." },
	{ why: "no-storage", code: "no-storage", message: "No snapshot storage is set (no-storage)." },
	{ why: "os-mismatch", code: "os-mismatch", message: "This worktree snapshot was created on darwin." },
	{ why: "kept", code: undefined, message: "The local image was kept because it has unsaved changes." },
] as const;

describe("atomic snapshots restore and rollback refusals", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-refusals-"));
	});

	afterEach(async () => {
		restore.outcome = undefined;
		restore.inits = [];
		restore.restores = [];
		restore.saves = [];
		restore.saveOutcomes = [];
		restore.baseProgress = [];
		restore.prepares = [];
		restore.forks = [];
		restore.forkOutcomes = [];
		restore.statusReport = undefined;
		vi.restoreAllMocks();
		await rm(tempDir, { recursive: true, force: true });
	});

	const run = async (args: string[], cwd = tempDir) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir: join(tempDir, "agent"),
			env: {},
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	/** How each command words the engine's force advice: only its own flag, and the command that was run. */
	const onCommandLine: Readonly<Record<string, (message: string) => string>> = {
		restore: (message) =>
			message.replace("`atomic snapshots restore --force`", "`atomic snapshots restore --chain c1 --force`"),
		rollback: (message) =>
			message.replace(
				"`atomic snapshots restore --force`",
				"`atomic snapshots rollback --chain c1 --generation 1 --force`",
			),
		init: (message) => message.replace(", or pass --force to mount over it anyway.", "."),
	};

	for (const command of [
		["restore", "--chain", "c1"],
		["rollback", "--chain", "c1", "--generation", "1"],
		["init", "--base", "b1"],
	]) {
		for (const refusal of THROWN_REFUSALS) {
			it(`${command[0]} refused with ${refusal.code}: one plain line, or a JSON error object, and exit 1`, async () => {
				restore.outcome = new SnapshotError({ code: refusal.code, message: refusal.message });
				const expected = onCommandLine[command[0]!]!(refusal.message);
				const plain = await run(command);
				assert.equal(plain.code, 1);
				assert.equal(plain.stdout, "");
				assert.equal(plain.stderr, `Error (${refusal.code}): ${expected}`);
				assert.doesNotMatch(plain.stderr, /force: true/u);

				const json = await run([...command, "--json"]);
				assert.equal(json.code, 1);
				assert.equal(json.stderr, "");
				assert.deepEqual(JSON.parse(json.stdout), {
					error: { code: refusal.code, message: expected, retryable: false },
				});
			});
		}
	}

	it("a refusal naming the restore or rollback to force suggests the command that was run, with --force", async () => {
		const unconfirmed = (forced: string) =>
			`"/work/wt" holds a worktree of chain "c1" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
			"its image is attached, and Atomic has no record of its files to compare with. Once the host reports the image unmounted, a content digest from it (`imageDigest`) can show the image untouched. Nothing was restored. " +
			"To keep any changes, save them first (`atomic snapshots save --worktree /work/wt`, or `atomic snapshots fork --new-chain --worktree /work/wt` when the chain's head has moved on); " +
			`then, or right away to discard them, restore generation 1 with \`${forced}\``;
		const cases: [string[], string][] = [
			[["restore", "--chain", "c1"], "atomic snapshots restore --into /work/wt --force"],
			[
				["restore", "--chain", "c1", "--generation", "1"],
				"atomic snapshots restore --generation 1 --into /work/wt --force",
			],
			[
				["rollback", "--chain", "c1", "--generation", "1"],
				"atomic snapshots rollback --generation 1 --worktree /work/wt --force",
			],
			[
				["rollback", "--chain", "c1", "--snapshot", "snap-1"],
				"atomic snapshots rollback --snapshot snap-1 --worktree /work/wt --force",
			],
			// Run from another folder, the command names the worktree it was given, so the rerun forces that one.
			[["restore", "--chain", "c1", "--into", "/work/wt"], "atomic snapshots restore --into /work/wt --force"],
			[
				["rollback", "--chain", "c1", "--generation", "1", "--worktree", "/work/wt"],
				"atomic snapshots rollback --generation 1 --worktree /work/wt --force",
			],
		];
		for (const [command, forced] of cases) {
			restore.outcome = new SnapshotError({
				code: "chain-conflict",
				message: `${unconfirmed(forced)} (force: true).`,
			});
			const plain = await run(command);
			assert.equal(plain.code, 1);
			assert.equal(
				plain.stderr,
				`Error (chain-conflict): ${unconfirmed(`atomic snapshots ${command.join(" ")} --force`)}.`,
			);
		}
	});

	for (const command of [
		["restore", "--chain", "c1"],
		["rollback", "--chain", "c1", "--generation", "1"],
	]) {
		it(`${command[0]} refused as busy by another command on the worktree says in JSON that running it again may work`, async () => {
			const message =
				"Another save of the worktree at /work/wt is running (atomic, pid 4242). Wait for it to finish, then run the command again.";
			restore.outcome = new SnapshotError({ code: "busy", message, retryable: true });

			const json = await run([...command, "--json"]);

			assert.equal(json.code, 1);
			assert.deepEqual(JSON.parse(json.stdout), { error: { code: "busy", message, retryable: true } });
		});
	}

	it("a restore of a chain with no snapshots gives the list command with the storage options it was run with", async () => {
		restore.outcome = { status: "none", chain: "c9", storage: "s3://team-bucket/snaps" };

		const result = await run([
			"restore",
			"--json",
			"--chain",
			"c9",
			"--storage",
			"s3://team-bucket/snaps",
			"--credential-file",
			"creds/ci host.json",
		]);

		assert.equal(result.code, 1);
		assert.deepEqual(JSON.parse(result.stdout), {
			error: {
				code: "no-chain",
				message:
					"Chain c9 has no snapshots in s3://team-bucket/snaps, so nothing was restored. Check the chain ID " +
					`(\`atomic snapshots list --chain c9 --storage s3://team-bucket/snaps --credential-file ${quoteShellWord("creds/ci host.json")}\`) ` +
					"and snapshots.storage.",
				retryable: false,
			},
		});
	});

	it("a restore of a chain with no snapshots gives the list command without storage options it never used", async () => {
		const typed = [
			"restore",
			"--json",
			"--chain",
			"c9",
			"--storage",
			"s3://team-bucket/snaps",
			"--credential-file",
			"c.json",
		];
		const list = async (args: readonly string[], env: NodeJS.ProcessEnv) => {
			restore.outcome = { status: "none", chain: "c9", storage: "s3://active/snaps" };
			const stdout: string[] = [];
			const code = await runSnapshotsCommand(args, {
				cwd: tempDir,
				agentDir: join(tempDir, "agent"),
				env,
				stdout: (line) => stdout.push(line),
				stderr: () => {},
			});
			assert.equal(code, 1);
			return (JSON.parse(stdout.join("\n")) as { error: { message: string } }).error.message;
		};
		// With the command line left out of the settings sources, the restore read neither option.
		const envOnly = await list(typed, { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" });
		assert.ok(envOnly.includes("(`atomic snapshots list --chain c9`)"), envOnly);
		// A storage URL the settings resolver can't read has no canonical form, so the list leaves it out.
		const withCredentials = await list(
			["restore", "--json", "--chain", "c9", "--storage", "https://user:topsecret@example.com/store?sig=LEAKME"],
			{},
		);
		assert.ok(withCredentials.includes("(`atomic snapshots list --chain c9`)"), withCredentials);
		assert.doesNotMatch(withCredentials, /topsecret|LEAKME/u);
	});

	it("a rollback to the generation the worktree holds, refused for unsaved edits, gives that rollback with --force", async () => {
		const worktree = join(tempDir, "wt");
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			message: `"${worktree}" already holds generation 3 of chain "c1", and it has unsaved changes; nothing was restored, and its files are as they were. Run \`atomic snapshots save --worktree ${worktree} --chain c1\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${worktree}\` to keep them on a new chain, or \`atomic snapshots rollback --chain c1 --generation 3 --worktree ${worktree} --force\` (force: true) to discard them and restore generation 3.`,
		});
		const refused = await run(["rollback", "--generation", "3", "--worktree", worktree]);
		assert.equal(refused.code, 1);
		assert.ok(
			refused.stderr.endsWith(
				`or \`atomic snapshots rollback --generation 3 --worktree ${worktree} --force\` to discard them and restore generation 3.`,
			),
			refused.stderr,
		);
		assert.doesNotMatch(refused.stderr, /snapshots restore --force|force: true/u);
	});

	it("a refused restore over unsaved changes suggests saving them to the chain it restored, with the storage options it was given", async () => {
		const worktree = join(tempDir, "wt");
		const folder = quoteShellWord(worktree);
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			message: `"${worktree}" already holds generation 2 of chain "a", and it has unsaved changes; nothing was restored, and its files are as they were. Run \`atomic snapshots save --worktree ${folder} --chain a\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${folder}\` to keep them on a new chain, or \`atomic snapshots restore --force --into ${folder}\` (force: true) to discard them and restore generation 2.`,
		});
		const credentials = quoteShellWord("creds/ci host.json");
		const refused = await run([
			"restore",
			"--chain",
			"a",
			"--into",
			worktree,
			"--storage",
			"s3://team-bucket/snaps",
			"--credential-file",
			"creds/ci host.json",
		]);
		assert.equal(refused.code, 1);
		// The suggested commands name the credential file in full, as the restore read it: from the folder it restores
		// into, whose settings it uses. The restore to force is the one that was run, from the folder it ran in.
		const storage = `--storage s3://team-bucket/snaps --credential-file ${quoteShellWord(join(worktree, "creds/ci host.json"))}`;
		assert.equal(
			refused.stderr,
			`Error (chain-conflict): "${worktree}" already holds generation 2 of chain "a", and it has unsaved changes; nothing was restored, and its files are as they were. ` +
				`Run \`atomic snapshots save --worktree ${folder} --chain a ${storage}\` to keep them in this chain, ` +
				`\`atomic snapshots fork --new-chain --worktree ${folder} ${storage}\` to keep them on a new chain, ` +
				`or \`atomic snapshots restore --chain a --into ${folder} --storage s3://team-bucket/snaps --credential-file ${credentials} --force\` ` +
				"to discard them and restore generation 2.",
		);
	});

	it("a restore given --into twice reads a relative credential file from the folder it used, the last one", async () => {
		const first = join(tempDir, "first");
		const worktree = join(tempDir, "wt");
		const folder = quoteShellWord(worktree);
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			message: `Run \`atomic snapshots save --worktree ${folder} --chain a\` to keep them in this chain.`,
		});
		const refused = await run([
			"restore",
			"--chain",
			"a",
			"--into",
			first,
			"--into",
			worktree,
			"--credential-file",
			"c.json",
		]);
		assert.equal(
			refused.stderr,
			`Error (chain-conflict): Run \`atomic snapshots save --worktree ${folder} --chain a --credential-file ${quoteShellWord(join(worktree, "c.json"))}\` to keep them in this chain.`,
		);
	});

	it("a save named by --worktree suggests commands with the credential file it read from the folder it ran in", async () => {
		const worktree = join(tempDir, "wt");
		const folder = quoteShellWord(worktree);
		restore.saveOutcomes = [
			{
				saved: false,
				omitted: [],
				error: new SnapshotError({
					code: "chain-conflict",
					message: `The head of chain "c1" moved on. Run \`atomic snapshots fork --new-chain --worktree ${folder}\` to save this worktree as generation 1 of a new chain.`,
				}),
				ms: 1,
			},
		];
		const refused = await run(["save", "--worktree", worktree, "--credential-file", "creds/ci host.json"]);
		assert.equal(refused.code, 1);
		assert.equal(
			refused.stderr,
			`Error (chain-conflict): The head of chain "c1" moved on. Run \`atomic snapshots fork --new-chain --worktree ${folder} ` +
				`--credential-file ${quoteShellWord(join(tempDir, "creds/ci host.json"))}\` to save this worktree as generation 1 of a new chain.`,
		);
	});

	it("a host save with a key file says how the suggested command reads the same key, without the key", async () => {
		const throttled = new SnapshotStoreError({
			code: "throttled",
			storageUrl: "s3://team-bucket/snaps",
			summary: 'S3 throttled requests while updating "heads/c1.json" under s3://team-bucket/snaps (SlowDown)',
			hint: "Atomic gave up after 3 tries, waiting between them; the last one was throttled too.",
			retryable: true,
		});
		for (const json of [false, true]) {
			restore.saveOutcomes = [
				{ saved: false, omitted: [], error: unconfirmedHeadUpdateError(throttled, "c1", 4, tempDir), ms: 1 },
			];
			const refused = await run([
				"host",
				"save",
				...(json ? ["--json-events"] : []),
				"--chain",
				"c1",
				"--storage",
				"s3://team-bucket/snaps",
				"--encryption-key-file",
				"keys/chain.key",
			]);
			assert.equal(refused.code, 1);
			const message = json
				? (JSON.parse(refused.stdout.split("\n").at(-1)!) as { error: { message: string } }).error.message
				: refused.stderr;
			const setting = JSON.stringify({ mode: "aes-256-gcm", keyFile: join(tempDir, "keys/chain.key") });
			assert.ok(
				message.endsWith(
					`Run \`atomic snapshots list --chain c1 --worktree ${quoteShellWord(tempDir)} --storage s3://team-bucket/snaps\` to see, before you run the command ` +
						"again. That command doesn't take --encryption-key-file: first set snapshots.encryption to " +
						`${setting} in your settings.`,
				),
				message,
			);
		}
	});

	it("a suggested command names a typed storage URL only in its canonical form, and no option the settings sources leave out", async () => {
		const worktree = join(tempDir, "wt");
		const folder = quoteShellWord(worktree);
		const refusal = new SnapshotError({
			code: "chain-conflict",
			message: `"${worktree}" already holds generation 2 of chain "a", and it has unsaved changes; nothing was restored, and its files are as they were. Run \`atomic snapshots save --worktree ${folder} --chain a\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${folder}\` to keep them on a new chain, or \`atomic snapshots restore --force --into ${folder}\` (force: true) to discard them and restore generation 2.`,
		});
		const typed = [
			"restore",
			"--chain",
			"a",
			"--into",
			worktree,
			"--storage",
			"https://user:topsecret@example.com/store?sig=LEAKME",
			"--base-storage",
			"https://acct.blob.core.windows.net/bases/prefix?sv=2025-01-05&sp=r&sig=BASELEAK",
		];
		for (const json of [false, true]) {
			restore.outcome = refusal;
			const refused = await run(json ? [...typed, "--json"] : typed);
			assert.equal(refused.code, 1);
			// Nothing printed, raw or decoded, holds the credentials.
			assert.doesNotMatch(`${refused.stdout}\n${refused.stderr}`, /topsecret|LEAKME|BASELEAK/u);
			const shown = json
				? (JSON.parse(refused.stdout) as { error: { message: string } }).error.message
				: refused.stderr;
			// A storage URL the settings resolver can't read has no canonical form, so the suggested commands leave it out.
			assert.ok(shown.includes(`atomic snapshots save --worktree ${folder} --chain a\``), shown);
			assert.ok(shown.includes(`atomic snapshots fork --new-chain --worktree ${folder}\``), shown);
			assert.doesNotMatch(shown, /topsecret|LEAKME|BASELEAK/u);
		}

		// Options that ATOMIC_SNAPSHOTS_SETTINGS_SOURCES leaves out were never used, so no suggested command repeats them.
		restore.outcome = refusal;
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(
			[
				"restore",
				"--chain",
				"a",
				"--into",
				worktree,
				"--storage",
				"s3://team-bucket/snaps",
				"--credential-file",
				"c.json",
			],
			{
				cwd: tempDir,
				agentDir: join(tempDir, "agent"),
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" },
				stdout: () => {},
				stderr: (line) => stderr.push(line),
			},
		);
		assert.equal(code, 1);
		assert.ok(
			stderr.join("\n").includes(`atomic snapshots save --worktree ${folder} --chain a\` to keep`),
			stderr.join("\n"),
		);
		assert.ok(
			stderr.join("\n").includes(`atomic snapshots fork --new-chain --worktree ${folder}\` to keep`),
			stderr.join("\n"),
		);
		assert.ok(
			stderr.join("\n").includes(`\`atomic snapshots restore --chain a --into ${folder} --force\` to discard`),
			stderr.join("\n"),
		);
	});

	it("a suggested command over a folder quoted with an escaped quote gets the storage options after it, and a message that only looks like one is left as it is", async () => {
		// POSIX writes a quote inside a single-quoted word as '\'', PowerShell doubles it.
		for (const folder of [`'${join(tempDir, "it")}'\\''s wt'`, `'${join(tempDir, "it")}''s wt'`]) {
			restore.outcome = new SnapshotError({
				code: "chain-conflict",
				message: `Run \`atomic snapshots save --worktree ${folder} --chain a\` to keep them in this chain.`,
			});
			const refused = await run([
				"restore",
				"--chain",
				"a",
				"--into",
				join(tempDir, "wt"),
				"--storage",
				"s3://team-bucket/snaps",
			]);
			assert.equal(
				refused.stderr,
				`Error (chain-conflict): Run \`atomic snapshots save --worktree ${folder} --chain a --storage s3://team-bucket/snaps\` to keep them in this chain.`,
			);
		}
		// Many quoted words and no closing backtick: no command, read once.
		const unclosed = `Run \`atomic snapshots save ${"'a' ".repeat(20_000)}and more.`;
		restore.outcome = new SnapshotError({ code: "chain-conflict", message: unclosed });
		const started = performance.now();
		const refused = await run([
			"restore",
			"--chain",
			"a",
			"--into",
			join(tempDir, "wt"),
			"--storage",
			"s3://team-bucket/snaps",
		]);
		assert.ok(performance.now() - started < 2_000);
		assert.equal(refused.stderr, `Error (chain-conflict): ${unclosed}`);
	});

	it("a suggested command over a folder whose quoted name has a backtick or an option's name gets the storage options after the folder", async () => {
		for (const name of ["wt `b` $(c)", "wt --storage elsewhere"]) {
			const worktree = join(tempDir, name);
			const folder = `'${worktree}'`;
			restore.outcome = new SnapshotError({
				code: "chain-conflict",
				message: `"${worktree}" already holds generation 2 of chain "a", and it has unsaved changes; nothing was restored, and its files are as they were. Run \`atomic snapshots save --worktree ${folder} --chain a\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${folder}\` to keep them on a new chain, or \`atomic snapshots restore --force --into ${folder}\` (force: true) to discard them and restore generation 2.`,
			});
			const refused = await run([
				"restore",
				"--chain",
				"a",
				"--into",
				worktree,
				"--storage",
				"s3://team-bucket/snaps",
			]);
			assert.equal(refused.code, 1);
			assert.ok(
				refused.stderr.includes(
					`Run \`atomic snapshots save --worktree ${folder} --chain a --storage s3://team-bucket/snaps\` to keep them in this chain, ` +
						`\`atomic snapshots fork --new-chain --worktree ${folder} --storage s3://team-bucket/snaps\` to keep them on a new chain,`,
				),
				refused.stderr,
			);
		}
	});

	it("a fork that published its chain but couldn't put the files in the folder suggests the restore with the fork's storage and credential file", async () => {
		const into = join(tempDir, "forked");
		restore.forkOutcomes = [
			new SnapshotError({
				code: "throttled",
				retryable: true,
				message:
					`Forked chain c1 generation 3 to the new chain c2 (s1), but its files couldn't be put in ${into}: The storage throttled the request. ` +
					`Fix that, then run \`atomic snapshots restore --snapshots --chain c2 --into ${quoteShellWord(into)}\`.`,
			}),
		];
		const refused = await run([
			"fork",
			"--from-chain",
			"c1",
			"--chain",
			"c2",
			"--into",
			into,
			"--storage",
			"s3://team-bucket/snaps",
			"--credential-file",
			"creds/ci host.json",
		]);
		assert.equal(refused.code, 1);
		// A fork reads its settings in the folder it forks into, so a credential file typed relative is that folder's.
		assert.equal(
			refused.stderr,
			`Error (throttled): Forked chain c1 generation 3 to the new chain c2 (s1), but its files couldn't be put in ${into}: ` +
				`The storage throttled the request. Fix that, then run \`atomic snapshots restore --snapshots --chain c2 --into ${quoteShellWord(into)} ` +
				`--storage s3://team-bucket/snaps --credential-file ${quoteShellWord(join(into, "creds/ci host.json"))}\`.`,
		);
	});

	it("a save that can't tell whether the storage took its head update says so, not that nothing was saved", async () => {
		const throttled = new SnapshotStoreError({
			code: "throttled",
			storageUrl: "s3://team-bucket/snaps",
			summary: 'S3 throttled requests while updating "heads/c1.json" under s3://team-bucket/snaps (SlowDown)',
			hint: "Atomic gave up after 3 tries, waiting between them; the last one was throttled too.",
			retryable: true,
		});
		restore.saveOutcomes = [
			{ saved: false, omitted: [], error: unconfirmedHeadUpdateError(throttled, "c1", 4, tempDir), ms: 1 },
		];
		const refused = await run(["save", "--chain", "c1", "--storage", "s3://team-bucket/snaps"]);
		assert.equal(refused.code, 1);
		const words =
			'S3 throttled requests while updating "heads/c1.json" under s3://team-bucket/snaps (SlowDown). ' +
			"Atomic gave up after 3 tries, waiting between them; the last one was throttled too. Atomic sent the update that " +
			'makes generation 4 the head of chain "c1", but can\'t tell whether the storage took it. Run ' +
			`\`atomic snapshots list --chain c1 --worktree ${quoteShellWord(tempDir)} --storage s3://team-bucket/snaps\` to see, before you run the command again.`;
		assert.equal(refused.stderr, `Error (throttled): ${words}`);

		// A host's JSON events end with the same words.
		restore.saveOutcomes = [
			{ saved: false, omitted: [], error: unconfirmedHeadUpdateError(throttled, "c1", 4, tempDir), ms: 1 },
		];
		const events = await run([
			"host",
			"save",
			"--json-events",
			"--chain",
			"c1",
			"--storage",
			"s3://team-bucket/snaps",
		]);
		assert.equal(events.code, 1);
		const result = JSON.parse(events.stdout.split("\n").at(-1)!) as {
			type: string;
			error: { code: string; message: string };
		};
		assert.equal(result.type, "result");
		assert.equal(result.error.code, "throttled");
		assert.equal(result.error.message, words);
	});

	it("a refused restore over a folder whose name has shell characters suggests a command that quotes it, with `$&` kept literal", async () => {
		const worktree = join(tempDir, 'wt "a" $& `b` $(c)');
		// The name has no single quote, so PowerShell and a POSIX shell both take it single-quoted as it is.
		const quotedByEngine = `'${worktree}'`;
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			message: `"${worktree}" already holds generation 2 of chain "c1", and it has unsaved changes; nothing was restored, and its files are as they were. Run \`atomic snapshots save --worktree ${quotedByEngine} --chain c1\` to keep them in this chain, \`atomic snapshots fork --new-chain --worktree ${quotedByEngine}\` to keep them on a new chain, or \`atomic snapshots restore --force --into ${quotedByEngine}\` (force: true) to discard them and restore generation 2.`,
		});
		const refused = await run(["restore", "--chain", "c1", "--into", worktree]);
		assert.equal(refused.code, 1);
		const expected = `or \`atomic snapshots restore --chain c1 --into '${worktree}' --force\` to discard them and restore generation 2.`;
		assert.ok(refused.stderr.endsWith(expected), refused.stderr);
		assert.doesNotMatch(refused.stderr, /force: true/u);
	});

	it.each([
		["an apostrophe", "Sam's worktree", "Sam's.img"],
		["a typographic apostrophe", "Sam\u2019s worktree", "Sam\u2019s.img"],
	])(
		"a refused restore into a folder whose name has %s suggests the whole command that was run, with --force",
		async (_kind, name, imageName) => {
			const worktree = join(tempDir, name);
			const image = join(tempDir, "images", imageName);
			restore.outcome = new SnapshotError({
				code: "chain-conflict",
				message: `"${worktree}" holds a worktree of chain "c1" that Atomic set up, and Atomic can't tell whether it has unsaved changes: Atomic has no record of its files to compare with. Nothing was restored. To keep any changes, save the worktree first; to discard them and restore generation 1, run \`atomic snapshots restore --into ${quoteShellWord(worktree)} --force\` (force: true).`,
			});
			const command = [
				"restore",
				"--chain",
				"c1",
				"--storage",
				"s3://team-bucket/snaps",
				"--image",
				image,
				"--into",
				worktree,
			];
			const refused = await run(command);
			assert.equal(refused.code, 1);
			// The storage and image it was run with stay in the command it suggests.
			assert.ok(
				refused.stderr.endsWith(
					`run \`atomic snapshots restore --chain c1 --storage s3://team-bucket/snaps --image ${quoteShellWord(image)} --into ${quoteShellWord(worktree)} --force\`.`,
				),
				refused.stderr,
			);
		},
	);

	it("the unsaved-edits refusal of a rollback gives that rollback with --force, from the worktree it named", async () => {
		const worktree = join(tempDir, "my worktree");
		restore.outcome = {
			status: "conversation-only",
			why: "kept",
			message:
				'Local worktree image "/images/wt-1/worktree.img" has unsaved changes or belongs to another state; keeping local files unchanged. Run `atomic snapshots fork --new-chain --worktree /work/wt-1` to save local edits on a new chain, or `atomic snapshots rollback --chain c1 --generation 1 --worktree /work/wt-1 --force` (force: true) to discard local edits and roll back.',
		};
		const refused = await run(["rollback", "--generation", "1", "--worktree", worktree]);
		assert.equal(refused.code, 1);
		assert.ok(
			refused.stderr.endsWith(
				`or \`atomic snapshots rollback --generation 1 --worktree '${worktree}' --force\` to discard local edits and roll back.`,
			),
			refused.stderr,
		);
		assert.doesNotMatch(refused.stderr, /force: true/u);
	});

	it("rollback --json omits head-advanced conflict fields when the refusal has none", async () => {
		const worktree = join(tempDir, "wt-json");
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			message:
				'Local worktree image "/images/wt-1/worktree.img" has unsaved changes or belongs to another state; keeping local files unchanged. Run `atomic snapshots fork --new-chain --worktree /work/wt-1` to save local edits on a new chain, or `atomic snapshots rollback --chain c1 --generation 1 --worktree /work/wt-1 --force` (force: true) to discard local edits and roll back.',
			retryable: false,
		});
		const refused = await run(["rollback", "--generation", "1", "--worktree", worktree, "--json"]);
		assert.equal(refused.code, 1);
		const parsed = JSON.parse(refused.stdout) as { error: Record<string, unknown> };
		assert.equal(parsed.error.code, "chain-conflict");
		assert.equal(parsed.error.conflict, undefined);
		assert.equal(parsed.error.headGeneration, undefined);
		assert.equal(parsed.error.expectedGeneration, undefined);
		assert.ok(
			String(parsed.error.message).endsWith(
				`or \`atomic snapshots rollback --generation 1 --worktree ${worktree} --force\` to discard local edits and roll back.`,
			),
			String(parsed.error.message),
		);
	});

	for (const refusal of REPORTED_REFUSALS) {
		it(`restore that comes back conversation-only (${refusal.why}) says why and exits 1`, async () => {
			restore.outcome = {
				status: "conversation-only",
				why: refusal.why,
				message: refusal.message,
				...(refusal.code !== undefined
					? { error: new SnapshotError({ code: refusal.code, message: refusal.message }) }
					: {}),
			};
			const plain = await run(["restore", "--chain", "c1"]);
			assert.equal(plain.code, 1);
			assert.equal(plain.stderr, `Error (${refusal.code ?? refusal.why}): ${refusal.message}`);
			assert.doesNotMatch(plain.stderr, /\n\s+at /);

			const json = await run(["restore", "--chain", "c1", "--json"]);
			assert.equal(json.code, 1);
			const report = JSON.parse(json.stdout) as { status: string; why: string; message: string };
			assert.equal(report.status, "conversation-only");
			assert.equal(report.why, refusal.why);
			assert.equal(report.message, refusal.message);
		});
	}

	it("a storage error reads as its summary and hint, keeping its own text that looks like its code", async () => {
		// A storage location whose name holds the same parenthesized text as the error's code: only the marker the
		// error's formatter added goes, never part of the location the person needs.
		const storage = "file:///srv/backup (unreachable)/snapshots";
		const storeError = new SnapshotStoreError({
			code: "unreachable",
			storageUrl: storage,
			summary: `Snapshot storage ${storage} could not be reached`,
			hint: `Check that ${storage} exists, then run the command again.`,
		});
		restore.outcome = toSnapshotError(storeError);
		const plain = await run(["restore", "--chain", "c1"]);
		assert.equal(plain.code, 1);
		assert.equal(
			plain.stderr,
			"Error (unreachable): Snapshot storage file:///srv/backup (unreachable)/snapshots could not be reached. " +
				"Check that file:///srv/backup (unreachable)/snapshots exists, then run the command again.",
		);

		// JSON keeps the error's own message, code and all.
		const json = await run(["restore", "--chain", "c1", "--json"]);
		assert.deepEqual(JSON.parse(json.stdout).error.message, storeError.message);
	});

	it("a folder that is not empty is refused with its own code, naming the folder and the fix", async () => {
		const folder = join(tempDir, "with-work");
		await mkdir(folder);
		await writeFile(join(folder, "my-work.txt"), "keep me\n");
		await assert.rejects(assertMountPointEmptyBeforeFreshMount(folder, { surface: "cli" }), (error: unknown) => {
			assert.ok(error instanceof SnapshotError);
			assert.equal(error.code, "target-not-empty");
			assert.equal(
				error.message,
				`The folder "${folder}" is not empty (my-work.txt), and a worktree image mounted there would hide those files. Empty the folder or choose another one, or pass --force to mount over it anyway.`,
			);
			return true;
		});
		await assert.doesNotReject(assertMountPointEmptyBeforeFreshMount(join(tempDir, "missing"), { surface: "cli" }));
	});

	it.skipIf(process.platform === "win32")(
		"init refuses to mount over the folder the shell is in, and says how to run it from outside",
		async () => {
			const before = restore.initCalls;
			const stdout: string[] = [];
			const stderr: string[] = [];
			const code = await runSnapshotsCommand(["init", "--base", "b1"], {
				cwd: process.cwd(),
				agentDir: join(tempDir, "agent"),
				env: {},
				stdout: (line) => stdout.push(line),
				stderr: (line) => stderr.push(line),
			});
			assert.equal(code, 1);
			assert.equal(restore.initCalls, before);
			assert.match(
				stderr.join("\n"),
				/^Error: Atomic would mount the worktree image over .*, the folder your shell is in\./,
			);
			assert.match(stderr.join("\n"), /`cd \S+ && atomic snapshots init --base b1 --worktree .*`, then `cd .*`\.$/);
		},
	);

	it.skipIf(process.platform === "win32")(
		"init refuses to mount over the folder the shell is in when that folder's path goes through a link, as the temporary folder's does on macOS",
		async () => {
			await mkdir(join(tempDir, "real", "wt"), { recursive: true });
			await symlink(join(tempDir, "real"), join(tempDir, "link"));
			const worktree = join(tempDir, "link", "wt");
			const before = restore.initCalls;
			const stderr: string[] = [];
			const previous = process.cwd();
			process.chdir(worktree);
			let code: number;
			try {
				code = await runSnapshotsCommand(["init", "--base", "b1"], {
					cwd: worktree,
					agentDir: join(tempDir, "agent"),
					env: {},
					stdout: () => undefined,
					stderr: (line) => stderr.push(line),
				});
			} finally {
				process.chdir(previous);
			}
			assert.equal(code, 1);
			assert.equal(restore.initCalls, before);
			assert.ok(
				stderr[0]?.startsWith(
					`Error: Atomic would mount the worktree image over ${worktree}, the folder your shell is in.`,
				),
				stderr.join("\n"),
			);
		},
	);

	it("every atomic snapshots command a message suggests runs as written", async () => {
		const sources = [
			"packages/coding-agent/src/core/snapshots",
			"packages/coding-agent/src/core/snapshot-storage",
			"packages/coding-agent/src/cli/snapshots-command.ts",
			"packages/coding-agent/src/cli/storage-command.ts",
			"packages/coding-agent/src/cli/blueprint-command.ts",
			"packages/coding-agent/src/core/agent-session-snapshots.ts",
		];
		const files = sources.flatMap((source) => {
			const path = join(REPO_ROOT, source);
			return source.endsWith(".ts")
				? [path]
				: readdirSync(path)
						.filter((name) => name.endsWith(".ts"))
						.map((name) => join(path, name));
		});
		const suggested = new Set<string>();
		for (const file of files) {
			for (const match of readFileSync(file, "utf8").matchAll(/`atomic snapshots ([^`]+?)\\?`/g)) {
				const command = match[1]!.trim();
				// Usage summaries with optional parts, and a bare subcommand name, are references rather than commands to copy.
				if (!command.includes("[") && /\s/.test(command)) suggested.add(command);
			}
		}
		assert.ok(suggested.has("restore --force"), [...suggested].join("\n"));
		const storageUrl = pathToFileURL(join(tempDir, "store")).href;
		for (const command of suggested) {
			restore.outcome = new SnapshotError({ code: "io", message: "engine not reached in this test" });
			const args = command
				.replace(/--generation \$\{[^}]*\}/g, "--generation 1")
				.replace(/\$\{[^}]*\}/g, join(tempDir, "worktree"))
				.replace(/<url>|file:\/\/\$HOME\/atomic-snapshots/g, storageUrl)
				.replace(/<baseId>|\bX\b/g, "b1")
				.replace(/<n>|\bN\b/g, "1")
				.split(/\s+/)
				.map((arg) => arg.replace(/^"|"$/g, ""))
				.filter((arg) => arg !== "");
			const result = await run(args);
			assert.notEqual(result.code, 2, `atomic snapshots ${command}\n${result.stderr}`);
			assert.doesNotMatch(result.stderr, /Unknown option|requires a value|Unknown snapshots subcommand/, command);
		}
	});

	const mountedFolder = ["/dev/shm", "/proc", "/sys"].find((folder) => {
		try {
			return statSync(folder).dev !== statSync(dirname(folder)).dev;
		} catch {
			return false;
		}
	});

	it.skipIf(process.platform === "win32" || mountedFolder === undefined)(
		"restore and rollback refuse to detach a worktree the shell is inside, and give the command to run from outside",
		async () => {
			const worktree = mountedFolder!;
			vi.spyOn(process, "cwd").mockReturnValue(worktree);
			restore.outcome = { status: "current", snapshotId: "s", chain: "c1", generation: 1, baseId: "b" };
			const expected = (command: string) =>
				`Error (busy): Your shell is inside the worktree ${worktree}, so its image can't be detached for this. Run it from outside instead: \`cd ${dirname(worktree)} && atomic snapshots ${command}\`.`;

			const rollback = await runSnapshotsCommand(["rollback", "--chain", "c1", "--generation", "1"], {
				cwd: worktree,
				agentDir: join(tempDir, "agent"),
				env: {},
				stdout: () => {},
				stderr: (line) => {
					assert.equal(line, expected(`rollback --chain c1 --generation 1 --worktree ${worktree}`));
				},
			});
			assert.equal(rollback, 1);

			const json: string[] = [];
			const restored = await runSnapshotsCommand(["restore", "--chain", "c1", "--json"], {
				cwd: worktree,
				agentDir: join(tempDir, "agent"),
				env: {},
				stdout: (line) => json.push(line),
				stderr: () => {},
			});
			assert.equal(restored, 1);
			const error = (JSON.parse(json.join("\n")) as { error: { code: string; message: string } }).error;
			assert.equal(error.code, "busy");
			assert.equal(
				`Error (${error.code}): ${error.message}`,
				expected(`restore --chain c1 --json --into ${worktree}`),
			);
		},
	);

	it("save detaches the image and saves when the image folder can't make a quick copy", async () => {
		const noQuickCopy = new SnapshotError({
			code: "no-quick-copy",
			message: "Can't save while the worktree is mounted.",
		});
		restore.saveOutcomes = [
			{ saved: false, omitted: [], error: noQuickCopy, ms: 1 },
			{
				saved: true,
				partial: false,
				snapshotId: "s2",
				chain: "c1",
				generation: 2,
				baseId: "b",
				engine: "content",
				compression: "zstd",
				diffDataBytes: 1,
				uploadedBytes: 1,
				totalBytes: 1,
				unchanged: false,
				omitted: [],
				notPreserved: [],
				ms: 1,
			},
		];
		const result = await run(["save", "--chain", "c1"]);
		assert.equal(result.code, 0, result.stderr);
		assert.deepEqual(
			restore.saves.map((options) => [options.reason, options.keepMounted]),
			[
				["manual", undefined],
				["release", true],
			],
		);
		assert.match(result.stdout, /^saved s2 on chain c1 generation 2/);
	});

	it.skipIf(process.platform === "win32")(
		"save without a quick copy from inside the worktree saves while the shell stays there",
		async () => {
			const worktree = join(tempDir, "wt");
			await mkdir(worktree);
			vi.spyOn(process, "cwd").mockReturnValue(worktree);
			restore.saveOutcomes = [
				{
					saved: false,
					omitted: [],
					error: new SnapshotError({
						code: "no-quick-copy",
						message: "Can't save while the worktree is mounted.",
					}),
					ms: 1,
				},
				{
					saved: true,
					partial: false,
					snapshotId: "s3",
					chain: "c1",
					generation: 3,
					baseId: "b",
					engine: "content",
					compression: "zstd",
					diffDataBytes: 1,
					uploadedBytes: 1,
					totalBytes: 1,
					unchanged: false,
					omitted: [],
					notPreserved: [],
					ms: 1,
				},
			];
			const result = await run(["save"], worktree);
			assert.equal(result.code, 0, result.stderr);
			assert.deepEqual(
				restore.saves.map((options) => [options.reason, options.keepMounted]),
				[
					["manual", undefined],
					["release", true],
				],
			);
			assert.match(result.stdout, /^saved s3 on chain c1 generation 3/);
		},
	);

	it("a busy worktree that refused to detach is told it can also be named with --worktree", async () => {
		const worktree = join(tempDir, "wt-busy");
		const engine = `Cannot unmount "${worktree}" because it is busy. Active processes holding the mount: sleep (pid 4242). Change directory outside the worktree, close running processes inside it, and retry.`;
		restore.saveOutcomes = [
			{ saved: false, omitted: [], error: new SnapshotError({ code: "busy", message: engine }), ms: 1 },
		];
		const result = await run(["save", "--worktree", worktree]);
		assert.equal(result.code, 1);
		assert.equal(
			result.stderr,
			`Error (busy): Cannot unmount "${worktree}" because it is busy. Active processes holding the mount: sleep (pid 4242). Change directory outside the worktree (or pass --worktree <dir>), close running processes inside it, and retry.`,
		);
	});

	it.skipIf(process.platform === "win32")(
		"save from inside a worktree it can't save without detaching says why and gives the command to run from outside",
		async () => {
			const worktree = join(tempDir, "wt");
			await mkdir(worktree);
			vi.spyOn(process, "cwd").mockReturnValue(worktree);
			const busy =
				`Cannot unmount "${worktree}" because it is busy. Saving it without detaching it failed too: copying its ` +
				"3.0 GiB image didn't finish within 10 s of pausing the worktree.";
			restore.saveOutcomes = [
				{
					saved: false,
					omitted: [],
					error: new SnapshotError({
						code: "no-quick-copy",
						message: "Can't save while the worktree is mounted.",
					}),
					ms: 1,
				},
				{ saved: false, omitted: [], error: new SnapshotError({ code: "busy", message: busy }), ms: 1 },
			];
			const result = await run(["save"], worktree);
			assert.equal(result.code, 1);
			assert.equal(restore.saves.length, 2);
			assert.equal(
				result.stderr,
				`Error (busy): ${busy} Your shell is inside the worktree; to save it from outside instead, run \`cd ${tempDir} && atomic snapshots save --worktree ${worktree}\`.`,
			);
		},
	);

	it("a restore says whether it made a quick copy or copied the whole base image, with the time in seconds", async () => {
		const restored = {
			status: "restored",
			snapshotId: "snap-7",
			chain: "wt-a1",
			generation: 3,
			baseId: "base-1",
			imagePath: join(tempDir, "image.img"),
			bytes: 1229,
			baseCacheHit: true,
			files: 12,
			omitted: [],
			notPreserved: [],
		};
		restore.outcome = { ...restored, usedReflink: false, ms: 10227 };
		const copied = await run(["restore", "--chain", "wt-a1", "--into", join(tempDir, "a")]);
		assert.equal(copied.code, 0, copied.stderr);
		assert.equal(
			copied.stdout,
			"Restored snap-7 (chain wt-a1, generation 3, base base-1) in 10.2 s: Atomic copied the whole base image (this file system has no quick copy) and applied 1.2 KiB of changes.",
		);
		restore.outcome = { ...restored, usedReflink: true, ms: 412, skippedUnacknowledged: 4 };
		const quick = await run(["restore", "--chain", "wt-a1", "--generation", "3", "--into", join(tempDir, "b")]);
		assert.equal(quick.code, 0, quick.stderr);
		assert.equal(
			quick.stdout,
			"Restored snap-7 (chain wt-a1, generation 3, skipping the unacknowledged head generation 4, base base-1) in 412 ms: Atomic made a quick copy of the base image and applied 1.2 KiB of changes.",
		);
	});

	it("base create shows each step on stderr, and says when it reused a base it made before", async () => {
		restore.baseProgress = [
			{ phase: "creating-image", bytes: 16 * 1024 * 1024 },
			{ phase: "checking-out" },
			{ phase: "reusing", baseId: "base-1" },
		];
		const base = { baseId: "base-1", imageFormat: "xfs-raw", compactBytes: 2048, head: "0123456789abcdef0123" };
		restore.outcome = { base, localBasePath: "/cache/base.img", reused: true };
		const args = ["base", "create", "--repo", "https://example.com/r.git", "--ref", "main"];
		const reused = await run(args);
		assert.equal(reused.code, 0, reused.stderr);
		assert.equal(
			reused.stderr,
			[
				"Creating a 16 MiB disk image...",
				"Checking out https://example.com/r.git at main...",
				"Base base-1 already holds this; reusing it...",
			].join("\n"),
		);
		assert.equal(
			reused.stdout,
			"reused base base-1, prepared before from commit 0123456789ab (xfs-raw, 2.0 KiB stored, cached at /cache/base.img)",
		);

		const json = await run([...args, "--json"]);
		assert.equal(json.code, 0, json.stderr);
		assert.equal(json.stderr, "");
		assert.deepEqual(JSON.parse(json.stdout), { base, localBasePath: "/cache/base.img", reused: true });

		restore.baseProgress = [];
		restore.outcome = { base, localBasePath: "/cache/base.img", reused: false };
		const created = await run(args);
		assert.equal(created.stdout, "created base base-1 (xfs-raw, 2.0 KiB stored, cached at /cache/base.img)");
	});

	it("base create names the repository it checks out without its credentials, query or fragment", async () => {
		restore.baseProgress = [{ phase: "checking-out" }];
		const base = { baseId: "base-2", imageFormat: "xfs-raw", compactBytes: 2048 };
		restore.outcome = { base, localBasePath: "/cache/base.img", reused: false };
		for (const [repo, shown] of [
			[
				"https://user:s3cret-password@example.com/team/r.git?sig=s3cret-sig#s3cret",
				"https://example.com/team/r.git",
			],
			["https::https://user:s3cret-password@example.com/r.git", "the repository"],
			["https::https://example.com/r.git?sig=s3cret-sig", "the repository"],
			["git@example.com:team/r.git?token=s3cret-token", "git@example.com:team/r.git"],
		] as const) {
			const created = await run(["base", "create", "--repo", repo, "--ref", "main"]);
			assert.equal(created.code, 0, created.stderr);
			assert.equal(created.stderr, `Checking out ${shown} at main...`);
			assert.doesNotMatch(created.stderr, /s3cret/u);
		}
	});

	it("base create --rebuild asks for a new base even when the source has one", async () => {
		const base = { baseId: "base-2", imageFormat: "xfs-raw", compactBytes: 2048, head: "0123456789abcdef0123" };
		restore.outcome = { base, localBasePath: "/cache/base.img", reused: false };
		const args = ["base", "create", "--repo", "https://example.com/r.git", "--ref", "main"];
		assert.equal((await run([...args, "--rebuild"])).code, 0);
		assert.equal((await run(args)).code, 0);
		assert.deepEqual(
			restore.prepares.map((options) => options.rebuild),
			[true, undefined],
		);
	});

	it("base create --rebuild without --repo, or with --source-image, is a usage error that says what to pass", async () => {
		for (const args of [
			["base", "create", "--rebuild", "--source-image", "base.img"],
			["base", "create", "--rebuild"],
		]) {
			const refused = await run(args);
			assert.equal(refused.code, 2, args.join(" "));
			assert.match(
				refused.stderr,
				/--rebuild replaces the stored base of a --repo source, so it needs --repo and can't be used with --source-image/u,
			);
		}
		assert.deepEqual(restore.prepares, []);
	});

	it("base create --rebuild names the base it replaced, in text and in --json", async () => {
		const base = { baseId: "base-2", imageFormat: "xfs-raw", compactBytes: 2048, head: "0123456789abcdef0123" };
		restore.outcome = { base, localBasePath: "/cache/base.img", reused: false, replacedBaseId: "base-1" };
		const args = ["base", "create", "--repo", "https://example.com/r.git", "--ref", "main", "--rebuild"];
		const text = await run(args);
		assert.equal(
			text.stdout,
			"created base base-2 (xfs-raw, 2.0 KiB stored, cached at /cache/base.img), replacing base base-1 for this source; worktrees made from base-1 keep using it",
		);
		const json = await run([...args, "--json"]);
		assert.deepEqual(JSON.parse(json.stdout), {
			base,
			localBasePath: "/cache/base.img",
			reused: false,
			replacedBaseId: "base-1",
		});
	});

	it("a save that fell back to comparing every block says so in plain words, and how to restore elsewhere", async () => {
		restore.saveOutcomes = [
			{
				saved: true,
				partial: false,
				snapshotId: "snap-2",
				chain: "wt-a1",
				generation: 2,
				baseId: "b1",
				engine: "content",
				fallbackReason:
					"Unsupported: filesystem 'ext4' is not an allowlisted CoW filesystem (XFS/btrfs); using content diffing",
				compression: "zstd",
				diffDataBytes: 2048,
				uploadedBytes: 2048,
				totalBytes: 4096,
				unchanged: false,
				omitted: [],
				notPreserved: [],
				ms: 1,
			},
		];
		const result = await run(["save"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(
			result.stdout,
			"saved snap-2 on chain wt-a1 generation 2 (content: this file system can't report which blocks changed, so Atomic compared them all), 2.0 KiB uploaded; restore elsewhere with: atomic snapshots restore --chain wt-a1 --into <empty-folder>",
		);
	});

	it("--snapshots and --no-snapshots turn snapshots on or off for one save", async () => {
		const unchanged = {
			saved: true,
			partial: false,
			snapshotId: "snap-1",
			chain: "wt-a1",
			generation: 1,
			baseId: "b1",
			engine: "content",
			compression: "zstd",
			diffDataBytes: 0,
			uploadedBytes: 0,
			totalBytes: 4096,
			unchanged: true,
			omitted: [],
			notPreserved: [],
			ms: 1,
		};
		restore.saveOutcomes = [unchanged, unchanged, unchanged];
		for (const [flags, on] of [
			[["--snapshots"], true],
			[["--no-snapshots"], false],
			[[], undefined],
		] as const) {
			const result = await run(["save", ...flags]);
			assert.equal(result.code, 0, result.stderr);
			assert.equal((restore.saves.at(-1)?.cli as { on?: boolean } | undefined)?.on, on, flags.join(" "));
		}
	});

	it("fork --new-chain detaches and mounts the worktree again where its image folder can't make a quick copy", async () => {
		const forked = {
			chain: "chain-new",
			generation: 1,
			snapshotId: "snap-9",
			baseId: "b1",
			forkedFrom: { chain: "wt-a1", generation: 3, snapshotId: "snap-3" },
			ms: 1200,
		};
		restore.forkOutcomes = [
			new SnapshotError({ code: "no-quick-copy", message: "Can't save while the worktree is mounted." }),
			forked,
		];
		const result = await run(["fork", "--new-chain", "--worktree", join(tempDir, "wt")]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(
			result.stdout,
			"Saved this worktree's current files, edits since generation 3 of chain wt-a1 included, as generation 1 of the new chain chain-new (snap-9 in 1.2 s). This worktree now saves to chain-new; restore it elsewhere with: atomic snapshots restore --chain chain-new --into <empty-folder>",
		);
		assert.equal(restore.forks.length, 2);
		assert.equal(restore.forks[0]?.detachToSave, undefined);
		assert.equal(restore.forks[1]?.detachToSave, true);
		assert.equal(restore.forks[1]?.cwd, join(tempDir, "wt"));
	});

	it("a fork whose files can't be put in the folder it was given exits 1 and says how to finish", async () => {
		const into = join(tempDir, "forked");
		const fullDisk = "Not enough free disk space for a 20 GiB worktree image in /images/ops.";
		const halfForked = {
			chain: "c2",
			generation: 1,
			snapshotId: "snap-f1",
			baseId: "base-1",
			forkedFrom: { chain: "c1", generation: 1, snapshotId: "snap-1" },
			restored: {
				status: "conversation-only",
				why: "error",
				message: fullDisk,
				error: new SnapshotError({ code: "image-too-large", message: fullDisk }),
			},
			ms: 646,
		};
		restore.forkOutcomes = [halfForked];
		const text = await run(["fork", "--from-chain", "c1", "--generation", "1", "--into", into]);
		assert.equal(text.code, 1);
		assert.equal(text.stdout, "");
		assert.equal(
			text.stderr,
			`Error (image-too-large): Forked chain c1 generation 1 to the new chain c2 (snap-f1), but its files couldn't be put in ${into}: ${fullDisk} Fix that, then run \`${commandInFolder(tempDir, `atomic snapshots restore --snapshots --chain c2 --into ${quoteShellWord(into)}`)}\`.`,
		);

		restore.forkOutcomes = [halfForked];
		const json = await run(["fork", "--json", "--from-chain", "c1", "--generation", "1", "--into", into]);
		assert.equal(json.code, 1);
		assert.equal(JSON.parse(json.stdout).restored.status, "conversation-only");

		restore.forkOutcomes = [{ ...halfForked, restored: { status: "restored" } }];
		const placed = await run(["fork", "--from-chain", "c1", "--generation", "1", "--into", into]);
		assert.equal(placed.code, 0, placed.stderr);

		// The command that mounts the new chain names a typed storage URL only in its canonical form.
		for (const [storage, shown] of [
			["s3://team-bucket/snaps", "--storage s3://team-bucket/snaps"],
			["https://user:topsecret@example.com/store?sig=LEAKME", undefined],
		] as const) {
			for (const json of [false, true]) {
				restore.forkOutcomes = [halfForked];
				const typed = ["fork", "--from-chain", "c1", "--generation", "1", "--into", into, "--storage", storage];
				const result = await run(json ? [...typed, "--json"] : typed);
				assert.equal(result.code, 1);
				const printed = `${result.stdout}\n${result.stderr}`;
				assert.doesNotMatch(printed, /topsecret|LEAKME/u);
				assert.ok(printed.includes("atomic snapshots restore --snapshots --chain c2 --into "), printed);
				if (shown !== undefined) assert.ok(printed.includes(shown), printed);
				else assert.doesNotMatch(printed, /--storage/u);
			}
		}
		// With the command line left out of the settings sources, the fork used no typed storage or credential file.
		restore.forkOutcomes = [halfForked];
		const stderr: string[] = [];
		const typed = ["fork", "--from-chain", "c1", "--generation", "1", "--into", into];
		const envOnly = await runSnapshotsCommand(
			[...typed, "--storage", "s3://team-bucket/snaps", "--credential-file", "c.json"],
			{
				cwd: tempDir,
				agentDir: join(tempDir, "agent"),
				env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env" },
				stdout: () => {},
				stderr: (line) => stderr.push(line),
			},
		);
		assert.equal(envOnly, 1);
		assert.doesNotMatch(stderr.join("\n"), /--storage|--credential-file/u);
	});

	it("a fork refused over unsaved edits in its folder gives the full restore command without the SDK's option", async () => {
		const into = join(tempDir, "forked");
		const advice =
			`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(into)}\` to save local edits on a new chain, ` +
			`or \`atomic snapshots restore --chain c2 --into ${quoteShellWord(into)} --force\``;
		const kept = (forced: string) =>
			`Local worktree image "/images/wt-2/worktree.img" has unsaved changes or belongs to another state; keeping local files unchanged. ${advice}${forced} to discard local edits and restore.`;
		restore.forkOutcomes = [new SnapshotError({ code: "chain-conflict", message: kept(" (force: true)") })];

		const refused = await run(["fork", "--from-chain", "c1", "--chain", "c2", "--into", into]);

		assert.equal(refused.code, 1);
		assert.equal(refused.stderr, `Error (chain-conflict): ${kept("")}`);
	});

	it.skipIf(process.platform === "win32")(
		"fork --new-chain refused as busy says how to fork from outside, not how to save",
		async () => {
			const macBusy = (mountPoint: string) =>
				`Cannot detach macOS worktree image at "${mountPoint}" because it is busy (tried 3 times over 2 seconds). Close shells or editors inside the worktree or run \`atomic snapshots save --worktree "${mountPoint}"\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files). (Resource busy)`;
			const inside = process.cwd();
			restore.forkOutcomes = [new SnapshotError({ code: "busy", message: macBusy(inside), retryable: true })];
			const result = await run(["fork", "--new-chain", "--worktree", inside]);
			assert.equal(result.code, 1);
			assert.doesNotMatch(result.stderr, /snapshots save/u);
			assert.match(result.stderr, /fork it from outside the worktree and retry\. \(Resource busy\)/u);
			assert.ok(
				result.stderr.endsWith(
					`Your shell is inside the worktree; to fork it from outside instead, run \`cd ${dirname(inside)} && atomic snapshots fork --new-chain --worktree ${inside}\`.`,
				),
				result.stderr,
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"fork --new-chain refused as busy by another program gives the fork command to run from outside",
		async () => {
			const worktree = join(tempDir, "wt");
			restore.forkOutcomes = [
				new SnapshotError({
					code: "busy",
					message: `Cannot detach macOS worktree image at "${worktree}" because it is busy (tried 3 times over 2 seconds). Close shells or editors inside the worktree or run \`atomic snapshots save --worktree ${worktree}\` from outside the worktree and retry; to detach anyway, run \`atomic snapshots save --force\` (those programs then lose their open files). (Resource busy)`,
					retryable: true,
				}),
			];
			const result = await run(["fork", "--new-chain", "--worktree", worktree]);
			assert.equal(result.code, 1);
			assert.doesNotMatch(result.stderr, /snapshots save/u);
			assert.ok(
				result.stderr.includes(
					`Close shells or editors inside the worktree or run \`cd ${tempDir} && atomic snapshots fork --new-chain --worktree ${worktree}\` and retry. (Resource busy)`,
				),
				result.stderr,
			);
		},
	);

	it.skipIf(process.platform === "win32")(
		"the run-from-outside hint gives relative paths in full, so they still name the same files from the parent folder",
		async () => {
			const inside = process.cwd();
			const refused = (code: "no-quick-copy" | "busy") => ({
				saved: false,
				omitted: [],
				error: new SnapshotError({
					code,
					message: code === "busy" ? "Programs are using the worktree." : "No quick copy.",
				}),
				ms: 1,
			});
			restore.saveOutcomes = [refused("no-quick-copy"), refused("busy")];
			const result = await run(["save", "--credential-file", "creds/host.json", "--image", "./wt.img"], inside);
			assert.equal(result.code, 1);
			assert.ok(
				result.stderr.endsWith(
					`run \`cd ${dirname(inside)} && atomic snapshots save --credential-file ${join(inside, "creds/host.json")} --image ${join(inside, "wt.img")} --worktree ${inside}\`.`,
				),
				result.stderr,
			);
		},
	);

	it("head prints a saved worktree's generation and snapshot", async () => {
		restore.outcome = { saved: true, snapshotId: "snap-2", chain: "c1", generation: 2 };
		assert.deepEqual(await run(["head"]), {
			code: 0,
			stdout: "head: saved (chain c1, generation 2, snapshot snap-2)",
			stderr: "",
		});
	});

	it("host commands read a relative --scan-secrets-file, --expect and helper folder from the folder they ran in, never from the worktree", async () => {
		const worktree = join(tempDir, "slots", "planner-1.root");
		await mkdir(worktree, { recursive: true });
		await writeFile(join(worktree, "rec.json"), JSON.stringify({ from: "worktree" }));
		await writeFile(join(tempDir, "rec.json"), JSON.stringify({ from: "host" }));

		const helperFolders = ["--mount-helper-image-dir", "images", "--mount-helper-slot-dir", "slots"];
		await run([
			"host",
			"save",
			"--worktree",
			worktree,
			"--scan-secrets-file",
			"scan.json",
			...helperFolders,
			"--json",
		]);
		assert.equal(restore.saves.at(-1)?.scanSecretsFile, join(tempDir, "scan.json"));
		const saveLayer = restore.saves.at(-1)!.cli as Record<string, unknown>;
		const { mountHelperImageDir, mountHelperSlotDir } = saveLayer;
		assert.deepEqual([mountHelperImageDir, mountHelperSlotDir], [join(tempDir, "images"), join(tempDir, "slots")]);

		await run(["host", "init", "--worktree", worktree, "--base", "base-1", "--expect", "rec.json", ...helperFolders]);
		assert.deepEqual(restore.inits.at(-1)?.expect, { from: "host" });
		assert.equal((restore.inits.at(-1)!.cli as Record<string, unknown>).mountHelperSlotDir, join(tempDir, "slots"));
	});

	it.skipIf(process.platform === "win32")(
		"the run-from-outside hint gives a host save's relative scan file and helper folders in full",
		async () => {
			const inside = process.cwd();
			const refused = (code: "no-quick-copy" | "busy") => ({
				saved: false,
				omitted: [],
				error: new SnapshotError({
					code,
					message: code === "busy" ? "Programs are using the worktree." : "No quick copy.",
				}),
				ms: 1,
			});
			restore.saveOutcomes = [refused("no-quick-copy"), refused("busy")];
			const args = ["host", "save", "--scan-secrets-file", "scan/values.json", "--mount-helper-image-dir", "images"];
			const result = await run(args, inside);
			assert.equal(result.code, 1);
			assert.ok(
				result.stderr.endsWith(
					`run \`cd ${dirname(inside)} && atomic snapshots host save --scan-secrets-file ${join(inside, "scan/values.json")} --mount-helper-image-dir ${join(inside, "images")} --worktree ${inside}\`.`,
				),
				result.stderr,
			);
		},
	);

	it.skipIf(process.platform !== "linux" || !existsSync("/dev/shm"))(
		"the run-from-outside hint gives a relative --expect file in full, and an inline record as typed",
		async () => {
			// /dev/shm is a mount point of its own, as a restored worktree is.
			await writeFile(join(tempDir, "rec.json"), JSON.stringify({ from: "host" }));
			const startedIn = process.cwd();
			process.chdir("/dev/shm");
			try {
				const fromFile = await run([
					"host",
					"restore",
					"--chain",
					"c1",
					"--expect",
					"rec.json",
					"--into",
					"/dev/shm",
				]);
				assert.equal(fromFile.code, 1);
				assert.ok(
					fromFile.stderr.endsWith(
						`\`cd /dev && atomic snapshots host restore --chain c1 --expect ${join(tempDir, "rec.json")} --into /dev/shm\`.`,
					),
					fromFile.stderr,
				);
				const inline = await run([
					"host",
					"restore",
					"--chain",
					"c1",
					"--expect",
					"inline-record",
					"--into",
					"/dev/shm",
				]);
				assert.ok(
					inline.stderr.endsWith(
						"`cd /dev && atomic snapshots host restore --chain c1 --expect inline-record --into /dev/shm`.",
					),
					inline.stderr,
				);
			} finally {
				process.chdir(startedIn);
			}
			assert.deepEqual(restore.restores, []);
		},
	);

	it("status in a worktree left in an earlier image folder prints what to do, and --json reports it", async () => {
		const imageInOtherFolder = {
			imagePath: "/old-images/wt-aaaaaaaaaaaaaaaaaaaaaaaa/worktree.img",
			imageDir: "/old-images",
			chain: "c-moved",
			message:
				"/work/repo is a snapshot worktree whose image is in /old-images, but snapshots.imageDir is now /xfs/images, so Atomic doesn't save it.",
		};
		restore.statusReport = {
			on: true,
			active: true,
			source: "global",
			imageFormat: "xfs-raw",
			imageDir: join(tempDir, "xfs-images"),
			turnEndSupported: true,
			imageInOtherFolder,
		};
		const text = await run(["status"]);
		assert.equal(text.code, 0, text.stderr);
		assert.ok(text.stdout.split("\n").includes(`This folder: ${imageInOtherFolder.message}`), text.stdout);
		assert.doesNotMatch(text.stdout, /not a snapshot worktree, so nothing here is saved/u);
		const json = await run(["status", "--json"]);
		assert.deepEqual(JSON.parse(json.stdout).imageInOtherFolder, imageInOtherFolder);
	});

	it("a save with nothing changed says so instead of reporting a new snapshot", async () => {
		restore.saveOutcomes = [
			{
				saved: true,
				partial: false,
				snapshotId: "snap-1",
				chain: "wt-a1",
				generation: 1,
				baseId: "b1",
				engine: "content",
				compression: "zstd",
				diffDataBytes: 0,
				uploadedBytes: 0,
				totalBytes: 4096,
				unchanged: true,
				omitted: [],
				notPreserved: [],
				ms: 1,
			},
		];
		const result = await run(["save"]);
		assert.equal(result.code, 0, result.stderr);
		assert.equal(
			result.stdout,
			"Nothing changed since generation 1 on chain wt-a1; nothing uploaded. Restore elsewhere with: atomic snapshots restore --chain wt-a1 --into <empty-folder>",
		);
	});

	it("cleanup refusals say nothing was deleted and give the exact command that confirms nothing is saving", async () => {
		const env = { ATOMIC_SNAPSHOTS_STORAGE: pathToFileURL(join(tempDir, "store")).href };
		const short = await runSnapshotsCommand(["cleanup", "--grace", "10"], {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env,
			stdout: () => {},
			stderr: (line) => {
				assert.equal(
					line,
					"Error: --grace 10 is shorter than 1800 seconds, the shortest grace that is safe while saves might run (invalid-setting). Nothing was deleted. Use --grace 1800 or longer, or, when no machine is saving snapshots to this storage, run `atomic snapshots cleanup --grace 10 --no-active-writers`.",
				);
			},
		});
		assert.equal(short, 1);

		restore.outcome = new SnapshotStoreError({
			code: "conditional-delete-unsupported" as never,
			storageUrl: "s3://bucket/prefix",
			operation: "collectGarbage",
			summary: "Skipped deleting snapshot data: this Amazon S3 bucket does not refuse a stale delete",
			hint: "collect again with noActiveWriters: true",
		});
		const text: string[] = [];
		const refusedSafely = await runSnapshotsCommand(["cleanup"], {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env,
			stdout: (line) => text.push(line),
			stderr: (line) => assert.fail(`nothing goes to stderr: ${line}`),
		});
		assert.equal(refusedSafely, 3, "a scheduled job can tell a safe refusal from a failure");
		assert.deepEqual(text, [
			"Nothing was deleted. s3://bucket/prefix can't refuse a delete that happens while a save reuses the same object, so cleanup won't delete while saves might run (conditional-delete-unsupported). When no machine is saving snapshots to this storage, run `atomic snapshots cleanup --no-active-writers`.",
		]);

		const json: string[] = [];
		const unsupported = await runSnapshotsCommand(["cleanup", "--json"], {
			cwd: tempDir,
			agentDir: join(tempDir, "agent"),
			env,
			stdout: (line) => json.push(line),
			stderr: () => {},
		});
		assert.equal(unsupported, 3);
		assert.deepEqual(JSON.parse(json.join("\n")), {
			error: {
				code: "conditional-delete-unsupported",
				message:
					"Nothing was deleted. s3://bucket/prefix can't refuse a delete that happens while a save reuses the same object, so cleanup won't delete while saves might run (conditional-delete-unsupported). When no machine is saving snapshots to this storage, run `atomic snapshots cleanup --json --no-active-writers`.",
				retryable: false,
			},
		});
	});

	it("a cleanup dry run says that only a real run checks whether the storage needs --no-active-writers", async () => {
		const env = { ATOMIC_SNAPSHOTS_STORAGE: pathToFileURL(join(tempDir, "store")).href };
		const lines: string[] = [];
		const io = { cwd: tempDir, agentDir: join(tempDir, "agent"), env, stdout: (line: string) => lines.push(line) };
		assert.equal(await runSnapshotsCommand(["cleanup", "--dry-run"], io), 0);
		assert.match(
			lines.at(-1) ?? "",
			/^Dry run on .* A real run checks whether this storage needs --no-active-writers\.$/,
		);
		assert.equal(await runSnapshotsCommand(["cleanup", "--dry-run", "--no-active-writers"], io), 0);
		assert.doesNotMatch(lines.at(-1) ?? "", /A real run checks/);
	});

	it("a head conflict's JSON error names the head it found and the one it expected", async () => {
		restore.outcome = new SnapshotError({
			code: "chain-conflict",
			conflict: "head-advanced",
			headGeneration: 4,
			expectedGeneration: 3,
			headUpdatedAt: "2026-12-05T22:00:00.000Z",
			message: "The chain head moved.",
		});
		const json = await run(["restore", "--chain", "c1", "--json"]);
		assert.equal(json.code, 1);
		assert.deepEqual(JSON.parse(json.stdout), {
			error: {
				code: "chain-conflict",
				message: "The chain head moved.",
				retryable: false,
				conflict: "head-advanced",
				headGeneration: 4,
				expectedGeneration: 3,
				headUpdatedAt: "2026-12-05T22:00:00.000Z",
			},
		});
	});

	it("an unexpected error is still one line without a stack trace", async () => {
		restore.outcome = new TypeError("Cannot read properties of undefined (reading 'chain')");
		const plain = await run(["restore", "--chain", "c1"]);
		assert.equal(plain.code, 1);
		assert.equal(plain.stderr, "Error: Cannot read properties of undefined (reading 'chain')");
		const json = await run(["restore", "--chain", "c1", "--json"]);
		assert.deepEqual(JSON.parse(json.stdout), {
			error: { code: "error", message: "Cannot read properties of undefined (reading 'chain')", retryable: false },
		});
	});
});
