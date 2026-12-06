import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@bastani/atomic-ai/compat";
import { afterEach, beforeEach } from "vitest";
import { GitSandbox } from "../../../test/helpers/git-sandbox.js";
import { useTemporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import { type CreateAgentSessionRuntimeFactory, createAgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../src/core/agent-session-services.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ExtensionFactory } from "../src/core/extensions/index.js";
import { ModelRuntime } from "../src/core/model-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { resolveSessionStore } from "../src/core/session-storage.js";
import type { StorageSelection } from "../src/core/storage/provider.js";
import type { SessionStore } from "../src/core/storage/session/types.js";

/** A sandbox folder, a session store in it, and runtimes on an agent folder there, all removed after each test. */
export function useSessionRuntimeFixture() {
	useTemporaryAgentDir();

	let currentSandbox: GitSandbox;
	const cleanups: Array<() => Promise<void> | void> = [];

	beforeEach(() => {
		currentSandbox = new GitSandbox();
	});
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
		currentSandbox.dispose();
	});

	const sqliteSelection = (name: string): StorageSelection => ({
		kind: "sqlite",
		path: currentSandbox.path(`${name}.sqlite`),
	});

	async function storeFor(selection: StorageSelection): Promise<SessionStore> {
		const store = await resolveSessionStore(currentSandbox.root, {
			agentDir: currentSandbox.path("agent"),
			sessionStore: selection,
		});
		cleanups.push(() => store.close());
		return store;
	}

	/** A runtime whose sessions a UI shows, as for /resume, or with `"unset"` a runtime that is not told whether one does. */
	async function runtimeOn(
		agentDir: string,
		settingsJson: object,
		interactive: true | "unset" = true,
		extension?: ExtensionFactory,
	) {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settingsJson));
		const faux = registerFauxProvider();
		faux.setResponses([fauxAssistantMessage("one")]);
		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(agentDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime,
				model,
				resourceLoaderOptions: {
					extensionFactories: extension ? [extension] : undefined,
					builtinPackagePaths: [],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model })),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const store = await storeFor(sqliteSelection("shared"));
		const initial = await SessionManager.create(store, currentSandbox.root);
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: currentSandbox.root,
			agentDir,
			sessionManager: initial,
			...(interactive === "unset" ? {} : { interactive }),
		});
		cleanups.push(async () => {
			await runtime.dispose();
			faux.unregister();
		});
		return { runtime, createRuntime };
	}

	return {
		get sandbox() {
			return currentSandbox;
		},
		cleanups,
		sqliteSelection,
		storeFor,
		runtimeOn,
	};
}
