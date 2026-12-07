import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AgentSession,
	type AgentSessionEvent,
	AuthStorage,
	createAgentSession,
	ModelRuntime,
	SessionManager,
} from "@bastani/atomic";
import { fauxAssistantMessage, fauxText, fauxToolCall, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import {
	announceSessionSnapshots,
	runSessionSnapshotSave,
	setRuntimeSnapshotsOverride,
} from "../../packages/coding-agent/src/core/agent-session-snapshots.js";
import { hostNoticeForEvent } from "../../packages/coding-agent/src/core/host-notices.js";
import {
	baseMetadataObjectKey,
	initSnapshotWorktree,
	prepareSnapshotBase,
	SNAPSHOT_POINTER_CUSTOM_TYPE,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

type SnapshotEvent = Extract<
	AgentSessionEvent,
	{ type: "snapshot_restored" | "snapshot_save_failed" | "snapshot_saved" }
>;

function snapshotEvents(session: AgentSession): SnapshotEvent[] {
	const events: SnapshotEvent[] = [];
	const unsubscribe = session.subscribe((event) => {
		if (
			event.type === "snapshot_restored" ||
			event.type === "snapshot_save_failed" ||
			event.type === "snapshot_saved"
		)
			events.push(event);
	});
	cleanups.push(unsubscribe);
	return events;
}

async function openSession(
	snapshots: Parameters<typeof createAgentSession>[0] extends infer O
		? O extends { snapshots?: infer S }
			? S
			: never
		: never,
) {
	const cwd = makeTempDir("atomic-snap-open-cwd-");
	const agentDir = makeTempDir("atomic-snap-open-agent-");
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: join(agentDir, "models.json"),
	});
	const model = faux.getModel();
	modelRuntime.registerProvider(model.provider, { baseUrl: model.baseUrl, api: model.api, models: [{ ...model }] });
	const created = await createAgentSession({
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
		modelRuntime,
		model,
		tools: ["write"],
		builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		snapshots,
	});
	cleanups.push(() => created.session.dispose());
	return { ...created, cwd, agentDir, faux };
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true }).map(String);
}

describe("worktree snapshots never stop a session from opening, and say each problem once", () => {
	test("snapshots on with S3 storage whose credentials are missing: the session opens and the notice says why", async () => {
		const missingCredentials = join(tmpdir(), "atomic-no-such-credential-file.json");
		const { session, snapshotRestore } = await openSession({
			on: true,
			storage: "s3://example-bucket/worktrees",
			credentialFile: missingCredentials,
		});
		assert.equal(snapshotRestore?.status, "conversation-only", JSON.stringify(snapshotRestore));
		assert.ok(snapshotRestore?.status === "conversation-only");
		assert.equal(snapshotRestore.why, "error");
		assert.equal(snapshotRestore.error?.code, "credentials-missing");

		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		announceSessionSnapshots(session);
		assert.equal(events.length, 1);
		const [opened] = events;
		assert.ok(opened?.type === "snapshot_restored");
		assert.equal(
			opened.notice,
			// This folder was never a snapshot worktree, so there was nothing to restore.
			`Atomic couldn't open this session's snapshots, and this folder isn't a snapshot worktree, so there was nothing to restore and nothing here is saved; the conversation continues with the files as they are. ${snapshotRestore.error?.message}`,
		);
		assert.deepEqual(hostNoticeForEvent(opened, undefined), { level: "warning", text: `Warning: ${opened.notice}` });
	});

	test("snapshots turned on without storage: one notice that names every way to set storage, and turn ends write nothing", async () => {
		const { session, snapshotRestore, cwd, agentDir, faux } = await openSession({ on: true });
		assert.ok(snapshotRestore?.status === "conversation-only", JSON.stringify(snapshotRestore));
		assert.equal(snapshotRestore.why, "no-storage");

		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		assert.equal(events.length, 1);
		const notice = events[0]?.type === "snapshot_restored" ? (events[0].notice ?? "") : "";
		assert.match(
			notice,
			/^Snapshots are turned on by the SDK option snapshots\.on, but no snapshot storage is set, so no snapshots are being saved/,
		);
		for (const surface of [
			/atomic snapshots on --storage <url>/,
			/settings\.json/,
			/--snapshots-storage <url>/,
			/ATOMIC_SNAPSHOTS_STORAGE/,
			/the SDK option snapshots\.storage/,
			/the RPC command set_snapshots/,
			/https:\/\/docs\.bastani\.ai\/worktree-snapshots\/cloud-storage/,
		]) {
			assert.match(notice, surface);
		}

		const agentDirBefore = filesUnder(agentDir);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: join(cwd, "one.txt"), content: "one\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("wrote one")]),
			fauxAssistantMessage([fauxToolCall("write", { path: join(cwd, "two.txt"), content: "two\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("wrote two")]),
		]);
		await session.prompt("write one");
		await session.prompt("write two");

		assert.ok(existsSync(join(cwd, "two.txt")), "the session kept working");
		assert.equal(events.length, 1, JSON.stringify(events.map((event) => event.type)));
		assert.deepEqual(filesUnder(agentDir), agentDirBefore);
		assert.equal(
			session.sessionManager
				.getEntries()
				.some((entry) => entry.type === "custom" && entry.customType === SNAPSHOT_POINTER_CUSTOM_TYPE),
			false,
		);
	});

	test("a turn-end save that keeps failing is reported once per error code until the settings change", async () => {
		const sandbox = createSnapshotSandbox("atomic-snap-open-failing-");
		cleanups.push(removeSnapshotSandboxes);
		const settings = snapshotSettings(sandbox, createMockMount().controller);
		const { session, cwd, agentDir } = await openSession(settings);
		const prepared = await prepareSnapshotBase({
			imageSizeBytes: IMAGE_BYTES,
			snapshots: settings,
			agentDir,
			env: {},
		});
		await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, snapshots: settings, agentDir, env: {} });
		// Every save of this worktree now fails the same way: its base is gone from storage.
		rmSync(join(sandbox.storeDir, baseMetadataObjectKey(prepared.base.baseId)));
		const internal = session as unknown as AgentSessionInternalSurface;
		const events = snapshotEvents(session);

		const first = await runSessionSnapshotSave(internal, { reason: "turn-end", allowWhileTurnFinishing: true });
		const second = await runSessionSnapshotSave(internal, { reason: "turn-end", allowWhileTurnFinishing: true });
		assert.equal(first.saved, false);
		assert.equal(second.saved, false);
		assert.ok(!first.saved && !second.saved);
		assert.equal(first.error.code, "base-unavailable");
		assert.equal(second.error.code, "base-unavailable");

		const failures = events.filter((event) => event.type === "snapshot_save_failed");
		assert.equal(failures.length, 1);
		assert.ok(failures[0]?.type === "snapshot_save_failed");
		assert.equal(
			failures[0].notice,
			`The worktree snapshot was not saved; Atomic tries again after the next turn that changes files: ${first.error.message}`,
		);

		const manual = await runSessionSnapshotSave(internal, { reason: "manual" });
		assert.equal(manual.saved, false);
		assert.equal(events.filter((event) => event.type === "snapshot_save_failed").length, 2);

		setRuntimeSnapshotsOverride.call(session, settings);
		await runSessionSnapshotSave(internal, { reason: "turn-end", allowWhileTurnFinishing: true });
		assert.equal(events.filter((event) => event.type === "snapshot_save_failed").length, 3);
	});

	test("snapshots on with storage in a folder that is not a snapshot worktree: one notice says how to make one", async () => {
		const storageDir = makeTempDir("atomic-snap-open-store-");
		const { session, snapshotRestore } = await openSession({
			on: true,
			storage: pathToFileURL(storageDir).href,
		});
		assert.equal(snapshotRestore?.status, "none", JSON.stringify(snapshotRestore));
		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		assert.equal(events.length, 1);
		const notice = events[0]?.type === "snapshot_restored" ? (events[0].notice ?? "") : "";
		assert.match(notice, /^Snapshots are on, but this folder is not a snapshot worktree, so nothing here is saved\./);
		assert.match(notice, /atomic snapshots base create --repo <url>/);
		assert.match(
			notice,
			/`atomic snapshots init --base <baseId> --worktree <empty-folder>` and open Atomic in that folder\.$/,
		);
	});

	test("snapshots on in a folder that is not a snapshot worktree: turn ends save nothing and add no notice", async () => {
		const storageDir = makeTempDir("atomic-snap-open-store-");
		const checkpoints: string[] = [];
		const { session, cwd, agentDir, faux } = await openSession({
			on: true,
			storage: pathToFileURL(storageDir).href,
			mountController: {
				mount: async () => {},
				unmount: async () => {},
				checkpoint: async (context) => {
					checkpoints.push(context.mountPoint);
					throw new Error("a folder that is not a snapshot worktree has nothing to checkpoint");
				},
			},
		});
		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		assert.equal(events.length, 1);
		const storageBefore = filesUnder(storageDir);
		const agentDirBefore = filesUnder(agentDir);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("write", { path: join(cwd, "one.txt"), content: "one\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("wrote one")]),
			fauxAssistantMessage([fauxToolCall("write", { path: join(cwd, "two.txt"), content: "two\n" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage([fauxText("wrote two")]),
		]);
		await session.prompt("write one");
		await session.prompt("write two");

		assert.ok(existsSync(join(cwd, "two.txt")), "the session kept working");
		assert.deepEqual(
			events.map((event) => event.type),
			["snapshot_restored"],
		);
		assert.deepEqual(checkpoints, []);
		assert.deepEqual(filesUnder(storageDir), storageBefore);
		assert.deepEqual(filesUnder(agentDir), agentDirBefore);
	});

	test("a folder holding a worktree image from an earlier image folder: the notice says so and how to keep or move it", async () => {
		const storageDir = makeTempDir("atomic-snap-open-store-");
		const earlierImages = makeTempDir("atomic-snap-earlier-images-");
		const imagePath = join(earlierImages, `wt-${"a".repeat(24)}`, "worktree.img");
		const { session, snapshotRestore, cwd, agentDir } = await openSession({
			on: true,
			storage: pathToFileURL(storageDir).href,
			mountController: {
				mount: async () => {},
				unmount: async () => {},
				mountedImagePath: async () => imagePath,
			},
		});
		assert.equal(snapshotRestore?.status, "none", JSON.stringify(snapshotRestore));
		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		const notice = events[0]?.type === "snapshot_restored" ? (events[0].notice ?? "") : "";
		assert.ok(
			notice.startsWith(
				`Snapshots are on, but nothing here is saved: ${cwd} is a snapshot worktree whose image is in ${earlierImages}, but snapshots.imageDir is now ${join(agentDir, "snapshot-images")}, so Atomic doesn't save it.`,
			),
			notice,
		);
		assert.match(notice, /`atomic snapshots restore --chain CHAIN_ID --into /u);
	});

	test("a session reopened in a worktree a stopped save left detached mounts it again and says so once, as a restore does", async () => {
		const sandbox = createSnapshotSandbox("atomic-snap-open-detached-");
		cleanups.push(removeSnapshotSandboxes);
		const mock = createMockMount();
		const settings = snapshotSettings(sandbox, mock.controller);
		const common = { snapshots: settings, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const cwd = sandbox.mount("a");
		const chain = "chain-open";
		const init = await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, chain, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		const saved = await saveSnapshot({ cwd, chain, ...common });
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		// The stand-in mount shows the image's files in the folder while it is mounted and keeps them aside while not.
		const held = join(sandbox.root, "image-files");
		mkdirSync(held);
		const mount = mock.controller.mount.bind(mock.controller);
		mock.controller.mount = async (context) => {
			await mount(context);
			for (const name of readdirSync(held)) renameSync(join(held, name), join(context.mountPoint, name));
		};
		writeFileSync(join(cwd, "unsaved.txt"), "not saved yet");
		writeImageBlock(init.imagePath, BLOCK * 7, 0x77);
		// A save detached the image and was killed before it mounted it again: the folder is empty and unmounted.
		for (const name of readdirSync(cwd)) renameSync(join(cwd, name), join(held, name));
		mock.mounted.delete(cwd);

		const created = await createAgentSession({
			cwd,
			agentDir: sandbox.agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
			snapshots: settings,
		});
		cleanups.push(() => created.session.dispose());
		assert.ok(created.snapshotRestore?.status === "current", JSON.stringify(created.snapshotRestore));
		assert.deepEqual(created.snapshotRestore.mountedAgain, { unsavedChanges: true });
		assert.equal(mock.mounted.get(cwd), init.imagePath);
		assert.equal(readFileSync(join(cwd, "unsaved.txt"), "utf8"), "not saved yet");

		const events = snapshotEvents(created.session);
		announceSessionSnapshots(created.session);
		announceSessionSnapshots(created.session);
		assert.deepEqual(
			events.map((event) => (event.type === "snapshot_restored" ? event.notice : event.type)),
			[
				`Mounted ${cwd} again; its unsaved changes are kept (changes since generation 1 of chain ${chain}, base ${prepared.base.baseId}).`,
			],
		);
	});

	test("snapshots off: the session opens without a notice and nothing is written", async () => {
		const { session, snapshotRestore, agentDir } = await openSession({ on: false });
		assert.ok(snapshotRestore?.status === "conversation-only");
		assert.equal(snapshotRestore.why, "snapshots-off");
		const events = snapshotEvents(session);
		announceSessionSnapshots(session);
		assert.equal(events.length, 1);
		assert.equal(events[0]?.type === "snapshot_restored" ? events[0].notice : "unexpected", undefined);
		assert.equal(hostNoticeForEvent(events[0]!, undefined), undefined);
		assert.equal(existsSync(join(agentDir, "snapshot-images")), false);
		assert.equal(existsSync(join(agentDir, "snapshot-cache")), false);
	});

	test("an older 0.10.x settings file that only says enabled: true opens with snapshots off and one notice about the key", async () => {
		const cwd = makeTempDir("atomic-snap-upgrade-cwd-");
		const agentDir = makeTempDir("atomic-snap-upgrade-agent-");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify({ snapshots: { enabled: true } }, null, 2)}\n`);
		const created = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			noTools: "all",
			builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
		});
		cleanups.push(() => created.session.dispose());
		assert.ok(created.snapshotRestore?.status === "conversation-only");
		assert.equal(created.snapshotRestore.why, "snapshots-off");
		const events = snapshotEvents(created.session);
		announceSessionSnapshots(created.session);
		assert.equal(events.length, 1);
		assert.match(
			events[0]?.type === "snapshot_restored" ? (events[0].notice ?? "") : "",
			/^`snapshots\.enabled` is the switch of Atomic 0\.10's older snapshots and no longer turns snapshots on\./,
		);
		const status = await created.session.snapshots.status();
		assert.equal(status.on, false);
		assert.equal(status.active, false);
		assert.deepEqual(
			filesUnder(agentDir).filter((path) => /snapshot/i.test(path)),
			[],
			"no snapshot data written",
		);
	});
});
