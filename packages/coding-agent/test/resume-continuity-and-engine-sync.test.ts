import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { resolveSessionStore } from "../src/core/session-storage.js";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.js";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { LegacySessionStore } from "../src/core/storage/session/legacy-session-store.js";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.js";
import { findMostRecentResumable, isResumableSessionSummary } from "../src/core/storage/session/session-summary.js";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.js";
import type { SessionRecordHeader, SessionStore } from "../src/core/storage/session/types.js";
import { createSessionManager } from "../src/main-session.ts";
import { quoteIfNeeded } from "../src/modes/interactive/chat-input-actions.ts";
import { formatResumeCommand } from "../src/modes/interactive/interactive-mode-helpers.ts";
import { IsolatedInteractiveRuntime, isNewerEngineSession } from "../src/modes/interactive-engine/isolated-runtime.js";
import {
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineMessage,
} from "../src/modes/interactive-engine/protocol.ts";
import type { RpcSessionState } from "../src/modes/rpc/rpc-types.ts";
import {
	readInteractiveEngineBootstrap,
	removeOwnedInteractiveEngineBootstrapAsync,
	writeInteractiveEngineBootstrapAsync,
} from "../src/utils/interactive-engine-bootstrap.ts";
import { createHarness, type Harness } from "./suite/harness.js";
import { userMsg } from "./utilities.js";

const tempDirs: string[] = [];
const cleanups: Array<() => void | Promise<void>> = [];
const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
});

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setStdoutIsTTY(value: boolean): void {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value });
}

function makeHeader(id: string, cwd: string, createdAt: string): SessionRecordHeader {
	return { id, version: 4, createdAt, cwd };
}

async function openBackend(kind: "memory" | "jsonl" | "sqlite" | "legacy", root: string): Promise<SessionStore> {
	if (kind === "memory") {
		const store = new MemorySessionStore();
		cleanups.push(() => store.close());
		return store;
	}
	if (kind === "jsonl") {
		const store = await JsonlSessionStore.open(join(root, "jsonl-sessions"), { exactDirectory: true });
		cleanups.push(() => store.close());
		return store;
	}
	if (kind === "sqlite") {
		const db = await openNodeSqliteDatabase(join(root, "sessions.sqlite"));
		const store = await SqlSessionStore.open(db);
		cleanups.push(async () => {
			await store.close();
			await db.close();
		});
		return store;
	}
	const dbPath = join(root, "legacy-default.sqlite");
	const db = await openNodeSqliteDatabase(dbPath);
	const inner = await SqlSessionStore.open(db);
	const store = new LegacySessionStore(inner, {
		legacyDirectory: join(root, "legacy-jsonl"),
		databasePath: dbPath,
	});
	cleanups.push(async () => {
		await store.close();
		await db.close();
	});
	return store;
}

describe("preferResumable continueRecent and findMostRecent", () => {
	test.each(["memory", "jsonl", "sqlite", "legacy"] as const)(
		"%s store skips newer 0-message sessions for --continue while keeping default findMostRecent semantics",
		async (kind) => {
			const root = makeTempDir(`atomic-resume-prefer-${kind}-`);
			const cwd = join(root, "project");
			const store = await openBackend(kind, root);

			await store.create(makeHeader("older-chat", cwd, "2026-11-28T08:00:00.000Z"), [
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: "2026-11-28T11:52:00.000Z",
					message: {
						role: "user",
						content: [{ type: "text", text: "real conversation" }],
						timestamp: 1795866720000,
					},
				},
			]);
			await store.create(makeHeader("newer-empty", cwd, "2026-11-28T17:09:23.726Z"), [
				{
					type: "model_change",
					id: "mc1",
					parentId: null,
					timestamp: "2026-11-28T17:09:24.000Z",
					provider: "anthropic",
					modelId: "claude-sonnet-4-5",
				},
			]);

			const rawLatest = await store.findMostRecent({ cwd });
			assert.equal(rawLatest?.id, "newer-empty");

			const preferred = await store.findMostRecent({ cwd, preferResumable: true });
			assert.equal(preferred?.id, "older-chat");

			const continued = await SessionManager.continueRecent(store, cwd);
			assert.equal(continued.getSessionId(), "older-chat");

			const cliContinued = await createSessionManager(
				parseArgs(["--continue"]),
				cwd,
				undefined,
				SettingsManager.inMemory(),
				store,
			);
			assert.equal(cliContinued.getSessionId(), "older-chat");
		},
	);

	test.each(["memory", "jsonl", "sqlite"] as const)(
		"%s store treats named and summarized 0-message sessions as resumable and falls back when all are empty",
		async (kind) => {
			const root = makeTempDir(`atomic-resume-fallback-${kind}-`);
			const cwd = join(root, "project");
			const store = await openBackend(kind, root);

			await store.create(makeHeader("empty-old", cwd, "2026-11-28T10:00:00.000Z"), []);
			await store.create(makeHeader("empty-new", cwd, "2026-11-28T12:00:00.000Z"), []);

			const fallback = await store.findMostRecent({ cwd, preferResumable: true });
			assert.equal(fallback?.id, "empty-new");

			await store.append(
				"empty-old",
				[
					{
						type: "session_info",
						id: "info-1",
						parentId: null,
						timestamp: "2026-11-28T10:01:00.000Z",
						name: "Named session",
					},
				],
				{ expectSeq: 0 },
			);

			const namedWinner = await store.findMostRecent({ cwd, preferResumable: true });
			assert.equal(namedWinner?.id, "empty-old");
			assert.equal(isResumableSessionSummary(namedWinner!), true);
		},
	);

	test("SQLite findMostRecent preferResumable matches JS fallback with non-canonical timestamps", async () => {
		const root = makeTempDir("atomic-resume-noncanon-");
		const cwd = join(root, "project");
		const store = await openBackend("sqlite", root);

		await store.create(makeHeader("chat-older", cwd, "2026-11-28T08:00+00:00"), [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-28T09:00+00:00",
				message: {
					role: "user",
					content: [{ type: "text", text: "non-canonical chat" }],
					timestamp: Date.parse("2026-11-28T09:00:00Z"),
				},
			},
		]);
		await store.create(makeHeader("empty-newer", cwd, "2026-11-28T17:09:23+00:00"), []);

		const winner = await store.findMostRecent({ cwd, preferResumable: true });
		assert.equal(winner?.id, "chat-older");
	});

	test("findMostRecentResumable falls back to store.list when a custom store ignores preferResumable", async () => {
		const inner = new MemorySessionStore();
		cleanups.push(() => inner.close());
		const cwd = "/custom-project";
		await inner.create(makeHeader("real-chat", cwd, "2026-11-28T08:00:00.000Z"), [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-11-28T08:01:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1795852860000 },
			},
		]);
		await inner.create(makeHeader("empty-latest", cwd, "2026-11-28T17:00:00.000Z"), []);

		const customStore: SessionStore = {
			descriptor: inner.descriptor,
			create: (h, e) => inner.create(h, e),
			append: (id, e, o) => inner.append(id, e, o),
			replace: (id, h, e, o) => inner.replace(id, h, e, o),
			load: (id) => inner.load(id),
			readHeader: (id) => inner.readHeader(id),
			delete: (id) => inner.delete(id),
			list: (q) => inner.list(q),
			// Intentionally ignores query.preferResumable to simulate a third-party store.
			findMostRecent: (q) => inner.findMostRecent({ cwd: q.cwd, includeInternal: q.includeInternal }),
			close: () => inner.close(),
		};

		const winner = await findMostRecentResumable(customStore, { cwd });
		assert.equal(winner?.id, "real-chat");
	});
});

describe("IsolatedInteractiveRuntime engine_session_changed sync and formatResumeCommand", () => {
	function createFakeEngineClient(initial: { sessionId: string; sessionLocation?: string; cwd: string }) {
		let generation = 1;
		let current = { ...initial };
		const messageListeners: Array<(message: InteractiveEngineMessage) => void> = [];
		const eventListeners: Array<(event: unknown) => void> = [];
		const generationEndListeners: Array<(event: unknown) => void> = [];
		let pendingGetState: PromiseWithResolvers<RpcSessionState> | undefined;
		let pendingSwitch: PromiseWithResolvers<{ cancelled: boolean }> | undefined;
		const restartCalls: Array<{ sessionId: string | undefined; cwd?: string; sessionDirectory?: string }> = [];

		const makeState = (): RpcSessionState => ({
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			sessionId: current.sessionId,
			...(current.sessionLocation ? { sessionLocation: current.sessionLocation } : {}),
			autoCompactionEnabled: true,
			compaction: { state: "idle" },
			backgroundCompactionEnabled: true,
			backgroundCompactionThresholdPercent: 75,
			messageCount: 0,
			pendingMessageCount: 0,
			queuedMessagesPaused: false,
		});

		const client = {
			getGeneration: () => generation,
			onEvent: (listener: (event: unknown) => void) => {
				eventListeners.push(listener);
				return () => {};
			},
			onInteractiveEngineMessage: (listener: (message: InteractiveEngineMessage) => void) => {
				messageListeners.push(listener);
				return () => {};
			},
			onGenerationEnded: (listener: (event: unknown) => void) => {
				generationEndListeners.push(listener);
				return () => {};
			},
			onExtensionUIRequest: () => () => {},
			getState: async () => {
				if (pendingGetState) return pendingGetState.promise;
				return makeState();
			},
			getCommands: async () => [],
			requestInternal: async (command: { type: string }) => {
				if (command.type === "get_available_models") return { models: [], scopedModels: [] };
				if (command.type === "get_commands") return { commands: [] };
				return { cancelled: false };
			},
			switchSession: async (sessionId: string) => {
				current = { ...current, sessionId };
				if (pendingSwitch) return pendingSwitch.promise;
				return { cancelled: false };
			},
			announceExplicitQuit: async () => true,
			stop: async () => {},
			restart: async (sessionId: string | undefined, options?: { cwd?: string; sessionDirectory?: string }) => {
				restartCalls.push({ sessionId, cwd: options?.cwd, sessionDirectory: options?.sessionDirectory });
				generation += 1;
				if (sessionId !== undefined) current = { ...current, sessionId };
			},
		};

		return {
			client,
			restartCalls,
			emitMessage: (message: InteractiveEngineMessage) => {
				for (const listener of [...messageListeners]) listener(message);
			},
			setEngineState: (next: { sessionId: string; sessionLocation?: string; cwd?: string }) => {
				current = { ...current, ...next };
			},
			holdGetState: () => {
				pendingGetState = Promise.withResolvers<RpcSessionState>();
				const held = pendingGetState;
				return {
					resolveWithCurrent: () => {
						const state = makeState();
						pendingGetState = undefined;
						held.resolve(state);
					},
					resolveWith: (state: RpcSessionState) => {
						pendingGetState = undefined;
						held.resolve(state);
					},
				};
			},
			holdSwitch: () => {
				pendingSwitch = Promise.withResolvers<{ cancelled: boolean }>();
				const held = pendingSwitch;
				return {
					resolve: (value: { cancelled: boolean }) => {
						pendingSwitch = undefined;
						held.resolve(value);
					},
				};
			},
		};
	}

	async function setupSqliteIsolatedHost() {
		const root = makeTempDir("atomic-isolated-sync-");
		const dbPath = join(root, "sessions.sqlite");
		const store = await resolveSessionStore(root, { sessionStore: { kind: "sqlite", path: dbPath } });
		cleanups.push(() => store.close());

		const s1 = await SessionManager.create(store, root, { id: "session-1" });
		const s2 = await SessionManager.create(store, root, { id: "session-2" });
		const s3 = await SessionManager.create(store, root, { id: "session-3" });
		await s1.appendMessage(userMsg("first"));
		await s2.appendMessage(userMsg("second"));
		await s3.appendMessage(userMsg("third"));

		const firstHarness = await createHarness({ sessionManager: s1, cwd: root });
		cleanups.push(() => firstHarness.cleanup());
		const servicesFor = (harness: Harness) => ({
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			settingsManager: harness.settingsManager,
			modelRegistry: harness.session.modelRegistry,
			resourceLoader: harness.session.resourceLoader,
		});

		const fake = createFakeEngineClient({ sessionId: "session-1", cwd: root });
		const localRuntime = new AgentSessionRuntime(
			firstHarness.session,
			servicesFor(firstHarness) as never,
			async () => {
				throw new Error("unused local runtime factory");
			},
		);

		const createdMirrors: string[] = [];
		const runtime = new IsolatedInteractiveRuntime(
			localRuntime,
			async ({ sessionManager }) => {
				createdMirrors.push(sessionManager.getSessionId());
				const next = await createHarness({ sessionManager, cwd: root });
				cleanups.push(() => next.cleanup());
				return { session: next.session, services: servicesFor(next), diagnostics: [] } as never;
			},
			fake.client as never,
		);
		cleanups.push(() => runtime.dispose());

		return { root, dbPath, store, runtime, fake, createdMirrors };
	}

	async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	test("protocol round-trips engine_session_changed frames", () => {
		const line = serializeInteractiveEngineMessage({
			type: "engine_session_changed",
			seq: 3,
			sessionId: "sess-abc",
			sessionLocation: "/tmp/s.jsonl",
			cwd: "/work",
		}).trim();
		assert.deepEqual(parseInteractiveEngineMessage(line), {
			type: "engine_session_changed",
			seq: 3,
			sessionId: "sess-abc",
			sessionLocation: "/tmp/s.jsonl",
			cwd: "/work",
		});
		assert.equal(
			parseInteractiveEngineMessage(JSON.stringify({ type: "engine_session_changed", seq: -1, sessionId: "x" })),
			undefined,
		);
		assert.equal(isNewerEngineSession(1, 2, 1, 2), false);
		assert.equal(isNewerEngineSession(1, 2, 1, 3), true);
		assert.equal(isNewerEngineSession(1, 5, 2, 0), true);
		assert.equal(isNewerEngineSession(2, 0, 1, 99), false);
	});

	test("extension-initiated engine_session_changed syncs host mirror and formatResumeCommand", async () => {
		setStdoutIsTTY(true);
		const { root, dbPath, runtime, fake } = await setupSqliteIsolatedHost();
		await runtime.initializeFromEngine();
		assert.equal(runtime.session.sessionManager.getSessionId(), "session-1");

		fake.setEngineState({ sessionId: "session-2" });
		fake.emitMessage({ type: "engine_extension_ui_reset" });
		fake.emitMessage({ type: "engine_session_changed", seq: 1, sessionId: "session-2", cwd: root });

		await waitUntil(() => runtime.session.sessionManager.getSessionId() === "session-2");

		const command = await formatResumeCommand(runtime.session.sessionManager, "linux", runtime);
		assert.equal(command, `atomic --session-store ${quoteIfNeeded(dbPath)} --session session-2`);
	});

	test("deliberate quit racing an in-flight switch formats the settled engine session ID", async () => {
		setStdoutIsTTY(true);
		const { root, dbPath, runtime, fake } = await setupSqliteIsolatedHost();
		await runtime.initializeFromEngine();

		const heldSwitch = fake.holdSwitch();
		const switching = runtime.switchSession("session-2").catch(() => ({ cancelled: true }));

		// Engine commits the switch and emits engine_session_changed while host quits before super.switchSession runs.
		const disposing = runtime.dispose();
		fake.emitMessage({ type: "engine_session_changed", seq: 1, sessionId: "session-2", cwd: root });
		heldSwitch.resolve({ cancelled: false });
		await disposing;
		await switching;

		assert.equal(runtime.session.sessionManager.getSessionId(), "session-1");
		const command = await formatResumeCommand(runtime.session.sessionManager, "linux", runtime);
		assert.equal(command, `atomic --session-store ${quoteIfNeeded(dbPath)} --session session-2`);
	});

	test("stale getState snapshot during initializeFromEngine never overwrites a newer engine_session_changed", async () => {
		const { root, runtime, fake } = await setupSqliteIsolatedHost();
		await runtime.initializeFromEngine();

		const heldState = fake.holdGetState();
		const staleState: RpcSessionState = {
			thinkingLevel: "off",
			isStreaming: false,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			sessionId: "session-1",
			autoCompactionEnabled: true,
			compaction: { state: "idle" },
			backgroundCompactionEnabled: true,
			backgroundCompactionThresholdPercent: 75,
			messageCount: 0,
			pendingMessageCount: 0,
			queuedMessagesPaused: false,
		};
		const initPromise = runtime.initializeFromEngine();

		// While getState() is in flight with session-1, engine advances to session-2 then session-3.
		fake.setEngineState({ sessionId: "session-3" });
		fake.emitMessage({ type: "engine_session_changed", seq: 1, sessionId: "session-2", cwd: root });
		fake.emitMessage({ type: "engine_session_changed", seq: 2, sessionId: "session-3", cwd: root });
		heldState.resolveWith(staleState);
		await initPromise;

		await waitUntil(() => runtime.session.sessionManager.getSessionId() === "session-3");
		assert.equal(runtime.getSettledResumeTarget()?.sessionId, "session-3");
	});

	test("engine crash recovery restarts on the latest settled engine session instead of a stale mirror", async () => {
		const { root, runtime, fake } = await setupSqliteIsolatedHost();
		await runtime.initializeFromEngine();

		// Simulate engine switch to session-2 while a host switch holds off mirror sync.
		const heldSwitch = fake.holdSwitch();
		const switchPromise = runtime.switchSession("session-2").catch(() => ({ cancelled: true }));
		fake.setEngineState({ sessionId: "session-2" });
		fake.emitMessage({ type: "engine_session_changed", seq: 1, sessionId: "session-2", cwd: root });
		assert.equal(runtime.session.sessionManager.getSessionId(), "session-1");

		// Trigger EngineHealthController recovery directly through abortAndRecover / restart path.
		const health = (runtime as unknown as { health: { recover: (reason: string) => Promise<void> } }).health;
		await health.recover("test crash");
		heldSwitch.resolve({ cancelled: true });
		await switchPromise;

		assert.equal(fake.restartCalls.length, 1);
		assert.equal(fake.restartCalls[0]?.sessionId, "session-2");
		await waitUntil(() => runtime.session.sessionManager.getSessionId() === "session-2");
	});
});

describe("startup model_change and thinking_level_change deduplication", () => {
	test("reopening a 0-message session with the same model and thinking level appends no duplicate entries", async () => {
		const root = makeTempDir("atomic-dedup-startup-");
		const store = new MemorySessionStore();
		cleanups.push(() => store.close());
		const settingsManager = SettingsManager.inMemory();
		const testModel = {
			id: "test-model-1",
			name: "Test Model 1",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "https://api.example.test",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 8_192,
		} as const;
		const alternateModel = {
			...testModel,
			id: "test-model-2",
			name: "Test Model 2",
		} as const;

		const manager1 = await SessionManager.create(store, root, { id: "zero-msg" });
		const first = await createAgentSession({
			cwd: root,
			agentDir: root,
			sessionManager: manager1,
			settingsManager,
			model: testModel as never,
			thinkingLevel: "high",
		});
		cleanups.push(() => first.session.dispose());
		const entriesAfterCreate = (await store.load("zero-msg")).entries;
		assert.equal(entriesAfterCreate.filter((entry) => entry.type === "model_change").length, 1);
		assert.equal(entriesAfterCreate.filter((entry) => entry.type === "thinking_level_change").length, 1);

		const manager2 = await SessionManager.open(store, "zero-msg");
		const second = await createAgentSession({
			cwd: root,
			agentDir: root,
			sessionManager: manager2,
			settingsManager,
			model: testModel as never,
			thinkingLevel: "high",
		});
		cleanups.push(() => second.session.dispose());

		const afterSameReopen = (await store.load("zero-msg")).entries;
		assert.equal(
			afterSameReopen.filter((entry) => entry.type === "model_change").length,
			1,
			`unexpected model_change entries: ${JSON.stringify(afterSameReopen.map((e) => e.type))}`,
		);
		assert.equal(
			afterSameReopen.filter((entry) => entry.type === "thinking_level_change").length,
			1,
			`unexpected thinking_level_change entries: ${JSON.stringify(afterSameReopen.map((e) => e.type))}`,
		);

		const manager3 = await SessionManager.open(store, "zero-msg");
		const third = await createAgentSession({
			cwd: root,
			agentDir: root,
			sessionManager: manager3,
			settingsManager,
			model: alternateModel as never,
			thinkingLevel: "high",
		});
		cleanups.push(() => third.session.dispose());

		const afterChangedModel = (await store.load("zero-msg")).entries;
		assert.equal(afterChangedModel.filter((entry) => entry.type === "model_change").length, 2);
		assert.equal(afterChangedModel.filter((entry) => entry.type === "thinking_level_change").length, 1);

		const manager4 = await SessionManager.open(store, "zero-msg");
		const fourth = await createAgentSession({
			cwd: root,
			agentDir: root,
			sessionManager: manager4,
			settingsManager,
			model: alternateModel as never,
			thinkingLevel: "low",
		});
		cleanups.push(() => fourth.session.dispose());

		const afterChangedThinking = (await store.load("zero-msg")).entries;
		assert.equal(afterChangedThinking.filter((entry) => entry.type === "model_change").length, 2);
		assert.equal(afterChangedThinking.filter((entry) => entry.type === "thinking_level_change").length, 2);
	});
});

describe("interactive engine bootstrap sessionCwdOverride", () => {
	test("round-trips sessionCwdOverride through the protected bootstrap file", async () => {
		const handle = await writeInteractiveEngineBootstrapAsync({
			hostPid: process.pid,
			guardFile: "/tmp/guard",
			sessionCwdOverride: "/tmp/fallback-cwd",
		});
		try {
			const record = readInteractiveEngineBootstrap(handle.path);
			assert.equal(record?.sessionCwdOverride, "/tmp/fallback-cwd");
		} finally {
			await removeOwnedInteractiveEngineBootstrapAsync(handle);
		}
	});
});
