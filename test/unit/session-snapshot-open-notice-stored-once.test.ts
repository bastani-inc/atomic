import assert from "node:assert/strict";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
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
import { afterEach, describe, test, vi } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
} from "../../packages/coding-agent/src/core/agent-session-runtime.ts";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../packages/coding-agent/src/core/agent-session-services.ts";
import { announceSessionSnapshots } from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { runPrintMode } from "../../packages/coding-agent/src/modes/print-mode.ts";

const IMAGE_BYTES = 16 * 1024 * 1024;
const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
	readonly cwd: string;
	readonly agentDir: string;
	readonly sessionDir: string;
	readonly snapshots: SnapshotSdkOptions;
}

function workspace(prefix: string, mountController?: SnapshotMountController): Workspace {
	const root = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(root);
	const cwd = join(root, "worktree");
	const agentDir = join(root, "agent");
	const sessionDir = join(root, "sessions");
	for (const dir of [cwd, agentDir, sessionDir]) mkdirSync(dir, { recursive: true });
	return {
		cwd,
		agentDir,
		sessionDir,
		snapshots: {
			on: true,
			storage: pathToFileURL(join(root, "store")).toString(),
			baseCacheDir: join(root, "bases"),
			imageDir: join(root, "images"),
			imageSizeBytes: IMAGE_BYTES,
			...(mountController ? { mountController } : {}),
		},
	};
}

async function fauxModel(agentDir: string) {
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const credentials = AuthStorage.inMemory();
	await credentials.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: join(agentDir, "models.json") });
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	return { modelRuntime, model };
}

/** A saved session in the workspace with one exchange, so the conversation has a point to anchor lines to. */
async function savedSession(ws: Workspace): Promise<string> {
	const sessionManager = await SessionManager.create(ws.cwd, ws.sessionDir);
	await sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	const file = sessionManager.getSessionFile();
	assert.ok(file !== undefined);
	return file;
}

/** Opens the saved session through the SDK, as a mode does, and closes it; returns the notices it announced. */
async function openThroughSdk(ws: Workspace, file: string, snapshots: SnapshotSdkOptions = ws.snapshots) {
	const { modelRuntime, model } = await fauxModel(ws.agentDir);
	const { session } = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		modelRuntime,
		model,
		noTools: "all",
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		sessionManager: await SessionManager.open(file, ws.sessionDir),
		snapshots,
	});
	const notices: string[] = [];
	session.subscribe((event) => {
		if (event.type === "snapshot_restored" && event.notice !== undefined) notices.push(event.notice);
	});
	announceSessionSnapshots(session);
	await session.dispose();
	return notices;
}

/** The notice lines the saved session's transcript holds, wherever they are anchored. */
async function storedLines(ws: Workspace, file: string, includes: string): Promise<string[]> {
	const sessionManager = await SessionManager.open(file, ws.sessionDir);
	const scope = sessionManager.chatRecordScope();
	assert.ok(scope, "the session keeps lines");
	const anchors = ["", ...sessionManager.getEntries().map((entry) => entry.id)];
	const records = await scope.store.read(scope.owner, anchors);
	return records.flatMap(({ anchor, record }) =>
		record.kind === "line" && record.text.includes(includes) ? [`${anchor}: ${record.text}`] : [],
	);
}

describe("a notice a session shows when it opens is kept in its transcript once per point and text", () => {
	test("opening the same session again shows the notice each time and keeps one copy of it", async () => {
		const ws = workspace("atomic-notice-once-");
		const file = await savedSession(ws);

		for (let open = 0; open < 3; open++) {
			const notices = await openThroughSdk(ws, file);
			assert.equal(notices.length, 1, `open ${open + 1} shows it`);
			assert.match(notices[0]!, /not a snapshot worktree/u);
		}

		assert.equal((await storedLines(ws, file, "not a snapshot worktree")).length, 1);
	});

	test("a different notice is kept again, and so is the same notice after a turn moved the conversation on", async () => {
		const ws = workspace("atomic-notice-changed-");
		const file = await savedSession(ws);

		await openThroughSdk(ws, file);
		// Without storage the notice says something else.
		await openThroughSdk(ws, file, { on: true });
		await openThroughSdk(ws, file, { on: true });
		assert.equal((await storedLines(ws, file, "not a snapshot worktree")).length, 1);
		assert.equal((await storedLines(ws, file, "no-storage")).length, 1);

		const moved = await SessionManager.open(file, ws.sessionDir);
		await moved.appendMessage({ role: "user", content: "a turn later", timestamp: 2 });
		await openThroughSdk(ws, file, { on: true });
		const kept = await storedLines(ws, file, "no-storage");
		assert.equal(kept.length, 2, kept.join("\n"));
		assert.notEqual(kept[0]!.split(":")[0], kept[1]!.split(":")[0], "one copy at each point");
	});

	test("files written into a released worktree's folder are reported on every open and kept once", async () => {
		const ws = workspace("atomic-notice-released-", fileMountController());
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: ws.snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		await initSnapshotWorktree({
			cwd: ws.cwd,
			baseId: prepared.base.baseId,
			chain: "c1",
			snapshots: ws.snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		const released = await saveSnapshot({
			cwd: ws.cwd,
			chain: "c1",
			reason: "release",
			snapshots: ws.snapshots,
			agentDir: ws.agentDir,
			env: {},
		});
		assert.equal(released.saved, true, released.saved ? "" : released.error.message);
		writeFileSync(join(ws.cwd, "notes.txt"), "written after the release\n");
		const file = await savedSession(ws);

		for (let open = 0; open < 2; open++) {
			const notices = await openThroughSdk(ws, file);
			assert.equal(notices.length, 1);
			assert.match(notices[0]!, /written after the worktree was released/u);
		}

		assert.equal((await storedLines(ws, file, "written after the worktree was released")).length, 1);
	});

	test("`atomic -p --continue` prints the notice on every run and keeps one copy", async () => {
		const ws = workspace("atomic-notice-print-");
		writeFileSync(
			join(ws.agentDir, "settings.json"),
			JSON.stringify({ snapshots: { on: true, storage: ws.snapshots.storage, imageDir: ws.snapshots.imageDir } }),
		);
		const file = await savedSession(ws);
		const { modelRuntime, model } = await fauxModel(ws.agentDir);
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			agentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime,
				resourceLoaderOptions: { noSkills: true, noPromptTemplates: true, noThemes: true },
			});
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
				services,
				diagnostics: services.diagnostics,
			};
		};

		for (let run = 0; run < 2; run++) {
			const runtime = await createAgentSessionRuntime(createRuntime, {
				cwd: ws.cwd,
				agentDir: ws.agentDir,
				sessionManager: await SessionManager.open(file, ws.sessionDir),
			});
			const printed: string[] = [];
			const stderr = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
				printed.push(parts.join(" "));
			});
			try {
				await runPrintMode(runtime, { mode: "text", messages: [] });
			} finally {
				stderr.mockRestore();
				await runtime.dispose();
			}
			assert.equal(
				printed.filter((line) => line.startsWith("Warning: ") && line.includes("not a snapshot worktree")).length,
				1,
				`run ${run + 1}: ${printed.join("\n")}`,
			);
		}

		assert.equal((await storedLines(ws, file, "not a snapshot worktree")).length, 1);
	});
});
