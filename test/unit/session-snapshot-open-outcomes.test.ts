import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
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
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	type SnapshotMountController,
	type SnapshotSdkOptions,
} from "@bastani/atomic";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test, vi } from "vitest";

const IMAGE_BYTES = 16 * 1024 * 1024;

const stand = vi.hoisted(() => ({
	/** What the restore of an opening session returns, or throws when it is a function that throws. */
	restore: undefined as undefined | (() => unknown),
	/** Whether reading the snapshot settings fails. */
	settingsUnreadable: false,
	/** Whether reading a worktree's chain marker fails. */
	markerUnreadable: false,
	/** The image another image folder holds at the session's folder; `null` for none. */
	elsewhere: undefined as undefined | { imagePath: string; imageDir: string; chain?: string } | null,
	/** The folders Git was told to trust. */
	trusted: [] as string[],
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/index.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/index.js")>();
	return {
		...actual,
		restoreSnapshotInternal: async (...args: Parameters<typeof actual.restoreSnapshotInternal>) =>
			stand.restore === undefined ? actual.restoreSnapshotInternal(...args) : stand.restore(),
		resolveEffectiveSnapshotConfig: async (...args: Parameters<typeof actual.resolveEffectiveSnapshotConfig>) => {
			if (stand.settingsUnreadable) throw new Error("settings.json: Unexpected end of JSON input");
			return actual.resolveEffectiveSnapshotConfig(...args);
		},
		readChainMarker: async (...args: Parameters<typeof actual.readChainMarker>) => {
			if (stand.markerUnreadable) throw new Error("EACCES: permission denied, open 'chain.json'");
			return actual.readChainMarker(...args);
		},
		// Stands in for the mount table: only a controller that can name the image mounted at a folder sees it.
		worktreeImageInOtherFolder: async (...args: Parameters<typeof actual.worktreeImageInOtherFolder>) =>
			stand.elsewhere === undefined
				? actual.worktreeImageInOtherFolder(...args)
				: typeof args[2].mountedImagePath === "function"
					? (stand.elsewhere ?? undefined)
					: undefined,
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/git-trust.js", () => ({
	trustSnapshotWorktreeForGit: async (folder: string) => {
		stand.trusted.push(folder);
	},
}));

const { SnapshotError, LEGACY_SNAPSHOT_TOMBSTONE_TYPE } = await import(
	"../../packages/coding-agent/src/core/snapshots/index.js"
);
const { announceSessionSnapshots, snapshotsMayBeOnAfterOpen } = await import(
	"../../packages/coding-agent/src/core/agent-session-snapshots.js"
);

type RestoredEvent = Extract<AgentSessionEvent, { type: "snapshot_restored" }>;

const OLDER_FORMAT_NOTICE =
	"This session's files were saved by an older Atomic (0.10) and can't be restored; the conversation is intact.";
const NOT_A_WORKTREE_NOTICE =
	"Snapshots are on, but this folder is not a snapshot worktree, so nothing here is saved. To make one, prepare a base with `atomic snapshots base create --repo <url>`, then run `atomic snapshots init --base <baseId> --worktree <empty-folder>` and open Atomic in that folder.";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
	stand.restore = undefined;
	stand.settingsUnreadable = false;
	stand.markerUnreadable = false;
	stand.elsewhere = undefined;
	stand.trusted = [];
});

function fileMountController(): SnapshotMountController {
	const mounted = new Set<string>();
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
		async isMounted(mountPoint) {
			return mounted.has(mountPoint);
		},
	};
}

interface Workspace {
	readonly root: string;
	readonly agentDir: string;
	readonly cwd: string;
	readonly sessionDir: string;
	readonly snapshots: SnapshotSdkOptions;
}

function workspace(prefix: string): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "worktree");
	const sessionDir = join(root, "sessions");
	for (const dir of [agentDir, cwd, sessionDir]) mkdirSync(dir, { recursive: true });
	return {
		root,
		agentDir,
		cwd,
		sessionDir,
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

/** Opens a session in `ws`; `snapshots: null` opens it with the snapshot settings of its settings files alone. */
async function open(
	ws: Workspace,
	options: {
		readonly snapshots?: SnapshotSdkOptions | null;
		readonly sessionManager?: SessionManager;
		readonly signal?: AbortSignal;
	} = {},
): Promise<{ readonly session: AgentSession; readonly announced: RestoredEvent[] }> {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(ws.agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const snapshots = options.snapshots === undefined ? ws.snapshots : options.snapshots;
	const created = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		sessionManager: options.sessionManager ?? SessionManager.inMemory(ws.cwd),
		...(snapshots === null ? {} : { snapshots }),
		...(options.signal ? { signal: options.signal } : {}),
	});
	cleanups.push(() => created.session.dispose());
	const announced: RestoredEvent[] = [];
	cleanups.push(
		created.session.subscribe((event) => {
			if (event.type === "snapshot_restored") announced.push(event);
		}),
	);
	return { session: created.session, announced };
}

/** The one notice an open announces, as a mode that shows every opening sees it. */
async function openNotice(ws: Workspace, options: Parameters<typeof open>[1] = {}): Promise<string | undefined> {
	const { session, announced } = await open(ws, options);
	announceSessionSnapshots(session);
	assert.equal(announced.length, 1);
	return announced[0]!.notice;
}

describe("whether a session may save at turn ends, from the outcome of its open", () => {
	const conversationOnly = (why: string) => ({
		report: { status: "conversation-only", why, message: `Snapshots: ${why}.` } as never,
	});

	test("a session that opened no snapshots (its engine opens them) never saves", () => {
		assert.equal(snapshotsMayBeOnAfterOpen(undefined), false);
	});

	test("snapshots off or on without storage at open: no save until the settings are read again", () => {
		assert.equal(snapshotsMayBeOnAfterOpen(conversationOnly("snapshots-off")), false);
		assert.equal(snapshotsMayBeOnAfterOpen(conversationOnly("no-storage")), false);
	});

	test("any other outcome leaves turn-end saves to the settings at the turn end", () => {
		for (const why of ["error", "older-format", "os-mismatch", "kept"]) {
			assert.equal(snapshotsMayBeOnAfterOpen(conversationOnly(why)), true, why);
		}
		assert.equal(snapshotsMayBeOnAfterOpen({ report: { status: "none" } }), true);
	});
});

describe("an open whose restore fails unexpectedly", () => {
	test("opens with the conversation only and says why", async () => {
		const ws = workspace("atomic-open-throws-");
		const failure = new SnapshotError({ code: "unreachable", message: "Snapshot storage is unreachable." });
		stand.restore = () => {
			throw failure;
		};

		const { session, announced } = await open(ws);
		announceSessionSnapshots(session);

		assert.equal(announced.length, 1);
		const report = announced[0]!.report;
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") return;
		assert.equal(report.why, "error");
		assert.equal(report.message, "Snapshot storage is unreachable.");
		assert.equal(report.error?.code, "unreachable");
	});

	test("an open the caller aborted while the restore ran fails with that abort", async () => {
		const ws = workspace("atomic-open-aborted-");
		const controller = new AbortController();
		const abort = new Error("The open was cancelled.");
		stand.restore = () => {
			controller.abort(abort);
			throw abort;
		};

		await assert.rejects(open(ws, { signal: controller.signal }), (error) => error === abort);
	});
});

describe("Git trusts the folder an open restored or found current", () => {
	const restored = {
		status: "restored",
		snapshotId: "s1",
		chain: "c",
		generation: 1,
		baseId: "b",
		imagePath: "/images/w.img",
		bytes: 1,
		usedReflink: false,
		baseCacheHit: true,
		files: 1,
		ms: 1,
		omitted: [],
		notPreserved: [],
	};
	const current = { status: "current", snapshotId: "s1", chain: "c", generation: 1, baseId: "b" };

	for (const [name, report, trusted] of [
		["restored", restored, true],
		["current", current, true],
		["nothing to restore", { status: "none" }, false],
		["conversation only", { status: "conversation-only", why: "kept", message: "Kept." }, false],
	] as const) {
		test(`${name}: ${trusted ? "trusted" : "not trusted"}`, async () => {
			const ws = workspace("atomic-open-git-trust-");
			stand.restore = () => report;
			await open(ws);
			assert.deepEqual(stand.trusted, trusted ? [ws.cwd] : []);
		});
	}
});

describe("a session that kept snapshots in the 0.10 format", () => {
	async function withRemovedOldSnapshots(ws: Workspace): Promise<SessionManager> {
		const sessionManager = SessionManager.inMemory(ws.cwd);
		await sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await sessionManager.appendCustomEntry(LEGACY_SNAPSHOT_TOMBSTONE_TYPE, { removed: "snap-0.10" });
		return sessionManager;
	}

	test("an open that says so itself isn't followed by the same news again", async () => {
		const ws = workspace("atomic-open-older-format-");
		const said = "Snapshots of this session are in the 0.10 format and can't be restored.";
		stand.restore = () => ({ status: "conversation-only", why: "older-format", message: said });
		assert.equal(await openNotice(ws, { sessionManager: await withRemovedOldSnapshots(ws) }), said);
	});

	test("any other open outcome is followed by why its old snapshots weren't restored", async () => {
		const ws = workspace("atomic-open-older-format-kept-");
		stand.restore = () => ({ status: "conversation-only", why: "kept", message: "The worktree was kept as it is." });
		assert.equal(
			await openNotice(ws, { sessionManager: await withRemovedOldSnapshots(ws) }),
			`The worktree was kept as it is. ${OLDER_FORMAT_NOTICE}`,
		);
	});
});

describe("the notice of an open that keeps only the conversation", () => {
	test("an outcome with its own message shows it as it is", async () => {
		const ws = workspace("atomic-open-kept-");
		for (const why of ["os-mismatch", "kept"]) {
			stand.restore = () => ({ status: "conversation-only", why, message: `Not restored: ${why}.` });
			assert.equal(await openNotice(ws), `Not restored: ${why}.`);
		}
	});

	test("on without storage, with no error behind it, shows the report's message", async () => {
		const ws = workspace("atomic-open-no-storage-");
		stand.restore = () => ({
			status: "conversation-only",
			why: "no-storage",
			message: "Snapshots are on, but no snapshot storage is set.",
		});
		assert.equal(await openNotice(ws), "Snapshots are on, but no snapshot storage is set.");
	});

	test("snapshots off say so only for a session that saved snapshots, not for an extension message of that name", async () => {
		const ws = workspace("atomic-open-off-message-");
		const sessionManager = SessionManager.inMemory(ws.cwd);
		await sessionManager.appendCustomMessageEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, "not a saved snapshot", true);
		assert.equal(await openNotice(ws, { snapshots: null, sessionManager }), undefined);
	});

	test("snapshots off with another removed setting still say they were turned off, not what that setting did", async () => {
		const ws = workspace("atomic-open-off-removed-");
		writeFileSync(join(ws.agentDir, "settings.json"), JSON.stringify({ snapshots: { fullEvery: 3 } }));
		const sessionManager = SessionManager.inMemory(ws.cwd);
		await sessionManager.appendCustomEntry(SNAPSHOT_POINTER_CUSTOM_TYPE, { version: 3, snapshotId: "snap-earlier" });
		const { session, announced } = await open(ws, { snapshots: null, sessionManager });
		announceSessionSnapshots(session);
		const report = announced[0]?.report;
		assert.equal(report?.status, "conversation-only");
		if (report?.status !== "conversation-only") return;
		assert.equal(report.why, "snapshots-off");
		assert.equal(announced[0]?.notice, report.message);
		assert.doesNotMatch(report.message, /fullEvery/u);
	});
});

describe("an open with nothing to restore in a folder it can't tell is a worktree", () => {
	const none = () => ({ status: "none" });

	test("settings that can't be read: no claim that the folder isn't a worktree", async () => {
		const ws = workspace("atomic-open-unreadable-settings-");
		stand.restore = none;
		stand.settingsUnreadable = true;
		assert.equal(await openNotice(ws), undefined);
	});

	test("a chain marker that can't be read: no claim that the folder isn't a worktree", async () => {
		const ws = workspace("atomic-open-unreadable-marker-");
		stand.restore = none;
		stand.markerUnreadable = true;
		assert.equal(await openNotice(ws), undefined);
	});
});

describe("snapshots on in a folder that isn't a snapshot worktree", () => {
	test("a plain folder gets the steps to make one, word for word", async () => {
		const ws = workspace("atomic-open-plain-");
		stand.elsewhere = null;
		assert.equal(await openNotice(ws), NOT_A_WORKTREE_NOTICE);
	});

	test("snapshots set in a settings file, in a folder showing an image from another image folder, say where it is", async () => {
		const ws = workspace("atomic-open-elsewhere-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: ws.snapshots.storage, imageDir: ws.snapshots.imageDir } }),
		);
		const otherImages = join(ws.root, "other-images");
		stand.elsewhere = {
			imagePath: join(otherImages, "wt-0123456789abcdef01234567", "worktree.img"),
			imageDir: otherImages,
			chain: "c7",
		};
		const notice = await openNotice(ws, { snapshots: null });
		assert.match(notice ?? "", /^Snapshots are on, but nothing here is saved: /u);
		assert.ok(notice?.includes(`whose image is in ${otherImages}`), notice);
		assert.ok(notice?.includes("--chain c7"), notice);
	});

	test("with a mount helper, which can't say what is mounted where, the folder is just not a worktree", async () => {
		const ws = workspace("atomic-open-helper-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({
				snapshots: {
					on: true,
					storage: ws.snapshots.storage,
					imageDir: ws.snapshots.imageDir,
					mountHelper: join(ws.root, "mount-helper.sock"),
				},
			}),
		);
		const otherImages = join(ws.root, "other-images");
		stand.elsewhere = {
			imagePath: join(otherImages, "wt-0123456789abcdef01234567", "worktree.img"),
			imageDir: otherImages,
		};
		stand.restore = () => ({ status: "none" });
		assert.equal(await openNotice(ws, { snapshots: null }), NOT_A_WORKTREE_NOTICE);
	});

	test("a snapshot worktree with nothing saved yet says nothing", async () => {
		const ws = workspace("atomic-open-fresh-worktree-");
		await initWorktree(ws);
		stand.restore = () => ({ status: "none" });
		assert.equal(await openNotice(ws), undefined);
	});
});

describe("announcing the outcome of an open", () => {
	test("a mode that shows only openings with a line announces one with a line, once", async () => {
		const ws = workspace("atomic-announce-line-");
		stand.elsewhere = null;
		const { session, announced } = await open(ws);
		announceSessionSnapshots(session, { onlyWithNotice: true });
		announceSessionSnapshots(session, { onlyWithNotice: true });
		assert.deepEqual(
			announced.map((event) => event.notice),
			[NOT_A_WORKTREE_NOTICE],
		);
	});

	test("an opening with no line waits for a mode that shows every opening, then carries no notice field", async () => {
		const ws = workspace("atomic-announce-quiet-");
		await initWorktree(ws);
		stand.restore = () => ({ status: "none" });
		const { session, announced } = await open(ws);
		announceSessionSnapshots(session, { onlyWithNotice: true });
		assert.deepEqual(announced, []);
		announceSessionSnapshots(session);
		assert.deepStrictEqual(announced, [{ type: "snapshot_restored", report: { status: "none" } }]);
	});
});

describe("keeping an open's notice in the transcript once", () => {
	/** A saved session in `ws` with one exchange, and the file it is saved in. */
	async function savedSession(ws: Workspace): Promise<string> {
		const sessionManager = await SessionManager.create(ws.cwd, ws.sessionDir);
		await sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		const file = sessionManager.getSessionFile();
		assert.ok(file !== undefined);
		return file;
	}

	/** Opens the saved session, shows its opening as a mode does, and closes it. */
	async function openSaved(ws: Workspace, sessionManager: SessionManager): Promise<void> {
		const { session } = await open(ws, { sessionManager });
		announceSessionSnapshots(session);
		await session.dispose();
	}

	/** The lines the saved session keeps that say the folder isn't a snapshot worktree, with their anchors. */
	async function keptLines(ws: Workspace, file: string): Promise<string[]> {
		const sessionManager = await SessionManager.open(file, ws.sessionDir);
		const scope = sessionManager.chatRecordScope();
		assert.ok(scope);
		const anchors = ["", ...sessionManager.getEntries().map((entry) => entry.id)];
		const records = await scope.store.read(scope.owner, anchors);
		return records.flatMap(({ anchor, record }) =>
			record.kind === "line" && record.text.includes("not a snapshot worktree") ? [anchor] : [],
		);
	}

	test("a prompt marker kept after the notice at the same point doesn't make the next open keep it again", async () => {
		const ws = workspace("atomic-notice-kept-prompt-marker-");
		stand.elsewhere = null;
		const file = await savedSession(ws);
		await openSaved(ws, await SessionManager.open(file, ws.sessionDir));

		const reopened = await SessionManager.open(file, ws.sessionDir);
		const scope = reopened.chatRecordScope();
		assert.ok(scope);
		await scope.store.append(scope.owner, reopened.getLeafId() ?? "", { kind: "promptBefore", promptId: "p1" });
		await openSaved(ws, reopened);

		assert.equal((await keptLines(ws, file)).length, 1);
	});

	test("a new session keeps the notice of its first open", async () => {
		const ws = workspace("atomic-notice-kept-new-");
		stand.elsewhere = null;
		const sessionManager = await SessionManager.create(ws.cwd, ws.sessionDir);
		await openSaved(ws, sessionManager);
		const file = sessionManager.getSessionFile();
		assert.ok(file !== undefined);
		assert.equal((await keptLines(ws, file)).length, 1);
	});

	test("an error line with the same words after the kept notice doesn't stand for it", async () => {
		const ws = workspace("atomic-notice-kept-error-line-");
		stand.elsewhere = null;
		const file = await savedSession(ws);
		await openSaved(ws, await SessionManager.open(file, ws.sessionDir));

		const reopened = await SessionManager.open(file, ws.sessionDir);
		const scope = reopened.chatRecordScope();
		assert.ok(scope);
		const anchor = reopened.getLeafId() ?? "";
		// An automatic compaction's error is kept as its words alone, whatever they are.
		await scope.store.append(scope.owner, anchor, {
			kind: "line",
			level: "error",
			text: `Warning: ${NOT_A_WORKTREE_NOTICE}`,
		});
		await openSaved(ws, reopened);

		const levels = (await scope.store.read(scope.owner, [anchor])).flatMap(({ record }) =>
			record.kind === "line" && record.text.includes("not a snapshot worktree") ? [record.level] : [],
		);
		assert.deepEqual(levels, ["warning", "error", "warning"]);
	});

	test("when the transcript's lines can't be read, the notice is kept rather than lost", async () => {
		const ws = workspace("atomic-notice-kept-unreadable-");
		stand.elsewhere = null;
		const file = await savedSession(ws);
		const sessionManager = await SessionManager.open(file, ws.sessionDir);
		const scope = sessionManager.chatRecordScope();
		assert.ok(scope);
		vi.spyOn(scope.store, "read").mockRejectedValueOnce(new Error("EIO: i/o error, read"));

		await openSaved(ws, sessionManager);

		assert.equal((await keptLines(ws, file)).length, 1);
	});
});
