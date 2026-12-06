/**
 * #7133: what starting a subagent costs, in the work that grows with load and with history: the reads of the child's
 * history that start, and the saves of the child's session that complete, before its first model request. Each save
 * waits for the session database's single writer, which is busy when many subagents run, and each read grows with the
 * child's history.
 *
 * A new, a forked and a resumed child run through the real in-process runner and a real AgentSession, against a local
 * provider, on a store that records both. Each session's `session_start` names it and records an Intercom id, as
 * Intercom does for a subagent. The budgets are the counts this code reaches; a change that adds a read or a save
 * before the first request fails here and names the start kind.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.js";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import type {
	SessionResume,
	SessionSnapshot,
	SessionWriteOptions,
} from "../../packages/coding-agent/src/core/storage/session/types.js";
import { AuthStorage, ModelRuntime } from "../../packages/coding-agent/src/index.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { createForkContextResolver } from "../../packages/subagents/src/shared/fork-context.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

/** Structural cost, not a slow test: each case builds real parent and child AgentSessions. */
const REAL_CHILD_SESSION_TIMEOUT_MS = 120_000;

/** Turns of the history a fork inherits and a resumed child holds. */
const HISTORY_TURNS = 150;

/**
 * How many reads of the child's history may start, and saves of its session complete, before its first request. The
 * entries setup writes (model, thinking level, name, Intercom id) take one save; the prompt's system update and its
 * user message take one each, and a resumed child's prompt has no system update.
 */
const BUDGET = {
	new: { historyReads: 0, saves: 3 },
	fork: { historyReads: 0, saves: 3 },
	resume: { historyReads: 0, saves: 2 },
} as const;

type StartKind = keyof typeof BUDGET;

/** A session store that records when each read of a session's history starts and each save completes. */
class StartCostStore extends MemorySessionStore {
	readonly historyReads: { readonly sessionId: string; readonly at: number }[] = [];
	readonly saves: { readonly sessionId: string; readonly at: number; readonly types: readonly string[] }[] = [];
	private countRead(sessionId: string): void {
		this.historyReads.push({ sessionId, at: performance.now() });
	}
	override load(sessionId: string): Promise<SessionSnapshot> {
		this.countRead(sessionId);
		return super.load(sessionId);
	}
	override readResume(
		sessionId: string,
		leafId?: string,
		options?: { deferChildRecords: true },
	): Promise<SessionResume> {
		this.countRead(sessionId);
		return options ? super.readResume(sessionId, leafId, options) : super.readResume(sessionId, leafId);
	}
	override async append(sessionId: string, entries: readonly SessionEntry[], options: SessionWriteOptions) {
		const result = await super.append(sessionId, entries, options);
		this.saves.push({ sessionId, at: performance.now(), types: entries.map((entry) => entry.type) });
		return result;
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
		description: "start cost fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(cwd, "worker.md"),
		tools: ["read"],
	};
}

async function fixture() {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-start-cost-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const model = { ...getFixtureModel("anthropic", "claude-sonnet-4-5")!, provider: "start-cost" };
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	/** When each request was made, by the text of its last user message. */
	const requests = new Map<string, number>();
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "fixture-key",
		models: [model],
		streamSimple: (requestModel, context) => {
			const last = context.messages.findLast((message) => message.role === "user");
			const text = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
			if (!requests.has(text)) requests.set(text, performance.now());
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "done" }],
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
	const store = new StartCostStore();
	const parentManager = await SessionManager.create(store, cwd);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
	// Every session, the children too, names itself and records the Intercom id it registered under as it starts.
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: join(cwd, "agent"),
		settingsManager,
		extensionFactories: [
			(atomic) => {
				atomic.on("session_start", async (_event, ctx) => {
					await atomic.setSessionName("worker");
					await atomic.appendEntry("intercom_session_identity", {
						sessionId: ctx.sessionManager.getSessionId(),
						intercomSessionId: "worker-peer",
					});
				});
			},
		],
	});
	await resourceLoader.reload();
	const { session: parent } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime: runtime,
		model,
		settingsManager,
		sessionManager: parentManager,
		resourceLoader,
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
	const history = async (manager: SessionManager) => {
		for (let turn = 0; turn < HISTORY_TURNS; turn++) {
			await manager.appendMessage({ role: "user", content: `question ${turn}`, timestamp: Date.now() });
			await manager.appendMessage(assistant(`answer ${turn} ${"x".repeat(2_000)}`));
		}
	};
	let childSessionId: string | undefined;
	const run = (task: string, index: number, options: { sessionManager?: SessionManager; resumeSession?: boolean }) =>
		runSingleInProcess(cwd, worker(cwd), task, {
			onChildSession: (session) => {
				childSessionId = session.sessionId;
			},
			cwd,
			runId: `start-cost-${index}`,
			index,
			sessionDir: join(cwd, "children"),
			...(options.sessionManager === undefined ? { sessionStore: store } : {}),
			testSession: false,
			currentModel: `${model.provider}/${model.id}`,
			resolveCandidateModel: () => ({ model }),
			getChildSessionOptions: parent.extensionRunner.createContext().getChildSessionOptions,
			resourceLoaderInheritanceSnapshot: resourceLoader.getInheritanceSnapshot(),
			...options,
		});
	/** The session of the new child, which the resumed child continues. */
	let newChildId: string | undefined;
	/** Starts a child of `kind` and measures its start: from the run's launch to its first model request. */
	const start = async (kind: StartKind) => {
		const task = `${kind} task`;
		let sessionManager: SessionManager | undefined;
		if (kind === "fork") {
			await history(parentManager);
			sessionManager = await createForkContextResolver(parentManager, "fork").sessionManagerForIndex(0);
		} else if (kind === "resume") {
			// The new child, after a long history of its own, resumed as the restore path reopens it.
			assert.ok(newChildId !== undefined, "resume continues the new child");
			await history(await SessionManager.open(store, newChildId, cwd, { history: "tail" }));
			sessionManager = await SessionManager.open(store, newChildId, cwd, { history: "tail" });
		}
		store.historyReads.length = 0;
		store.saves.length = 0;
		const launched = performance.now();
		const result = await run(task, kind === "new" ? 0 : kind === "fork" ? 1 : 2, {
			...(sessionManager === undefined ? {} : { sessionManager }),
			...(kind === "resume" ? { resumeSession: true } : {}),
		});
		assert.equal(result.status, "ok", `${kind}: ${JSON.stringify(result)}`);
		const firstRequest = [...requests].find(([text]) => text.includes(task))?.[1];
		assert.ok(firstRequest !== undefined, `${kind}: the child made no request`);
		const childId = childSessionId;
		assert.ok(childId !== undefined, `${kind}: the child bound no session`);
		if (kind === "new") newChildId = childId;
		else if (kind === "resume") assert.equal(childId, newChildId, "the resumed child is the new child");
		// Both counts end at the first request: what the child does after it does not delay its start.
		const before = ({ sessionId, at }: { sessionId: string; at: number }) =>
			sessionId === childId && at <= firstRequest;
		const childSaves = store.saves.filter(before);
		return {
			kind,
			historyReads: store.historyReads.filter(before).length,
			saves: childSaves.length,
			saved: childSaves.map((save) => save.types.join("+")),
			startMs: Math.round(firstRequest - launched),
		};
	};
	return { start };
}

test(
	"a new, a forked and a resumed subagent start within their budget of history reads and saves",
	async () => {
		const { start } = await fixture();
		const costs = [];
		for (const kind of ["new", "fork", "resume"] as const) costs.push(await start(kind));
		console.table(costs);
		for (const cost of costs) {
			const budget = BUDGET[cost.kind];
			assert.ok(
				cost.historyReads <= budget.historyReads,
				`${cost.kind}: read the child's history ${cost.historyReads} times while starting (budget ${budget.historyReads})`,
			);
			assert.ok(
				cost.saves <= budget.saves,
				`${cost.kind}: completed ${cost.saves} saves before its first request (budget ${budget.saves}): ${cost.saved.join(", ")}`,
			);
		}
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);
