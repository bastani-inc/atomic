import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@bastani/atomic-ai/compat";
import type { SubagentStartupHooks } from "../../packages/coding-agent/src/core/extensions/index.js";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.js";
import type { ResourceAdmission } from "../../packages/coding-agent/src/core/sdk-types.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import {
	AuthStorage,
	isSessionStartTimeoutError,
	ModelRuntime,
	rehydrateSessionStartError,
	type SessionStartTimeoutError,
} from "../../packages/coding-agent/src/index.js";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.js";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.js";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.js";
import { createCandidateModelResolver } from "../../packages/subagents/src/shared/model-resolution.js";
import type { RunSyncOptions, SingleResult } from "../../packages/subagents/src/shared/types.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

/**
 * Structural cost, not a slow test: each case builds a real parent AgentSession and a real child AgentSession with
 * its resource loader and tool registry, some of them on a deliberately saturated main thread.
 */
export const REAL_CHILD_SESSION_TIMEOUT_MS = 90_000;

/**
 * The start budget of a child launched against an injected stall. It runs only once the child reaches its stall (see
 * {@link holdStartBudget}), so however long a loaded host takes to bring the child there, the budget runs out while
 * the stall holds it.
 */
export const STALL_START_BUDGET_MS = 2_500;

export type StallPoint =
	| "session_start"
	| "input"
	| "before_agent_start"
	| "session_recovery_restore"
	| "session_shutdown";

export type StallHook = (point: StallPoint, signal?: AbortSignal) => Promise<void> | undefined;

export const STALL_HOOK = "__atomicIssue4319Stall";

export const STARTUP_HOOK = "__atomicSubagentStartupHooks";

export type StartupHook = (at: string, startup: SubagentStartupHooks | undefined) => void;

export const globals = globalThis as typeof globalThis & { [STALL_HOOK]?: StallHook; [STARTUP_HOOK]?: StartupHook };

export const cleanups: (() => Promise<void> | void)[] = [];

export function usage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** The longest delay a timer holds: one that stands in for a held deadline never fires. */
export const NEVER_MS = 2 ** 31 - 1;

/**
 * Holds the start budget of the launch about to begin until `reached` settles. A start budget arms one timer for its
 * whole timeout as the start begins: the first timer of exactly `budgetMs` armed from here on is that deadline, and it
 * is armed for its whole budget once the child reaches its stall instead. However long a loaded host takes to bring the
 * child there, its budget then runs out while the stall holds it; a budget that ends before is never armed.
 */
export function holdStartBudget(budgetMs: number, reached: Promise<void> | (() => Promise<void> | undefined)): void {
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	type HeldDeadline = { readonly standIn: NodeJS.Timeout; armed?: NodeJS.Timeout; ended: boolean };
	const deadlines: HeldDeadline[] = [];
	const nextReached = typeof reached === "function" ? reached : () => (deadlines.length === 0 ? reached : undefined);
	const end = (held: HeldDeadline) => {
		held.ended = true;
		realClearTimeout(held.armed);
	};
	globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
		if (args[1] !== budgetMs) return realSetTimeout(...args);
		const target = nextReached();
		if (target === undefined) return realSetTimeout(...args);
		const held: HeldDeadline = { standIn: realSetTimeout(() => undefined, NEVER_MS).unref(), ended: false };
		deadlines.push(held);
		void target.then(() => {
			if (!held.ended) held.armed = realSetTimeout(...args);
		});
		return held.standIn;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((timer?: NodeJS.Timeout) => {
		const held = timer === undefined ? undefined : deadlines.find((entry) => entry.standIn === timer);
		if (held !== undefined) end(held);
		realClearTimeout(timer);
	}) as typeof clearTimeout;
	cleanups.push(() => {
		globalThis.setTimeout = realSetTimeout;
		globalThis.clearTimeout = realClearTimeout;
		for (const held of deadlines) end(held);
	});
}

export async function startFixture(
	options: { readonly parentAdmission?: ResourceAdmission; readonly parentDirectory?: string } = {},
) {
	const cwd = mkdtempSync(join(options.parentDirectory ?? tmpdir(), "atomic-subagent-start-"));
	cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
	const agentDir = join(cwd, "agent");
	const model: Model<"anthropic-messages"> = {
		...getFixtureModel("anthropic", "claude-sonnet-4-5")!,
		provider: "start-fixture",
		reasoning: true,
	};
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory(),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const requests: { readonly at: number }[] = [];
	let onRequest: (() => void) | undefined;
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "fixture-key",
		models: [model],
		streamSimple: (requestModel) => {
			requests.push({ at: performance.now() });
			onRequest?.();
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "child done" }],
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
	// A top-level session: created outside any workflow, so it holds no resource admission of its own.
	const { session: parent } = await createAgentSession({
		cwd,
		agentDir,
		modelRuntime: runtime,
		model,
		thinkingLevel: "medium",
		settingsManager: SettingsManager.inMemory({ retry: { enabled: false }, defaultThinkingLevel: "medium" }),
		sessionManager: await SessionManager.create(cwd, join(cwd, "parent-sessions")),
		builtins: { subagents: false, intercom: false, mcp: false, "web-access": false },
		tools: ["read"],
		...(options.parentAdmission ? { resourceAdmission: options.parentAdmission } : {}),
	});
	cleanups.push(() => {
		parent.dispose();
		clearSubagentControls();
	});
	const resolve = createCandidateModelResolver({
		getAvailable: () => [model],
		find: (provider, id) => (provider === model.provider && id === model.id ? model : undefined),
		hasConfiguredAuth: () => true,
	});
	const agent: AgentConfig = {
		name: "worker",
		description: "start fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(cwd, "worker.md"),
		tools: ["read"],
	};
	const launch = (
		runId: string,
		sessionStartTimeoutMs?: number,
		options: Partial<RunSyncOptions> = {},
	): Promise<SingleResult> => {
		if (stalled !== undefined && sessionStartTimeoutMs !== undefined) holdStartBudget(sessionStartTimeoutMs, stalled);
		return runSingleInProcess(cwd, agent, "reply done", {
			cwd,
			...(sessionStartTimeoutMs === undefined ? {} : { sessionStartTimeoutMs }),
			runId,
			index: 0,
			sessionDir: join(cwd, "children"),
			testSession: false,
			modelOverride: `${model.provider}/${model.id}`,
			knownModelProviders: [model.provider],
			currentModel: `${model.provider}/${model.id}`,
			currentThinkingLevel: "medium",
			availableModels: [{ provider: model.provider, id: model.id, fullId: `${model.provider}/${model.id}` }],
			resolveCandidateModel: resolve,
			getChildSessionOptions: parent.extensionRunner.createContext().getChildSessionOptions,
			...options,
		});
	};
	/** Settles once the child reaches the point an armed stall holds. */
	let stalled: Promise<void> | (() => Promise<void> | undefined) | undefined;
	/** A child-only extension, written after the parent loaded its own, that holds `point` until released. */
	const stallChildAt = (
		point: StallPoint,
		releaseAfterMs?: number,
	): {
		readonly reached: () => boolean;
		readonly held: Promise<void>;
		readonly release: () => void;
		readonly shutdown: Promise<void>;
	} => {
		let reached = false;
		const holding = Promise.withResolvers<void>();
		stalled = holding.promise;
		let shutdownVisited: () => void = () => undefined;
		const shutdown = new Promise<void>((resolve) => {
			shutdownVisited = () => resolve();
		});
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		globals[STALL_HOOK] = (at) => {
			if (at === "session_shutdown") shutdownVisited();
			if (at !== point) return undefined;
			reached = true;
			holding.resolve();
			if (releaseAfterMs !== undefined && timer === undefined) timer = setTimeout(release, releaseAfterMs);
			return held;
		};
		cleanups.push(() => {
			clearTimeout(timer);
			release();
			delete globals[STALL_HOOK];
		});
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "stall.ts"),
			[
				"export default function (pi) {",
				`\tconst stall = (point) => globalThis.${STALL_HOOK}?.(point);`,
				'\tpi.on("session_start", () => stall("session_start"));',
				'\tpi.on("input", async () => { await stall("input"); return { action: "continue" }; });',
				'\tpi.on("before_agent_start", async () => { await stall("before_agent_start"); });',
				'\tpi.on("session_shutdown", () => stall("session_shutdown"));',
				'\tpi.on("session_recovery_restore", async () => { await stall("session_recovery_restore"); });',
				"}",
			].join("\n"),
		);
		return { reached: () => reached, held: holding.promise, release, shutdown };
	};
	/** A child-only extension that records, at its session_start and its first turn, the start the host gave it. */
	const recordStartupHooks = (): Array<{
		readonly at: string;
		readonly startup: boolean;
		readonly pending?: boolean;
	}> => {
		const seen: Array<{ readonly at: string; readonly startup: boolean; readonly pending?: boolean }> = [];
		globals[STARTUP_HOOK] = (at, startup) =>
			seen.push({ at, startup: startup !== undefined, ...(startup ? { pending: startup.firstTurnPending() } : {}) });
		cleanups.push(() => {
			delete globals[STARTUP_HOOK];
		});
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "startup.ts"),
			[
				"export default function (pi) {",
				`\tpi.on("session_start", (_event, ctx) => globalThis.${STARTUP_HOOK}?.("session_start", ctx.subagentPolicy?.startup));`,
				`\tpi.on("before_agent_start", (_event, ctx) => { globalThis.${STARTUP_HOOK}?.("before_agent_start", ctx.subagentPolicy?.startup); });`,
				"}",
			].join("\n"),
		);
		return seen;
	};
	const stallEveryStartUntilAbort = (): { readonly starts: () => number } => {
		let starts = 0;
		const reached: PromiseWithResolvers<void>[] = [];
		const shutdowns: PromiseWithResolvers<void>[] = [];
		let shutdownsSeen = 0;
		stalled = () => {
			const entry = Promise.withResolvers<void>();
			reached.push(entry);
			return entry.promise;
		};
		const releases = new Set<() => void>();
		globals[STALL_HOOK] = (at, signal) => {
			if (at === "session_shutdown") {
				shutdowns[shutdownsSeen++]?.resolve();
				return undefined;
			}
			if (at !== "session_start") return undefined;
			const attempt = starts++;
			shutdowns.push(Promise.withResolvers<void>());
			reached[attempt]?.resolve();
			return new Promise<void>((resolve) => {
				const done = () => {
					releases.delete(done);
					resolve();
				};
				if (signal?.aborted) {
					done();
					return;
				}
				releases.add(done);
				signal?.addEventListener("abort", done, { once: true });
			});
		};
		cleanups.push(async () => {
			for (const release of [...releases]) release();
			await Promise.all(shutdowns.map((entry) => entry.promise));
			delete globals[STALL_HOOK];
		});
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(
			join(agentDir, "extensions", "stall.ts"),
			[
				"export default function (pi) {",
				`\tpi.on("session_start", (_event, ctx) => globalThis.${STALL_HOOK}?.("session_start", ctx.subagentPolicy?.startup?.signal));`,
				`\tpi.on("session_shutdown", () => globalThis.${STALL_HOOK}?.("session_shutdown"));`,
				"}",
			].join("\n"),
		);
		return { starts: () => starts };
	};
	return {
		cwd,
		launch,
		requests,
		stallChildAt,
		stallEveryStartUntilAbort,
		recordStartupHooks,
		onFirstRequest: (listener: () => void) => {
			onRequest = () => {
				onRequest = undefined;
				listener();
			};
		},
	};
}

export function startTimeoutOf(result: SingleResult): SessionStartTimeoutError {
	assert.equal(result.status, "error", JSON.stringify(result));
	assert.ok(result.startError, JSON.stringify(result));
	const error = rehydrateSessionStartError(result.startError);
	assert.ok(isSessionStartTimeoutError(error), JSON.stringify(result.startError));
	// A start that is not retried says why after the timeout itself.
	assert.ok(result.error?.startsWith(error.message), `${result.error} names ${error.message}`);
	return error;
}
