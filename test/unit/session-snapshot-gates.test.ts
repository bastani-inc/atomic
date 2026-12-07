import assert from "node:assert/strict";
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AgentSession, type SnapshotSaveReport, snapshotStatus } from "@bastani/atomic";
import { fauxAssistantMessage } from "@bastani/atomic-ai/compat";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { SettingsSchema } from "../../packages/coding-agent/src/core/settings-schema.js";
import { createRpcCommandHandler } from "../../packages/coding-agent/src/modes/rpc/rpc-command-handler.js";
import { moduleDir, readJson } from "../helpers/runtime.js";
import {
	fauxRegistrations,
	initWorktree,
	lastAssistantText,
	newWorkspace,
	openSession,
	openSessions,
	pointerEntries,
	promptWithFileWrite,
	snapshotFoldersUnder,
	storeHead,
	tempDirs,
	type Workspace,
} from "./session-snapshot-gate-fixtures.js";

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
