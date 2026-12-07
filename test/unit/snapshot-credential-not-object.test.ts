import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	type SnapshotSdkOptions,
	saveSnapshot,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { SNAPSHOT_CLOUD_STORAGE_DOCS_URL } from "../../packages/coding-agent/src/core/snapshot-storage/errors.ts";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Credentials that aren't credential objects: what a JSON caller can send, or a JavaScript caller can pass. */
const NOT_OBJECTS: readonly (readonly [string, unknown])[] = [
	["null", null],
	["a string", "sv=2025-01-05&sig=SECRET"],
	["an array", [{ type: "azure-sas", sas: "sv=2025-01-05&sig=SECRET" }]],
];

function refusal(origin: "RPC" | "SDK", what = "snapshot credential"): string {
	return `${origin} ${what} must be a JSON object (credentials-invalid). Provide a valid azure-sas, aws-session, or gcs-token JSON object. See ${SNAPSHOT_CLOUD_STORAGE_DOCS_URL}`;
}

function newWorkspace(prefix: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const storeDir = join(root, "store");
	for (const dir of [agentDir, cwd, storeDir]) mkdirSync(dir, { recursive: true });
	return { agentDir, cwd, storageUrl: pathToFileURL(storeDir).toString() };
}

type Workspace = ReturnType<typeof newWorkspace>;
type Handler = ReturnType<typeof createRpcCommandHandler>;

interface Response {
	readonly success: boolean;
	readonly command: string;
	readonly error?: string;
	readonly errorCode?: string;
	readonly errorDetails?: { readonly code: string; readonly retryable: boolean };
	readonly data?: Record<string, unknown>;
}

async function rpcSession(ws: Workspace, snapshots?: SnapshotSdkOptions): Promise<Handler> {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const { session }: { session: AgentSession } = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(snapshots !== undefined ? { snapshots } : {}),
	});
	cleanups.push(() => session.dispose().catch(() => {}));
	return createRpcCommandHandler({
		runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
}

async function send(rpc: Handler, command: Record<string, unknown>): Promise<Response> {
	return (await rpc({ id: "t", ...command } as never)) as unknown as Response;
}

async function snapshotsState(rpc: Handler): Promise<Record<string, unknown>> {
	const state = await send(rpc, { type: "get_state" });
	assert.ok(state.success, JSON.stringify(state));
	return (state.data as { snapshots: Record<string, unknown> }).snapshots;
}

describe("a snapshot credential that isn't a credential object", () => {
	test("is refused by RPC set_snapshots as an invalid credential, and the session keeps the one it had", async () => {
		const ws = newWorkspace("atomic-credential-not-object-rpc-");
		const rpc = await rpcSession(ws);
		assert.equal(
			(await send(rpc, { type: "set_snapshots", on: false, storage: "az://acct/container/prefix" })).success,
			true,
		);
		const pushed = await send(rpc, {
			type: "set_snapshots",
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sig=SECRET", expiresAt: "2099-01-01T00:00:00Z" },
		});
		assert.equal(pushed.success, true, pushed.error);
		const kept = { type: "azure-sas", expiresAt: "2099-01-01T00:00:00.000Z", source: "rpc" };

		for (const [name, credential] of NOT_OBJECTS) {
			const refused = await send(rpc, { type: "set_snapshots", credential });
			assert.deepStrictEqual(
				[refused.success, refused.command, refused.error, refused.errorCode, refused.errorDetails],
				[
					false,
					"set_snapshots",
					refusal("RPC"),
					"snapshot_error",
					{ code: "credentials-invalid", retryable: false },
				],
				name,
			);
			assert.deepStrictEqual((await snapshotsState(rpc)).credential, kept, name);
		}
	});

	test("is refused by an SDK save as an invalid credential", async () => {
		for (const [name, credential] of NOT_OBJECTS) {
			const ws = newWorkspace("atomic-credential-not-object-save-");
			const saved = await saveSnapshot({
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				env: {},
				snapshots: { on: true, storage: ws.storageUrl, credential } as unknown as SnapshotSdkOptions,
			});
			assert.equal(saved.saved, false, name);
			if (!saved.saved) {
				assert.deepStrictEqual(
					[saved.error.code, saved.error.message],
					["credentials-invalid", refusal("SDK")],
					name,
				);
			}
		}
	});

	test("as an SDK base storage credential is refused by name", async () => {
		for (const [name, baseCredential] of NOT_OBJECTS) {
			const ws = newWorkspace("atomic-credential-not-object-base-");
			const saved = await saveSnapshot({
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				env: {},
				snapshots: {
					on: true,
					storage: ws.storageUrl,
					baseStorage: ws.storageUrl,
					baseCredential,
				} as unknown as SnapshotSdkOptions,
			});
			assert.equal(saved.saved, false, name);
			if (!saved.saved) {
				assert.deepStrictEqual(
					[saved.error.code, saved.error.message],
					["credentials-invalid", refusal("SDK", "base storage credential")],
					name,
				);
			}
		}
	});

	test("in a session's SDK options is reported as the snapshot settings' problem", async () => {
		const ws = newWorkspace("atomic-credential-not-object-session-");
		const rpc = await rpcSession(ws, {
			storage: "az://acct/container/prefix",
			credential: null,
		} as unknown as SnapshotSdkOptions);

		assert.deepStrictEqual((await snapshotsState(rpc)).configError, {
			code: "credentials-invalid",
			message: refusal("SDK"),
		});
	});
});
