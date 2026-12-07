import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSession, SessionManager } from "@bastani/atomic";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { getOwnerTaskStore } from "../../packages/coding-agent/src/core/tasks/owner-store.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { sleep } from "../helpers/runtime.js";
import {
	type FauxProviderRegistration,
	fauxRegistrations,
	initWorktree,
	lastAssistantText,
	newWorkspace,
	openSession,
	openSessions,
	pointerEntries,
	promptWithFileWrite,
	SHELL_TOOL,
	snapshotFoldersUnder,
	storeHead,
	tempDirs,
	writeImageBlock,
} from "./session-snapshot-gate-fixtures.js";

const LONG_SLEEP = process.platform === "win32" ? "Start-Sleep -Seconds 120" : "sleep 120";

const SETTLE_WAIT_MS = 10_000;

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
