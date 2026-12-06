import assert from "node:assert/strict";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
	SessionManager,
	type SnapshotMountController,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";

const IMAGE_BYTES = 16 * 1024 * 1024;

type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;
type StartReason = "startup" | "reload" | "new" | "resume" | "fork";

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

interface Workspace {
	readonly agentDir: string;
	readonly cwd: string;
	readonly snapshots: SnapshotSdkOptions;
}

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

function newWorkspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	return {
		agentDir,
		cwd,
		snapshots: {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: IMAGE_BYTES,
			mountController: fileMountController(),
		},
	};
}

async function initWorktree(ws: Workspace): Promise<void> {
	const prepared = await prepareSnapshotBase({
		imageSizeBytes: IMAGE_BYTES,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
	await initSnapshotWorktree({
		cwd: ws.cwd,
		baseId: prepared.base.baseId,
		snapshots: ws.snapshots,
		agentDir: ws.agentDir,
		env: {},
	});
}

/** Opens a session with one extension that records the reason of every `session_start` it sees. */
async function openSession(
	ws: Workspace,
	options: { readonly snapshots?: SnapshotSdkOptions; readonly sessionManager: SessionManager },
): Promise<{ readonly session: AgentSession; readonly reasons: StartReason[] }> {
	const faux = registerFauxProvider();
	fauxRegistrations.push(faux);
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const reasons: StartReason[] = [];
	const settingsManager = SettingsManager.inMemory({});
	const resourceLoader = new DefaultResourceLoader({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		settingsManager,
		builtinPackagePaths: [],
		extensionFactories: [
			(atomic) => {
				atomic.on("session_start", (event) => {
					reasons.push(event.reason);
				});
			},
		],
	});
	await resourceLoader.reload();
	const created = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		settingsManager,
		resourceLoader,
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		sessionManager: options.sessionManager,
		...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
	});
	openSessions.push(created.session);
	return { session: created.session, reasons };
}

async function sessionWithHistory(cwd: string): Promise<SessionManager> {
	const sessionManager = SessionManager.inMemory(cwd);
	await sessionManager.appendMessage({ role: "user", content: "start the dev server", timestamp: 1 });
	return sessionManager;
}

describe("the reason an extension sees when a session opens in a snapshot worktree", () => {
	test("reopening a session whose files come back from its snapshot is a resume", async () => {
		const ws = newWorkspace("atomic-start-reason-wake-");
		await initWorktree(ws);
		const first = await openSession(ws, { snapshots: ws.snapshots, sessionManager: SessionManager.inMemory(ws.cwd) });
		writeFileSync(join(ws.cwd, "server.js"), "console.log('dev server');\n");
		const saved = await first.session.snapshots.save({ reason: "manual" });
		assert.equal(saved.saved, true);
		await first.session.dispose();
		openSessions.splice(openSessions.indexOf(first.session), 1);

		const reopened = await openSession(ws, {
			snapshots: ws.snapshots,
			sessionManager: await sessionWithHistory(ws.cwd),
		});
		assert.deepEqual(reopened.reasons, ["resume"]);
	});

	test("a reopened session is still a resume when its extensions load after it opens, as in the terminal UI", async () => {
		const ws = newWorkspace("atomic-start-reason-deferred-");
		await initWorktree(ws);
		const first = await openSession(ws, { snapshots: ws.snapshots, sessionManager: SessionManager.inMemory(ws.cwd) });
		writeFileSync(join(ws.cwd, "server.js"), "console.log('dev server');\n");
		assert.equal((await first.session.snapshots.save({ reason: "manual" })).saved, true);
		await first.session.dispose();
		openSessions.splice(openSessions.indexOf(first.session), 1);

		const reopened = await openSession(ws, {
			snapshots: ws.snapshots,
			sessionManager: await sessionWithHistory(ws.cwd),
		});
		await reopened.session.reload({ reason: "startup" });

		assert.deepEqual(reopened.reasons, ["resume", "resume"]);
	});

	test("a reopened session is a resume for extensions added when startup completes in place, as in the terminal UI's engine", async () => {
		const ws = newWorkspace("atomic-start-reason-in-place-");
		await initWorktree(ws);
		const first = await openSession(ws, { snapshots: ws.snapshots, sessionManager: SessionManager.inMemory(ws.cwd) });
		writeFileSync(join(ws.cwd, "server.js"), "console.log('dev server');\n");
		assert.equal((await first.session.snapshots.save({ reason: "manual" })).saved, true);
		await first.session.dispose();
		openSessions.splice(openSessions.indexOf(first.session), 1);
		const reopened = await openSession(ws, {
			snapshots: ws.snapshots,
			sessionManager: await sessionWithHistory(ws.cwd),
		});

		const lateReasons: StartReason[] = [];
		const completed = new DefaultResourceLoader({
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			settingsManager: SettingsManager.inMemory({}),
			builtinPackagePaths: [],
			extensionFactories: [
				(atomic) => {
					atomic.on("session_start", (event) => {
						lateReasons.push(event.reason);
					});
				},
			],
		});
		await completed.reload();
		await reopened.session.completeStartupResources(completed);

		assert.deepEqual(lateReasons, ["resume"]);
	});

	test("a new session in the same worktree starts as a startup", async () => {
		const ws = newWorkspace("atomic-start-reason-new-");
		await initWorktree(ws);
		const first = await openSession(ws, { snapshots: ws.snapshots, sessionManager: SessionManager.inMemory(ws.cwd) });
		writeFileSync(join(ws.cwd, "notes.txt"), "saved before\n");
		assert.equal((await first.session.snapshots.save({ reason: "manual" })).saved, true);
		await first.session.dispose();
		openSessions.splice(openSessions.indexOf(first.session), 1);

		const fresh = await openSession(ws, { snapshots: ws.snapshots, sessionManager: SessionManager.inMemory(ws.cwd) });
		assert.deepEqual(fresh.reasons, ["startup"]);
	});

	test("a session with history but snapshots off keeps the startup reason", async () => {
		const ws = newWorkspace("atomic-start-reason-off-");
		const opened = await openSession(ws, { sessionManager: await sessionWithHistory(ws.cwd) });
		assert.deepEqual(opened.reasons, ["startup"]);
	});
});
