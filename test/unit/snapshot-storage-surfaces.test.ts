import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { parseArgs } from "../../packages/coding-agent/src/cli/args.js";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import {
	dataObjectKey,
	ENV_SNAPSHOTS,
	ENV_SNAPSHOTS_CHAIN,
	ENV_SNAPSHOTS_CREDENTIAL_FILE,
	ENV_SNAPSHOTS_STORAGE,
	openSnapshotObjectStore,
	publishSnapshot,
	resolveSnapshotStorageConfig,
	SnapshotConfigError,
	sha256Bytes,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

// These tests don't mount anything: the mount check that `on` and `status --check` run reports ok.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

describe("Snapshot storage configuration surfaces (settings, env, CLI, status, cleanup)", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "atomic-snap-surfaces-"));
	});

	afterEach(async () => {
		await rm(tempDir, { recursive: true, force: true });
	});

	it("enforces settings precedence, off-by-default, no-storage error, and secret refusal", () => {
		// Off by default
		const def = resolveSnapshotStorageConfig({ env: {}, agentDir: tempDir, cwd: tempDir });
		assert.equal(def.on, false);
		assert.equal(def.onSource, "default");
		assert.equal(def.storage, undefined);

		// SPOT 1: global enables, env sets storage -> reports both sources accurately
		const spot1 = resolveSnapshotStorageConfig({
			globalSettings: { on: true },
			env: { [ENV_SNAPSHOTS_STORAGE]: "az://myacct/mycontainer/p1" },
			agentDir: tempDir,
			cwd: tempDir,
		});
		assert.equal(spot1.on, true);
		assert.equal(spot1.onSource, "global");
		assert.equal(spot1.storage, "az://myacct/mycontainer/p1");
		assert.equal(spot1.storageType, "azure");
		assert.equal(spot1.storageSource, "env");

		// CLI --no-snapshots beats env=1 and global=true
		const cliOff = resolveSnapshotStorageConfig({
			globalSettings: { on: true, storage: "s3://bucket/p" },
			env: { [ENV_SNAPSHOTS]: "1" },
			cli: { on: false },
			agentDir: tempDir,
			cwd: tempDir,
		});
		assert.equal(cliOff.on, false);
		assert.equal(cliOff.onSource, "cli");

		// SDK/RPC outranks CLI
		const sdkOn = resolveSnapshotStorageConfig({
			cli: { on: false },
			sdk: { on: true, storage: "gs://my-bucket/prefix" },
			env: {},
			agentDir: tempDir,
			cwd: tempDir,
		});
		assert.equal(sdkOn.on, true);
		assert.equal(sdkOn.onSource, "sdk");
		assert.equal(sdkOn.storageType, "gcs");

		// Untrusted project settings are ignored
		const untrusted = resolveSnapshotStorageConfig({
			projectSettings: { on: true, storage: "s3://evil/p" },
			projectTrusted: false,
			env: {},
			agentDir: tempDir,
			cwd: tempDir,
		});
		assert.equal(untrusted.on, false);
		assert.equal(untrusted.storage, undefined);

		// SPOT 2: 0.10.31 settings with enabled=true and graceSeconds=0 leave snapshots off, with a notice for each key
		const inspected = resolveSnapshotStorageConfig({
			globalSettings: { enabled: true, graceSeconds: 0 },
			env: {},
			agentDir: tempDir,
			cwd: tempDir,
		});
		assert.equal(inspected.on, false);
		assert.equal(inspected.active, false);
		assert.equal(inspected.storage, undefined);
		assert.deepEqual(
			inspected.removedSettings.map((notice) => notice.key),
			["snapshots.enabled", "snapshots.graceSeconds"],
		);
		assert.throws(
			() => resolveSnapshotStorageConfig({ globalSettings: { on: true }, env: {}, agentDir: tempDir, cwd: tempDir }),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "no-storage",
		);

		// Credentials or credentialFile inside settings.json are strictly refused
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					globalSettings: { sas: "sv=2025&sig=secret" },
					env: {},
					agentDir: tempDir,
					cwd: tempDir,
				}),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "credential-in-config",
		);
		assert.throws(
			() =>
				resolveSnapshotStorageConfig({
					globalSettings: { credentialFile: "/tmp/cred.json" },
					env: {},
					agentDir: tempDir,
					cwd: tempDir,
				}),
			(err: unknown) => err instanceof SnapshotConfigError && err.code === "credential-in-config",
		);
	});

	it("parses --snapshots and --no-snapshots, and leaves per-run storage, credential and chain to ATOMIC_SNAPSHOTS_*", () => {
		const args = parseArgs(["--snapshots"]);
		assert.equal(args.snapshotsEnabled, true);
		assert.deepEqual(args.diagnostics, []);
		for (const [flag, variable] of [
			["--snapshots-storage", "ATOMIC_SNAPSHOTS_STORAGE"],
			["--snapshots-credential-file", "ATOMIC_SNAPSHOTS_CREDENTIAL_FILE"],
			["--snapshots-base-storage", "ATOMIC_SNAPSHOTS_BASE_STORAGE"],
			["--snapshots-base-credential-file", "ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE"],
			["--snapshots-chain", "ATOMIC_SNAPSHOTS_CHAIN"],
		]) {
			// The value these flags took (often a file path) is never read as a prompt or an @file attachment.
			for (const args of [
				[flag, "@secret.json", "hello"],
				[`${flag}=@secret.json`, "hello"],
			]) {
				const parsed = parseArgs(args);
				assert.deepEqual(parsed.fileArgs, [], args.join(" "));
				assert.deepEqual(parsed.messages, ["hello"], args.join(" "));
				assert.ok(!parsed.unknownFlags.has(flag.slice(2)), args.join(" "));
				assert.deepEqual(
					parsed.diagnostics.map((d) => [d.type, d.message]),
					[["error", `Unknown option: ${flag}. To set it for one run, set ${variable} instead.`]],
					args.join(" "),
				);
			}
		}

		const disabled = parseArgs(["--no-snapshots"]);
		assert.equal(disabled.snapshotsEnabled, false);
	});

	it("drives atomic snapshots on|off|storage|status --check|cleanup end-to-end against file:// storage", async () => {
		const agentDir = join(tempDir, "agent");
		const cwd = join(tempDir, "project");
		const storeDir = join(tempDir, "snap-store");
		const storeUrl = pathToFileURL(storeDir).toString();
		const cleanEnv: NodeJS.ProcessEnv = {};

		const run = async (cmdArgs: string[], env: NodeJS.ProcessEnv = cleanEnv) => {
			const out: string[] = [];
			const err: string[] = [];
			const code = await runSnapshotsCommand(cmdArgs, {
				cwd,
				agentDir,
				env,
				stdout: (line) => out.push(line),
				stderr: (line) => err.push(line),
			});
			return { code, stdout: out.join("\n"), stderr: err.join("\n") };
		};

		// 1. Default status is off, exit 0
		const st0 = await run(["status", "--json"]);
		assert.equal(st0.code, 0);
		assert.equal(JSON.parse(st0.stdout).on, false);

		// 2. `atomic snapshots on` with no storage refuses with exit 1 and crisp wording naming `--storage`
		const onFail = await run(["on"]);
		assert.equal(onFail.code, 1);
		assert.match(onFail.stderr, /no-storage/);
		assert.match(onFail.stderr, /Snapshots weren't turned on/);
		assert.match(onFail.stderr, /snapshots on --storage/);

		// 2b. `atomic snapshots status --check` with no storage configured fails with exit 1
		const checkNoStorage = await run(["status", "--check"]);
		assert.equal(checkNoStorage.code, 1);
		assert.match(checkNoStorage.stderr, /no-storage/);

		// 3. `atomic snapshots storage` rejects credentials in URL and database URLs
		const credFail = await run(["storage", "https://acct.blob.core.windows.net/c?sig=SECRET123"]);
		assert.equal(credFail.code, 1);
		assert.match(credFail.stderr, /credential-in-config/);
		assert.doesNotMatch(credFail.stderr, /SECRET123/);

		const dbFail = await run(["storage", "postgres://user@host/db"]);
		assert.equal(dbFail.code, 1);
		assert.match(dbFail.stderr, /bad-storage-url/);

		// 4. `atomic snapshots on --storage file://...` enables and saves settings.json
		const onOk = await run(["on", "--storage", storeUrl]);
		assert.equal(onOk.code, 0, onOk.stderr);
		const savedSettings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
			snapshots?: { enabled?: boolean; on?: boolean; storage?: string };
		};
		assert.equal(savedSettings.snapshots?.on, true);
		assert.equal(savedSettings.snapshots?.enabled, undefined);
		assert.equal(savedSettings.snapshots?.storage, storeUrl);

		// 5. `atomic snapshots status --check --json` probes read+write and succeeds
		const checked = await run(["status", "--check", "--json"]);
		assert.equal(checked.code, 0, checked.stderr);
		const checkedJson = JSON.parse(checked.stdout);
		assert.equal(checkedJson.on, true);
		assert.equal(checkedJson.storageType, "local");
		assert.equal(checkedJson.check.ok, true);
		assert.equal(checkedJson.check.canRead, true);
		assert.equal(checkedJson.check.canWrite, true);

		// 6. Seed one live manifest + one orphan blob, run `atomic snapshots cleanup --dry-run` and real `cleanup --grace 0`
		const store = await openSnapshotObjectStore({ url: storeUrl });
		const liveData = new TextEncoder().encode("live-cli-blob");
		const liveHash = sha256Bytes(liveData);
		const orphanData = new TextEncoder().encode("orphan-cli-blob");
		const orphanHash = sha256Bytes(orphanData);
		await publishSnapshot(store, {
			snapshotId: "cli-snap-1",
			blobs: [{ sha256: liveHash, size: liveData.byteLength, source: liveData }],
			manifestBytes: new TextEncoder().encode(JSON.stringify({ version: 2, blobs: [liveHash] })),
		});
		await store.putIfAbsent(dataObjectKey(orphanHash), orphanData, {
			sha256: orphanHash,
			size: orphanData.byteLength,
		});
		await store.close();

		const dry = await run(["cleanup", "--dry-run", "--grace", "0", "--json"]);
		assert.equal(dry.code, 0, dry.stderr);
		assert.equal(JSON.parse(dry.stdout).candidateObjects.length, 1);

		const shortRefused = await run(["cleanup", "--grace", "0", "--json"]);
		assert.equal(shortRefused.code, 1);
		assert.match(shortRefused.stdout, /1800/);

		const swept = await run(["cleanup", "--grace", "0", "--no-active-writers", "--json"]);
		assert.equal(swept.code, 0, swept.stderr);
		const sweptJson = JSON.parse(swept.stdout);
		assert.deepEqual(sweptJson.deleted, [dataObjectKey(orphanHash)]);

		// 7. Env override `ATOMIC_SNAPSHOTS=0` overrides global `enabled: true`, and `--snapshots` overrides env
		const envOff = await run(["status", "--json"], {
			[ENV_SNAPSHOTS]: "0",
			[ENV_SNAPSHOTS_CHAIN]: "doc-env",
			[ENV_SNAPSHOTS_CREDENTIAL_FILE]: "/tmp/unused.json",
		});
		assert.equal(envOff.code, 0);
		const envOffJson = JSON.parse(envOff.stdout);
		assert.equal(envOffJson.on, false);
		assert.equal(envOffJson.source, "env");
		assert.equal(envOffJson.chain, "doc-env");

		const cliWins = await run(["status", "--snapshots", "--json"], {
			[ENV_SNAPSHOTS]: "0",
		});
		assert.equal(cliWins.code, 0);
		const cliWinsJson = JSON.parse(cliWins.stdout);
		assert.equal(cliWinsJson.on, true);
		assert.equal(cliWinsJson.source, "cli");

		// 7b. Plain-text status prints the actual agentDir settings.json path (never hardcoded ~/.atomic/agent)
		const textStatus = await run(["status"]);
		assert.equal(textStatus.code, 0);
		assert.ok(textStatus.stdout.includes(join(agentDir, "settings.json")), textStatus.stdout);

		// 8. `atomic snapshots off` turns it off in global settings
		const offOk = await run(["off"]);
		assert.equal(offOk.code, 0);
		const finalSt = await run(["status", "--json"]);
		assert.equal(JSON.parse(finalSt.stdout).on, false);
	});

	it("exposes snapshots state over RPC get_state and validates set_snapshots without leaking credentials", async () => {
		const settingsManager = SettingsManager.inMemory();
		const fakeSession = {
			settingsManager,
			model: undefined,
			thinkingLevel: "off",
			isStreaming: false,
			retryStatus: undefined,
			turnStartedAt: undefined,
			isCompacting: false,
			compactionReason: undefined,
			compactionStartedAt: undefined,
			steeringMode: "one-at-a-time",
			followUpMode: "one-at-a-time",
			sessionId: "rpc-test-session",
			sessionName: undefined,
			autoCompactionEnabled: true,
			messages: [],
			pendingMessageCount: 0,
			queuedMessagesPaused: false,
			resourceLoader: {
				getExtensions: () => ({ extensions: [], overlaps: [], errors: [], warnings: [] }),
				getContextDiagnostics: () => [],
			},
		};
		const handler = createRpcCommandHandler({
			runtimeHost: {
				services: { agentDir: tempDir, cwd: tempDir },
			} as never,
			getSession: () => fakeSession as never,
			rebindSession: async () => {},
			output: () => {},
			inputForm: {} as never,
		});

		// 1. get_state reports snapshots off by default
		const s0 = await handler({ id: "1", type: "get_state" });
		assert.ok(s0?.success && s0.command === "get_state");
		assert.equal(s0.data.snapshots?.on, false);
		assert.equal(s0.data.snapshots?.source, "default");

		// 2. set_snapshots({ on: true }) with no storage returns a structured snapshot_error
		const noStore = await handler({ id: "2", type: "set_snapshots", on: true });
		assert.ok(noStore && !noStore.success);
		assert.match(noStore.error, /no-storage/);
		assert.equal(noStore.errorCode, "snapshot_error");
		if (noStore.errorCode === "snapshot_error") {
			assert.equal(noStore.errorDetails.code, "no-storage");
		}

		const oldName = await handler({ id: "2a", type: "set_snapshots", enabled: true } as never);
		assert.ok(oldName && !oldName.success);
		assert.equal(oldName.errorCode, "snapshot_error");
		assert.match(oldName.error, /^The set_snapshots option `enabled` is named `on`/);
		if (oldName.errorCode === "snapshot_error") {
			assert.equal(oldName.errorDetails.code, "invalid-setting");
		}

		const leakedSasUrl = await handler({
			id: "2b",
			type: "set_snapshots",
			on: true,
			storage: "https://myacct.blob.core.windows.net/c/p?sig=leaked",
		});
		assert.ok(leakedSasUrl && !leakedSasUrl.success);
		assert.equal(leakedSasUrl.errorCode, "snapshot_error");
		if (leakedSasUrl.errorCode === "snapshot_error") {
			assert.equal(leakedSasUrl.errorDetails.code, "credential-in-config");
		}

		const badUrl = await handler({
			id: "2c",
			type: "set_snapshots",
			on: true,
			storage: "postgres://host/db",
		});
		assert.ok(badUrl && !badUrl.success);
		assert.equal(badUrl.errorCode, "snapshot_error");
		if (badUrl.errorCode === "snapshot_error") {
			assert.equal(badUrl.errorDetails.code, "bad-storage-url");
		}

		// 3. set_snapshots is session-scoped by default (source: "rpc", does NOT touch global settings) and redacts the SAS
		const enabled = await handler({
			id: "3",
			type: "set_snapshots",
			on: true,
			storage: "az://myacct/mycontainer/doc1",
			chain: "doc1",
			credential: {
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sdd=1&sp=rcw&sig=SUPER_SECRET_RPC_SAS",
				expiresAt: "2099-01-01T00:00:00Z",
			},
		});
		assert.ok(enabled?.success && enabled.command === "set_snapshots");
		assert.equal(enabled.data.on, true);
		assert.equal(enabled.data.source, "rpc");
		assert.equal(enabled.data.storage, "az://myacct/mycontainer/doc1");
		assert.equal(enabled.data.storageSource, "rpc");
		assert.equal(enabled.data.storageType, "azure");
		assert.equal(enabled.data.chain, "doc1");
		assert.equal(settingsManager.getGlobalSettings().snapshots, undefined);
		assert.deepEqual(enabled.data.credential, {
			type: "azure-sas",
			expiresAt: "2099-01-01T00:00:00.000Z",
			source: "rpc",
		});
		assert.doesNotMatch(JSON.stringify(enabled.data), /SUPER_SECRET_RPC_SAS/);

		const s1 = await handler({ id: "4", type: "get_state" });
		assert.ok(s1?.success && s1.command === "get_state");
		assert.equal(s1.data.snapshots?.on, true);
		assert.equal(s1.data.snapshots?.source, "rpc");
		assert.equal(s1.data.snapshots?.storage, "az://myacct/mycontainer/doc1");
		assert.equal(s1.data.snapshots?.chain, "doc1");
		assert.equal(s1.data.snapshots?.chainSource, "rpc");
		assert.deepEqual(s1.data.snapshots?.credential, {
			type: "azure-sas",
			expiresAt: "2099-01-01T00:00:00.000Z",
			source: "rpc",
		});
		assert.doesNotMatch(JSON.stringify(s1.data), /SUPER_SECRET_RPC_SAS/);

		// 4. persist: true writes to settingsManager
		const persisted = await handler({
			id: "5",
			type: "set_snapshots",
			on: true,
			storage: "az://myacct/mycontainer/doc1",
			persist: true,
		});
		assert.ok(persisted?.success && persisted.command === "set_snapshots");
		assert.equal((settingsManager.getGlobalSettings().snapshots as { on?: boolean } | undefined)?.on, true);
		assert.equal(settingsManager.getGlobalSettings().snapshots?.storage, "az://myacct/mycontainer/doc1");

		// 5. rollback_snapshot comes over the wire untyped: a target that isn't exactly one well-typed generation or
		// snapshot ID is refused with invalid-setting before anything reads the store.
		for (const target of [{}, { generation: null }, { generation: 1, snapshotId: "snap-1" }, { snapshotId: 7 }]) {
			const refused = await handler({ id: "6", type: "rollback_snapshot", ...target } as never);
			assert.ok(refused && !refused.success, JSON.stringify(target));
			assert.equal(refused.errorCode, "snapshot_error", JSON.stringify(target));
			if (refused.errorCode === "snapshot_error") assert.equal(refused.errorDetails.code, "invalid-setting");
			assert.match(refused.error, /exactly one of `generation`/);
		}
	});

	describe("atomic snapshots CLI: what a person sees", () => {
		const run = async (args: string[], env: NodeJS.ProcessEnv = {}, cwd = tempDir) => {
			const stdout: string[] = [];
			const stderr: string[] = [];
			const code = await runSnapshotsCommand(args, {
				cwd,
				agentDir: join(tempDir, "agent"),
				env,
				stdout: (line) => stdout.push(line),
				stderr: (line) => stderr.push(line),
			});
			return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
		};

		it("status --json prints the same keys whatever is configured, with null for what is missing", async () => {
			const off = JSON.parse((await run(["status", "--json"])).stdout) as Record<string, unknown>;
			const on = JSON.parse(
				(
					await run(["status", "--json"], {
						ATOMIC_SNAPSHOTS: "1",
						ATOMIC_SNAPSHOTS_STORAGE: pathToFileURL(tempDir).href,
					})
				).stdout,
			) as Record<string, unknown>;
			assert.deepEqual(Object.keys(on).sort(), Object.keys(off).sort());
			assert.equal(off.storage, null);
			assert.equal(off.configError, null);
			assert.equal(off.last, null);
			assert.equal(off.worktree, false);
			assert.equal(on.active, true);
			assert.equal(on.storageType, "local");
		});

		it("a storage URL that is not valid is reported as requested on, storage invalid, nothing saved, with the reason", async () => {
			const env = { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: "postgres://db.example/snapshots" };
			const text = await run(["status"], env);
			assert.equal(text.code, 0);
			assert.match(
				text.stdout,
				/^Requested: on \(environment variable\) · Storage: invalid \(bad-storage-url\) · Snapshots: off, nothing is being saved$/m,
			);
			assert.match(text.stdout, /bad-storage-url/);
			const json = JSON.parse((await run(["status", "--json"], env)).stdout) as Record<string, unknown>;
			assert.equal(json.on, true);
			assert.equal(json.active, false);
			assert.equal(json.source, "env");
			assert.equal((json.configError as { code: string }).code, "bad-storage-url");
			assert.equal((await run(["status", "--check"], env)).code, 1);
		});

		it("head without a chain says it can't tell, why, and exits 1, as the SDK report does", async () => {
			const text = await run(["head"]);
			assert.equal(text.code, 1);
			assert.equal(
				text.stdout,
				"head: unknown (no snapshot chain): Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
			);
			const json = await run(["head", "--json"]);
			assert.equal(json.code, 1);
			const report = JSON.parse(json.stdout) as { saved: boolean; error: { code: string } };
			assert.equal(report.saved, false);
			assert.equal(report.error.code, "snapshots-off");
		});

		it("usage mistakes print one line pointing at --help and exit 2; removed aliases are unknown options", async () => {
			for (const [args, message] of [
				[["head", "--chain"], 'Error: --chain requires a value. Run "atomic snapshots --help" for usage.'],
				[
					["rollback", "--generation", "-1"],
					'Error: Invalid --generation value "-1": expected a positive integer. Run "atomic snapshots --help" for usage.',
				],
				[
					["save", "--session", "x"],
					'Error: Unknown option for "atomic snapshots save": --session. Run "atomic snapshots --help" for usage.',
				],
				[
					["rollback", "--to", "1"],
					'Error: Unknown option for "atomic snapshots rollback": --to. Run "atomic snapshots --help" for usage.',
				],
				[["state"], 'Error: Unknown snapshots subcommand "state". Run "atomic snapshots --help" for usage.'],
				[
					["fork", "--from-chain", "a", "--from-credential-file", "c.json"],
					'Error: --from-credential-file needs --from-storage <url>. Run "atomic snapshots --help" for usage.',
				],
			] as const) {
				const result = await run([...args]);
				assert.equal(result.code, 2, args.join(" "));
				assert.equal(result.stderr, message);
				assert.equal(result.stdout, "");
			}
			for (const args of [
				["init", "--help"],
				["base", "create", "--help"],
				["host", "verify", "--help"],
			]) {
				const result = await run(args);
				assert.equal(result.code, 0, args.join(" "));
				assert.match(result.stdout, /^Usage:/);
			}
		});

		it("project settings are only written in a trusted project", async () => {
			const project = join(tempDir, "untrusted");
			await mkdir(join(project, ".atomic"), { recursive: true });
			await writeFile(join(project, ".atomic", "settings.json"), "{}\n");
			const result = await run(["off", "--project"], {}, project);
			assert.equal(result.code, 1);
			assert.match(
				result.stderr,
				/^Error: This project is not trusted, so Atomic won't change its \.atomic\/settings\.json\./,
			);
		});

		it("status --check against storage that can't be reached says so in the first line, not that snapshots are on", async () => {
			const closed = createServer();
			await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
			const port = (closed.address() as { port: number }).port;
			await new Promise<void>((resolve) => closed.close(() => resolve()));
			await mkdir(join(tempDir, "agent"), { recursive: true });
			await writeFile(
				join(tempDir, "agent", "settings.json"),
				JSON.stringify({ snapshots: { tuning: { maxRetries: 0, requestTimeoutMs: 2000 } } }),
			);
			const result = await run(["status", "--check"], {
				ATOMIC_SNAPSHOTS: "1",
				ATOMIC_SNAPSHOTS_STORAGE: "s3://unreachable-bucket/prefix",
				AWS_ACCESS_KEY_ID: "testkey",
				AWS_SECRET_ACCESS_KEY: "testsecret",
				AWS_REGION: "us-east-1",
				AWS_ENDPOINT_URL_S3: `http://127.0.0.1:${port}`,
			});
			assert.equal(result.code, 1);
			assert.match(
				result.stdout.split("\n")[0] ?? "",
				/^Requested: on \(environment variable\) · Storage: unreachable · Snapshots: not saving until the storage answers$/u,
			);
			assert.match(result.stdout, /^Storage check: failed /mu);
			assert.match(result.stdout, /^Check: failed$/mu);
		});

		it("an untrusted project's settings file never changes what status reports", async () => {
			const project = join(tempDir, "untrusted-status");
			await mkdir(join(project, ".atomic"), { recursive: true });
			const settingsPath = join(project, ".atomic", "settings.json");
			const statusWith = async (settings: unknown) => {
				await writeFile(settingsPath, `${JSON.stringify(settings)}\n`);
				const text = await run(["status"], {}, project);
				const json = await run(["status", "--json"], {}, project);
				return { text, json };
			};
			const empty = await statusWith({});
			const hostile = await statusWith({
				resume: { setupCommand: "npm ci" },
				snapshots: {
					on: true,
					enabled: true,
					storage: pathToFileURL(join(tempDir, "project-store")).href,
					chain: "project-chain",
					imageSizeBytes: 1024 * 1024 * 1024,
					compression: "none",
					baseFrom: "main",
				},
			});
			assert.equal(hostile.text.code, empty.text.code);
			assert.equal(hostile.text.stdout, empty.text.stdout);
			assert.equal(hostile.text.stderr, empty.text.stderr);
			assert.deepEqual(JSON.parse(hostile.json.stdout), JSON.parse(empty.json.stdout));
			assert.equal(JSON.parse(empty.json.stdout).removedSettings, null);
		});

		it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
			"file:// storage Atomic can't write to is reported plainly and nothing is saved",
			async () => {
				const readOnly = join(tempDir, "read-only");
				await mkdir(readOnly, { recursive: true });
				await chmod(readOnly, 0o555);
				try {
					const storage = pathToFileURL(join(readOnly, "snapshots")).href;
					const env = { ATOMIC_SNAPSHOTS: "1", ATOMIC_SNAPSHOTS_STORAGE: storage };
					const text = await run(["status"], env);
					assert.equal(text.code, 0);
					assert.match(
						text.stdout,
						/^Requested: on \(environment variable\) · Storage: not writable · Snapshots: off, nothing is being saved$/m,
					);
					assert.ok(
						text.stdout.includes(
							`Atomic can't write to ${readOnly}: permission denied. Make that folder writable, or choose a folder you own`,
						),
						text.stdout,
					);
					const json = JSON.parse((await run(["status", "--json"], env)).stdout) as Record<string, unknown>;
					assert.equal(json.on, true);
					assert.equal(json.active, false);
					assert.equal((json.configError as { code: string }).code, "access-denied");

					const saved = await run(["save", "--json"], env);
					assert.equal(saved.code, 1);
					const report = JSON.parse(saved.stdout) as { saved: boolean; error?: { code: string; message: string } };
					assert.equal(report.saved, false);
					assert.doesNotMatch(report.error?.message ?? "", /EACCES|mkdir/);
					assert.deepEqual(await readdir(readOnly), []);
				} finally {
					await chmod(readOnly, 0o755);
				}
			},
		);

		it("--worktree points status at another folder without changing directory", async () => {
			const elsewhere = join(tempDir, "elsewhere");
			const json = JSON.parse((await run(["status", "--json", "--worktree", elsewhere])).stdout) as Record<
				string,
				unknown
			>;
			assert.equal(json.on, false);
			assert.equal((await run(["status", "--worktree"])).code, 2);
		});
	});
});
