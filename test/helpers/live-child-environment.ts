import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolDefinition } from "@bastani/atomic";
import { getEnvNames } from "@bastani/atomic";
import type { AgentToolResult } from "@bastani/atomic-agent-core";
import { registerFauxProvider } from "@bastani/atomic-ai/compat";
import { Type } from "typebox";
import { onTestFinished } from "vitest";
import { ENV_AGENT_DIR } from "../../packages/coding-agent/src/config.js";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { resetSessionTempCleanupScheduleForTesting } from "../../packages/coding-agent/src/core/tools/session-temp-cleanup.js";
import { waitForWindowsDirectorySecurityReadsForTesting } from "../../packages/coding-agent/src/core/tools/windows-directory-security.js";
import { linkSharedTranspileCache } from "../../packages/coding-agent/test/helpers/shared-transpile-cache.js";
import type { RunSyncOptions } from "../../packages/subagents/src/shared/types.ts";
import { settle } from "../../scripts/perf/idle-agents/scripted-model.js";
import { removeTempRootReleasingBroker } from "./detached-broker.js";

export const LIVE_CHILD_START_WAIT_MS = 60_000;

export interface LiveChildOptions {
	readonly models?: ReadonlyArray<{ readonly id: string; readonly reasoning?: boolean }>;
	readonly fallbackModels?: readonly string[];
}

export async function liveChildEnvironment(cleanups: Array<() => void>, liveOptions: LiveChildOptions = {}) {
	const root = mkdtempSync(join(tmpdir(), "atomic-inprocess-release-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	// The children never need the user's shell startup files. Loaded, a child whose turn runs past 250 ms starts reading
	// them in the background, and a read other sessions may share keeps a timer for 30 seconds: whether a count of the
	// released children's timers sees one then depends on how fast this machine is.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ loadShellStartupFiles: false }));
	linkSharedTranspileCache(agentDir);
	const names = getEnvNames(ENV_AGENT_DIR);
	const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
	for (const name of names) process.env[name] = agentDir;
	const faux = registerFauxProvider(
		liveOptions.models ? { models: liveOptions.models.map((definition) => ({ ...definition })) } : undefined,
	);
	const model = faux.getModel();
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRuntime = await ModelRuntime.create({ credentials: authStorage, modelsPath: join(root, "models.json") });
	modelRuntime.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		api: model.api,
		models: faux.models.map((registered) => ({
			id: registered.id,
			name: registered.name,
			api: registered.api,
			reasoning: registered.reasoning,
			input: registered.input,
			cost: registered.cost,
			contextWindow: registered.contextWindow,
			maxTokens: registered.maxTokens,
			baseUrl: registered.baseUrl,
		})),
	});
	const aborts: string[] = [];
	const answers: Array<(result: AgentToolResult) => void> = [];
	const waitTool: ToolDefinition = {
		name: "wait_for_ci",
		label: "Wait for CI",
		description: "Waits for CI",
		parameters: Type.Object({ run: Type.String() }),
		detachable: true,
		execute: (_id, _params, signal) =>
			new Promise((resolve) => {
				answers.push(resolve);
				signal?.addEventListener("abort", () => aborts.push(String(signal.reason)), { once: true });
			}),
	};
	let blockStarted = false;
	const blockTool: ToolDefinition = {
		name: "block",
		label: "Block",
		description: "Runs until stopped",
		parameters: Type.Object({}),
		execute: (_id, _params, signal) =>
			new Promise((_resolve, reject) => {
				blockStarted = true;
				signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
			}),
	};
	cleanups.push(() => {
		faux.unregister();
		for (const name of names) {
			if (previous[name] === undefined) delete process.env[name];
			else process.env[name] = previous[name];
		}
	});
	// The child's Intercom spawns a detached broker for this agent dir that holds its SQLite files open, so Windows cannot
	// delete them until it exits. This runs after the afterEach cleanups.
	onTestFinished(() => removeTempRootReleasingBroker(root, agentDir));
	const options = (runId: string, extra: Partial<RunSyncOptions> = {}): RunSyncOptions => ({
		cwd: root,
		runId,
		sessionDir: join(root, "sessions", runId),
		testSession: false,
		getChildSessionOptions: (childOptions) => ({
			...childOptions,
			model,
			modelRuntime,
			...(liveOptions.fallbackModels ? { fallbackModels: [...liveOptions.fallbackModels] } : {}),
			customTools: [waitTool, blockTool],
			builtins: { subagents: false, mcp: false, "web-access": false },
		}),
		...extra,
	});
	/**
	 * Make a count of live resources compare the released children, not shared work caught at a different point (#4480).
	 * Every child's session registers its extensions' providers on the shared runtime, which starts a catalog refresh in
	 * the background whose credential checks each hold a timer until they finish: those refreshes are waited for. Every
	 * new session also arms the one process-wide temp-directory sweep, a single debounced timer that is armed or not by
	 * timing alone: that timer is cancelled. On Windows a new session also starts verifying the private temp roots in the
	 * background, using PowerShell only if the native reader cannot read them: those reads are waited for. Then the
	 * counts must repeat.
	 */
	const settleResources = async () => {
		await modelRuntime.whenRegistrationRefreshesSettled();
		resetSessionTempCleanupScheduleForTesting();
		await waitForWindowsDirectorySecurityReadsForTesting();
		await settle();
	};
	return { root, faux, options, aborts, answers, blockStarted: () => blockStarted, settleResources };
}
