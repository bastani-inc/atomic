/**
 * Which settings each `atomic snapshots` command takes from its flags: every flag reaches the command's own settings
 * layer, under the setting's name, and a flag left out leaves the setting out. The engine calls are recorded and refuse,
 * so nothing is mounted or stored.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";

const recorded = vi.hoisted(() => ({
	calls: [] as { readonly name: string; readonly options: Record<string, unknown> }[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	const recording =
		(name: string) =>
		async (options: Record<string, unknown>): Promise<never> => {
			recorded.calls.push({ name, options });
			throw new actual.SnapshotError({ code: "io", message: "recorded", retryable: false });
		};
	return {
		...actual,
		restoreSnapshotInternal: recording("restore"),
		rollbackSnapshotInternal: recording("rollback"),
		initSnapshotWorktreeInternal: recording("init"),
		saveSnapshotInternal: recording("save"),
		forkSnapshotInternal: recording("fork"),
		prepareSnapshotBaseInternal: recording("base create"),
		listSnapshotGenerationsInternal: recording("list"),
		snapshotHeadInternal: recording("head"),
	};
});

const { runSnapshotsCommand } = await import("../../packages/coding-agent/src/cli/snapshots-command.js");

let tempDir: string;

beforeEach(async () => {
	tempDir = await mkdtemp(join(tmpdir(), "atomic-cli-flag-layers-"));
	recorded.calls.length = 0;
});

afterEach(async () => {
	await rm(tempDir, { recursive: true, force: true });
});

/** The settings layer the engine got from the command's flags. */
async function cliLayer(args: readonly string[]): Promise<{ readonly name: string; readonly cli: unknown }> {
	const code = await runSnapshotsCommand(args, {
		cwd: tempDir,
		agentDir: join(tempDir, "agent"),
		env: {},
		stdout: () => {},
		stderr: () => {},
	});
	assert.equal(code, 1, args.join(" "));
	assert.equal(recorded.calls.length, 1, args.join(" "));
	const call = recorded.calls.pop()!;
	return { name: call.name, cli: call.options.cli };
}

const STORAGE = ["--storage", "s3://bucket/prefix"] as const;
const CREDENTIAL = ["--credential-file", "creds.json"] as const;
const BASE_STORAGE = ["--base-storage", "gs://bases/team"] as const;
const BASE_CREDENTIAL = ["--base-credential-file", "base-creds.json"] as const;
const CHAIN = ["--chain", "c1"] as const;
const HELPER = ["--mount-helper", "/run/helper.sock"] as const;

const STORAGE_LAYER = {
	storage: "s3://bucket/prefix",
	credentialFile: "creds.json",
	baseStorage: "gs://bases/team",
	baseCredentialFile: "base-creds.json",
};

describe("each snapshots command passes the settings its flags name, and only those", () => {
	const cases: readonly {
		readonly command: readonly string[];
		readonly name: string;
		readonly flags: readonly string[];
		readonly layer: Record<string, unknown>;
	}[] = [
		{
			command: ["init", "--base", "b1"],
			name: "init",
			flags: [...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL, ...HELPER],
			layer: { chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		},
		{
			command: ["save"],
			name: "save",
			flags: [
				"--no-snapshots",
				...CHAIN,
				...STORAGE,
				...CREDENTIAL,
				...BASE_STORAGE,
				...BASE_CREDENTIAL,
				...HELPER,
				"--engine",
				"content",
			],
			layer: { on: false, chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock", engine: "content" },
		},
		{
			command: ["head"],
			name: "head",
			flags: ["--snapshots", ...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL],
			layer: { on: true, chain: "c1", ...STORAGE_LAYER },
		},
		{
			command: ["list"],
			name: "list",
			flags: [...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL],
			layer: { chain: "c1", ...STORAGE_LAYER },
		},
		{
			command: ["rollback", "--generation", "1"],
			name: "rollback",
			flags: ["--no-snapshots", ...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL, ...HELPER],
			layer: { on: false, chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		},
		{
			command: ["restore"],
			name: "restore",
			flags: ["--snapshots", ...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL, ...HELPER],
			layer: { on: true, chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		},
		{
			command: ["fork", "--from-chain", "source"],
			name: "fork",
			flags: [...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL, ...HELPER],
			layer: { chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		},
		{
			command: ["restore", "--from-chain", "source"],
			name: "fork",
			flags: [...CHAIN, ...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL, ...HELPER],
			layer: { chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		},
		{
			command: ["base", "create", "--source-image", "base.img"],
			name: "base create",
			flags: [...STORAGE, ...CREDENTIAL, ...BASE_STORAGE, ...BASE_CREDENTIAL],
			layer: STORAGE_LAYER,
		},
	];

	for (const { command, name, flags, layer } of cases) {
		test(`atomic snapshots ${command.join(" ")}`, async () => {
			assert.deepEqual(await cliLayer([...command, ...flags]), { name, cli: layer }, "every flag");
			assert.deepEqual(await cliLayer(command), { name, cli: {} }, "no flag");
		});
	}

	test("each flag also takes its snapshots- spelling", async () => {
		const long = [
			"--snapshots-chain",
			"c1",
			"--snapshots-storage",
			"s3://bucket/prefix",
			"--snapshots-credential-file",
			"creds.json",
			"--snapshots-base-storage",
			"gs://bases/team",
			"--snapshots-base-credential-file",
			"base-creds.json",
			"--snapshots-mount-helper",
			"/run/helper.sock",
		];
		assert.deepEqual(await cliLayer(["restore", ...long]), {
			name: "restore",
			cli: { chain: "c1", ...STORAGE_LAYER, mountHelper: "/run/helper.sock" },
		});
	});

	test("fork names the storage to fork from apart from the storage it forks into", async () => {
		const code = await runSnapshotsCommand(
			["fork", "--from-chain", "source", "--from-storage", "az://acct/c/p", "--from-credential-file", "from.json"],
			{ cwd: tempDir, agentDir: join(tempDir, "agent"), env: {}, stdout: () => {}, stderr: () => {} },
		);
		assert.equal(code, 1);
		const call = recorded.calls.pop()!;
		assert.deepEqual(call.options.fromCli, { storage: "az://acct/c/p", credentialFile: "from.json" });
		assert.deepEqual(call.options.cli, {});
	});
});
