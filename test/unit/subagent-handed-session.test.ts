/**
 * #7133: a child's first attempt starts on the session its launcher handed over, a fork it just created or a session it
 * just reopened for a resume, without reading the same history back from the store. Children run through the real
 * in-process runner and a real AgentSession, against a local provider. No network is contacted.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Message } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import type { SessionResume, SessionSnapshot } from "../../packages/coding-agent/src/core/storage/session/types.js";
import { AuthStorage, ModelRuntime } from "../../packages/coding-agent/src/index.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

/** Structural cost, not a slow test: each case builds real parent and child AgentSessions. */
const REAL_CHILD_SESSION_TIMEOUT_MS = 90_000;

/** A session store that counts, by session, how often a session's history is read whole or as its resume window. */
class HistoryReadsStore extends MemorySessionStore {
	readonly reads = new Map<string, number>();
	private count(sessionId: string): void {
		this.reads.set(sessionId, (this.reads.get(sessionId) ?? 0) + 1);
	}
	override load(sessionId: string): Promise<SessionSnapshot> {
		this.count(sessionId);
		return super.load(sessionId);
	}
	override readResume(
		sessionId: string,
		leafId?: string,
		options?: { deferChildRecords: true },
	): Promise<SessionResume> {
		this.count(sessionId);
		return options ? super.readResume(sessionId, leafId, options) : super.readResume(sessionId, leafId);
	}
}

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function usage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function worker(cwd: string): AgentConfig {
	return {
		name: "worker",
		description: "handed session fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(cwd, "worker.md"),
		tools: ["read"],
	};
}

function text(message: Message): string {
	return typeof message.content === "string"
		? message.content
		: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

async function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-handed-session-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const model = { ...getFixtureModel("anthropic", "claude-sonnet-4-5")!, provider: "handed-session" };
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const requests: Message[][] = [];
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "fixture-key",
		models: [model],
		streamSimple: (requestModel, context) => {
			requests.push([...context.messages]);
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "child complete" }],
				api: model.api,
				provider: model.provider,
				model: requestModel.id,
				usage: usage(),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		},
	});
	cleanups.push(() => runtime.unregisterProvider(model.provider));
	const store = new HistoryReadsStore();
	const parentManager = await SessionManager.create(store, cwd);
	const { session: parent } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime: runtime,
		model,
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
		sessionManager: parentManager,
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools: ["read"],
	});
	cleanups.push(() => {
		parent.dispose();
		clearSubagentControls();
	});
	const assistant = (reply: string): AssistantMessage => ({
		role: "assistant",
		content: [{ type: "text", text: reply }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: usage(),
		stopReason: "stop",
		timestamp: Date.now(),
	});
	const run = (
		task: string,
		index: number,
		sessionManager: SessionManager,
		options: { readonly resumeSession?: boolean } = {},
	) =>
		runSingleInProcess(cwd, worker(cwd), task, {
			cwd,
			runId: `handed-session-${index}`,
			index,
			sessionDir: join(cwd, "children"),
			testSession: false,
			currentModel: `${model.provider}/${model.id}`,
			resolveCandidateModel: () => ({ model }),
			getChildSessionOptions: parent.extensionRunner.createContext().getChildSessionOptions,
			sessionManager,
			...options,
		});
	return { cwd, store, parentManager, requests, assistant, run };
}

test(
	"a forked child starts on the session its launch created, without reading that history back from the store",
	async () => {
		const { store, parentManager, requests, assistant, run } = await fixture();
		await parentManager.appendMessage({ role: "user", content: "first question", timestamp: Date.now() });
		await parentManager.appendMessage(assistant("first answer"));
		const forked = await createForkContextResolver(parentManager, "fork").sessionManagerForIndex(0);
		assert.ok(forked);
		const childId = forked.getSessionId();
		store.reads.clear();

		const result = await run("forked task", 0, forked);

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.equal(store.reads.get(childId) ?? 0, 0, "the child's history is not read back from the store");
		assert.equal(requests.length, 1);
		assert.deepEqual(
			requests[0]!.map((message) => `${message.role}:${text(message)}`).filter((line) => !line.startsWith("system")),
			["user:first question", "assistant:first answer", "user:forked task"],
		);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a resumed child continues on the session its restore reopened, reading its history from the store once",
	async () => {
		const { cwd, store, requests, assistant, run } = await fixture();
		const child = await SessionManager.create(store, cwd, { internal: true });
		await child.appendMessage({ role: "user", content: "earlier task", timestamp: Date.now() });
		await child.appendMessage(assistant("earlier answer"));
		const childId = child.getSessionId();
		store.reads.clear();
		const reopened = await SessionManager.open(store, childId, cwd, { history: "tail" });

		const result = await run("next task", 1, reopened, { resumeSession: true });

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.equal(store.reads.get(childId), 1, "only the restore's own open read the child's history");
		const prompted = requests.at(-1)!.map((message) => `${message.role}:${text(message)}`);
		const earlier = prompted.indexOf("user:earlier task");
		assert.ok(earlier >= 0, JSON.stringify(prompted));
		assert.equal(prompted[earlier + 1], "assistant:earlier answer");
		assert.equal(prompted.at(-1), "user:next task");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);
