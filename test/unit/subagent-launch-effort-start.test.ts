import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";
/**
 * A subagent explicitly launched as `provider/model:effort` starts at once and runs at that effort on each model that
 * supports it, and at that model's default level on one that does not. Real in-process runner and AgentSession
 * against a local provider; no network is contacted.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	type ThinkingLevel,
} from "@bastani/atomic-ai/compat";
import { afterEach, test } from "vitest";
import { createAgentSession, withResourceAdmission } from "../../packages/coding-agent/src/core/sdk.js";
import type { ResourceAdmission } from "../../packages/coding-agent/src/core/sdk-types.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import {
	AuthStorage,
	isSessionStartTimeoutError,
	ModelRuntime,
	rehydrateSessionStartError,
} from "../../packages/coding-agent/src/index.js";
import { initTheme, theme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { renderSubagentToolResult } from "../../packages/subagents/src/extension/tool-rendering.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { inspectInProcessChildStatus } from "../../packages/subagents/src/runs/inprocess/control-status.js";
import { createCandidateModelResolver } from "../../packages/subagents/src/shared/model-resolution.js";

/**
 * The start budget a wedged child gets: long enough for a loaded machine to open its session and load its resources,
 * so the budget runs out where the child waits for its permit.
 */
const WEDGED_START_BUDGET_MS = 10_000;
/** How long a red run waits for a child that never starts before it gives up on it; past any start budget here. */
const STUCK_CHILD_GIVE_UP_MS = 3 * WEDGED_START_BUDGET_MS;
/** A stalled start's time as the failure prints it: `10 seconds`, `9.8 seconds`, `1 minute`, `1m 5s`. */
const STALL_TIME = String.raw`(?:\d+(?:\.\d)? seconds?|\d+ minutes?|\d+m \d+s)`;

/**
 * Structural cost, not a slow test: each case builds a real parent AgentSession and a real child AgentSession with
 * its resource loader and tool registry.
 */
const REAL_CHILD_SESSION_TIMEOUT_MS = 90_000;

const UP_TO_XHIGH: Model<"anthropic-messages">["thinkingLevelMap"] = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
};
/** No xhigh: clamping an xhigh request would give high, so a child at medium or low ran at a default. */
const UP_TO_HIGH: Model<"anthropic-messages">["thinkingLevelMap"] = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
};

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
		description: "effort fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(cwd, "worker.md"),
		tools: ["read"],
	};
}

/** A workflow root's admission with no headroom left, as when the host is below its free-memory floor. */
class ExhaustedWorkflowAdmission implements ResourceAdmission {
	readonly requests: string[] = [];
	acquire(kind: "session" | "process", signal?: AbortSignal): Promise<() => Promise<void>> {
		this.requests.push(kind);
		return new Promise((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	}
}

/** An admission that grants its holder's own session, then never answers again, as a wedged permit store would. */
class WedgedAdmission implements ResourceAdmission {
	readonly requests: string[] = [];
	readonly delegated: (boolean | undefined)[] = [];
	readonly signals: (AbortSignal | undefined)[] = [];
	acquire(
		kind: "session" | "process",
		signal?: AbortSignal,
		request?: { readonly delegated?: boolean },
	): Promise<() => Promise<void>> {
		this.requests.push(kind);
		this.delegated.push(request?.delegated);
		this.signals.push(signal);
		if (this.requests.length === 1) return Promise.resolve(async () => undefined);
		return new Promise((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	}
}

interface EffortFixtureOptions {
	/** The parent's own admission, as a workflow stage session holds one. */
	readonly parentAdmission?: ResourceAdmission;
	/** The requested account's quota is exhausted, so the child moves to its agent's first eligible fallback. */
	readonly primaryQuotaExhausted?: boolean;
	/** The levels the requested model supports. */
	readonly requestedModelLevels?: Model<"anthropic-messages">["thinkingLevelMap"];
	/** The levels the parent's model supports, which a test may list as the agent's fallback. */
	readonly parentModelLevels?: Model<"anthropic-messages">["thinkingLevelMap"];
	/** Per-model default thinking levels, as `modelThinkingLevels` in settings configures them. */
	readonly modelThinkingLevels?: Record<string, ThinkingLevel>;
	/** The requested model's provider has no auth in this session, so launch skips it to its first fallback. */
	readonly requestedProviderUnauthenticated?: boolean;
	/** The worker agent's own `fallbackModels`. */
	readonly agentFallbackModels?: string[];
	/** The launch's `model`, in place of the requested model at `xhigh`. */
	readonly requestedModel?: string;
}

async function effortFixture(options: EffortFixtureOptions = {}) {
	const cwd = mkdtempSync(join(tmpdir(), "atomic-subagent-effort-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const model: Model<"anthropic-messages"> = {
		...getFixtureModel("anthropic", "claude-sonnet-4-5")!,
		provider: "effort-fixture",
		reasoning: true,
		thinkingLevelMap: options.requestedModelLevels ?? UP_TO_XHIGH,
	};
	// Use a different endpoint for eligible backups to the primary whose account runs out of quota.
	const backupBaseUrl = "https://backup.example.invalid";
	// The parent's own chat model. A child launched on a named model never falls back to it unless its agent lists it.
	const parentModel: Model<"anthropic-messages"> = {
		...model,
		id: "parent-model",
		baseUrl: backupBaseUrl,
		thinkingLevelMap: options.parentModelLevels ?? UP_TO_XHIGH,
	};
	// A third model, for a fallback chain entry that is neither the requested model nor the parent's.
	const fallbackModel: Model<"anthropic-messages"> = {
		...model,
		id: "fallback-model",
		baseUrl: backupBaseUrl,
		thinkingLevelMap: UP_TO_XHIGH,
	};
	const catalog = [model, parentModel, fallbackModel];
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const requests: { model: string; effort: ThinkingLevel | undefined }[] = [];
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "fixture-key",
		models: catalog,
		streamSimple: (requestModel, _context, streamOptions) => {
			requests.push({ model: requestModel.id, effort: streamOptions?.reasoning });
			const stream = createAssistantMessageEventStream();
			const exhausted = options.primaryQuotaExhausted === true && requestModel.id === model.id;
			const message: AssistantMessage = {
				role: "assistant",
				content: exhausted ? [] : [{ type: "text", text: "child done" }],
				api: model.api,
				provider: model.provider,
				model: requestModel.id,
				usage: usage(),
				stopReason: exhausted ? "error" : "stop",
				...(exhausted
					? { errorMessage: "402 insufficient_quota: the requested account's quota is exhausted" }
					: {}),
				timestamp: Date.now(),
			};
			if (exhausted) stream.push({ type: "error", reason: "error", error: message });
			else stream.push({ type: "done", reason: "stop", message });
			stream.end(message);
			return stream;
		},
	});
	cleanups.push(() => runtime.unregisterProvider(model.provider));
	// A top-level session: created outside any workflow, so it holds no resource admission of its own.
	const { session: parent } = await createAgentSession({
		cwd,
		agentDir: join(cwd, "agent"),
		modelRuntime: runtime,
		model: parentModel,
		thinkingLevel: "medium",
		settingsManager: SettingsManager.inMemory({
			retry: { enabled: false },
			defaultThinkingLevel: "medium",
			...(options.modelThinkingLevels ? { modelThinkingLevels: options.modelThinkingLevels } : {}),
		}),
		sessionManager: await SessionManager.create(cwd, join(cwd, "parent-sessions")),
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools: ["read"],
		...(options.parentAdmission ? { resourceAdmission: options.parentAdmission } : {}),
	});
	cleanups.push(() => {
		parent.dispose();
		clearSubagentControls();
	});
	const requested =
		options.requestedModel ??
		(options.requestedProviderUnauthenticated
			? "effort-locked/locked-model:xhigh"
			: `${model.provider}/${model.id}:xhigh`);
	// The resolver a launch uses, over this fixture's catalog.
	const resolve = createCandidateModelResolver({
		getAvailable: () => catalog,
		find: (provider, id) => catalog.find((entry) => entry.provider === provider && entry.id === id),
		hasConfiguredAuth: () => true,
	});
	const launch = (runId: string, signal?: AbortSignal, sessionStartTimeoutMs?: number) =>
		runSingleInProcess(
			cwd,
			{ ...worker(cwd), ...(options.agentFallbackModels ? { fallbackModels: options.agentFallbackModels } : {}) },
			"reply done",
			{
				cwd,
				...(signal ? { signal } : {}),
				...(sessionStartTimeoutMs === undefined ? {} : { sessionStartTimeoutMs }),
				runId,
				index: 0,
				sessionDir: join(cwd, "children"),
				testSession: false,
				modelOverride: requested,
				knownModelProviders: ["effort-locked", model.provider],
				currentModel: `${parentModel.provider}/${parentModel.id}`,
				currentThinkingLevel: "medium",
				availableModels: catalog.map((entry) => ({
					provider: entry.provider,
					id: entry.id,
					fullId: `${entry.provider}/${entry.id}`,
				})),
				resolveCandidateModel: resolve,
				getChildSessionOptions: parent.extensionRunner.createContext().getChildSessionOptions,
			},
		);
	return { launch, requests, model, parentModel, fallbackModel };
}

test(
	"a subagent launched from a turn a workflow's admission scope started runs at its requested effort without taking that workflow's permit",
	async () => {
		const fixture = await effortFixture();
		const workflowAdmission = new ExhaustedWorkflowAdmission();
		// A workflow lifecycle notice wakes the idle parent from inside the run's admission scope; the
		// parent's turn, and the `subagent` call it makes, run in that scope.
		const giveUp = new AbortController();
		const launched = withResourceAdmission(workflowAdmission, () => fixture.launch("effort-scoped", giveUp.signal));
		const outcome = await Promise.race([
			launched.then((result) => ({ kind: "settled" as const, result })),
			new Promise<{ kind: "stuck" }>((resolve) =>
				setTimeout(() => resolve({ kind: "stuck" }), STUCK_CHILD_GIVE_UP_MS),
			),
		]);
		giveUp.abort();
		await launched;

		assert.deepEqual(workflowAdmission.requests, [], "the child never waits on another workflow's admission");
		assert.equal(outcome.kind, "settled", "the child must start, not wait for a session permit");
		if (outcome.kind !== "settled") return;
		assert.equal(outcome.result.status, "ok", JSON.stringify(outcome.result));
		assert.equal(outcome.result.thinking, "xhigh");
		assert.deepEqual(fixture.requests, [{ model: fixture.model.id, effort: "xhigh" }], "asked at exactly xhigh");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a child whose session never starts fails within its start budget with a typed admission timeout, and status no longer calls it running (#4319)",
	async () => {
		const admission = new WedgedAdmission();
		const fixture = await effortFixture({ parentAdmission: admission });
		const giveUp = new AbortController();
		const launched = fixture.launch("effort-wedged", giveUp.signal, WEDGED_START_BUDGET_MS);
		const outcome = await Promise.race([
			launched.then((result) => ({ kind: "settled" as const, result })),
			new Promise<{ kind: "stuck" }>((resolve) =>
				setTimeout(() => resolve({ kind: "stuck" }), STUCK_CHILD_GIVE_UP_MS),
			),
		]);
		const status = inspectInProcessChildStatus("effort-wedged");
		const statusWhileWaiting = JSON.stringify(status?.content);
		giveUp.abort();
		await launched;

		assert.deepEqual(
			admission.requests,
			["session", "session", "session"],
			"the child waited on its parent's admission, and its retry did too",
		);
		assert.deepEqual(admission.delegated, [undefined, true, true], "the child asked for a delegated permit");
		for (const childWait of admission.signals.slice(1)) {
			assert.ok(childWait?.aborted, "each start's wait was cancelled when its budget ran out");
			assert.ok(isSessionStartTimeoutError(childWait.reason), "with the typed timeout as its reason");
		}
		assert.equal(
			outcome.kind,
			"settled",
			`the child must fail within its start budget; status: ${statusWhileWaiting}`,
		);
		if (outcome.kind !== "settled") return;
		assert.equal(outcome.result.status, "error", JSON.stringify(outcome.result));
		assert.ok(outcome.result.startError, JSON.stringify(outcome.result));
		const error = rehydrateSessionStartError(outcome.result.startError);
		assert.ok(isSessionStartTimeoutError(error));
		assert.equal(error.code, "session-start-timeout");
		assert.equal(error.phase, "admission");
		assert.equal(error.step, "awaiting-admission");
		assert.equal(error.timeoutMs, WEDGED_START_BUDGET_MS);
		// A stalled start is retried once; the retry stalled too, and the failure names both.
		assert.match(
			outcome.result.error ?? "",
			new RegExp(
				`^Subagent did not start: its start stalled waiting for a resource-admission permit after ${STALL_TIME} and was retried once; the retry stalled waiting for a resource-admission permit after ${STALL_TIME}\\.`,
			),
		);
		assert.deepEqual(fixture.requests, [], "its task never reached the provider");
		assert.match(
			statusWhileWaiting,
			new RegExp(
				`worker_2 — error \\((?:loaded|cold)\\) · id effort-wedged:0 · Subagent did not start: its start stalled waiting for a resource-admission permit after ${STALL_TIME} and was retried once`,
			),
		);
		assert.doesNotMatch(statusWhileWaiting, /running/);
		assert.doesNotMatch(statusWhileWaiting, /worker_1/, "the stalled start is not listed beside its retry");
		// The status card, which renders the structured groups rather than the text, explains the failure too.
		initTheme("dark");
		assert.ok(status);
		const card = renderSubagentToolResult(status, { expanded: true, isPartial: false }, theme, {
			toolCallId: "status",
			state: {},
			invalidate() {},
		})
			.render(400)
			.map((line) => stripVTControlCharacters(line))
			.join("\n");
		assert.match(card, /Failed/);
		assert.match(card, /Subagent did not start: its start stalled/);
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"an explicit effort the model does not support starts the child at that model's default level",
	async () => {
		const fixture = await effortFixture({ requestedModelLevels: UP_TO_HIGH });
		const result = await fixture.launch("effort-unsupported");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(fixture.requests, [{ model: fixture.model.id, effort: "medium" }], "the default, not a clamp");
		assert.equal(result.thinking, "medium");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a fallback model that supports the explicit effort keeps it",
	async () => {
		const fixture = await effortFixture({
			primaryQuotaExhausted: true,
			agentFallbackModels: ["effort-fixture/parent-model"],
		});
		const result = await fixture.launch("effort-fallback-kept");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(fixture.requests, [
			{ model: fixture.model.id, effort: "xhigh" },
			{ model: fixture.parentModel.id, effort: "xhigh" },
		]);
		assert.equal(result.thinking, "xhigh");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a fallback model that does not support the explicit effort runs at its own default level",
	async () => {
		const fixture = await effortFixture({
			primaryQuotaExhausted: true,
			agentFallbackModels: ["effort-fixture/parent-model"],
			parentModelLevels: UP_TO_HIGH,
			modelThinkingLevels: { "effort-fixture/parent-model": "low" },
		});
		const result = await fixture.launch("effort-fallback-default");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(fixture.requests, [
			{ model: fixture.model.id, effort: "xhigh" },
			{ model: fixture.parentModel.id, effort: "low" },
		]);
		assert.equal(result.thinking, "low");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a fallback that starts in place of a skipped requested model runs at its own explicit effort",
	async () => {
		const fixture = await effortFixture({
			requestedProviderUnauthenticated: true,
			agentFallbackModels: ["effort-fixture/parent-model:low"],
		});
		const result = await fixture.launch("effort-promoted-fallback");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(fixture.requests, [{ model: fixture.parentModel.id, effort: "low" }]);
		assert.equal(result.thinking, "low");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"an effort word that names no level runs the requested model at that model's default level",
	async () => {
		const fixture = await effortFixture({
			requestedModel: "effort-fixture/claude-sonnet-4-5:extreme",
			modelThinkingLevels: { "effort-fixture/claude-sonnet-4-5": "low" },
		});
		const result = await fixture.launch("effort-unknown-word");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(
			fixture.requests,
			[{ model: fixture.model.id, effort: "low" }],
			"the requested model, at its default",
		);
		assert.equal(result.model, "effort-fixture/claude-sonnet-4-5");
		assert.equal(result.thinking, "low");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"an effort word on a model that does not resolve fails the launch instead of running another model",
	async () => {
		const fixture = await effortFixture({ requestedModel: "effort-fixture/no-such-model:extreme" });
		const result = await fixture.launch("effort-unknown-model");

		assert.equal(result.status, "error", JSON.stringify(result));
		assert.match(
			result.error ?? "",
			/^Unknown model "effort-fixture\/no-such-model:extreme": "extreme" is not an effort level \(off, minimal, low, medium, high, xhigh, max\), and no available model is "effort-fixture\/no-such-model"\.$/,
		);
		assert.deepEqual(fixture.requests, [], "no model is asked, the parent's included");
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);

test(
	"a fallback with an effort word that names no level runs at its default level when the launch asked for no effort",
	async () => {
		const fixture = await effortFixture({
			requestedModel: "effort-fixture/claude-sonnet-4-5",
			primaryQuotaExhausted: true,
			agentFallbackModels: ["effort-fixture/fallback-model:extreme"],
			modelThinkingLevels: { "effort-fixture/fallback-model": "low" },
		});
		const result = await fixture.launch("effort-unknown-fallback");

		assert.equal(result.status, "ok", JSON.stringify(result));
		assert.deepEqual(
			fixture.requests.map((request) => request.model),
			[fixture.model.id, fixture.fallbackModel.id],
			"the configured fallback, not the parent's model",
		);
		assert.deepEqual(fixture.requests.at(-1), { model: fixture.fallbackModel.id, effort: "low" });
	},
	REAL_CHILD_SESSION_TIMEOUT_MS,
);
