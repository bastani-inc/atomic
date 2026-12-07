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
	initSnapshotWorktree,
	ModelRuntime,
	prepareSnapshotBase,
	SessionManager,
	type SnapshotMountController,
	type SnapshotSaveReport,
	type SnapshotSdkOptions,
	snapshotStatus,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { SettingsSchema } from "../../packages/coding-agent/src/core/settings-schema.js";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";
import { getOwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { moduleDir, readJson, sleep } from "../helpers/runtime.js";

const IMAGE_BYTES = 16 * 1024 * 1024;

type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;

const SHELL_TOOL = process.platform === "win32" ? "powershell" : "bash";
const LONG_SLEEP = process.platform === "win32" ? "Start-Sleep -Seconds 120" : "sleep 120";
const SETTLE_WAIT_MS = 10_000;

const tempDirs: string[] = [];
const fauxRegistrations: FauxProviderRegistration[] = [];
const openSessions: AgentSession[] = [];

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

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

/** Mounts are plain directories and checkpoints are file copies, so no privileges are needed. */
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

function writeImageBlock(imagePath: string, offset: number, fillByte: number): void {
	const fd = openSync(imagePath, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fillByte), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storeDir: string;
	readonly storageUrl: string;
	readonly snapshots: SnapshotSdkOptions;
}

function newWorkspace(prefix: string): Workspace {
	const root = makeTempDir(prefix);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const storeDir = join(root, "store");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	mkdirSync(storeDir, { recursive: true });
	const storageUrl = pathToFileURL(storeDir).toString();
	return {
		root,
		agentDir,
		cwd,
		storeDir,
		storageUrl,
		snapshots: {
			on: true,
			storage: storageUrl,
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: fileMountController(),
		},
	};
}

/** Prepares a base and initializes `cwd` as a snapshot worktree, returning the base and its image path. */
async function initWorktree(ws: Workspace): Promise<{
	readonly chain: string;
	readonly baseId: string;
	readonly baseRawSha256: string;
	readonly imagePath: string;
}> {
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	const init = await initSnapshotWorktree({
		cwd: ws.cwd,
		baseId: prepared.base.baseId,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	writeImageBlock(init.imagePath, 4096 * 3, 0x42);
	return {
		chain: init.chain,
		baseId: prepared.base.baseId,
		baseRawSha256: prepared.base.rawSha256,
		imagePath: init.imagePath,
	};
}

type SnapshotEvent = Extract<AgentSessionEvent, { type: "snapshot_saved" | "snapshot_save_failed" }>;

async function openSession(
	ws: Workspace,
	options: {
		readonly snapshots?: SnapshotSdkOptions;
		readonly sessionManager?: SessionManager;
		readonly shell?: boolean;
	} = {},
) {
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
		...(options.shell === true ? { tools: [SHELL_TOOL] } : { noTools: "all" as const }),
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
		...(options.sessionManager !== undefined ? { sessionManager: options.sessionManager } : {}),
	});
	openSessions.push(created.session);
	const events: SnapshotEvent[] = [];
	created.session.subscribe((event) => {
		if (event.type === "snapshot_saved" || event.type === "snapshot_save_failed") events.push(event);
	});
	return { session: created.session, snapshotRestore: created.snapshotRestore, faux, events };
}

/** One prompt whose first turn asks for a file write, which is what makes a turn end eligible for a snapshot. */
async function promptWithFileWrite(session: AgentSession, faux: FauxProviderRegistration, text: string): Promise<void> {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("write", { path: "notes.txt", content: text })], { stopReason: "toolUse" }),
		fauxAssistantMessage(`wrote ${text}`),
	]);
	await session.prompt(text);
}

type OwnerTaskStore = NonNullable<ReturnType<typeof getOwnerTaskStore>>;

async function startBackgroundShell(
	session: AgentSession,
	faux: FauxProviderRegistration,
): Promise<{ readonly taskId: string; readonly store: OwnerTaskStore }> {
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall(SHELL_TOOL, { command: LONG_SLEEP, wait: { kind: "background" } })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("started"),
	]);
	await session.prompt("start a long build in the background");
	const store = getOwnerTaskStore(session);
	assert.ok(store, "the session owns background tasks");
	// The store takes in task events in batches; read it as of now.
	store.drain();
	const running = store.ownerBackgroundTasks.filter(
		(task) => task.kind === "command" && task.execution.kind === "running",
	);
	assert.equal(running.length, 1, JSON.stringify(running.map((task) => task.execution)));
	return { taskId: running[0]!.ref.taskId, store };
}

function shellState(store: OwnerTaskStore, taskId: string): { kind: string; cause?: string } {
	const execution = store.ownerBackgroundTasks.find((task) => task.ref.taskId === taskId)?.execution as
		| { kind: string; result?: { cause?: string } }
		| undefined;
	return {
		kind: execution?.kind ?? "missing",
		...(execution?.result?.cause ? { cause: execution.result.cause } : {}),
	};
}

/** Why a background shell ended, once it has. */
async function settledCause(store: OwnerTaskStore, taskId: string): Promise<string | undefined> {
	const deadline = Date.now() + SETTLE_WAIT_MS;
	while (Date.now() < deadline) {
		const state = shellState(store, taskId);
		if (state.kind === "settled") return state.cause;
		await sleep(50);
	}
	return undefined;
}

function lastAssistantText(session: AgentSession): string | undefined {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") return undefined;
	return last.content
		.filter((block) => block.type === "text")
		.map((block) => (block as { text: string }).text)
		.join("");
}

function pointerEntries(session: AgentSession): unknown[] {
	return session.sessionManager
		.getEntries()
		.filter((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE)
		.map((entry) => (entry as { data?: unknown }).data);
}

function storeHead(
	ws: Workspace,
	chain: string,
): { generation: number; snapshotId: string; manifestSha256: string } | undefined {
	const path = join(ws.storeDir, "heads", `${chain}.json`);
	if (!existsSync(path)) return undefined;
	return JSON.parse(readFileSync(path, "utf8")) as { generation: number; snapshotId: string; manifestSha256: string };
}

function snapshotFoldersUnder(dir: string): string[] {
	return readdirSync(dir).filter((name) => name.startsWith("snapshot-") || name.startsWith(".atomic-save"));
}

describe("session snapshots at turn end, on save and on close", () => {
	test("a file-writing turn records nothing when snapshots are left at their default", async () => {
		const ws = newWorkspace("atomic-session-default-off-");
		const { session, faux, events, snapshotRestore } = await openSession(ws);

		await promptWithFileWrite(session, faux, "first");

		assert.equal(lastAssistantText(session), "wrote first");
		assert.equal(faux.getPendingResponseCount(), 0);
		assert.deepEqual(events, []);
		assert.deepEqual(pointerEntries(session), []);
		assert.deepEqual(snapshotFoldersUnder(ws.agentDir), []);
		assert.deepEqual(snapshotFoldersUnder(ws.cwd), []);
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "snapshots-off");
		const status = await session.snapshots.status();
		assert.equal(status.on, false);
		assert.equal(status.active, false);
		assert.equal(status.source, "default");
	});

	test("a manual save while snapshots are off is reported as failed with the reason and writes nothing", async () => {
		const ws = newWorkspace("atomic-session-manual-off-");
		const { session, events } = await openSession(ws);

		const report = await session.snapshots.save();

		assert.equal(report.saved, false);
		if (report.saved) throw new Error("unreachable");
		assert.equal(report.error.code, "snapshots-off");
		assert.deepEqual(
			events.map((event) => [event.type, event.reason]),
			[["snapshot_save_failed", "manual"]],
		);
		assert.equal(events[0]!.report, report);
		assert.deepEqual(pointerEntries(session), []);
		assert.deepEqual(snapshotFoldersUnder(ws.agentDir), []);
	});

	test("on platforms that must dismount the image, turn ends skip saving unless the mount controller can checkpoint", async () => {
		if (process.platform === "linux") return;
		const ws = newWorkspace("atomic-session-dismount-only-");
		const { chain } = await initWorktree(ws);
		const { checkpoint: _checkpoint, release: _release, ...dismountOnly } = ws.snapshots.mountController!;
		const { session, faux, events } = await openSession(ws, {
			snapshots: { ...ws.snapshots, mountController: dismountOnly },
		});

		await promptWithFileWrite(session, faux, "first");

		assert.deepEqual(events, []);
		assert.equal(storeHead(ws, chain), undefined);
		const status = await session.snapshots.status();
		assert.equal(status.turnEndSupported, false);
	});

	test("a file-writing turn saves one snapshot on the worktree's chain and records a pointer to it", async () => {
		const ws = newWorkspace("atomic-session-turn-end-");
		const base = await initWorktree(ws);
		const { session, faux, events } = await openSession(ws, { snapshots: ws.snapshots });

		await promptWithFileWrite(session, faux, "first");

		assert.equal(events.length, 1, JSON.stringify(events));
		const event = events[0]!;
		assert.equal(event.type, "snapshot_saved");
		assert.equal(event.reason, "turn-end");
		assert.equal(event.report.saved, true);
		if (!event.report.saved) throw new Error("unreachable");
		assert.equal(event.report.chain, base.chain);
		assert.equal(event.report.generation, 1);
		assert.equal(event.report.baseId, base.baseId);

		const head = storeHead(ws, base.chain);
		assert.equal(head?.generation, 1);
		assert.equal(head?.snapshotId, event.report.snapshotId);

		const pointers = pointerEntries(session) as Record<string, unknown>[];
		assert.equal(pointers.length, 1);
		const pointer = pointers[0]!;
		assert.equal(typeof pointer.savedAt, "string");
		assert.deepEqual(
			{ ...pointer, savedAt: "<time>" },
			{
				version: 3,
				snapshotId: event.report.snapshotId,
				chain: base.chain,
				generation: 1,
				storageUrl: ws.storageUrl,
				manifestKey: `manifests/${event.report.snapshotId}.json`,
				manifestSha256: head?.manifestSha256,
				baseId: base.baseId,
				baseRawSha256: base.baseRawSha256,
				savedAt: "<time>",
			},
		);

		faux.setResponses([fauxAssistantMessage("no tools this time")]);
		await session.prompt("just talk");
		assert.equal(events.length, 2, "a reply that ran no tool saves too, so edits made from a shell are kept");
		const reply = events[1]!;
		assert.equal(reply.type, "snapshot_saved");
		assert.ok(reply.type === "snapshot_saved" && reply.report.saved);
		assert.equal(reply.report.unchanged, true);
		assert.equal(reply.report.generation, 1);
		assert.equal(pointerEntries(session).length, 1, "a save that found nothing new records no pointer");
	});

	test("an idle manual save records a snapshot and names its reason", async () => {
		const ws = newWorkspace("atomic-session-manual-");
		const { chain, imagePath } = await initWorktree(ws);
		const { session, events } = await openSession(ws, { snapshots: ws.snapshots });

		const manual = await session.snapshots.save();
		assert.equal(manual.saved, true, manual.saved ? "" : manual.error.message);
		if (!manual.saved) throw new Error("unreachable");
		assert.equal(manual.chain, chain);
		assert.equal(manual.generation, 1);

		writeImageBlock(imagePath, 4096 * 5, 0x43);
		const second = await session.snapshots.save({ reason: "release" });
		assert.equal(second.saved, true, second.saved ? "" : second.error.message);
		if (!second.saved) throw new Error("unreachable");
		assert.equal(second.generation, 2);

		assert.deepEqual(
			events.map((event) => [event.type, event.reason]),
			[
				["snapshot_saved", "manual"],
				["snapshot_saved", "release"],
			],
		);
		assert.equal(storeHead(ws, chain)?.generation, 2);

		const head = await session.snapshots.head();
		assert.equal(head.saved, true);
		assert.equal(head.chain, chain);
		if (head.saved) assert.equal(head.generation, 2);

		const status = await session.snapshots.status();
		assert.equal(status.on, true);
		assert.equal(status.active, true);
		assert.equal(status.source, "sdk");
		assert.equal(status.storage, ws.storageUrl);
		assert.equal(status.chain, chain);
		assert.equal(status.last?.generation, 2);
	});

	test("a save requested while a turn is running is refused as busy and stores nothing", async () => {
		const ws = newWorkspace("atomic-session-busy-");
		const { chain } = await initWorktree(ws);
		const { session, faux, events } = await openSession(ws, { snapshots: ws.snapshots });

		let midTurn: SnapshotSaveReport | undefined;
		faux.setResponses([
			async () => {
				midTurn = await session.snapshots.save();
				return fauxAssistantMessage("answered");
			},
		]);
		await session.prompt("save while you think");

		assert.ok(midTurn, "the save ran during the turn");
		assert.equal(midTurn.saved, false);
		if (midTurn.saved) throw new Error("unreachable");
		assert.equal(midTurn.error.code, "busy");
		assert.equal(midTurn.error.retryable, true);
		assert.equal(midTurn.error.message, "Cannot save a snapshot while a turn is running; wait for the turn to end.");
		assert.deepEqual(midTurn.omitted, []);
		assert.equal(midTurn.ms, 0);
		// The refused save stored nothing; the reply that ended the turn then saved as every reply does.
		assert.deepEqual(
			events.map((event) => [event.type, event.reason]),
			[
				["snapshot_save_failed", "manual"],
				["snapshot_saved", "turn-end"],
			],
		);
		assert.equal(events[0]!.report, midTurn);
		const turnEnd = events[1]!.report;
		assert.ok(turnEnd.saved);
		assert.equal(storeHead(ws, chain)?.snapshotId, turnEnd.snapshotId);
	});

	test("close with snapshots set to save records a release snapshot before the session ends", async () => {
		const ws = newWorkspace("atomic-session-close-save-");
		const { chain } = await initWorktree(ws);
		const { session, events } = await openSession(ws, { snapshots: ws.snapshots });

		const report = await session.close({ snapshots: "save" });

		assert.equal(report?.saved, true, report && !report.saved ? report.error.message : "");
		if (!report?.saved) throw new Error("unreachable");
		assert.equal(report.chain, chain);
		assert.deepEqual(
			events.map((event) => [event.type, event.reason]),
			[["snapshot_saved", "release"]],
		);
		assert.equal(storeHead(ws, chain)?.snapshotId, report.snapshotId);
	});

	test("close without a save request ends the session without saving", async () => {
		const ws = newWorkspace("atomic-session-close-skip-");
		const { chain } = await initWorktree(ws);
		const skipped = await openSession(ws, { snapshots: ws.snapshots });
		assert.equal(await skipped.session.close({ snapshots: "skip" }), undefined);
		const plain = await openSession(ws, { snapshots: ws.snapshots });
		assert.equal(await plain.session.close(), undefined);

		assert.deepEqual([...skipped.events, ...plain.events], []);
		assert.equal(storeHead(ws, chain), undefined);
	});

	test("a save that asks to stop background work stops running background shells first; an ordinary save leaves them running", async () => {
		const ws = newWorkspace("atomic-session-stop-background-");
		const { session, faux } = await openSession(ws, { shell: true });
		const { taskId, store } = await startBackgroundShell(session, faux);

		await session.snapshots.save();
		await sleep(200);
		assert.equal(shellState(store, taskId).kind, "running");

		await session.snapshots.save({ stopBackgroundWork: true });
		assert.equal(await settledCause(store, taskId), "user");
	});

	test("a save that asks to stop background work stops a shell started moments before it", async () => {
		const ws = newWorkspace("atomic-session-stop-fresh-background-");
		const { session, faux } = await openSession(ws, { shell: true });
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(SHELL_TOOL, { command: LONG_SLEEP, wait: { kind: "background" } })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("started"),
		]);
		await session.prompt("start a long build in the background");
		// The save comes straight after the shell started, before anything else reads the session's task list.
		await session.snapshots.save({ stopBackgroundWork: true });

		const store = getOwnerTaskStore(session);
		assert.ok(store, "the session owns background tasks");
		store.drain();
		const shells = store.ownerBackgroundTasks.filter((task) => task.kind === "command");
		assert.equal(shells.length, 1);
		assert.equal(await settledCause(store, shells[0]!.ref.taskId), "user");
	});

	test("close with snapshots set to save stops background shells itself before the session closes them", async () => {
		const saving = await openSession(newWorkspace("atomic-session-close-stops-background-"), { shell: true });
		const savingShell = await startBackgroundShell(saving.session, saving.faux);
		await saving.session.close({ snapshots: "save" });
		assert.equal(await settledCause(savingShell.store, savingShell.taskId), "user");

		const plain = await openSession(newWorkspace("atomic-session-close-plain-"), { shell: true });
		const plainShell = await startBackgroundShell(plain.session, plain.faux);
		await plain.session.close();
		assert.equal(await settledCause(plainShell.store, plainShell.taskId), "owner-close");
	});

	test("a session kept only in memory saves the snapshot without recording a pointer", async () => {
		const ws = newWorkspace("atomic-session-in-memory-");
		await initWorktree(ws);
		const { session, events } = await openSession(ws, {
			snapshots: ws.snapshots,
			sessionManager: SessionManager.inMemory(ws.cwd),
		});

		const report = await session.snapshots.save();

		assert.equal(report.saved, true, report.saved ? "" : report.error.message);
		assert.deepEqual(
			events.map((event) => event.type),
			["snapshot_saved"],
		);
		assert.deepEqual(pointerEntries(session), []);
	});

	test("snapshots turned on for a live session over RPC start saving at turn end, and turning them off stops it", async () => {
		const ws = newWorkspace("atomic-session-rpc-toggle-");
		const { chain } = await initWorktree(ws);
		const { session, faux, events } = await openSession(ws, { snapshots: { ...ws.snapshots, on: false } });
		const handler = createRpcCommandHandler({
			runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
			getSession: () => session as never,
			rebindSession: async () => {},
			output: () => {},
			inputForm: {} as never,
		});

		await promptWithFileWrite(session, faux, "while off");
		assert.equal(events.length, 0);

		const on = await handler({ id: "on", type: "set_snapshots", on: true });
		assert.ok(on?.success, JSON.stringify(on));
		await promptWithFileWrite(session, faux, "while on");
		assert.deepEqual(
			events.map((event) => [event.type, event.reason]),
			[["snapshot_saved", "turn-end"]],
		);

		const off = await handler({ id: "off", type: "set_snapshots", on: false });
		assert.ok(off?.success, JSON.stringify(off));
		await promptWithFileWrite(session, faux, "off again");
		assert.equal(events.length, 1);
		assert.equal(storeHead(ws, chain)?.generation, 1);
	});

	test("an unusable storage setting skips turn-end saves, writes nothing, and is reported once when the session opens", async () => {
		const ws = newWorkspace("atomic-session-bad-storage-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: "postgres://db.example/snapshots" } }),
		);
		const { session, faux, events, snapshotRestore } = await openSession(ws);

		await promptWithFileWrite(session, faux, "first");
		await promptWithFileWrite(session, faux, "second");

		assert.deepEqual(events, []);
		assert.deepEqual(pointerEntries(session), []);
		assert.deepEqual(snapshotFoldersUnder(ws.agentDir), []);
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") {
			assert.equal(snapshotRestore.error?.code, "bad-storage-url");
		}
		const status = await session.snapshots.status();
		assert.equal(status.configError?.code, "bad-storage-url");
	});
});

/** A 0.10.31 settings file as that release wrote it, without and with its snapshot block. */
const SETTINGS_0_10_31 = {
	compaction: { enabled: true, reserveTokens: 16384 },
	sessionSummary: { enabled: true },
	retry: { enabled: true, maxRetries: 3, baseDelayMs: 2000 },
	resume: { setupCommand: "npm ci" },
};
const SNAPSHOTS_0_10_31 = {
	enabled: true,
	includeUntracked: true,
	maxFileBytes: 5 * 1024 * 1024,
	maxSnapshotBytes: 50 * 1024 * 1024,
	fullEvery: 10,
	autoCollect: true,
	collectIntervalSeconds: 3600,
	graceSeconds: 3600,
	pool: { maxIdlePerRepository: 2 },
};

async function statusFromCli(ws: Workspace, args: readonly string[]): Promise<{ code: number; out: string[] }> {
	const out: string[] = [];
	const code = await runSnapshotsCommand(["status", ...args], {
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		env: {},
		stdout: (line) => out.push(line),
		stderr: () => {},
	});
	return { code, out };
}

async function assertOffOnEverySurface(
	ws: Workspace,
	firstStatusLine = "Snapshots: off (default)",
): Promise<AgentSession> {
	const asJson = await statusFromCli(ws, ["--json"]);
	assert.equal(asJson.code, 0);
	const payload = JSON.parse(asJson.out.join("\n")) as {
		on: boolean;
		active: boolean;
		source: string;
		storage?: string | null;
	};
	assert.equal(payload.on, false);
	assert.equal(payload.active, false);
	assert.equal(payload.source, "default");
	assert.equal(payload.storage ?? null, null);
	const text = await statusFromCli(ws, []);
	assert.equal(text.code, 0);
	assert.equal(text.out[0], firstStatusLine);

	const sdk = await snapshotStatus({ cwd: ws.cwd, agentDir: ws.agentDir, env: {} });
	assert.equal(sdk.on, false);
	assert.equal(sdk.active, false);
	assert.equal(sdk.source, "default");

	const { session, faux, events, snapshotRestore } = await openSession(ws);
	const fromSession = await session.snapshots.status();
	assert.equal(fromSession.on, false);
	assert.equal(fromSession.active, false);
	assert.equal(fromSession.source, "default");
	const handler = createRpcCommandHandler({
		runtimeHost: { services: { agentDir: ws.agentDir, cwd: ws.cwd } } as never,
		getSession: () => session as never,
		rebindSession: async () => {},
		output: () => {},
		inputForm: {} as never,
	});
	const state = await handler({ id: "state", type: "get_state" });
	assert.ok(state?.success && state.command === "get_state");
	assert.equal(state.data.snapshots?.on, false);
	assert.equal(state.data.snapshots?.active, false);
	assert.equal(state.data.snapshots?.source, "default");

	assert.equal(snapshotRestore?.status, "conversation-only");
	if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "snapshots-off");
	await promptWithFileWrite(session, faux, "first");
	assert.equal(events.length, 0);
	assert.deepEqual(pointerEntries(session), []);
	assert.deepEqual(snapshotFoldersUnder(ws.agentDir), []);
	assert.deepEqual(snapshotFoldersUnder(ws.cwd), []);
	assert.deepEqual(readdirSync(ws.storeDir), []);
	return session;
}

interface SchemaNode {
	readonly default?: unknown;
	readonly properties?: Record<string, SchemaNode>;
}

describe("snapshots are off unless a setting turns them on", () => {
	test("the source and published settings schemas both document snapshots.on as off by default", async () => {
		const published = await readJson<SchemaNode>(
			join(moduleDir(import.meta.url), "../../packages/coding-agent/schemas/settings.schema.json"),
		);
		for (const schema of [SettingsSchema as unknown as SchemaNode, published]) {
			assert.equal(schema.properties?.snapshots?.properties?.on?.default, false);
		}
	});

	test("with no snapshot settings anywhere, every surface reports snapshots off and a file-writing turn stores nothing", async () => {
		await assertOffOnEverySurface(newWorkspace("atomic-off-fresh-"));
	});

	test("a 0.10.31 settings file without a snapshots block leaves snapshots off everywhere", async () => {
		const ws = newWorkspace("atomic-off-upgrade-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify(SETTINGS_0_10_31));
		await assertOffOnEverySurface(ws);
	});

	test("a 0.10.31 snapshots.enabled left in settings is ignored: snapshots stay off, nothing is stored, and the old key is listed", async () => {
		const ws = newWorkspace("atomic-off-upgrade-enabled-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ ...SETTINGS_0_10_31, snapshots: SNAPSHOTS_0_10_31 }),
		);
		const session = await assertOffOnEverySurface(
			ws,
			"Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off",
		);
		const status = await session.snapshots.status();
		assert.equal(status.configError, undefined);
		const removed = (status.removedSettings ?? []).map((notice) => notice.key);
		assert.deepEqual(
			new Set(removed),
			new Set([
				"snapshots.enabled",
				"snapshots.fullEvery",
				"snapshots.autoCollect",
				"snapshots.collectIntervalSeconds",
				"snapshots.graceSeconds",
				"snapshots.pool",
				"snapshots.includeUntracked",
				"snapshots.maxFileBytes",
				"snapshots.maxSnapshotBytes",
				"resume.setupCommand",
			]),
		);
		const legacySwitch = status.removedSettings?.find((notice) => notice.key === "snapshots.enabled");
		assert.match(legacySwitch?.message ?? "", /snapshots on/);
	});

	test("a 0.10.31 snapshots.enabled stays ignored after snapshot storage is set, so a session still stores nothing", async () => {
		const ws = newWorkspace("atomic-off-upgrade-enabled-storage-");
		const { chain } = await initWorktree(ws);
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ ...SETTINGS_0_10_31, snapshots: { ...SNAPSHOTS_0_10_31, storage: ws.storageUrl } }),
		);
		const { imageDir, baseCacheDir, imageSizeBytes, mountController } = ws.snapshots;
		const { session, faux, events, snapshotRestore } = await openSession(ws, {
			snapshots: { imageDir, baseCacheDir, imageSizeBytes, mountController },
		});
		assert.equal(snapshotRestore?.status, "conversation-only");
		if (snapshotRestore?.status === "conversation-only") assert.equal(snapshotRestore.why, "snapshots-off");

		await promptWithFileWrite(session, faux, "first");

		assert.equal(events.length, 0);
		assert.equal(lastAssistantText(session), "wrote first");
		assert.deepEqual(pointerEntries(session), []);
		assert.equal(storeHead(ws, chain), undefined);
		const status = await session.snapshots.status();
		assert.equal(status.on, false);
		assert.equal(status.active, false);
		assert.equal(status.storage, ws.storageUrl);
	});
});
