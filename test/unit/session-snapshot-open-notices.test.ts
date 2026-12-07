import assert from "node:assert/strict";
import { closeSync, copyFileSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
	type SnapshotSdkOptions,
	saveSnapshot,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { announceSessionSnapshots } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { SNAPSHOT_POINTER_CUSTOM_TYPE } from "../../packages/coding-agent/src/core/snapshots/index.js";

const IMAGE_BYTES = 16 * 1024 * 1024;

type FauxProviderRegistration = ReturnType<typeof registerFauxProvider>;
type RestoredEvent = Extract<AgentSessionEvent, { type: "snapshot_restored" }>;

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
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly storageUrl: string;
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
	const storageUrl = pathToFileURL(join(root, "store")).toString();
	return {
		root,
		agentDir,
		cwd,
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

async function initWorktree(ws: Workspace): Promise<string> {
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
	return init.imagePath;
}

/** Opens a session the way a mode does and returns the open announcements it sees. */
async function openAndAnnounce(
	ws: Workspace,
	options: { readonly snapshots?: SnapshotSdkOptions; readonly sessionManager?: SessionManager } = {},
): Promise<{ readonly session: AgentSession; readonly announced: RestoredEvent[] }> {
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
		...(options.snapshots !== undefined ? { snapshots: options.snapshots } : {}),
		...(options.sessionManager !== undefined ? { sessionManager: options.sessionManager } : {}),
	});
	openSessions.push(created.session);
	const announced: RestoredEvent[] = [];
	created.session.subscribe((event) => {
		if (event.type === "snapshot_restored") announced.push(event);
	});
	announceSessionSnapshots(created.session);
	announceSessionSnapshots(created.session);
	return { session: created.session, announced };
}

function onlyAnnouncement(announced: readonly RestoredEvent[]): RestoredEvent {
	assert.equal(announced.length, 1, JSON.stringify(announced.map((event) => event.notice)));
	return announced[0]!;
}

describe("the one notice a session shows about its worktree snapshot when it opens", () => {
	test("snapshots left off are announced once with nothing to tell", async () => {
		const { announced } = await openAndAnnounce(newWorkspace("atomic-open-notice-off-"));
		const event = onlyAnnouncement(announced);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") assert.equal(event.report.why, "snapshots-off");
		assert.equal(event.notice, undefined);
	});

	test("a leftover 0.10 snapshots.enabled is announced with how to turn snapshots on", async () => {
		const ws = newWorkspace("atomic-open-notice-legacy-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { enabled: true } }));
		const { session, announced } = await openAndAnnounce(ws);
		const legacy = (await session.snapshots.status()).removedSettings?.find(
			(notice) => notice.key === "snapshots.enabled",
		);
		assert.ok(legacy, "the old key is listed as removed");
		assert.equal(onlyAnnouncement(announced).notice, legacy.message);
		assert.match(legacy.message, /atomic snapshots on/);
	});

	test("snapshots turned off in a session that saved snapshots before say so", async () => {
		const ws = newWorkspace("atomic-open-notice-off-before-");
		const sessionManager = SessionManager.inMemory(ws.cwd);
		await sessionManager.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, { version: 3, snapshotId: "snap-earlier" });
		const { announced } = await openAndAnnounce(ws, { sessionManager });
		const event = onlyAnnouncement(announced);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") assert.equal(event.notice, event.report.message);
		assert.match(event.notice ?? "", /turned off/);
	});

	test("snapshots on without storage announce the storage problem", async () => {
		const ws = newWorkspace("atomic-open-notice-no-storage-");
		const { announced } = await openAndAnnounce(ws, { snapshots: { on: true } });
		const event = onlyAnnouncement(announced);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") {
			assert.equal(event.report.why, "no-storage");
			assert.equal(event.notice, event.report.error?.message ?? event.report.message);
		}
		assert.match(event.notice ?? "", /\(no-storage\)/);
	});

	test("an open that fails says the files were left as they are", async () => {
		const ws = newWorkspace("atomic-open-notice-error-");
		const { announced } = await openAndAnnounce(ws, {
			snapshots: { enabled: true, storage: ws.storageUrl } as unknown as SnapshotSdkOptions,
		});
		const event = onlyAnnouncement(announced);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") {
			assert.equal(event.report.why, "error");
			assert.equal(
				event.notice,
				`The worktree snapshot was not restored, and the conversation continues with the files as they are: ${event.report.message}`,
			);
		}
	});

	test("an open that fails in a folder that was never a snapshot worktree doesn't say a snapshot wasn't restored", async () => {
		const ws = newWorkspace("atomic-open-notice-error-plain-");
		// Storage whose folder can't be made: a file stands where its parent folder would be.
		const blocker = join(ws.root, "not-a-folder");
		writeFileSync(blocker, "x");
		const broken = { ...ws.snapshots, storage: pathToFileURL(join(blocker, "store")).toString() };
		const event = onlyAnnouncement((await openAndAnnounce(ws, { snapshots: broken })).announced);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") {
			assert.equal(event.report.why, "error");
			assert.equal(
				event.notice,
				`Atomic couldn't open this session's snapshots, and this folder isn't a snapshot worktree, so there was nothing to restore and nothing here is saved; the conversation continues with the files as they are. ${event.report.message}`,
			);
		}

		// In a snapshot worktree, the same failure means its snapshot wasn't restored.
		const worktree = newWorkspace("atomic-open-notice-error-worktree-");
		await initWorktree(worktree);
		const inWorktree = onlyAnnouncement(
			(await openAndAnnounce(worktree, { snapshots: { ...worktree.snapshots, storage: broken.storage } })).announced,
		);
		assert.equal(inWorktree.report.status, "conversation-only");
		if (inWorktree.report.status === "conversation-only") {
			assert.equal(inWorktree.report.why, "error");
			assert.equal(
				inWorktree.notice,
				`The worktree snapshot was not restored, and the conversation continues with the files as they are: ${inWorktree.report.message}`,
			);
		}
	});

	test("storage that can't be used names who turned snapshots on, where the URL came from, and how to turn them off", async () => {
		const ws = newWorkspace("atomic-open-notice-bad-url-");
		const event = onlyAnnouncement(
			(await openAndAnnounce(ws, { snapshots: { ...ws.snapshots, storage: "foo://x" } })).announced,
		);
		assert.equal(event.report.status, "conversation-only");
		if (event.report.status === "conversation-only") assert.equal(event.report.error?.code, "bad-storage-url");
		const unusable =
			/^Snapshots are turned on by the SDK option snapshots\.on, but the snapshot storage from the SDK option snapshots\.storage can't be used, so no snapshots are being saved: Unsupported snapshot storage URL scheme \(bad-storage-url\)\. To turn snapshots off instead: pass snapshots\.on: false\. .+$/u;
		assert.match(event.notice ?? "", unusable);

		// A save, which needs storage, refuses with the same words and the same code.
		const saved = await saveSnapshot({
			cwd: ws.cwd,
			agentDir: ws.agentDir,
			env: {},
			snapshots: { ...ws.snapshots, storage: "foo://x" },
		});
		assert.equal(saved.saved, false);
		assert.equal(saved.error?.code, "bad-storage-url");
		assert.match(saved.error?.message ?? "", unusable);
	});

	test("snapshots on in a folder that is not a snapshot worktree say how to make one, and a worktree with nothing saved says nothing", async () => {
		const plain = newWorkspace("atomic-open-notice-not-worktree-");
		const notWorktree = onlyAnnouncement((await openAndAnnounce(plain, { snapshots: plain.snapshots })).announced);
		assert.equal(notWorktree.report.status, "none");
		assert.match(notWorktree.notice ?? "", /not a snapshot worktree/);
		assert.match(notWorktree.notice ?? "", /atomic snapshots init --base <baseId>/);

		const worktree = newWorkspace("atomic-open-notice-worktree-");
		await initWorktree(worktree);
		const fresh = onlyAnnouncement((await openAndAnnounce(worktree, { snapshots: worktree.snapshots })).announced);
		assert.equal(fresh.report.status, "none");
		assert.equal(fresh.notice, undefined);
	});
});
