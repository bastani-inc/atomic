import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Model } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.ts";
import { createAgentSession } from "../src/core/sdk.js";
import { SessionManager } from "../src/core/session-manager.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { AuthStorage, ModelRuntime } from "../src/index.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function newSession(
	withModel: boolean,
	maxDepth?: number,
	prepare?: (manager: SessionManager) => Promise<SessionManager>,
) {
	const cwd = mkdtempSync(join(tmpdir(), "sdk-start-state-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const model: Model<"anthropic-messages"> = {
		...getFixtureModel("anthropic", "claude-sonnet-4-5")!,
		provider: "start-state-fixture",
		reasoning: true,
	};
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	if (withModel) {
		runtime.registerProvider(model.provider, {
			api: model.api,
			baseUrl: model.baseUrl,
			apiKey: "fixture-key",
			models: [model],
		});
		cleanups.push(() => runtime.unregisterProvider(model.provider));
	}
	const created = await SessionManager.create(cwd, join(cwd, "sessions"));
	const sessionManager = prepare ? await prepare(created) : created;
	const store = sessionManager.getSessionStore();
	const writes: string[][] = [];
	const append = store.append.bind(store);
	store.append = (sessionId, entries, options) => {
		writes.push(entries.map((entry) => entry.type));
		return append(sessionId, entries, options);
	};
	const { session } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime: runtime,
		...(withModel ? { model } : {}),
		thinkingLevel: "high",
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, subagents: { maxDepth } }),
		sessionManager,
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools: ["read"],
	});
	cleanups.push(() => session.dispose());
	return { session, sessionManager, writes, model };
}

test("a session pins the depth at startup, before any delegation, and reopens with that limit", async () => {
	const { session, sessionManager } = await newSession(true, 5);
	session.settingsManager.applyOverrides({ subagents: { maxDepth: 1 } });
	assert.equal(sessionManager.getSubagentMaxDepth(), 5);
	await session.reload();
	assert.equal(sessionManager.getSubagentMaxDepth(), 5);
	const reopened = await SessionManager.open(
		sessionManager.getSessionStore(),
		sessionManager.getSessionId(),
		sessionManager.getCwd(),
	);
	assert.equal(reopened.getSubagentMaxDepth(), 5);
	const next = await newSession(true, 1);
	assert.equal(next.sessionManager.getSubagentMaxDepth(), 1);
});

test.each(["chat", "fork"])("a new SDK %s with initial messages pins the configured depth (#8196)", async (kind) => {
	const { sessionManager } = await newSession(true, 6, async (manager) => {
		if (kind === "fork") await manager.pinSubagentMaxDepth(2);
		const leaf = await manager.appendMessage({ role: "user", content: "initial context", timestamp: 1 });
		if (kind === "fork") await manager.createBranchedSession(leaf);
		return manager;
	});
	assert.equal(sessionManager.getSubagentMaxDepth(), 6);
});

test.each(["empty chat", "fork"])("reopening an unpinned %s keeps direct delegation only (#8196)", async (kind) => {
	const { sessionManager, writes } = await newSession(true, 6, async (manager) => {
		if (kind === "fork") {
			const leaf = await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
			await manager.createBranchedSession(leaf);
		}
		return SessionManager.open(manager.getSessionStore(), manager.getSessionId(), manager.getCwd());
	});
	assert.equal(sessionManager.getSubagentMaxDepth(), 1);
	assert.ok(!writes.flat().includes("custom"));
});

test("reopening an unpinned session preserves direct delegation only, without a migration", async () => {
	const original = SessionManager.inMemory();
	await original.appendThinkingLevelChange("off");
	const reopened = await SessionManager.open(original.getSessionStore(), original.getSessionId(), original.getCwd());
	await reopened.pinSubagentMaxDepth(6);
	assert.equal(reopened.getSubagentMaxDepth(), 1);
	assert.deepEqual(reopened.getEntries(), original.getEntries());
});

test("a new session records the model and thinking level it starts on in one write (#4319)", async () => {
	const { session, sessionManager, writes, model } = await newSession(true);
	assert.deepEqual(writes, [["model_change", "thinking_level_change", "custom"]]);
	const [modelChange, thinkingChange] = sessionManager.getEntries();
	assert.ok(modelChange?.type === "model_change");
	assert.equal(modelChange.provider, model.provider);
	assert.equal(modelChange.modelId, model.id);
	assert.ok(thinkingChange?.type === "thinking_level_change");
	assert.equal(thinkingChange.thinkingLevel, session.thinkingLevel);
	assert.equal(thinkingChange.parentId, modelChange.id);
});

test("a new session with no model records its thinking level and depth limit together (#4319)", async () => {
	const { sessionManager, writes } = await newSession(false);
	assert.deepEqual(writes, [["thinking_level_change", "custom"]]);
	assert.equal(sessionManager.getSubagentMaxDepth(), 3);
});
