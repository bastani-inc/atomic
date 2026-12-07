import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	type AgentSessionEvent,
	AuthStorage,
	createAgentSession,
	forkSnapshot,
	ModelRuntime,
	SettingsManager,
	type SnapshotSdkOptions,
	saveSnapshot,
	snapshotStatus,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { APP_NAME } from "../../packages/coding-agent/src/config.js";
import { chainHeadObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import {
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	readChainMarker,
	resolveWorktreeStateDir,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	type SnapshotMountController,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

// These tests don't mount anything: the mount check that `on` and `status --check` run reports ok.
vi.mock("../../packages/coding-agent/src/core/snapshots/mount-check.ts", () => ({
	checkSnapshotMounting: async ({ imageDir }: { readonly imageDir: string }) => ({
		ok: true,
		ms: 1,
		message: `Made, mounted and detached a test disk image in "${imageDir}".`,
	}),
}));

const IMAGE_BYTES = 16 * 1024 * 1024;

type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;

const tempDirs: string[] = [];
const fauxRegistrations: FauxProviderRegistration[] = [];
const openSessions: AgentSession[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (openSessions.length > 0) {
		await openSessions
			.pop()!
			.dispose()
			.catch(() => {});
	}
	while (cleanups.length > 0) await cleanups.pop()!();
	while (fauxRegistrations.length > 0) fauxRegistrations.pop()!.unregister();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** The settings file a 0.10.31 install leaves behind, with that release's snapshot block written out in full. */
const SETTINGS_0_10_31_WITH_SNAPSHOTS = {
	compaction: { enabled: true, reserveTokens: 16384 },
	sessionSummary: { enabled: true },
	retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
	snapshots: {
		enabled: true,
		includeUntracked: true,
		maxFileBytes: 5 * 1024 * 1024,
		maxSnapshotBytes: 50 * 1024 * 1024,
		fullEvery: 10,
		autoCollect: true,
		collectIntervalSeconds: 3600,
		graceSeconds: 3600,
		pool: { maxIdlePerRepository: 2 },
	},
	resume: { setupCommand: "npm ci" },
};

const REMOVED_0_10_31_KEYS = [
	"snapshots.fullEvery",
	"snapshots.autoCollect",
	"snapshots.collectIntervalSeconds",
	"snapshots.graceSeconds",
	"snapshots.pool",
	"snapshots.includeUntracked",
	"snapshots.maxFileBytes",
	"snapshots.maxSnapshotBytes",
	"resume.setupCommand",
];

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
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
	return { root, agentDir, cwd, storeDir, storageUrl: pathToFileURL(storeDir).toString() };
}

function globalLabel(ws: Workspace): string {
	return `global settings: ${join(ws.agentDir, "settings.json")}`;
}

/** Every folder or file a snapshot could leave behind in the agent directory, the worktree, or the store. */
function snapshotLeftovers(ws: Workspace): string[] {
	const found: string[] = [];
	for (const dir of [ws.agentDir, ws.cwd]) {
		for (const name of readdirSync(dir)) {
			if (name.startsWith("snapshot-") || name.startsWith(".atomic-save") || name.startsWith(".atomic-restore")) {
				found.push(join(dir, name));
			}
		}
	}
	if (existsSync(ws.storeDir)) found.push(ws.storeDir);
	return found;
}

async function cli(ws: Workspace, args: readonly string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const code = await runSnapshotsCommand(args, {
		cwd: options.cwd ?? ws.cwd,
		agentDir: ws.agentDir,
		env: options.env ?? {},
		stdout: (line) => out.push(line),
		stderr: (line) => err.push(line),
	});
	return { code, out, err };
}

type SnapshotEvent = Extract<AgentSessionEvent, { type: "snapshot_saved" | "snapshot_save_failed" }>;

async function openSession(ws: Workspace, snapshots?: SnapshotSdkOptions) {
	const faux = registerFauxProvider();
	fauxRegistrations.push(faux);
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const created = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(snapshots !== undefined ? { snapshots } : {}),
	});
	openSessions.push(created.session);
	const events: SnapshotEvent[] = [];
	created.session.subscribe((event) => {
		if (event.type === "snapshot_saved" || event.type === "snapshot_save_failed") events.push(event);
	});
	return { session: created.session, snapshotRestore: created.snapshotRestore, faux, events };
}

async function promptWithFileWrite(session: AgentSession, faux: FauxProviderRegistration, text: string): Promise<void> {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: text })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`wrote ${text}`),
	]);
	await session.prompt(text);
}

function pointerCount(session: AgentSession): number {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE).length;
}

function rpcHandlerFor(ws: Workspace, session: AgentSession) {
	return createRpcCommandHandler({
		runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
}

function inProcessMountController(options: { readonly checkpoint?: boolean } = {}): SnapshotMountController {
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
		...(options.checkpoint === false
			? {}
			: {
					async checkpoint({ imagePath }: { readonly imagePath: string }) {
						clones += 1;
						const clonePath = `${imagePath}.checkpoint-${clones}`;
						copyFileSync(imagePath, clonePath);
						return { clonePath, handle: clonePath };
					},
					async release({ handle }: { readonly handle: unknown }) {
						rmSync(String(handle), { force: true });
					},
				}),
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
		async imageDigest({ imagePath, mountPoint }) {
			return mounted.has(mountPoint)
				? undefined
				: createHash("sha256").update(readFileSync(imagePath)).digest("hex");
		},
	};
}

/** The folders a stand-in mount helper names images and slots in, inside the workspace's snapshot image folder. */
function helperFolders(ws: Workspace): {
	readonly images: string;
	readonly slots: string;
	readonly env: NodeJS.ProcessEnv;
} {
	const images = join(ws.root, "images", "helper");
	const slots = join(ws.root, "slots");
	mkdirSync(images, { recursive: true });
	return {
		images,
		slots,
		env: { ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: images, ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR: slots },
	};
}

/** `ws` with its worktree in the stand-in helper's slots folder, as a host keeps it. */
function inHelperSlot(ws: Workspace): Workspace {
	const cwd = join(helperFolders(ws).slots, "worktree.root");
	mkdirSync(cwd, { recursive: true });
	return { ...ws, cwd };
}

/** The settings that point at the stand-in helper and its folders, for SDK calls that use their own mount controller. */
function helperSettings(ws: Workspace, helper: string) {
	const folders = helperFolders(ws);
	return { mountHelper: helper, mountHelperImageDir: folders.images, mountHelperSlotDir: folders.slots };
}

/** A stand-in mount helper whose images and slots are `helperFolders(ws)`, with its socket in `socketDir`. */
async function startMountHelper(ws: Workspace, socketDir = ws.root): Promise<string> {
	const folders = helperFolders(ws);
	const helper = await startStandInMountHelper({
		root: socketDir,
		images: folders.images,
		slots: folders.slots,
		onCleanup: (cleanup) => cleanups.push(async () => await cleanup()),
	});
	return helper.path;
}

function writeImageBlock(imagePath: string, offset: number, fillByte: number): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fillByte), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

/** The code and wording of the refusal for the old switch name `enabled` in SDK or RPC input. */
const OLD_SWITCH_CODE = "invalid-setting";
const OLD_SWITCH_HINT = /option `enabled` is named `on`/;

interface SwitchReport {
	readonly on?: boolean;
	readonly active?: boolean;
	readonly source?: string;
	readonly configError?: { readonly code: string; readonly message: string } | null;
	readonly removedSettings?: readonly { readonly key: string; readonly message: string }[];
}

function statusJson(result: { out: string[] }): SwitchReport & Record<string, unknown> {
	return JSON.parse(result.out.join("\n")) as SwitchReport & Record<string, unknown>;
}

async function rpcState(ws: Workspace, session: AgentSession): Promise<SwitchReport | undefined> {
	const state = await rpcHandlerFor(ws, session)({ id: "s", type: "get_state" });
	assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
	return state.data.snapshots as SwitchReport | undefined;
}

describe("snapshots stay off after an upgrade and on fresh installs", () => {
	test("a fresh install reports snapshots neither on nor active on every surface", async () => {
		const ws = newWorkspace("atomic-r1-fresh-");

		const sdk = (await snapshotStatus({ cwd: ws.cwd, agentDir: ws.agentDir, env: {} })) as SwitchReport;
		assert.equal(sdk.on, false);
		assert.equal(sdk.active, false);
		assert.equal(sdk.source, "default");
		assert.equal(sdk.configError, undefined);

		const status = await cli(ws, ["status", "--json"]);
		assert.equal(status.code, 0);
		assert.equal(statusJson(status).on, false);
		assert.equal(statusJson(status).active, false);
		assert.equal("enabled" in statusJson(status), false);

		const { session } = await openSession(ws);
		const fromSession = (await session.snapshots.status()) as SwitchReport;
		assert.equal(fromSession.on, false);
		assert.equal(fromSession.active, false);

		const state = await rpcState(ws, session);
		assert.equal(state?.on, false);
		assert.equal(state?.active, false);
	});

	test("a 0.10.31 settings file that never mentioned snapshots leaves them off", async () => {
		const ws = newWorkspace("atomic-r1-upgrade-silent-");
		const { snapshots: _snapshots, ...rest } = SETTINGS_0_10_31_WITH_SNAPSHOTS;
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify(rest));

		const status = await cli(ws, ["status", "--json"]);
		assert.equal(status.code, 0);
		const payload = statusJson(status);
		assert.equal(payload.on, false);
		assert.equal(payload.active, false);
		assert.equal(payload.source, "default");
		assert.equal(payload.configError ?? null, null);
	});

	test("a 0.10.31 snapshots.enabled left in settings is ignored and listed, even after storage is set", async () => {
		const ws = newWorkspace("atomic-r1-upgrade-enabled-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify(SETTINGS_0_10_31_WITH_SNAPSHOTS));

		const asJson = await cli(ws, ["status", "--json"]);
		assert.equal(asJson.code, 0, asJson.err.join("\n"));
		const payload = statusJson(asJson);
		assert.equal(payload.on, false);
		assert.equal(payload.active, false);
		assert.equal(payload.source, "default");
		assert.equal(payload.configError ?? null, null);
		assert.deepEqual(
			new Set((payload.removedSettings ?? []).map((removed) => removed.key)),
			new Set(["snapshots.enabled", ...REMOVED_0_10_31_KEYS]),
		);

		const text = await cli(ws, ["status"]);
		assert.equal(text.code, 0, text.err.join("\n"));
		assert.equal(text.out[0], "Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off");

		const stored = await cli(ws, ["storage", ws.storageUrl]);
		assert.equal(stored.code, 0, stored.err.join("\n"));
		const afterStorage = statusJson(await cli(ws, ["status", "--json"]));
		assert.equal(afterStorage.on, false);
		assert.equal(afterStorage.active, false);
		assert.deepEqual(
			snapshotLeftovers(ws).filter((path) => path !== ws.storeDir),
			[],
		);

		const turnedOn = await cli(ws, ["on"]);
		assert.equal(turnedOn.code, 0, turnedOn.err.join("\n"));
		const written = JSON.parse(readFileSync(join(ws.agentDir, "settings.json"), "utf8")) as {
			snapshots: Record<string, unknown>;
		};
		assert.equal(written.snapshots.on, true);
		assert.equal("enabled" in written.snapshots, false);
		const afterOn = statusJson(await cli(ws, ["status", "--json"]));
		assert.equal(afterOn.on, true);
		assert.equal(afterOn.active, true);
		assert.equal(afterOn.source, "global");
	});

	test("a session opened on a 0.10.31 settings file takes no snapshot, writes nothing, and carries on", async () => {
		const ws = newWorkspace("atomic-r2-upgrade-session-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify(SETTINGS_0_10_31_WITH_SNAPSHOTS));
		const { session, faux, events, snapshotRestore } = await openSession(ws);

		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "snapshots-off");

		await promptWithFileWrite(session, faux, "first");
		await promptWithFileWrite(session, faux, "second");

		assert.deepEqual(events, []);
		assert.equal(pointerCount(session), 0);
		assert.deepEqual(snapshotLeftovers(ws), []);
		assert.equal(faux.getPendingResponseCount(), 0);
		const status = (await session.snapshots.status()) as SwitchReport;
		assert.equal(status.on, false);
		assert.equal(status.active, false);
	});
});

describe("snapshots turned on without usable storage save nothing", () => {
	for (const [surface, setup] of [
		["SDK option", () => ({ sdk: { on: true } as unknown as SnapshotSdkOptions })],
		["environment variable", () => ({ env: { ATOMIC_SNAPSHOTS: "1" } })],
		[
			"settings file",
			(ws: Workspace) => {
				writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { on: true } }));
				return {};
			},
		],
	] as const) {
		test(`turned on through the ${surface}: no data anywhere, one notice when the session opens, and the session carries on`, async () => {
			const ws = newWorkspace("atomic-r2-explicit-");
			const configured = (setup as (ws: Workspace) => { sdk?: SnapshotSdkOptions; env?: Record<string, string> })(
				ws,
			);
			const restoreEnv: (() => void)[] = [];
			for (const [name, value] of Object.entries(configured.env ?? {})) {
				const previous = process.env[name];
				process.env[name] = value;
				restoreEnv.push(() => {
					if (previous === undefined) delete process.env[name];
					else process.env[name] = previous;
				});
			}
			try {
				const { session, faux, events, snapshotRestore } = await openSession(ws, configured.sdk);
				assert.equal(snapshotRestore?.status, "conversation-only");
				if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "no-storage");

				await promptWithFileWrite(session, faux, "first");
				await promptWithFileWrite(session, faux, "second");

				assert.deepEqual(events, []);
				assert.equal(pointerCount(session), 0);
				assert.deepEqual(snapshotLeftovers(ws), []);
				const status = (await session.snapshots.status()) as SwitchReport;
				assert.equal(status.on, true);
				assert.equal(status.active, false);
				assert.equal(status.configError?.code, "no-storage");
			} finally {
				for (const restore of restoreEnv) restore();
			}
		});
	}

	test("snapshots.on without storage is on but not active, and status says so plainly with exit 0", async () => {
		const ws = newWorkspace("atomic-r2-on-no-storage-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { on: true } }));

		const asJson = await cli(ws, ["status", "--json"]);
		assert.equal(asJson.code, 0, asJson.err.join("\n"));
		const payload = statusJson(asJson);
		assert.equal(payload.on, true);
		assert.equal(payload.active, false);
		assert.equal(payload.source, "global");
		assert.equal(payload.configError?.code, "no-storage");

		const text = await cli(ws, ["status"]);
		assert.equal(text.code, 0);
		assert.equal(
			text.out[0],
			`Requested: on (${globalLabel(ws)}) · Storage: not configured · Snapshots: off, nothing is being saved`,
		);
		assert.ok(!text.out.some((line) => line.startsWith("Snapshots: on")), text.out.join("\n"));
		const notices = [...text.out, ...text.err].filter((line) => line.includes("(no-storage)"));
		assert.equal(notices.length, 1, [...text.out, ...text.err].join("\n"));
		assert.equal((await cli(ws, ["status", "--check"])).code, 1);
		assert.deepEqual(snapshotLeftovers(ws), []);
	});

	test("an unusable storage URL is on but not active, and status names the problem with exit 0", async () => {
		const ws = newWorkspace("atomic-r2-bad-url-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: "postgres://db.example/snapshots" } }),
		);
		const asJson = await cli(ws, ["status", "--json"]);
		assert.equal(asJson.code, 0);
		const payload = statusJson(asJson);
		assert.equal(payload.on, true);
		assert.equal(payload.active, false);
		assert.equal(payload.configError?.code, "bad-storage-url");

		const text = await cli(ws, ["status"]);
		assert.equal(text.code, 0);
		assert.equal(
			text.out[0],
			`Requested: on (${globalLabel(ws)}) · Storage: invalid (bad-storage-url) · Snapshots: off, nothing is being saved`,
		);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"set_snapshots checks the storage it turns on and reports a refusal in check, leaving the state get_state reports",
		async () => {
			const ws = newWorkspace("atomic-r2-rpc-check-");
			const { session } = await openSession(ws, { on: false } as unknown as SnapshotSdkOptions);
			const handler = rpcHandlerFor(ws, session);

			const usable = await handler({ id: "a", type: "set_snapshots", on: true, storage: ws.storageUrl } as never);
			assert.ok(usable?.success && usable.command === "set_snapshots", JSON.stringify(usable));
			const ok = usable.data as SwitchReport & { check?: { ok: boolean; code?: string } };
			assert.equal(ok.active, true);
			assert.equal(ok.check?.ok, true, JSON.stringify(ok.check));

			const readOnly = join(ws.root, "read-only");
			mkdirSync(readOnly);
			chmodSync(readOnly, 0o555);
			try {
				const refused = await handler({
					id: "b",
					type: "set_snapshots",
					storage: pathToFileURL(join(readOnly, "snapshots")).href,
				} as never);
				assert.ok(refused?.success && refused.command === "set_snapshots", JSON.stringify(refused));
				const { check, ...data } = refused.data as SwitchReport & {
					check?: { ok: boolean; code?: string; message: string };
				};
				assert.equal(check?.ok, false);
				assert.equal(check?.code, "access-denied");
				assert.match(check?.message ?? "", /permission denied|Permission denied|can't write/u);
				assert.equal(data.on, true);
				assert.equal(data.active, true);
				assert.equal(data.configError, undefined);
				const state = await handler({ id: "s", type: "get_state" } as never);
				assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
				assert.deepEqual(state.data.snapshots, data, "get_state reports the same state");
			} finally {
				chmodSync(readOnly, 0o755);
			}
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"get_state.snapshots.lastCheck keeps the last refused check until a save succeeds, without changing active",
		async () => {
			const ws = newWorkspace("atomic-r2-rpc-last-check-");
			const snapshots = {
				on: true,
				storage: ws.storageUrl,
				imageDir: join(ws.root, "images"),
				baseCacheDir: join(ws.root, "bases"),
				imageSizeBytes: IMAGE_BYTES,
				mountController: inProcessMountController(),
			} as unknown as SnapshotSdkOptions;
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots,
				agentDir: ws.agentDir,
				env: {},
			});
			const init = await initSnapshotWorktree({
				cwd: ws.cwd,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir: ws.agentDir,
				env: {},
			});
			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);
			const snapshotsState = async () => {
				const state = await handler({ id: "s", type: "get_state" } as never);
				assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
				return state.data.snapshots as SwitchReport & {
					lastCheck?: { ok: boolean; code?: string; message: string; at: string };
				};
			};
			assert.equal((await snapshotsState()).lastCheck, undefined);

			chmodSync(ws.storeDir, 0o555);
			try {
				const refused = await handler({ id: "a", type: "set_snapshots", on: true } as never);
				assert.ok(refused?.success, JSON.stringify(refused));
				const afterRefusal = await snapshotsState();
				assert.equal(afterRefusal.active, true);
				assert.equal(afterRefusal.lastCheck?.ok, false);
				assert.equal(afterRefusal.lastCheck?.code, "access-denied");
				assert.ok(!Number.isNaN(Date.parse(afterRefusal.lastCheck?.at ?? "")), afterRefusal.lastCheck?.at);
			} finally {
				chmodSync(ws.storeDir, 0o755);
			}

			writeImageBlock(init.imagePath, 4096 * 2, 0x42);
			const saved = await handler({ id: "b", type: "save_snapshot" } as never);
			assert.ok(saved?.success, JSON.stringify(saved));
			const afterSave = await snapshotsState();
			assert.equal(afterSave.active, true);
			assert.equal(afterSave.lastCheck?.ok, true);
			assert.equal(afterSave.lastCheck?.code, undefined);
			assert.match(afterSave.lastCheck?.message ?? "", /^Saved generation 1 on chain /u);
		},
	);

	test("RPC save_snapshot after its chain's head is gone names what an RPC client sends, and that starts another chain", async () => {
		const ws = newWorkspace("atomic-r2-rpc-head-gone-");
		const snapshots = {
			on: true,
			storage: ws.storageUrl,
			imageDir: join(ws.root, "images"),
			baseCacheDir: join(ws.root, "bases"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: inProcessMountController(),
		} as unknown as SnapshotSdkOptions;
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const init = await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const { session } = await openSession(ws, snapshots);
		const handler = rpcHandlerFor(ws, session);
		writeImageBlock(init.imagePath, 4096 * 2, 0x42);
		const first = await handler({ id: "a", type: "save_snapshot" } as never);
		assert.ok(first?.success && first.command === "save_snapshot", JSON.stringify(first));
		const chain = (first.data as { chain: string }).chain;
		rmSync(join(ws.storeDir, ...chainHeadObjectKey(chain).split("/")));

		writeImageBlock(init.imagePath, 4096 * 3, 0x43);
		const refused = await handler({ id: "b", type: "save_snapshot" } as never);
		assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
		assert.ok(
			refused.error.endsWith("start a new chain: send set_snapshots with a new `chain`, then save_snapshot again."),
			refused.error,
		);

		const renamed = await handler({ id: "c", type: "set_snapshots", chain: "fresh-chain" } as never);
		assert.ok(renamed?.success, JSON.stringify(renamed));
		const retried = await handler({ id: "d", type: "save_snapshot" } as never);
		assert.ok(retried?.success && retried.command === "save_snapshot", JSON.stringify(retried));
		assert.deepEqual(
			[(retried.data as { chain: string }).chain, (retried.data as { generation: number }).generation],
			["fresh-chain", 1],
		);
	});

	test("RPC get_state reports on and active separately, and set_snapshots on uses storage the host already gave the session", async () => {
		const ws = newWorkspace("atomic-r2-rpc-");
		const { session } = await openSession(ws, { on: false, storage: ws.storageUrl } as unknown as SnapshotSdkOptions);
		const turnedOn = await rpcHandlerFor(ws, session)({ id: "on", type: "set_snapshots", on: true } as never);
		assert.ok(turnedOn?.success && turnedOn.command === "set_snapshots", JSON.stringify(turnedOn));
		const data = turnedOn.data as SwitchReport;
		assert.equal(data.on, true);
		assert.equal(data.active, true);

		const missing = newWorkspace("atomic-r2-rpc-missing-");
		const bare = await openSession(missing, { on: true } as unknown as SnapshotSdkOptions);
		const state = await rpcState(missing, bare.session);
		assert.equal(state?.on, true);
		assert.equal(state?.active, false);
		assert.equal(state?.configError?.code, "no-storage");
	});

	test("a turn-end save that keeps failing for the same reason is reported once", async () => {
		const ws = newWorkspace("atomic-r2-once-per-code-");
		const snapshots = {
			on: true,
			storage: ws.storageUrl,
			imageDir: join(ws.root, "images"),
			baseCacheDir: join(ws.root, "bases"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: inProcessMountController(),
		} as unknown as SnapshotSdkOptions;
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		// Every save of this worktree now fails the same way: its base is gone from storage.
		rmSync(join(ws.storeDir, "bases", `${prepared.base.baseId}.json`));
		const { session, faux, events } = await openSession(ws, snapshots);

		await promptWithFileWrite(session, faux, "first");
		await promptWithFileWrite(session, faux, "second");
		await promptWithFileWrite(session, faux, "third");

		assert.equal(events.length, 1, JSON.stringify(events.map((event) => event.type)));
		assert.ok(events[0]!.type === "snapshot_save_failed");
		assert.equal(events[0].report.saved, false);
		assert.ok(!events[0].report.saved && events[0].report.error.code === "base-unavailable");
		assert.equal(faux.getPendingResponseCount(), 0);
	});

	test("turn ends in a folder that isn't a snapshot worktree add nothing to the open notice", async () => {
		const ws = newWorkspace("atomic-r2-plain-folder-");
		const { session, faux, events } = await openSession(ws, {
			on: true,
			storage: ws.storageUrl,
			imageDir: join(ws.root, "images"),
			baseCacheDir: join(ws.root, "bases"),
			mountController: inProcessMountController(),
		} as unknown as SnapshotSdkOptions);

		await promptWithFileWrite(session, faux, "first");
		await promptWithFileWrite(session, faux, "second");

		assert.deepEqual(events, []);
		assert.equal(faux.getPendingResponseCount(), 0);
	});
});

describe("a settings.json snapshots value that isn't an object", () => {
	/** The refusal for `"snapshots": <value>` in `file`, of JSON type `type`, fixed with `command`. */
	function notAnObject(file: string, type: string, command = "atomic snapshots on --storage <url>"): string {
		return `"snapshots" in ${file} must be an object, not ${type} (invalid-setting). Set it to an object such as "snapshots": { "on": true, "storage": "file:///path/to/snapshots" }, or run \`${command}\`, which writes one. To leave snapshots unset, remove the key or set it to null.`;
	}

	test("null counts as unset: snapshots stay off with no error, and a session opens without them", async () => {
		const ws = newWorkspace("atomic-snapshots-null-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: null, defaultProjectTrust: "always" }),
		);
		mkdirSync(join(ws.cwd, ".atomic"), { recursive: true });
		writeFileSync(join(ws.cwd, ".atomic", "settings.json"), JSON.stringify({ snapshots: null }));

		const asJson = await cli(ws, ["status", "--json"]);
		assert.equal(asJson.code, 0, asJson.err.join("\n"));
		const payload = statusJson(asJson);
		assert.equal(payload.on, false);
		assert.equal(payload.active, false);
		assert.equal(payload.source, "default");
		assert.equal(payload.configError, null);

		const text = await cli(ws, ["status"]);
		assert.equal(text.code, 0);
		assert.deepEqual(text.err, []);
		assert.deepEqual(text.out.slice(0, 2), ["Snapshots: off (default)", "Snapshot storage: not configured"]);
		assert.ok(text.out[2]!.startsWith("Image format: "), text.out.join("\n"));

		const settings = SettingsManager.create(ws.cwd, ws.agentDir);
		const config = settings.getSnapshotStorageConfig({ env: {}, cwd: ws.cwd, agentDir: ws.agentDir });
		assert.deepEqual([config.on, config.active, config.onSource], [false, false, "default"]);

		const { snapshotRestore } = await openSession(ws);
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "snapshots-off");
	});

	test("true, a string, a number or a list is refused, naming the file and its type: status exits 0, --check exits 1", async () => {
		for (const [value, type] of [
			[true, "boolean"],
			["on", "string"],
			[5, "number"],
			[[], "array"],
		] as const) {
			const ws = newWorkspace("atomic-snapshots-not-object-");
			const file = join(ws.agentDir, "settings.json");
			writeFileSync(file, JSON.stringify({ snapshots: value }));
			const refusal = notAnObject(file, type);

			const asJson = await cli(ws, ["status", "--json"]);
			assert.equal(asJson.code, 0, type);
			const payload = statusJson(asJson);
			assert.equal(payload.on, false, type);
			assert.equal(payload.active, false, type);
			assert.deepEqual(payload.configError, { code: "invalid-setting", message: refusal }, type);

			const text = await cli(ws, ["status"]);
			assert.equal(text.code, 0, type);
			assert.deepEqual(text.err, [], type);
			assert.equal(text.out[0], "Snapshots: off (default)", type);
			assert.equal(text.out.filter((line) => line === refusal).length, 1, text.out.join("\n"));

			assert.equal((await cli(ws, ["status", "--check"])).code, 1, type);

			const settings = SettingsManager.create(ws.cwd, ws.agentDir);
			assert.throws(
				() => settings.getSnapshotStorageConfig({ env: {}, cwd: ws.cwd, agentDir: ws.agentDir }),
				(error: unknown) =>
					error instanceof Error &&
					error.name === "SnapshotConfigError" &&
					(error as Error & { code?: string }).code === "invalid-setting" &&
					error.message === refusal,
				type,
			);
		}
	});

	test("in a trusted project's settings it is refused naming that file and the project command", async () => {
		const ws = newWorkspace("atomic-snapshots-not-object-project-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
		const file = join(ws.cwd, ".atomic", "settings.json");
		mkdirSync(join(ws.cwd, ".atomic"), { recursive: true });
		writeFileSync(file, JSON.stringify({ snapshots: true }));

		const payload = statusJson(await cli(ws, ["status", "--json"]));
		assert.deepEqual(payload.configError, {
			code: "invalid-setting",
			message: notAnObject(file, "boolean", "atomic snapshots on --project --storage <url>"),
		});
	});

	test("a session opened on it says why snapshots are off, saves nothing and carries on", async () => {
		const ws = newWorkspace("atomic-snapshots-not-object-session-");
		const file = join(ws.agentDir, "settings.json");
		writeFileSync(file, JSON.stringify({ snapshots: true }));
		const refusal = notAnObject(file, "boolean");

		const { session, faux, events, snapshotRestore } = await openSession(ws);
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") {
			assert.equal(snapshotRestore.why, "error");
			assert.equal(snapshotRestore.error?.code, "invalid-setting");
			assert.equal(snapshotRestore.message, refusal);
		}
		await promptWithFileWrite(session, faux, "first");
		assert.deepEqual(events, []);
		assert.equal(pointerCount(session), 0);
		assert.equal(faux.getPendingResponseCount(), 0);
		const status = (await session.snapshots.status()) as SwitchReport;
		assert.equal(status.on, false);
		assert.equal(status.active, false);
		assert.deepEqual(status.configError, { code: "invalid-setting", message: refusal });
		assert.deepEqual(snapshotLeftovers(ws), []);
	});

	test("atomic snapshots on, off and storage replace it with a valid block", async () => {
		for (const value of ["on", true, ["on"]]) {
			const ws = newWorkspace("atomic-snapshots-not-object-fix-");
			const file = join(ws.agentDir, "settings.json");
			writeFileSync(file, JSON.stringify({ snapshots: value }));
			const turnedOn = await cli(ws, ["on", "--storage", ws.storageUrl]);
			assert.equal(turnedOn.code, 0, turnedOn.err.join("\n"));
			assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).snapshots, { on: true, storage: ws.storageUrl });
			const payload = statusJson(await cli(ws, ["status", "--json"]));
			assert.deepEqual([payload.on, payload.active, payload.configError], [true, true, null]);

			writeFileSync(file, JSON.stringify({ snapshots: value }));
			assert.equal((await cli(ws, ["off"])).code, 0);
			assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).snapshots, { on: false });

			writeFileSync(file, JSON.stringify({ snapshots: value }));
			assert.equal((await cli(ws, ["storage", ws.storageUrl])).code, 0);
			assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).snapshots, { storage: ws.storageUrl });
		}
	});
});

describe("the old switch name enabled is refused in SDK and RPC input", () => {
	test("SDK snapshots.enabled is refused with a typed error that says to use on: the session opens without snapshots and nothing is saved", async () => {
		const ws = newWorkspace("atomic-old-switch-sdk-");
		const old = { enabled: true, storage: ws.storageUrl } as SnapshotSdkOptions;

		const status = (await snapshotStatus({
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			env: {},
			snapshots: old,
		})) as SwitchReport;
		assert.equal(status.on, false);
		assert.equal(status.active, false);
		assert.equal(status.configError?.code, OLD_SWITCH_CODE);
		assert.match(status.configError?.message ?? "", OLD_SWITCH_HINT);

		const { session, faux, events, snapshotRestore } = await openSession(ws, old);
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") {
			assert.equal(snapshotRestore.error?.code, OLD_SWITCH_CODE);
			assert.match(snapshotRestore.message, OLD_SWITCH_HINT);
		}
		await promptWithFileWrite(session, faux, "first");
		assert.deepEqual(events, []);
		assert.equal(pointerCount(session), 0);
		assert.equal(faux.getPendingResponseCount(), 0);
		const fromSession = (await session.snapshots.status()) as SwitchReport;
		assert.equal(fromSession.on, false);
		assert.equal(fromSession.active, false);
		assert.equal(fromSession.configError?.code, OLD_SWITCH_CODE);

		const manual = await session.snapshots.save();
		assert.equal(manual.saved, false);
		if (!manual.saved) {
			assert.equal(manual.error.code, OLD_SWITCH_CODE);
			assert.match(manual.error.message, OLD_SWITCH_HINT);
		}
		const direct = await saveSnapshot({ cwd: ws.cwd, agentDir: ws.agentDir, env: {}, snapshots: old });
		assert.equal(direct.saved, false);
		if (!direct.saved) assert.equal(direct.error.code, OLD_SWITCH_CODE);
		assert.deepEqual(snapshotLeftovers(ws), []);
	});

	test("RPC set_snapshots with enabled is refused with a typed error that says to use on, and changes nothing", async () => {
		const ws = newWorkspace("atomic-old-switch-rpc-");
		const { session } = await openSession(ws);
		const handler = rpcHandlerFor(ws, session);

		const refused = await handler({
			id: "old",
			type: "set_snapshots",
			enabled: true,
			storage: ws.storageUrl,
		} as never);
		assert.ok(refused && !refused.success, JSON.stringify(refused));
		assert.equal(refused.errorCode, "snapshot_error");
		if (refused.errorCode === "snapshot_error") assert.equal(refused.errorDetails.code, OLD_SWITCH_CODE);
		assert.match(refused.error, OLD_SWITCH_HINT);

		const persisted = await handler({
			id: "old-persist",
			type: "set_snapshots",
			enabled: true,
			persist: true,
		} as never);
		assert.ok(persisted && !persisted.success, JSON.stringify(persisted));
		assert.equal(existsSync(join(ws.agentDir, "settings.json")), false);

		const state = await rpcState(ws, session);
		assert.equal(state?.on, false);
		assert.equal(state?.active, false);
	});
});

describe("atomic snapshots command line rough edges", () => {
	test("a flag that is missing its value is a usage error with exit 2, not a crash", async () => {
		const ws = newWorkspace("atomic-cli-missing-value-");
		for (const args of [
			["status", "--storage"],
			["save", "--chain"],
			["restore", "--chain", "--json"],
			["cleanup", "--grace"],
			["on", "--storage"],
		]) {
			const result = await cli(ws, args);
			assert.equal(result.code, 2, args.join(" "));
			if (args.at(-1) === "--json") {
				assert.equal(result.err.length, 0, args.join(" "));
				const error = JSON.parse(result.out.join("\n")).error as { code: string; message: string };
				assert.equal(error.code, "usage");
				assert.ok(error.message.startsWith("--chain requires a value."), error.message);
				continue;
			}
			assert.equal(result.err.length, 1, args.join(" "));
			assert.ok(result.err[0]!.includes(args.at(-1)!), result.err[0]);
		}
	});

	test("init, base create and the host base commands print their usage for --help", async () => {
		const ws = newWorkspace("atomic-cli-help-gaps-");
		for (const args of [
			["init", "--help"],
			["base", "create", "--help"],
			["host", "ensure", "--help"],
			["host", "seed", "-h"],
		]) {
			const result = await cli(ws, args);
			assert.equal(result.code, 0, `${args.join(" ")}: ${result.err.join("\n")}`);
			assert.deepEqual(result.err, [], args.join(" "));
			assert.ok(result.out.join("\n").includes(`${APP_NAME} snapshots`), args.join(" "));
		}
	});

	test("preparing a base twice from the same image returns the same base", async () => {
		const ws = newWorkspace("atomic-cli-base-twice-");
		const source = join(ws.root, "source.img");
		const fd = openSync(source, "w");
		writeSync(fd, Buffer.alloc(4096, 0x5a), 0, 4096, 0);
		writeSync(fd, Buffer.from("TAIL"), 0, 4, IMAGE_BYTES - 4);
		closeSync(fd);
		const env = { ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: join(ws.root, "bases") };

		const first = await cli(ws, ["base", "create", "--json", "--source-image", source, "--storage", ws.storageUrl], {
			env,
		});
		assert.equal(first.code, 0, first.out.join("\n"));
		const again = await cli(ws, ["base", "create", "--json", "--source-image", source, "--storage", ws.storageUrl], {
			env,
		});
		assert.equal(again.code, 0, again.out.join("\n"));
		const seeded = await cli(ws, ["host", "seed", source, "--json", "--storage", ws.storageUrl], { env });
		assert.equal(seeded.code, 0, seeded.out.join("\n"));
		const ids = [first, again, seeded].map(
			(result) => (JSON.parse(result.out.join("\n")) as { base: { baseId: string } }).base.baseId,
		);
		assert.equal(new Set(ids).size, 1, ids.join(","));
	});

	test("restore --force replaces a worktree image with unsaved edits, as the refusal message advises", async () => {
		const ws = inHelperSlot(newWorkspace("atomic-cli-restore-force-"));
		const helper = await startMountHelper(ws);
		const folders = helperFolders(ws);
		const imageDir = join(ws.root, "images");
		const baseCacheDir = join(ws.root, "bases");
		const env = {
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: helper,
			...folders.env,
		};
		const snapshots = {
			on: true,
			storage: ws.storageUrl,
			imageDir,
			baseCacheDir,
			imageSizeBytes: IMAGE_BYTES,
			mountController: inProcessMountController(),
			...helperSettings(ws, helper),
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const a = await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			chain: "c1",
			imagePath: join(folders.images, "worktree.img"),
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		writeImageBlock(a.imagePath, 4096 * 2, 0x11);
		assert.equal((await cli(ws, ["save"], { env })).code, 0);

		const cwdB = join(folders.slots, "wt-b.root");
		const restored = await cli(ws, ["restore", "--json", "--chain", "c1"], { cwd: cwdB, env });
		assert.equal(restored.code, 0, restored.out.join("\n"));
		writeImageBlock((JSON.parse(restored.out.join("\n")) as { imagePath: string }).imagePath, 4096 * 5, 0x55);

		writeImageBlock(a.imagePath, 4096 * 3, 0x22);
		assert.equal((await cli(ws, ["save"], { env })).code, 0);

		const refused = await cli(ws, ["restore", "--chain", "c1"], { cwd: cwdB, env });
		assert.equal(refused.code, 1);
		assert.match(refused.err.join("\n"), /`atomic snapshots restore --chain c1 --force`/);
		assert.doesNotMatch(refused.err.join("\n"), /force: true/);

		const forced = await cli(ws, ["restore", "--chain", "c1", "--force"], { cwd: cwdB, env });
		assert.equal(forced.code, 0, forced.err.join("\n"));
		assert.match(forced.out[0]!, /^Restored \S+ \(chain c1, generation 2, base \S+\) in /);
	});
});

describe("opening and restoring when the storage or the local image says no", () => {
	test("restore that cannot reach its storage exits 1 and names the credential file it tried", async () => {
		const ws = newWorkspace("atomic-restore-credentials-");
		const missing = join(ws.root, "missing-credential.json");
		const env = { ATOMIC_SNAPSHOTS: "1" };
		for (const flag of ["--credential-file"]) {
			const text = await cli(
				ws,
				["restore", "--chain", "c1", "--storage", "az://acct/container/prefix", flag, missing],
				{ env },
			);
			assert.equal(text.code, 1, flag);
			assert.deepEqual(text.out, []);
			assert.ok(
				text.err.join("\n").includes(`Host snapshot credential file "${missing}" does not exist`),
				text.err.join("\n"),
			);
		}
		const asJson = await cli(
			ws,
			[
				"restore",
				"--json",
				"--chain",
				"c1",
				"--storage",
				"az://acct/container/prefix",
				"--credential-file",
				missing,
			],
			{ env },
		);
		assert.equal(asJson.code, 1);
		assert.match(asJson.out.join("\n"), /credentials-missing/);
	});

	test("a session opened on a worktree image with unsaved edits keeps the local files and still opens", async () => {
		const ws = inHelperSlot(newWorkspace("atomic-open-kept-"));
		const imageDir = join(ws.root, "images");
		const baseCacheDir = join(ws.root, "bases");
		const snapshots = {
			on: true,
			storage: ws.storageUrl,
			imageDir,
			baseCacheDir,
			imageSizeBytes: IMAGE_BYTES,
			mountController: inProcessMountController(),
			// The worktree is the one the helper whose socket is in ws.root keeps in its slot.
			...helperSettings(ws, join(ws.root, "helper.sock")),
		};
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const folders = helperFolders(ws);
		const a = await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			chain: "c1",
			imagePath: join(folders.images, "worktree.img"),
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		writeImageBlock(a.imagePath, 4096 * 2, 0x11);
		const other = join(folders.slots, "other.root");
		const envFor = async (dir: string) => ({
			ATOMIC_SNAPSHOTS: "1",
			ATOMIC_SNAPSHOTS_STORAGE: ws.storageUrl,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: imageDir,
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: baseCacheDir,
			ATOMIC_SNAPSHOTS_MOUNT_HELPER: await startMountHelper(ws, dir),
			...folders.env,
		});
		const helperDirB = join(ws.root, "helper-b");
		mkdirSync(helperDirB, { recursive: true });
		const envA = await envFor(ws.root);
		const envB = await envFor(helperDirB);
		const saved = await cli(ws, ["save"], { env: envA });
		assert.equal(saved.code, 0, saved.err.join("\n"));

		const restoredElsewhere = await cli(ws, ["restore", "--json", "--chain", "c1"], { cwd: other, env: envB });
		assert.equal(restoredElsewhere.code, 0, restoredElsewhere.out.join("\n"));
		writeImageBlock(a.imagePath, 4096 * 3, 0x22);
		const otherImage = (JSON.parse(restoredElsewhere.out.join("\n")) as { imagePath: string }).imagePath;
		writeImageBlock(otherImage, 4096 * 4, 0x33);
		const advanced = await cli(ws, ["save"], { cwd: other, env: envB });
		assert.equal(advanced.code, 0, advanced.err.join("\n"));

		const { snapshotRestore } = await openSession(ws, { ...snapshots, chain: "c1" });
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "kept");
	});
});

/**
 * A worktree on chain `chain-of-the-worktree` with generations 1 and 2 saved in `ws`'s storage, set up with the
 * in-process mount controller in `ws`'s image folder.
 */
async function worktreeWithTwoGenerations(ws: Workspace) {
	const snapshots = {
		on: true,
		storage: ws.storageUrl,
		imageDir: join(ws.root, "images"),
		baseCacheDir: join(ws.root, "bases"),
		imageSizeBytes: IMAGE_BYTES,
		mountController: inProcessMountController(),
	} as unknown as SnapshotSdkOptions;
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	const init = await initSnapshotWorktree({
		cwd: ws.cwd,
		baseId: prepared.base.baseId,
		chain: "chain-of-the-worktree",
		snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	for (const fill of [0x41, 0x42]) {
		writeImageBlock(init.imagePath, 4096 * 2, fill);
		const saved = await saveSnapshot({ cwd: ws.cwd, snapshots, agentDir: ws.agentDir, env: {} });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
	}
	return { snapshots, prepared };
}

describe("RPC snapshot commands in a snapshot worktree", () => {
	test.skipIf(process.platform === "win32")(
		"get_state, list_snapshots and rollback_snapshot without a chain use the worktree's chain, not the session ID",
		async () => {
			const ws = newWorkspace("atomic-rpc-worktree-chain-");
			const snapshots = {
				on: true,
				storage: ws.storageUrl,
				imageDir: join(ws.root, "images"),
				baseCacheDir: join(ws.root, "bases"),
				imageSizeBytes: IMAGE_BYTES,
				mountController: inProcessMountController({ checkpoint: false }),
			} as unknown as SnapshotSdkOptions;
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots,
				agentDir: ws.agentDir,
				env: {},
			});
			const init = await initSnapshotWorktree({
				cwd: ws.cwd,
				baseId: prepared.base.baseId,
				chain: "chain-of-the-worktree",
				snapshots,
				agentDir: ws.agentDir,
				env: {},
			});
			for (const fill of [0x41, 0x42]) {
				writeImageBlock(init.imagePath, 4096 * 2, fill);
				writeFileSync(join(ws.cwd, `edit-${fill}.txt`), `${fill}\n`);
				const saved = await saveSnapshot({ cwd: ws.cwd, snapshots, agentDir: ws.agentDir, env: {} });
				assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
			}
			const { session } = await openSession(ws, snapshots);
			assert.notEqual(session.sessionId, "chain-of-the-worktree");
			const handler = rpcHandlerFor(ws, session);

			const state = await handler({ id: "s", type: "get_state" } as never);
			assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
			assert.equal((state.data.snapshots as { chain?: string }).chain, "chain-of-the-worktree");

			const listed = await handler({ id: "l", type: "list_snapshots" } as never);
			assert.ok(listed?.success && listed.command === "list_snapshots", JSON.stringify(listed));
			const list = listed.data as { chain: string; generations: readonly { generation: number }[] };
			assert.equal(list.chain, "chain-of-the-worktree");
			assert.deepEqual(
				list.generations.map((generation) => generation.generation),
				[1, 2],
			);

			// The host has released the worktree, as on sleep. Atomic keeps no record of the files of a worktree a host's
			// controller mounted, so a rollback into it while it is mounted would refuse without force; a release save
			// detaches it and records its detached content digest.
			const released = await handler({ id: "rel", type: "save_snapshot", reason: "release" } as never);
			assert.ok(released?.success, JSON.stringify(released));
			for (const name of readdirSync(ws.cwd)) rmSync(join(ws.cwd, name), { recursive: true, force: true });
			const rolledBack = await handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never);
			assert.ok(rolledBack?.success && rolledBack.command === "rollback_snapshot", JSON.stringify(rolledBack));
			const report = rolledBack.data as { status: string; chain?: string };
			assert.equal(report.status, "restored");
			assert.equal(report.chain, "chain-of-the-worktree");
		},
	);
	/**
	 * A worktree a host's controller mounted, on chain-of-the-worktree with two generations, whose record keeps no
	 * listing of its files, as when Atomic couldn't read them: Atomic can't tell its unsaved changes from none.
	 */
	async function hostMountedWorktreeWithoutListing(
		prefix: string,
		controller: SnapshotMountController,
		settings: { readonly keepGenerations?: number } = {},
	) {
		const ws = newWorkspace(prefix);
		const snapshots = {
			on: true,
			storage: ws.storageUrl,
			imageDir: join(ws.root, "images"),
			baseCacheDir: join(ws.root, "bases"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: controller,
			...settings,
		} as unknown as SnapshotSdkOptions;
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const init = await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			chain: "chain-of-the-worktree",
			snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		for (const fill of [0x41, 0x42]) {
			writeImageBlock(init.imagePath, 4096 * 2, fill);
			const saved = await saveSnapshot({ cwd: ws.cwd, snapshots, agentDir: ws.agentDir, env: {} });
			assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		}
		const { session } = await openSession(ws, snapshots);
		const { stateDir } = await resolveWorktreeStateDir(join(ws.root, "images"), ws.cwd);
		const marker = await readChainMarker(stateDir);
		assert.ok(marker !== undefined);
		const { worktreeListingDigest: _listing, ...withoutListing } = marker;
		await writeChainMarker(stateDir, withoutListing);
		return { ws, snapshots, handler: rpcHandlerFor(ws, session) };
	}

	test.skipIf(process.platform === "win32")(
		"an RPC rollback into a worktree its host keeps mounted says to release it with save_snapshot first, and then works",
		async () => {
			const { handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-mounted-",
				inProcessMountController({ checkpoint: false }),
			);

			const refused = await handler({ id: "r1", type: "rollback_snapshot", generation: 1 } as never);
			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(
				refused.error.includes(
					'send `save_snapshot` with `"reason": "release"`, which saves any changes and detaches it, then send `rollback_snapshot` again.',
				),
				refused.error,
			);
			assert.ok(!refused.error.includes("force"), refused.error);

			// The steps the refusal gives.
			const released = await handler({ id: "s", type: "save_snapshot", reason: "release" } as never);
			assert.ok(released?.success, JSON.stringify(released));
			const rolledBack = await handler({ id: "r2", type: "rollback_snapshot", generation: 1 } as never);
			assert.ok(rolledBack?.success && rolledBack.command === "rollback_snapshot", JSON.stringify(rolledBack));
			assert.equal((rolledBack.data as { status: string }).status, "restored");
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback whose target a release would let keepGenerations drop says to raise the cap first",
		async () => {
			// Two generations kept: a release that saves changes adds a third, and generation 1 goes.
			const { handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-kept-",
				inProcessMountController(),
				{ keepGenerations: 2 },
			);

			const refused = await handler({ id: "r1", type: "rollback_snapshot", generation: 1 } as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(
				refused.error.includes(
					"with `snapshots.keepGenerations` at 2 that drops generation 1: raise `snapshots.keepGenerations` to at least 3, then send `save_snapshot`",
				),
				refused.error,
			);
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback of the worktree's chain while the session saves to another gives the forced CLI rollback, not a release",
		async () => {
			const { handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-session-chain-",
				inProcessMountController(),
			);
			// The session now saves to another chain, so a release wouldn't save the one the rollback names.
			const moved = await handler({ id: "c", type: "set_snapshots", chain: "elsewhere" } as never);
			assert.ok(moved?.success, JSON.stringify(moved));

			const refused = await handler({
				id: "r1",
				type: "rollback_snapshot",
				chain: "chain-of-the-worktree",
				generation: 1,
			} as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(!refused.error.includes("release"), refused.error);
			assert.ok(refused.error.includes("--chain chain-of-the-worktree --storage "), refused.error);
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback in a worktree whose last save another save has since passed gives the forced CLI rollback, not a release",
		async () => {
			// The worktree's record names an older generation, or another snapshot of the head's generation, than the chain's
			// head: a save from here would refuse.
			for (const behind of [{ generation: 1 }, { snapshotId: "snap-another-save" }]) {
				const { ws, handler } = await hostMountedWorktreeWithoutListing(
					"atomic-rpc-rollback-host-behind-",
					inProcessMountController(),
				);
				const { stateDir } = await resolveWorktreeStateDir(join(ws.root, "images"), ws.cwd);
				const marker = await readChainMarker(stateDir);
				assert.ok(marker !== undefined && marker.generation === 2, JSON.stringify(marker));
				await writeChainMarker(stateDir, { ...marker, ...behind });

				const refused = await handler({ id: "r1", type: "rollback_snapshot", generation: 1 } as never);

				assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
				assert.ok(!refused.error.includes("release"), JSON.stringify({ behind, error: refused.error }));
				assert.ok(refused.error.includes('send `fork_snapshot` with `"newChain": true` first'), refused.error);
			}
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback while the session uses other storage than the worktree was saved to says to point the session back before forking",
		async () => {
			const { ws, handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-other-storage-",
				inProcessMountController(),
			);
			// A copy of the store elsewhere, which the session now uses: the worktree's record still names the first.
			const otherStore = join(ws.root, "other-store");
			cpSync(ws.storeDir, otherStore, { recursive: true });
			const moved = await handler({
				id: "s",
				type: "set_snapshots",
				storage: pathToFileURL(otherStore).toString(),
			} as never);
			assert.ok(moved?.success, JSON.stringify(moved));

			const refused = await handler({
				id: "r1",
				type: "rollback_snapshot",
				chain: "chain-of-the-worktree",
				generation: 1,
			} as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(!refused.error.includes("release"), refused.error);
			assert.ok(
				refused.error.includes(
					`To keep any changes, first send \`set_snapshots\` with \`"storage": ${JSON.stringify(ws.storageUrl)}\` and, if it needs one, its \`credential\` (a base kept in other storage is set with \`snapshots.baseStorage\` in the environment, the settings or the SDK), then send \`fork_snapshot\` with \`"newChain": true\`, which saves them on a new chain there, and check that it saved;`,
				),
				refused.error,
			);

			// The steps the refusal gives keep the changes.
			const back = await handler({ id: "b", type: "set_snapshots", storage: ws.storageUrl } as never);
			assert.ok(back?.success, JSON.stringify(back));
			const forked = await handler({ id: "f", type: "fork_snapshot", newChain: true } as never);
			assert.ok(forked?.success, JSON.stringify(forked));
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback into a worktree whose host's controller can't say what it has mounted gives the forced CLI rollback, not a release",
		async () => {
			const { isMounted: _isMounted, ...cannotSay } = inProcessMountController();
			const { ws, handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-unknown-",
				cannotSay,
			);

			const refused = await handler({ id: "r1", type: "rollback_snapshot", generation: 1 } as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(!refused.error.includes("release"), refused.error);
			// A shell sees neither the session's chain nor its storage: the command names both.
			assert.ok(
				refused.error.includes(
					'To keep any changes, send `fork_snapshot` with `"newChain": true` first, which saves them on a new chain; to discard them and restore generation 1 of chain "chain-of-the-worktree", run `atomic snapshots rollback --snapshot snap-',
				),
				refused.error,
			);
			assert.ok(refused.error.includes(` --worktree ${ws.cwd} --force\` from a shell.`), refused.error);
			// The command names generation 1's own snapshot, so a shell whose settings choose another chain or storage refuses.
			const listed = await handler({ id: "l", type: "list_snapshots" } as never);
			assert.ok(listed?.success && listed.command === "list_snapshots", JSON.stringify(listed));
			const first = (
				listed.data as { generations: readonly { generation: number; snapshotId: string }[] }
			).generations.find((entry) => entry.generation === 1);
			assert.ok(first !== undefined);
			assert.ok(
				refused.error.includes(`--snapshot ${first.snapshotId} --chain chain-of-the-worktree --storage `),
				refused.error,
			);
		},
	);
	test.skipIf(process.platform === "win32")(
		"an RPC rollback of another chain into a worktree its host keeps mounted gives that chain's forced CLI rollback, not a release",
		async () => {
			const { ws, snapshots, handler } = await hostMountedWorktreeWithoutListing(
				"atomic-rpc-rollback-host-other-chain-",
				inProcessMountController(),
			);
			// Another chain in the same storage, which a release of this worktree would never save to.
			await forkSnapshot({
				fromChain: "chain-of-the-worktree",
				generation: 1,
				chain: "other",
				snapshots,
				agentDir: ws.agentDir,
				env: {},
			});

			const refused = await handler({ id: "r1", type: "rollback_snapshot", chain: "other", generation: 1 } as never);

			assert.ok(refused !== undefined && !refused.success, JSON.stringify(refused));
			assert.ok(!refused.error.includes("release"), refused.error);
			assert.ok(refused.error.includes("--chain other --storage "), refused.error);
		},
	);
	test.skipIf(process.platform === "win32")(
		"under a settings-source filter, list_snapshots and rollback_snapshot take the chain from the layers it keeps, as get_state does",
		async () => {
			const ws = newWorkspace("atomic-rpc-filtered-chain-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const { session } = await openSession(ws, { ...snapshots, chain: "chain-from-sdk" } as SnapshotSdkOptions);
			const handler = rpcHandlerFor(ws, session);
			const named = await handler({ id: "n", type: "set_snapshots", chain: "chain-from-rpc" } as never);
			assert.ok(named?.success, JSON.stringify(named));
			// Storage and the image folder come from the environment, which both filters keep.
			vi.stubEnv("ATOMIC_SNAPSHOTS", "1");
			vi.stubEnv("ATOMIC_SNAPSHOTS_STORAGE", ws.storageUrl);
			vi.stubEnv("ATOMIC_SNAPSHOTS_IMAGE_DIR", join(ws.root, "images"));
			vi.stubEnv("ATOMIC_SNAPSHOTS_BASE_CACHE_DIR", join(ws.root, "bases"));
			cleanups.push(async () => {
				vi.unstubAllEnvs();
			});

			for (const [sources, chain] of [
				["env,rpc", "chain-from-rpc"],
				["env,sdk", "chain-from-sdk"],
			] as const) {
				vi.stubEnv("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES", sources);
				const state = await handler({ id: "s", type: "get_state" } as never);
				assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
				assert.equal((state.data.snapshots as { chain?: string }).chain, chain, sources);

				const listed = await handler({ id: "l", type: "list_snapshots" } as never);
				assert.ok(listed?.success && listed.command === "list_snapshots", JSON.stringify(listed));
				assert.equal((listed.data as { chain: string }).chain, chain, sources);

				const rolledBack = await handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never);
				assert.ok(rolledBack !== undefined && !rolledBack.success, JSON.stringify(rolledBack));
				assert.match(rolledBack.error, new RegExp(`Generation 1 does not exist on chain "${chain}"`, "u"), sources);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"after the storage changes, commands without a chain don't act on the worktree's chain name in the new storage",
		async () => {
			const ws = newWorkspace("atomic-rpc-other-storage-");
			const { snapshots, prepared } = await worktreeWithTwoGenerations(ws);
			// Another storage holds a chain of the same name, with one generation, saved from another folder.
			const other = newWorkspace("atomic-rpc-other-storage-b-");
			const otherSnapshots = { ...snapshots, storage: other.storageUrl } as SnapshotSdkOptions;
			const otherPrepared = await prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			assert.equal(otherPrepared.base.baseId, prepared.base.baseId);
			const otherInit = await initSnapshotWorktree({
				cwd: other.cwd,
				baseId: otherPrepared.base.baseId,
				chain: "chain-of-the-worktree",
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			writeImageBlock(otherInit.imagePath, 4096 * 3, 0x77);
			const otherSaved = await saveSnapshot({
				cwd: other.cwd,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			assert.ok(otherSaved.saved, otherSaved.saved ? "" : otherSaved.error.message);

			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);
			const before = await handler({ id: "b", type: "get_state" } as never);
			assert.ok(before?.success && before.command === "get_state", JSON.stringify(before));
			assert.equal((before.data.snapshots as { last?: { generation: number } }).last?.generation, 2);
			const moved = await handler({ id: "m", type: "set_snapshots", storage: other.storageUrl } as never);
			assert.ok(moved?.success, JSON.stringify(moved));

			const state = await handler({ id: "s", type: "get_state" } as never);
			assert.ok(state?.success && state.command === "get_state", JSON.stringify(state));
			const reported = state.data.snapshots as { chain?: string; last?: unknown };
			assert.equal(reported.chain, session.sessionId);
			assert.equal(reported.last, undefined, "the last save went to the other storage");
			const listed = await handler({ id: "l", type: "list_snapshots" } as never);
			assert.ok(listed?.success && listed.command === "list_snapshots", JSON.stringify(listed));
			assert.equal((listed.data as { chain: string }).chain, session.sessionId);
			const rolledBack = await handler({ id: "r", type: "rollback_snapshot", generation: 1 } as never);
			assert.ok(rolledBack !== undefined && !rolledBack.success, JSON.stringify(rolledBack));
			assert.match(rolledBack.error, new RegExp(`does not exist on chain "${session.sessionId}"`, "u"));

			// The other storage's chain of that name is as it was: one generation, the head untouched.
			const theirs = await handler({ id: "t", type: "list_snapshots", chain: "chain-of-the-worktree" } as never);
			assert.ok(theirs?.success && theirs.command === "list_snapshots", JSON.stringify(theirs));
			const theirList = theirs.data as {
				head?: { generation: number };
				generations: readonly { generation: number }[];
			};
			assert.deepEqual(
				theirList.generations.map((generation) => generation.generation),
				[1],
			);
			assert.equal(theirList.head?.generation, 1);
		},
	);

	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain or newChain forks a generation of the worktree's chain",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-default-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);

			const forked = await handler({ id: "f", type: "fork_snapshot", generation: 1, chain: "chain-copy" } as never);

			assert.ok(forked?.success && forked.command === "fork_snapshot", JSON.stringify(forked));
			const report = forked.data as {
				chain: string;
				generation: number;
				forkedFrom: { chain: string; generation: number };
			};
			assert.equal(report.chain, "chain-copy");
			assert.deepEqual(report.forkedFrom, { ...report.forkedFrom, chain: "chain-of-the-worktree", generation: 1 });
		},
	);
	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain reads the session's chain and its storage from the session folder's settings, wherever the process runs",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-bound-");
			writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const theirs = await listSnapshots({
				chain: "chain-of-the-worktree",
				snapshots: { storage: ws.storageUrl },
				agentDir: ws.agentDir,
				env: {},
			});
			const generationOne = theirs.generations.find((generation) => generation.generation === 1)?.snapshotId;
			assert.ok(generationOne, JSON.stringify(theirs));
			// Another storage holds a chain of the same name, and the process runs in a project that points there.
			const other = newWorkspace("atomic-rpc-fork-bound-b-");
			const otherSnapshots = { ...snapshots, storage: other.storageUrl } as SnapshotSdkOptions;
			const otherPrepared = await prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			const otherInit = await initSnapshotWorktree({
				cwd: other.cwd,
				baseId: otherPrepared.base.baseId,
				chain: "chain-of-the-worktree",
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			writeImageBlock(otherInit.imagePath, 4096 * 3, 0x77);
			const otherSaved = await saveSnapshot({
				cwd: other.cwd,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			assert.ok(otherSaved.saved, otherSaved.saved ? "" : otherSaved.error.message);
			const elsewhere = join(other.root, "elsewhere");
			mkdirSync(join(elsewhere, ".atomic"), { recursive: true });
			writeFileSync(
				join(elsewhere, ".atomic", "settings.json"),
				JSON.stringify({ snapshots: { on: true, storage: other.storageUrl } }),
			);
			// The session's own storage comes from its folder's project settings, not from the SDK options.
			mkdirSync(join(ws.cwd, ".atomic"), { recursive: true });
			writeFileSync(
				join(ws.cwd, ".atomic", "settings.json"),
				JSON.stringify({ snapshots: { on: true, storage: ws.storageUrl } }),
			);
			const { storage: _storage, ...withoutStorage } = snapshots as SnapshotSdkOptions & { storage?: string };
			const { session } = await openSession(ws, withoutStorage as SnapshotSdkOptions);
			const handler = rpcHandlerFor(ws, session);

			const processCwd = vi.spyOn(process, "cwd").mockReturnValue(elsewhere);
			let forked: Awaited<ReturnType<typeof handler>>;
			try {
				forked = await handler({ id: "f", type: "fork_snapshot", generation: 1, chain: "chain-copy" } as never);
			} finally {
				processCwd.mockRestore();
			}

			assert.ok(forked?.success && forked.command === "fork_snapshot", JSON.stringify(forked));
			const report = forked.data as { forkedFrom: { chain: string; generation: number; snapshotId: string } };
			assert.deepEqual(report.forkedFrom, {
				chain: "chain-of-the-worktree",
				generation: 1,
				snapshotId: generationOne,
			});
			const copies = await listSnapshots({
				chain: "chain-copy",
				snapshots: { storage: ws.storageUrl },
				agentDir: ws.agentDir,
				env: {},
			});
			assert.deepEqual(
				copies.generations.map((generation) => generation.generation),
				[1],
			);
		},
	);
	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain reads its chain, its source and its target from one reading of the settings",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-one-reading-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const ours = await listSnapshots({
				chain: "chain-of-the-worktree",
				snapshots: { storage: ws.storageUrl },
				agentDir: ws.agentDir,
				env: {},
			});
			assert.equal(ours.generations.length, 2);
			// Another storage holds a chain of the same name.
			const other = newWorkspace("atomic-rpc-fork-one-reading-b-");
			const otherSnapshots = { ...snapshots, storage: other.storageUrl } as SnapshotSdkOptions;
			const otherPrepared = await prepareSnapshotBase({
				imageSizeBytes: IMAGE_BYTES,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			const otherInit = await initSnapshotWorktree({
				cwd: other.cwd,
				baseId: otherPrepared.base.baseId,
				chain: "chain-of-the-worktree",
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			writeImageBlock(otherInit.imagePath, 4096 * 3, 0x77);
			const otherSaved = await saveSnapshot({
				cwd: other.cwd,
				snapshots: otherSnapshots,
				agentDir: other.agentDir,
				env: {},
			});
			assert.ok(otherSaved.saved, otherSaved.saved ? "" : otherSaved.error.message);

			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);
			// The session's storage setting is the other storage on the fork's one reading of it, which reads it twice
			// (whether it is set, then its value), and the worktree's own storage on every read after it, also in the same
			// turn. Only the other storage counts, where the worktree's chain name is someone else's chain.
			const live = (session as unknown as { _snapshotsOptions: Record<string, unknown> })._snapshotsOptions;
			let reads = 0;
			Object.defineProperty(live, "storage", {
				configurable: true,
				enumerable: true,
				get() {
					reads += 1;
					return reads <= 2 ? other.storageUrl : ws.storageUrl;
				},
			});

			const forked = await handler({ id: "f", type: "fork_snapshot", generation: 1, chain: "chain-copy" } as never);

			assert.ok(forked !== undefined && !forked.success, JSON.stringify(forked));
			assert.match(forked.error, new RegExp(`does not exist on chain "${session.sessionId}"`, "u"));
			const theirs = await listSnapshots({
				chain: "chain-of-the-worktree",
				snapshots: { storage: other.storageUrl },
				agentDir: other.agentDir,
				env: {},
			});
			assert.deepEqual(
				theirs.generations.map((generation) => generation.generation),
				[1],
			);
			const copies = await listSnapshots({
				chain: "chain-copy",
				snapshots: { storage: other.storageUrl },
				agentDir: other.agentDir,
				env: {},
			});
			assert.deepEqual(copies.generations, []);
		},
	);

	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain takes the target chain it names through the same settings-source filter as any fork",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-filtered-target-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);
			// Storage and the image folder come from the environment, which the filter keeps.
			vi.stubEnv("ATOMIC_SNAPSHOTS", "1");
			vi.stubEnv("ATOMIC_SNAPSHOTS_STORAGE", ws.storageUrl);
			vi.stubEnv("ATOMIC_SNAPSHOTS_IMAGE_DIR", join(ws.root, "images"));
			vi.stubEnv("ATOMIC_SNAPSHOTS_BASE_CACHE_DIR", join(ws.root, "bases"));
			cleanups.push(async () => {
				vi.unstubAllEnvs();
			});

			// The RPC layer is kept: the chain the command names is the target.
			vi.stubEnv("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES", "env,rpc");
			const kept = await handler({ id: "k", type: "fork_snapshot", generation: 1, chain: "chain-copy" } as never);
			assert.ok(kept?.success && kept.command === "fork_snapshot", JSON.stringify(kept));
			assert.equal((kept.data as { chain: string }).chain, "chain-copy");

			// The RPC layer is left out: the command's chain goes with it, as for a fork that names its source, and the
			// fork gets a new chain.
			vi.stubEnv("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES", "env,sdk");
			for (const command of [
				{ type: "fork_snapshot", generation: 1, chain: "chain-dropped" },
				{ type: "fork_snapshot", fromChain: "chain-of-the-worktree", generation: 1, chain: "chain-dropped" },
			]) {
				const dropped = await handler({ id: "d", ...command } as never);
				assert.ok(dropped?.success && dropped.command === "fork_snapshot", JSON.stringify(dropped));
				const report = dropped.data as { chain: string; forkedFrom: { chain: string } };
				assert.match(report.chain, /^chain-[0-9a-f]+$/u, JSON.stringify(command));
				assert.equal(report.forkedFrom.chain, "chain-of-the-worktree");
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain never forks the session's configured chain onto itself",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-configured-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const { session } = await openSession(ws, {
				...snapshots,
				chain: "chain-of-the-worktree",
			} as SnapshotSdkOptions);
			const handler = rpcHandlerFor(ws, session);

			const forked = await handler({ id: "f", type: "fork_snapshot", generation: 1 } as never);

			assert.ok(forked?.success && forked.command === "fork_snapshot", JSON.stringify(forked));
			const report = forked.data as { chain: string; forkedFrom: { chain: string; generation: number } };
			assert.match(report.chain, /^chain-[0-9a-f]+$/u);
			assert.notEqual(report.chain, "chain-of-the-worktree");
			assert.deepEqual(
				{ chain: report.forkedFrom.chain, generation: report.forkedFrom.generation },
				{ chain: "chain-of-the-worktree", generation: 1 },
			);
		},
	);
	test.skipIf(process.platform === "win32")(
		"fork_snapshot without fromChain drops a target chain whose layer the filter drops, even when another layer names the same chain",
		async () => {
			const ws = newWorkspace("atomic-rpc-fork-dropped-layer-");
			const { snapshots } = await worktreeWithTwoGenerations(ws);
			const { session } = await openSession(ws, snapshots);
			const handler = rpcHandlerFor(ws, session);
			// The environment names the worktree's chain, and the filter keeps the environment but not RPC.
			vi.stubEnv("ATOMIC_SNAPSHOTS", "1");
			vi.stubEnv("ATOMIC_SNAPSHOTS_STORAGE", ws.storageUrl);
			vi.stubEnv("ATOMIC_SNAPSHOTS_IMAGE_DIR", join(ws.root, "images"));
			vi.stubEnv("ATOMIC_SNAPSHOTS_BASE_CACHE_DIR", join(ws.root, "bases"));
			vi.stubEnv("ATOMIC_SNAPSHOTS_CHAIN", "chain-of-the-worktree");
			vi.stubEnv("ATOMIC_SNAPSHOTS_SETTINGS_SOURCES", "env,sdk");
			cleanups.push(async () => {
				vi.unstubAllEnvs();
			});

			const forked = await handler({
				id: "f",
				type: "fork_snapshot",
				generation: 1,
				chain: "chain-of-the-worktree",
			} as never);

			assert.ok(forked?.success && forked.command === "fork_snapshot", JSON.stringify(forked));
			const report = forked.data as { chain: string; forkedFrom: { chain: string } };
			assert.match(report.chain, /^chain-[0-9a-f]+$/u);
			assert.notEqual(report.chain, "chain-of-the-worktree");
			assert.equal(report.forkedFrom.chain, "chain-of-the-worktree");
		},
	);
});
