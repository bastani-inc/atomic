import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

// Nothing here mounts an image: a storage check that set_snapshots runs needs no mount.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

const tempDirs: string[] = [];
const openSessions: AgentSession[] = [];
const fauxRegistrations: ReturnType<typeof registerFauxProvider>[] = [];

afterEach(async () => {
	while (openSessions.length > 0) {
		await openSessions
			.pop()!
			.dispose()
			.catch(() => {});
	}
	while (fauxRegistrations.length > 0) fauxRegistrations.pop()!.unregister();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageUrl: string;
}

function newWorkspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	return { root, agentDir, cwd, storageUrl: pathToFileURL(storeDir).toString() };
}

type Handler = ReturnType<typeof createRpcCommandHandler>;

/** A real SDK session in `ws`, with an RPC command handler bound to it as an RPC host binds one. */
async function rpcSession(
	ws: Workspace,
	snapshots?: SnapshotSdkOptions,
): Promise<{ readonly session: AgentSession; readonly rpc: Handler }> {
	const faux = registerFauxProvider();
	fauxRegistrations.push(faux);
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const { session } = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(snapshots !== undefined ? { snapshots } : {}),
	});
	openSessions.push(session);
	const rpc = createRpcCommandHandler({
		runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
	return { session, rpc };
}

interface SnapshotsState {
	readonly on: boolean;
	readonly active: boolean;
	readonly source: string;
	readonly storage?: string;
	readonly storageSource: string;
	readonly chain?: string;
	readonly chainSource: string;
	readonly credential?: unknown;
	readonly configError?: { readonly code: string; readonly message: string };
}

async function snapshotsState(rpc: Handler): Promise<SnapshotsState> {
	const state = await rpc({ id: "state", type: "get_state" });
	assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
	return state.data.snapshots as SnapshotsState;
}

async function send(rpc: Handler, command: Record<string, unknown>) {
	return (await rpc({ id: "t", ...command } as never)) as unknown as {
		readonly success: boolean;
		readonly command: string;
		readonly error?: string;
		readonly errorCode?: string;
		readonly errorDetails?: { readonly code: string; readonly retryable: boolean };
		readonly data?: Record<string, unknown>;
	};
}

function readSnapshotSettings(path: string): unknown {
	return (JSON.parse(readFileSync(path, "utf8")) as { snapshots?: unknown }).snapshots;
}

describe("RPC set_snapshots refuses a malformed command with what it expected and changes nothing", () => {
	test("each wrongly typed field gets its own message, with no snapshot error code", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-types-");
		const { rpc } = await rpcSession(ws);
		const before = await snapshotsState(rpc);
		for (const [command, error] of [
			[{ scope: "team" }, 'Invalid scope: expected "global" or "project".'],
			[{ scope: "" }, 'Invalid scope: expected "global" or "project".'],
			[{ persist: "yes" }, "Invalid persist option: expected boolean."],
			[{ on: "yes" }, "Invalid on option: expected boolean."],
			[{ storage: 5 }, "Invalid storage option: expected URL string or null."],
			[{ chain: 5 }, "Invalid chain option: expected string or null."],
		] as const) {
			assert.deepEqual(
				await rpc({ id: "bad", type: "set_snapshots", ...command } as never),
				{ id: "bad", type: "response", command: "set_snapshots", success: false, error },
				JSON.stringify(command),
			);
		}
		assert.deepEqual(await snapshotsState(rpc), before);
		assert.equal(readSnapshotSettingsIfAny(ws), undefined);
	});

	test("the 0.10 name enabled and fields set_snapshots doesn't take are refused as invalid settings", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-fields-");
		const { rpc } = await rpcSession(ws);
		const before = await snapshotsState(rpc);
		const cases = [
			[
				{ enabled: true },
				"The set_snapshots option `enabled` is named `on` (invalid-setting). Send `on: true` to turn worktree snapshots on, or `on: false` to turn them off.",
			],
			[
				{ on: true, imageDir: "/tmp/images" },
				"set_snapshots doesn't take `imageDir`, so it was not applied (invalid-setting). Send only on, storage, chain, credential, scope and persist.",
			],
			[
				{ encryption: { mode: "aes-256-gcm" } },
				"set_snapshots doesn't take `encryption`, so it was not applied (invalid-setting). Turn on client-side encryption with ATOMIC_SNAPSHOTS_ENCRYPTION_KEY, snapshots.encryption in settings.json, or the SDK's snapshots.encryption before the session starts.",
			],
		] as const;
		for (const [command, error] of cases) {
			const refused = await send(rpc, { type: "set_snapshots", ...command });
			assert.equal(refused.success, false, JSON.stringify(command));
			assert.equal(refused.command, "set_snapshots");
			assert.equal(refused.error, error);
			assert.equal(refused.errorCode, "snapshot_error");
			assert.deepEqual(refused.errorDetails, { code: "invalid-setting", retryable: false });
		}
		assert.deepEqual(await snapshotsState(rpc), before);
	});

	test("a credential before any storage is set is refused with what to set first", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-credential-first-");
		const { rpc } = await rpcSession(ws);
		assert.deepEqual(
			await rpc({
				id: "cred",
				type: "set_snapshots",
				credential: { type: "azure-sas", sas: "sv=2025-01-05&sig=x", expiresAt: "2099-01-01T00:00:00Z" },
			} as never),
			{
				id: "cred",
				type: "response",
				command: "set_snapshots",
				success: false,
				error: "Configure snapshots.storage before pushing a snapshot credential.",
			},
		);
		assert.equal((await snapshotsState(rpc)).credential, undefined);
	});
});

function readSnapshotSettingsIfAny(ws: Workspace): unknown {
	try {
		return readSnapshotSettings(join(ws.agentDir, "settings.json"));
	} catch {
		return undefined;
	}
}

describe("RPC set_snapshots for this session only", () => {
	test("storage: null and chain: null clear what an earlier set_snapshots set for the session", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-clear-");
		const { session, rpc } = await rpcSession(ws);
		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl, chain: "chain-a" });
		assert.equal(set.success, true, set.error);
		assert.deepEqual(
			[set.data?.storage, set.data?.storageSource, set.data?.chain, set.data?.chainSource],
			[ws.storageUrl, "rpc", "chain-a", "rpc"],
		);

		const cleared = await send(rpc, { type: "set_snapshots", on: false, storage: null, chain: null });
		assert.equal(cleared.success, true, cleared.error);
		const state = await snapshotsState(rpc);
		assert.deepEqual(
			[state.on, state.source, state.storage, state.storageSource],
			[false, "rpc", undefined, "default"],
		);
		assert.deepEqual([state.chain, state.chainSource], [session.sessionId, "default"]);
		assert.equal(readSnapshotSettingsIfAny(ws), undefined, "a session-only change writes no settings");
	});

	test("a later set_snapshots keeps what it doesn't mention", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-keep-");
		const { rpc } = await rpcSession(ws);
		assert.equal((await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl })).success, true);
		const chained = await send(rpc, { type: "set_snapshots", chain: "chain-b" });
		assert.equal(chained.success, true, chained.error);
		const state = await snapshotsState(rpc);
		assert.deepEqual(
			[state.on, state.active, state.storage, state.chain, state.chainSource],
			[true, true, ws.storageUrl, "chain-b", "rpc"],
		);
	});
});

describe("RPC set_snapshots with persist writes settings and stops overriding them", () => {
	test("writes only the fields it was given, to global settings unless the scope says project", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-persist-");
		const globalFile = join(ws.agentDir, "settings.json");
		writeFileSync(globalFile, JSON.stringify({ defaultProjectTrust: "always" }));
		const { rpc } = await rpcSession(ws);

		const onOnly = await send(rpc, { type: "set_snapshots", on: false, persist: true });
		assert.equal(onOnly.success, true, onOnly.error);
		assert.deepEqual(readSnapshotSettings(globalFile), { on: false });

		const withStorage = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl, persist: true });
		assert.equal(withStorage.success, true, withStorage.error);
		assert.deepEqual(readSnapshotSettings(globalFile), { on: true, storage: ws.storageUrl });
		const state = await snapshotsState(rpc);
		assert.deepEqual(
			[state.on, state.active, state.source, state.storageSource],
			[true, true, "global", "global"],
			"once saved, the setting comes from the file, not from the session",
		);

		const chainOnly = await send(rpc, { type: "set_snapshots", chain: "chain-c", persist: true });
		assert.equal(chainOnly.success, true, chainOnly.error);
		assert.deepEqual(readSnapshotSettings(globalFile), { on: true, storage: ws.storageUrl, chain: "chain-c" });

		const projectFile = join(ws.cwd, ".atomic", "settings.json");
		const inProject = await send(rpc, { type: "set_snapshots", on: true, persist: true, scope: "project" });
		assert.equal(inProject.success, true, inProject.error);
		assert.deepEqual(readSnapshotSettings(projectFile), { on: true });
		assert.deepEqual(readSnapshotSettings(globalFile), { on: true, storage: ws.storageUrl, chain: "chain-c" });
	});

	test("persisting only a credential writes no settings and keeps the credential for the session", async () => {
		const ws = newWorkspace("atomic-rpc-set-snapshots-persist-credential-");
		const globalFile = join(ws.agentDir, "settings.json");
		writeFileSync(globalFile, JSON.stringify({ snapshots: { on: true, storage: "az://acct/container/prefix" } }));
		const { rpc } = await rpcSession(ws);
		const result = await send(rpc, {
			type: "set_snapshots",
			credential: {
				type: "azure-sas",
				sas: "sv=2025-01-05&sr=d&sp=rcw&sig=SECRET",
				expiresAt: "2099-01-01T00:00:00Z",
			},
			persist: true,
		});
		assert.equal(result.success, true, result.error);
		assert.deepEqual(readSnapshotSettings(globalFile), { on: true, storage: "az://acct/container/prefix" });
		assert.deepEqual((await snapshotsState(rpc)).credential, {
			type: "azure-sas",
			expiresAt: "2099-01-01T00:00:00.000Z",
			source: "rpc",
		});
		assert.doesNotMatch(readFileSync(globalFile, "utf8"), /SECRET/u);
	});
});

describe("RPC save_snapshot refuses options it can't use", () => {
	test("an unknown reason or a non-boolean stopBackgroundWork or newChain is refused before anything is saved", async () => {
		const ws = newWorkspace("atomic-rpc-save-snapshot-options-");
		const { rpc } = await rpcSession(ws);
		for (const [command, error] of [
			[{ reason: "auto" }, 'Invalid reason: expected "manual", "release", or "turn-end".'],
			[{ reason: "" }, 'Invalid reason: expected "manual", "release", or "turn-end".'],
			[{ stopBackgroundWork: "yes" }, "Invalid stopBackgroundWork option: expected boolean."],
			[{ newChain: 1 }, "Invalid newChain option: expected boolean."],
		] as const) {
			assert.deepEqual(
				await rpc({ id: "save", type: "save_snapshot", ...command } as never),
				{ id: "save", type: "response", command: "save_snapshot", success: false, error },
				JSON.stringify(command),
			);
		}
	});

	test("every documented reason reaches the save, which says why nothing was saved", async () => {
		const ws = newWorkspace("atomic-rpc-save-snapshot-reasons-");
		const { rpc } = await rpcSession(ws);
		for (const command of [
			{},
			{ reason: "manual" },
			{ reason: "release" },
			{ reason: "turn-end" },
			{ stopBackgroundWork: false, newChain: false },
		]) {
			const result = await send(rpc, { type: "save_snapshot", ...command });
			assert.equal(result.command, "save_snapshot");
			assert.equal(result.success, false, JSON.stringify(command));
			assert.equal(result.errorCode, "snapshot_error", JSON.stringify(result));
			assert.notEqual(result.errorDetails?.code, undefined);
			assert.doesNotMatch(result.error ?? "", /^Invalid /u);
		}
	});
});

describe("RPC list_snapshots reads the chain the session saves to", () => {
	test("the command's chain wins, then set_snapshots' chain, then the SDK's chain, then the session id", async () => {
		const ws = newWorkspace("atomic-rpc-list-snapshots-chain-");
		const fromSession = await rpcSession(ws, { storage: ws.storageUrl } as SnapshotSdkOptions);
		const bySessionId = await send(fromSession.rpc, { type: "list_snapshots" });
		assert.equal(bySessionId.success, true, bySessionId.error);
		assert.deepEqual(bySessionId.data, { chain: fromSession.session.sessionId, generations: [] });

		const fromSdk = await rpcSession(ws, { storage: ws.storageUrl, chain: "sdk-chain" } as SnapshotSdkOptions);
		assert.deepEqual((await send(fromSdk.rpc, { type: "list_snapshots" })).data, {
			chain: "sdk-chain",
			generations: [],
		});
		assert.equal((await send(fromSdk.rpc, { type: "set_snapshots", chain: "rpc-chain" })).success, true);
		assert.deepEqual((await send(fromSdk.rpc, { type: "list_snapshots" })).data, {
			chain: "rpc-chain",
			generations: [],
		});
		assert.deepEqual((await send(fromSdk.rpc, { type: "list_snapshots", chain: "asked-chain" })).data, {
			chain: "asked-chain",
			generations: [],
		});
	});

	test("reads storage that set_snapshots gave the session, and says when there is none", async () => {
		const ws = newWorkspace("atomic-rpc-list-snapshots-storage-");
		const { rpc } = await rpcSession(ws);
		const none = await send(rpc, { type: "list_snapshots", chain: "c" });
		assert.equal(none.success, false);
		assert.equal(none.command, "list_snapshots");
		assert.equal(none.errorCode, "snapshot_error");
		assert.equal(none.errorDetails?.code, "no-storage");

		assert.equal((await send(rpc, { type: "set_snapshots", storage: ws.storageUrl })).success, true);
		const listed = await send(rpc, { type: "list_snapshots", chain: "c" });
		assert.equal(listed.success, true, listed.error);
		assert.deepEqual(listed.data, { chain: "c", generations: [] });
	});
});

/** The refusal for a rollback to generation 1 of `chain`, which has nothing saved. */
function noGenerationOne(chain: string): string {
	return `Generation 1 does not exist on chain "${chain}", which has no snapshots in this storage. Check the chain ID and snapshots.storage; \`atomic snapshots list --chain CHAIN_ID\` lists a chain's generations.`;
}

describe("RPC rollback_snapshot and fork_snapshot use the session's snapshot settings", () => {
	test("rollback reads the command's chain, then set_snapshots' chain, then the SDK's chain, then the session id", async () => {
		const ws = newWorkspace("atomic-rpc-rollback-chain-");
		const bySession = await rpcSession(ws, { on: true, storage: ws.storageUrl } as SnapshotSdkOptions);
		const sessionChain = await send(bySession.rpc, { type: "rollback_snapshot", generation: 1 });
		assert.deepEqual(
			[sessionChain.success, sessionChain.command, sessionChain.error, sessionChain.errorDetails],
			[
				false,
				"rollback_snapshot",
				noGenerationOne(bySession.session.sessionId),
				{ code: "generation-not-found", retryable: false },
			],
		);

		const { rpc } = await rpcSession(ws, {
			on: true,
			storage: ws.storageUrl,
			chain: "sdk-chain",
		} as SnapshotSdkOptions);
		assert.equal((await send(rpc, { type: "rollback_snapshot", generation: 1 })).error, noGenerationOne("sdk-chain"));
		assert.equal((await send(rpc, { type: "set_snapshots", chain: "rpc-chain" })).success, true);
		assert.equal((await send(rpc, { type: "rollback_snapshot", generation: 1 })).error, noGenerationOne("rpc-chain"));
		assert.equal(
			(await send(rpc, { type: "rollback_snapshot", generation: 1, chain: "asked-chain" })).error,
			noGenerationOne("asked-chain"),
		);
	});

	test("rollback and fork see snapshots turned on and storage set by the SDK or by set_snapshots", async () => {
		const ws = newWorkspace("atomic-rpc-rollback-fork-layers-");
		const { rpc } = await rpcSession(ws, { on: true } as SnapshotSdkOptions);
		assert.equal((await send(rpc, { type: "set_snapshots", storage: ws.storageUrl })).success, true);
		assert.equal(
			(await send(rpc, { type: "rollback_snapshot", generation: 1, chain: "empty-chain" })).error,
			noGenerationOne("empty-chain"),
		);
		const fork = await send(rpc, { type: "fork_snapshot", fromChain: "empty-chain" });
		assert.deepEqual(
			[fork.success, fork.command, fork.error, fork.errorDetails],
			[
				false,
				"fork_snapshot",
				'Source chain "empty-chain" has no snapshots to fork.',
				{ code: "base-unavailable", retryable: false },
			],
		);
	});

	test("fork with newChain forks the session's own folder, and without a source or newChain forks a generation of the session's chain", async () => {
		const ws = newWorkspace("atomic-rpc-fork-new-chain-");
		const { rpc } = await rpcSession(ws, { on: true, storage: ws.storageUrl } as SnapshotSdkOptions);
		const fromFolder = await send(rpc, { type: "fork_snapshot", newChain: true });
		assert.deepEqual(
			[fromFolder.success, fromFolder.error, fromFolder.errorDetails],
			[
				false,
				`${ws.cwd} isn't a snapshot worktree, so there is nothing to save. To make one, create a base with \`atomic snapshots base create --repo <url>\`, then run \`atomic snapshots init --base <baseId> --worktree <dir>\` and work in that folder.`,
				{ code: "not-mounted", retryable: false },
			],
		);
		const nothing = await send(rpc, { type: "fork_snapshot", generation: 1 });
		// Without a source or newChain, the fork reads the session's own chain, as list_snapshots does; it has no generations yet.
		assert.deepEqual(
			[nothing.success, nothing.errorDetails],
			[false, { code: "generation-not-found", retryable: false }],
		);
		assert.match(
			nothing.success ? "" : (nothing.error ?? ""),
			/^Generation 1 does not exist on chain "[^"]+", which has no snapshots in this storage\./u,
		);
	});
});
