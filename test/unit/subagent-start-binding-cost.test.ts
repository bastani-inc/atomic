/**
 * #7133: counts what binding a subagent child's extensions and resources costs before its first model request.
 *
 * A real in-process child runs through `runSingleInProcess` and `createAgentSession` with shipped builtins enabled
 * (except Intercom so the unit test stays isolated from any host broker). Each child must:
 * - reload its DefaultResourceLoader once (never clone + reload a second time in createAgentSession),
 * - run each inherited extension factory once per child,
 * - run each extension's `session_start` hook once per child in extension order,
 * - skip BuiltinResourceLoader composition when the dedicated loader already covers the child's builtins,
 * - reuse cached shipped builtin package discovery across consecutive child starts.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream } from "@bastani/atomic-ai/compat";
import { afterEach, test, vi } from "vitest";
import { getBuiltinPackagePaths } from "../../packages/coding-agent/src/core/builtin-packages.ts";
import { clearExtensionCache } from "../../packages/coding-agent/src/core/extensions/loader.ts";
import { DefaultPackageManager } from "../../packages/coding-agent/src/core/package-manager.ts";
import { DefaultResourceLoader } from "../../packages/coding-agent/src/core/resource-loader.ts";
import { createAgentSession } from "../../packages/coding-agent/src/core/sdk.ts";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.ts";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.ts";
import { AuthStorage, ModelRuntime } from "../../packages/coding-agent/src/index.ts";
import type { AgentConfig } from "../../packages/subagents/src/agents/agent-types.ts";
import { runSingleInProcess } from "../../packages/subagents/src/runs/foreground/inprocess-run-sync.ts";
import { clearSubagentControls } from "../../packages/subagents/src/runs/inprocess/control-registry.ts";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.ts";

const REAL_CHILD_TIMEOUT_MS = 120_000;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	clearExtensionCache();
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
		description: "binding cost fixture",
		systemPrompt: "",
		systemPromptMode: "replace",
		inheritProjectContext: false,
		inheritSkills: false,
		source: "user",
		filePath: join(cwd, "worker.md"),
		tools: ["read"],
	};
}

test(
	"in-process subagent starts load extensions once, preserve session_start order, and reuse shipped builtin discovery",
	async () => {
		clearExtensionCache();
		const cwd = mkdtempSync(join(tmpdir(), "atomic-binding-cost-"));
		const agentDir = join(cwd, "agent");
		cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));

		const model = { ...getFixtureModel("anthropic", "claude-sonnet-4-5")!, provider: "binding-cost" };
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		runtime.registerProvider(model.provider, {
			api: model.api,
			baseUrl: model.baseUrl,
			apiKey: "fixture-key",
			models: [model],
			streamSimple: (requestModel) => {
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

		const factoryRuns: string[] = [];
		const startHooks: string[] = [];
		const store = new MemorySessionStore();
		const parentManager = await SessionManager.create(store, cwd);
		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
		const builtins = { intercom: false } as const;
		const parentLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			builtinPackagePaths: getBuiltinPackagePaths(builtins),
			disabledBuiltinExtensions: ["intercom"],
			extensionFactories: [
				(atomic) => {
					factoryRuns.push("alpha");
					atomic.on("session_start", () => {
						startHooks.push("alpha");
					});
				},
				(atomic) => {
					factoryRuns.push("beta");
					atomic.on("session_start", () => {
						startHooks.push("beta");
					});
				},
			],
		});
		await parentLoader.reload();
		const { session: parent } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime: runtime,
			model,
			settingsManager,
			sessionManager: parentManager,
			resourceLoader: parentLoader,
			builtins,
			tools: ["read"],
		});
		cleanups.push(() => {
			parent.dispose();
			clearSubagentControls();
		});

		const reloadSpy = vi.spyOn(DefaultResourceLoader.prototype, "reload");
		const resolveSourcesSpy = vi.spyOn(DefaultPackageManager.prototype, "resolveExtensionSources");

		const runChild = async (index: number) => {
			factoryRuns.length = 0;
			startHooks.length = 0;
			reloadSpy.mockClear();
			resolveSourcesSpy.mockClear();
			const result = await runSingleInProcess(cwd, worker(cwd), `child task ${index}`, {
				cwd,
				runId: `binding-cost-${index}`,
				index,
				sessionDir: join(cwd, "children"),
				sessionStore: store,
				testSession: false,
				currentModel: `${model.provider}/${model.id}`,
				resolveCandidateModel: () => ({ model }),
				getChildSessionOptions: parent.extensionRunner.createContext().getChildSessionOptions,
				resourceLoaderInheritanceSnapshot: parentLoader.getInheritanceSnapshot(),
			});
			assert.equal(result.status, "ok", JSON.stringify(result));
			return {
				factoryRuns: [...factoryRuns],
				startHooks: [...startHooks],
				reloads: reloadSpy.mock.calls.length,
				resolveSources: resolveSourcesSpy.mock.calls.length,
			};
		};

		const first = await runChild(0);
		assert.deepEqual(first.factoryRuns, ["alpha", "beta"], "each extension factory runs once on child 1");
		assert.deepEqual(first.startHooks, ["alpha", "beta"], "session_start runs once per extension in order");
		assert.equal(first.reloads, 1, "dedicated loader reloads once, with no clone reload in createAgentSession");
		assert.equal(first.resolveSources, 0, "shipped builtin discovery already cached from parent startup");

		const second = await runChild(1);
		assert.deepEqual(second.factoryRuns, ["alpha", "beta"], "each extension factory runs once on child 2");
		assert.deepEqual(second.startHooks, ["alpha", "beta"], "session_start runs once per extension in order");
		assert.equal(second.reloads, 1, "dedicated loader reloads once on child 2");
		assert.equal(second.resolveSources, 0, "shipped builtin discovery stays cached on child 2");
	},
	REAL_CHILD_TIMEOUT_MS,
);
