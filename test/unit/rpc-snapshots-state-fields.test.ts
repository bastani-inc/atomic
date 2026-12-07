import assert from "node:assert/strict";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	AuthStorage,
	createAgentSession,
	initSnapshotWorktree,
	ModelRuntime,
	prepareSnapshotBase,
	SettingsManager,
	type SnapshotMountController,
	type SnapshotSdkOptions,
	saveSnapshot,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.ts";
import { registerSnapshotObjectStoreProvider } from "../../packages/coding-agent/src/core/snapshot-storage/registry.ts";
import { SnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.ts";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";

// Nothing here mounts a real image: a storage check needs no mount.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

/** The session's own save, as the RPC handler calls it: what it was asked, and the report it gives back. */
const sessionSaves = vi.hoisted(() => ({
	asked: [] as unknown[],
	report: undefined as unknown,
}));
vi.mock("../../packages/coding-agent/src/core/agent-session-snapshots.ts", async (original) => ({
	...(await original<typeof import("../../packages/coding-agent/src/core/agent-session-snapshots.ts")>()),
	runSessionSnapshotSave: async (_session: unknown, options: unknown) => {
		sessionSaves.asked.push(options);
		return sessionSaves.report;
	},
}));

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
	readonly storageUrl: string;
}

function newWorkspace(prefix: string): Workspace {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const storeDir = join(root, "store");
	for (const dir of [agentDir, cwd, storeDir]) mkdirSync(dir, { recursive: true });
	return { root, agentDir, cwd, storeDir, storageUrl: pathToFileURL(storeDir).toString() };
}

type Handler = ReturnType<typeof createRpcCommandHandler>;

interface Response {
	readonly id?: string;
	readonly type: string;
	readonly command: string;
	readonly success: boolean;
	readonly error?: string;
	readonly errorCode?: string;
	readonly errorDetails?: { readonly code: string; readonly retryable: boolean };
	readonly data?: Record<string, unknown>;
}

async function send(rpc: Handler, command: Record<string, unknown>): Promise<Response> {
	return (await rpc({ id: "t", ...command } as never)) as unknown as Response;
}

async function snapshotsState(rpc: Handler): Promise<Record<string, unknown>> {
	const state = await send(rpc, { type: "get_state" });
	assert.ok(state.success && state.command === "get_state", JSON.stringify(state));
	return (state.data as { snapshots: Record<string, unknown> }).snapshots;
}

function handlerFor(session: unknown, ws: Workspace): Handler {
	return createRpcCommandHandler({
		runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
}

/** A real SDK session in `ws`, with an RPC command handler bound to it as an RPC host binds one. */
async function rpcSession(
	ws: Workspace,
	snapshots?: SnapshotSdkOptions,
): Promise<{ readonly session: AgentSession; readonly rpc: Handler }> {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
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
	cleanups.push(() => session.dispose().catch(() => {}));
	return { session, rpc: handlerFor(session, ws) };
}

/**
 * A stand-in for a session that didn't open through the SDK (a remote engine's, say): it keeps no snapshot notices and
 * has no SDK snapshot options.
 */
function standInSession(overrides: Record<string, unknown> = {}) {
	return {
		settingsManager: SettingsManager.inMemory(),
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
		sessionId: "",
		sessionName: undefined,
		autoCompactionEnabled: true,
		messages: [],
		pendingMessageCount: 0,
		queuedMessagesPaused: false,
		resourceLoader: {
			getExtensions: () => ({ extensions: [], overlaps: [], errors: [], warnings: [] }),
			getContextDiagnostics: () => [],
		},
		...overrides,
	};
}

function writeGlobalSettings(ws: Workspace, settings: unknown): void {
	writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify(settings));
}

function globalSnapshotSettings(ws: Workspace): unknown {
	const path = join(ws.agentDir, "settings.json");
	if (!existsSync(path)) return undefined;
	return (JSON.parse(readFileSync(path, "utf8")) as { snapshots?: unknown }).snapshots;
}

describe("RPC get_state names only the snapshot settings that are set", () => {
	test("snapshots left off: what they are and where the session's chain comes from, nothing more", async () => {
		const ws = newWorkspace("atomic-rpc-state-off-");
		const { session, rpc } = await rpcSession(ws);

		assert.deepStrictEqual(await snapshotsState(rpc), {
			on: false,
			active: false,
			source: "default",
			storageSource: "default",
			chain: session.sessionId,
			chainSource: "default",
		});
	});

	test("a session with no id and no chain names no chain", async () => {
		const ws = newWorkspace("atomic-rpc-state-no-chain-");
		const rpc = handlerFor(standInSession(), ws);

		assert.deepStrictEqual(await snapshotsState(rpc), {
			on: false,
			active: false,
			source: "default",
			storageSource: "default",
			chainSource: "default",
		});
	});

	test("a chain in settings.json that isn't text is ignored, and the chain is the session's own", async () => {
		const ws = newWorkspace("atomic-rpc-state-bad-chain-");
		writeGlobalSettings(ws, { snapshots: { chain: 42 } });
		const { session, rpc } = await rpcSession(ws);

		const state = await snapshotsState(rpc);
		assert.deepStrictEqual([state.chain, state.chainSource], [session.sessionId, "default"]);
	});

	test("snapshots on without storage still name every setting, and say what's missing", async () => {
		const ws = newWorkspace("atomic-rpc-state-no-storage-");
		const { session, rpc } = await rpcSession(ws, { on: true });

		const state = await snapshotsState(rpc);
		assert.deepStrictEqual(
			{ ...state, configError: { code: (state.configError as { code: string }).code } },
			{
				on: true,
				active: false,
				source: "sdk",
				storageSource: "default",
				chain: session.sessionId,
				chainSource: "default",
				configError: { code: "no-storage" },
			},
		);
	});

	test("a credential file in the SDK's options is named as one, without its contents", async () => {
		const ws = newWorkspace("atomic-rpc-state-credential-file-");
		const { rpc } = await rpcSession(ws, {
			storage: "az://acct/container/prefix",
			credentialFile: join(ws.root, "credential.json"),
		});

		assert.deepStrictEqual((await snapshotsState(rpc)).credential, { type: "file", source: "file" });
	});

	test("settings that don't resolve report what was asked for and why, with no other setting", async () => {
		const ws = newWorkspace("atomic-rpc-state-unresolved-");
		writeGlobalSettings(ws, { snapshots: { imageSizeBytes: "big" } });
		const { rpc } = await rpcSession(ws);

		const state = await snapshotsState(rpc);
		assert.deepStrictEqual(Object.keys(state).sort(), ["active", "configError", "on", "source", "storageSource"]);
		assert.deepStrictEqual(
			[state.on, state.active, state.source, state.storageSource, (state.configError as { code: string }).code],
			[false, false, "default", "default", "invalid-setting"],
		);
		assert.match((state.configError as { message: string }).message, /snapshots\.imageSizeBytes/u);
	});
});

describe("RPC set_snapshots checks the storage it makes active", () => {
	test("active storage is checked once, and get_state then names that check", async () => {
		const ws = newWorkspace("atomic-rpc-check-active-");
		const { rpc } = await rpcSession(ws);

		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);
		const check = set.data?.check as Record<string, unknown>;
		assert.deepStrictEqual(Object.keys(check).sort(), ["latencyMs", "message", "ok"]);
		assert.equal(check.ok, true);
		assert.equal(check.message, `Storage ${set.data?.storage} is reachable (read and write verified).`);
		const lastCheck = set.data?.lastCheck as Record<string, unknown>;
		assert.equal(lastCheck.ok, true);
		assert.equal(lastCheck.message, check.message);

		assert.deepStrictEqual((await snapshotsState(rpc)).lastCheck, lastCheck);
	});

	test("storage that isn't active is not checked", async () => {
		const ws = newWorkspace("atomic-rpc-check-inactive-");
		const { rpc } = await rpcSession(ws);

		const set = await send(rpc, { type: "set_snapshots", on: false, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);
		assert.equal(Object.hasOwn(set.data ?? {}, "check"), false);
		assert.equal(Object.hasOwn(await snapshotsState(rpc), "lastCheck"), false);
	});

	test("storage Atomic can't open is reported as a failed check, with the reason", async () => {
		const ws = newWorkspace("atomic-rpc-check-unopenable-");
		const blocker = join(ws.root, "not-a-folder");
		writeFileSync(blocker, "x");
		const { rpc } = await rpcSession(ws);

		const set = await send(rpc, {
			type: "set_snapshots",
			on: true,
			storage: pathToFileURL(join(blocker, "store")).toString(),
		});
		assert.equal(set.success, true, set.error);
		const check = set.data?.check as Record<string, unknown>;
		assert.equal(check.ok, false);
		assert.equal(typeof check.code, "string");
		assert.equal(typeof check.message, "string");
	});

	test("storage Atomic fails to open is a failed check with the reason", async () => {
		const ws = newWorkspace("atomic-rpc-check-open-fails-");
		cleanups.push(
			registerSnapshotObjectStoreProvider("file", () => {
				throw new Error("the storage service refused the connection");
			}),
		);
		const { rpc } = await rpcSession(ws);

		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);
		const check = set.data?.check as Record<string, unknown>;
		assert.deepStrictEqual(Object.keys(check).sort(), ["code", "message", "ok"]);
		assert.equal(check.ok, false);
		assert.match(String(check.message), /the storage service refused the connection/u);
	});

	test("a storage check that gets no answer gives up instead of holding set_snapshots", {
		timeout: 60_000,
	}, async () => {
		const ws = newWorkspace("atomic-rpc-check-no-answer-");
		cleanups.push(
			registerSnapshotObjectStoreProvider("file", (parsed) =>
				Object.assign(
					new LocalSnapshotObjectStore((parsed as { readonly rootDir: string }).rootDir, parsed.canonicalUrl),
					{
						// Storage that takes the write and never answers, until the caller gives up.
						writeProbe: (_payload: Uint8Array, signal?: AbortSignal) =>
							new Promise<never>((_resolve, reject) => {
								signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
							}),
					},
				),
			),
		);
		const { rpc } = await rpcSession(ws);

		const stillWaiting = new Promise<undefined>((resolve) => {
			const timer = setTimeout(() => resolve(undefined), 40_000);
			cleanups.push(() => clearTimeout(timer));
		});
		const set = await Promise.race([
			send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl }),
			stillWaiting,
		]);
		assert.ok(set, "set_snapshots answered");
		assert.equal(set.success, true, set.error);
		assert.equal((set.data?.check as { ok: boolean } | undefined)?.ok, false);
	});

	test("a session that keeps no snapshot notices gets the check alone", async () => {
		const ws = newWorkspace("atomic-rpc-check-stand-in-");
		const rpc = handlerFor(standInSession(), ws);

		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);
		assert.equal(Object.hasOwn(set.data ?? {}, "lastCheck"), false);
		assert.equal((set.data?.check as { ok: boolean } | undefined)?.ok, true);
	});

	test.skipIf(process.platform !== "linux")("the check leaves nothing of the storage open", async () => {
		const ws = newWorkspace("atomic-rpc-check-closes-");
		const { rpc } = await rpcSession(ws);
		const openOnStore = () =>
			readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(`/proc/self/fd/${fd}`) === ws.storeDir;
				} catch {
					return false;
				}
			}).length;

		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);
		assert.equal(openOnStore(), 0);
	});

	test("settings that stop resolving after a check still report that check", async () => {
		const ws = newWorkspace("atomic-rpc-check-then-unresolved-");
		const { rpc } = await rpcSession(ws);
		const set = await send(rpc, { type: "set_snapshots", on: true, storage: ws.storageUrl });
		assert.equal(set.success, true, set.error);

		writeGlobalSettings(ws, { snapshots: { imageSizeBytes: "big" } });
		const state = await snapshotsState(rpc);
		assert.equal((state.configError as { code: string }).code, "invalid-setting");
		assert.deepStrictEqual(state.lastCheck, set.data?.lastCheck);
	});
});

describe("RPC set_snapshots keeps what a later command doesn't change", () => {
	test("chain: null goes back to the chain in settings, and a command without a chain keeps the session's", async () => {
		const ws = newWorkspace("atomic-rpc-set-chain-");
		writeGlobalSettings(ws, { snapshots: { chain: "from-settings" } });
		const { rpc } = await rpcSession(ws);

		assert.equal((await send(rpc, { type: "set_snapshots", chain: "rpc-chain" })).success, true);
		assert.equal((await send(rpc, { type: "set_snapshots", on: false })).success, true);
		let state = await snapshotsState(rpc);
		assert.deepStrictEqual([state.chain, state.chainSource], ["rpc-chain", "rpc"]);

		assert.equal((await send(rpc, { type: "set_snapshots", chain: null })).success, true);
		state = await snapshotsState(rpc);
		assert.deepStrictEqual([state.chain, state.chainSource], ["from-settings", "global"]);
	});

	test("a credential stays for the session until a command replaces it", async () => {
		const ws = newWorkspace("atomic-rpc-set-credential-");
		const { rpc } = await rpcSession(ws);
		const storage = "az://acct/container/prefix";
		assert.equal((await send(rpc, { type: "set_snapshots", on: false, storage })).success, true);

		const pushed = await send(rpc, {
			type: "set_snapshots",
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sig=SECRET", expiresAt: "2099-01-01T00:00:00Z" },
		});
		assert.equal(pushed.success, true, pushed.error);
		const named = { type: "azure-sas", expiresAt: "2099-01-01T00:00:00.000Z", source: "rpc" };
		assert.deepStrictEqual(pushed.data?.credential, named);

		assert.equal((await send(rpc, { type: "set_snapshots", chain: "later" })).success, true);
		assert.deepStrictEqual((await snapshotsState(rpc)).credential, named);
	});

	test("a credential Atomic can't use is refused as the RPC credential, with what's wrong", async () => {
		const ws = newWorkspace("atomic-rpc-set-bad-credential-");
		const { rpc } = await rpcSession(ws);
		assert.equal(
			(await send(rpc, { type: "set_snapshots", on: false, storage: "az://acct/container/prefix" })).success,
			true,
		);

		const refused = await send(rpc, {
			type: "set_snapshots",
			credential: { type: "azure-sas", sas: "sv=2025-01-05", expiresAt: "2099-01-01T00:00:00Z" },
		});
		assert.deepStrictEqual(
			[refused.success, refused.command, refused.errorCode, refused.errorDetails?.code],
			[false, "set_snapshots", "snapshot_error", "credentials-invalid"],
		);
		assert.match(refused.error ?? "", /^RPC snapshot credential \(azure-sas\) holds no usable SAS/u);
	});

	test("a credential that isn't an object is refused as such, even before any storage is set", async () => {
		const ws = newWorkspace("atomic-rpc-set-null-credential-");
		const { rpc } = await rpcSession(ws);

		const refused = await send(rpc, { type: "set_snapshots", credential: null });
		assert.deepStrictEqual(
			[refused.success, refused.command, refused.errorCode, refused.errorDetails?.code],
			[false, "set_snapshots", "snapshot_error", "credentials-invalid"],
		);
		assert.match(refused.error ?? "", /^RPC snapshot credential must be a JSON object/u);
	});

	test("snapshots on without storage are refused as set_snapshots' own error", async () => {
		const ws = newWorkspace("atomic-rpc-set-no-storage-");
		const { rpc } = await rpcSession(ws);

		const refused = await send(rpc, { type: "set_snapshots", on: true });
		assert.deepStrictEqual(
			[refused.success, refused.command, refused.errorCode, refused.errorDetails?.code],
			[false, "set_snapshots", "snapshot_error", "no-storage"],
		);
	});
});

describe("RPC set_snapshots with persist", () => {
	test("scope global writes storage alone to global settings", async () => {
		const ws = newWorkspace("atomic-rpc-persist-storage-");
		const { rpc } = await rpcSession(ws);

		const saved = await send(rpc, { type: "set_snapshots", storage: ws.storageUrl, persist: true, scope: "global" });
		assert.equal(saved.success, true, saved.error);
		assert.deepStrictEqual(globalSnapshotSettings(ws), { storage: ws.storageUrl });
	});

	test("persisting only a credential, with storage from the SDK, writes no settings", async () => {
		const ws = newWorkspace("atomic-rpc-persist-credential-sdk-");
		const { rpc } = await rpcSession(ws, { storage: "az://acct/container/prefix" });

		const saved = await send(rpc, {
			type: "set_snapshots",
			credential: { type: "azure-sas", sas: "sv=2025-01-05&sig=SECRET", expiresAt: "2099-01-01T00:00:00Z" },
			persist: true,
		});
		assert.equal(saved.success, true, saved.error);
		assert.equal(globalSnapshotSettings(ws), undefined);
	});

	test("a settings write that fails for a reason other than snapshots fails the command as it is", async () => {
		const ws = newWorkspace("atomic-rpc-persist-write-fails-");
		const settingsManager = SettingsManager.inMemory();
		settingsManager.setSnapshotStorageSettings = () => {
			throw new Error("settings.json is read-only");
		};
		const rpc = handlerFor(standInSession({ settingsManager }), ws);

		await assert.rejects(
			rpc({ id: "t", type: "set_snapshots", on: true, storage: ws.storageUrl, persist: true } as never),
			/settings\.json is read-only/u,
		);
	});
});

describe("RPC list_snapshots after a persisted set_snapshots", () => {
	test("still opens storage with the SDK's credential", async () => {
		const ws = newWorkspace("atomic-rpc-list-sdk-credential-");
		const openedWith: unknown[] = [];
		cleanups.push(
			registerSnapshotObjectStoreProvider("file", (parsed, options) => {
				openedWith.push(options.credential);
				return new LocalSnapshotObjectStore((parsed as { readonly rootDir: string }).rootDir, parsed.canonicalUrl);
			}),
		);
		const sdkCredential = { type: "azure-sas", sas: "sv=2025-01-05&sig=FROM_SDK" } as const;
		const { rpc } = await rpcSession(ws, { storage: ws.storageUrl, credential: sdkCredential });

		const persisted = await send(rpc, { type: "set_snapshots", chain: "c", persist: true });
		assert.equal(persisted.success, true, persisted.error);
		const listed = await send(rpc, { type: "list_snapshots" });
		assert.equal(listed.success, true, listed.error);
		assert.ok(openedWith.length > 0, "the listing opened storage");
		assert.deepStrictEqual(openedWith.at(-1), sdkCredential);
	});
});

describe("RPC save_snapshot hands the session's save what it was asked", () => {
	function savingSession(report: unknown) {
		sessionSaves.asked.length = 0;
		sessionSaves.report = report;
		return { session: standInSession(), asked: sessionSaves.asked };
	}

	test("the reason and both options reach the save", async () => {
		const ws = newWorkspace("atomic-rpc-save-options-");
		const { session, asked } = savingSession({ saved: false, reason: "snapshots-off" });
		const rpc = handlerFor(session, ws);

		await send(rpc, { type: "save_snapshot", reason: "release", stopBackgroundWork: true, newChain: true });
		// The session's own save, asked to name what an RPC client can send in its errors.
		assert.deepStrictEqual(asked, [{ reason: "release", stopBackgroundWork: true, newChain: true, surface: "rpc" }]);
	});

	test("nothing saved with nothing wrong is a success that says why", async () => {
		const ws = newWorkspace("atomic-rpc-save-nothing-");
		const report = { saved: false, reason: "snapshots-off" };
		const rpc = handlerFor(savingSession(report).session, ws);

		const result = await send(rpc, { type: "save_snapshot" });
		assert.deepStrictEqual([result.success, result.command, result.data], [true, "save_snapshot", report]);
	});

	test("a save that failed is save_snapshot's error, with the snapshot error's code", async () => {
		const ws = newWorkspace("atomic-rpc-save-failed-");
		const error = new SnapshotError({ code: "busy", message: "Another save of this worktree is running." });
		const rpc = handlerFor(savingSession({ saved: false, error }).session, ws);

		const result = await send(rpc, { type: "save_snapshot" });
		assert.deepStrictEqual(
			[result.success, result.command, result.error, result.errorCode, result.errorDetails?.code],
			[false, "save_snapshot", error.message, "snapshot_error", "busy"],
		);
	});
});

describe("RPC list_snapshots and rollback_snapshot without a chain anywhere", () => {
	test("a session with no SDK snapshot options gets an answer about its snapshots, not a crash", async () => {
		const ws = newWorkspace("atomic-rpc-list-no-sdk-");
		const rpc = handlerFor(standInSession({ sessionId: "stand-in" }), ws);

		const listed = await send(rpc, { type: "list_snapshots" });
		assert.deepStrictEqual(
			[listed.success, listed.command, listed.errorCode, listed.errorDetails?.code],
			[false, "list_snapshots", "snapshot_error", "no-storage"],
			JSON.stringify(listed),
		);
		const rolledBack = await send(rpc, { type: "rollback_snapshot", generation: 1 });
		assert.deepStrictEqual(
			[rolledBack.success, rolledBack.command, rolledBack.data?.status, rolledBack.data?.why],
			[true, "rollback_snapshot", "conversation-only", "snapshots-off"],
			JSON.stringify(rolledBack),
		);
	});

	test("a listing that works is list_snapshots' answer", async () => {
		const ws = newWorkspace("atomic-rpc-list-works-");
		const rpc = handlerFor(standInSession({ sessionId: "stand-in" }), ws);
		assert.equal((await send(rpc, { type: "set_snapshots", storage: ws.storageUrl })).success, true);

		const listed = await send(rpc, { type: "list_snapshots" });
		assert.deepStrictEqual(
			[listed.success, listed.command, listed.data],
			[true, "list_snapshots", { chain: "stand-in", generations: [] }],
		);
	});
});

function fileMountController(): SnapshotMountController {
	const mounted = new Set<string>();
	let clones = 0;
	return {
		async createImage({ imagePath, sizeBytes }) {
			const fd = openSync(imagePath, "w");
			try {
				writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
				writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
			} finally {
				closeSync(fd);
			}
		},
		async mount({ mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.add(mountPoint);
		},
		async unmount({ mountPoint }) {
			mounted.delete(mountPoint);
		},
		async checkpoint({ imagePath }) {
			clones += 1;
			const clonePath = `${imagePath}.checkpoint-${clones}`;
			copyFileSync(imagePath, clonePath);
			return { clonePath, handle: clonePath };
		},
		async release({ handle }) {
			rmSync(String(handle), { force: true });
		},
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

function writeBlock(path: string, offset: number, byte: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, byte), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

/** A snapshot worktree in `ws.cwd` on chain `c1`, and the SDK options that save it. */
async function snapshotWorktree(ws: Workspace) {
	const snapshots: SnapshotSdkOptions = {
		on: true,
		storage: ws.storageUrl,
		chain: "c1",
		baseCacheDir: join(ws.root, "bases"),
		imageDir: join(ws.root, "images"),
		imageSizeBytes: IMAGE_BYTES,
		mountController: fileMountController(),
	};
	const machine = { cwd: ws.cwd, agentDir: ws.agentDir, env: {}, snapshots };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, ...machine });
	const init = await initSnapshotWorktree({ ...machine, baseId: prepared.base.baseId, chain: "c1" });
	const save = async (byte: number) => {
		writeBlock(init.imagePath, 4096 * byte, byte);
		const saved = await saveSnapshot({ ...machine, chain: "c1" });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		return saved;
	};
	return { snapshots, save };
}

describe("RPC snapshot commands on a worktree with saved generations", () => {
	test("get_state names the worktree's last save, and nothing before the first one", async () => {
		const ws = newWorkspace("atomic-rpc-state-last-");
		const { snapshots, save } = await snapshotWorktree(ws);
		const { rpc } = await rpcSession(ws, snapshots);
		assert.equal(Object.hasOwn(await snapshotsState(rpc), "last"), false);

		const saved = await save(3);
		const last = (await snapshotsState(rpc)).last as { readonly savedAt: string };
		assert.ok(!Number.isNaN(Date.parse(last.savedAt)), JSON.stringify(last));
		assert.deepStrictEqual(last, {
			snapshotId: saved.snapshotId,
			savedAt: last.savedAt,
			generation: 1,
			baseId: saved.baseId,
			engine: saved.engine,
		});
	});

	test("rollback_snapshot and fork_snapshot answer as themselves, and a fork from a chain leaves the folder alone", async () => {
		const ws = newWorkspace("atomic-rpc-rollback-fork-");
		const { snapshots, save } = await snapshotWorktree(ws);
		await save(3);
		await save(5);
		const { rpc } = await rpcSession(ws, snapshots);

		const rolledBack = await send(rpc, { type: "rollback_snapshot", generation: 1 });
		assert.deepStrictEqual(
			[rolledBack.success, rolledBack.command, rolledBack.data?.status],
			[true, "rollback_snapshot", "restored"],
			JSON.stringify(rolledBack),
		);
		const before = await snapshotsState(rpc);

		const forked = await send(rpc, { type: "fork_snapshot", fromChain: "c1", chain: "c1-fork" });
		assert.deepStrictEqual(
			[forked.success, forked.command, forked.data?.chain, Object.hasOwn(forked.data ?? {}, "restored")],
			[true, "fork_snapshot", "c1-fork", false],
			JSON.stringify(forked),
		);
		assert.deepStrictEqual((await snapshotsState(rpc)).last, before.last);
	});
});
