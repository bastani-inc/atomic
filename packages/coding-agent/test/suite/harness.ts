/**
 * Local test harness for the new coding-agent test suite.
 */

import { existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage, AgentTool } from "@bastani/atomic-agent-core";
import { Agent } from "@bastani/atomic-agent-core";
import type {
	FauxModelDefinition,
	FauxProviderRegistration,
	FauxResponseStep,
	Model,
	RegisterFauxProviderOptions,
} from "@bastani/atomic-ai/compat";
import { registerFauxProvider, streamSimple } from "@bastani/atomic-ai/compat";
import { removeTestDirectory } from "../../../../test/helpers/test-directory-removal.js";
import { AgentSession, type AgentSessionEvent } from "../../src/core/agent-session.ts";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import type { ExtensionRunner, SubagentChildPolicy, ToolDefinition } from "../../src/core/extensions/index.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { ModelRuntime } from "../../src/core/model-runtime.ts";
import { InMemoryCodingAgentModelsStore } from "../../src/core/models-store.ts";
import type { CreateAgentSessionOptions } from "../../src/core/sdk-types.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { Settings } from "../../src/core/settings-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { prepareSessionMemoryGuideline } from "../../src/core/system-prompt.ts";
import type { ExtensionFactory, ResourceLoader } from "../../src/index.ts";
import {
	type CreateTestExtensionsResultInput,
	createTestExtensionsResult,
	createTestResourceLoader,
} from "../utilities.ts";

type MessageTextPart = { type: "text"; text: string };

export function getMessageText(message: unknown): string {
	if (!message || typeof message !== "object" || !("content" in message)) {
		return "";
	}
	const content = (message as { content?: string | Array<{ type: string; text?: string }> }).content;
	if (content === undefined) {
		return "";
	}
	if (typeof content === "string") {
		return content;
	}
	return content
		.filter((part): part is MessageTextPart => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function getUserTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "user")
		.map((message) => getMessageText(message));
}

export function getAssistantTexts(harness: Harness): string[] {
	return harness.session.messages
		.filter((message) => message.role === "assistant")
		.map((message) => getMessageText(message));
}

export interface HarnessOptions {
	models?: FauxModelDefinition[];
	provider?: string;
	fauxProvider?: Omit<RegisterFauxProviderOptions, "models">;
	sessionManager?: SessionManager;
	/** Working directory of the session's tools. Default: a fresh temporary directory. */
	cwd?: string;
	/**
	 * The session's settings. `loadShellStartupFiles` is off unless a test turns it on: a command's output then never
	 * depends on the runner's shell startup files, or on its shell taking too long to start.
	 */
	settings?: Partial<Settings>;
	settingsManager?: SettingsManager;
	/** A models.json the session's model runtime loads. Default: none. */
	modelsPath?: string;
	systemPrompt?: string;
	tools?: AgentTool[];
	customTools?: ToolDefinition[];
	initialActiveToolNames?: string[];
	initialContextTransform?: CreateAgentSessionOptions["initialContextTransform"];
	allowedToolNames?: string[];
	excludedToolNames?: string[];
	resourceLoader?: ResourceLoader;
	extensionFactories?: Array<ExtensionFactory | CreateTestExtensionsResultInput>;
	withConfiguredAuth?: boolean;
	subagentPolicy?: SubagentChildPolicy;
	finishTurn?: Agent["finishTurn"];
	/** The agent directory a session kept in a store spills oversized tool results into. */
	storageAgentDir?: string;
	/**
	 * Lets the session start in-process child sessions on the same faux provider. An object overrides the options
	 * each child session is created with.
	 */
	childSessions?: boolean | Partial<CreateAgentSessionOptions>;
}

export interface Harness {
	session: AgentSession;
	sessionManager: SessionManager;
	settingsManager: SettingsManager;
	authStorage: AuthStorage;
	faux: FauxProviderRegistration;
	models: [Model<string>, ...Model<string>[]];
	getModel(): Model<string>;
	getModel(modelId: string): Model<string> | undefined;
	setResponses: (responses: FauxResponseStep[]) => void;
	appendResponses: (responses: FauxResponseStep[]) => void;
	getPendingResponseCount: () => number;
	events: AgentSessionEvent[];
	eventsOfType<T extends AgentSessionEvent["type"]>(type: T): Extract<AgentSessionEvent, { type: T }>[];
	tempDir: string;
	cleanup: () => Promise<void>;
}

function createTempDir(): string {
	const tempDir = join(tmpdir(), `pi-suite-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	mkdirSync(tempDir, { recursive: true });
	return tempDir;
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const tempDir = createTempDir();
	const fauxProvider: FauxProviderRegistration = registerFauxProvider({
		...options.fauxProvider,
		models: options.models,
		provider: options.provider ?? options.fauxProvider?.provider,
	});
	fauxProvider.setResponses([]);
	const model = fauxProvider.getModel();
	const toolMap = options.tools ? Object.fromEntries(options.tools.map((tool) => [tool.name, tool])) : undefined;
	const withConfiguredAuth = options.withConfiguredAuth ?? true;
	const extensionRunnerRef: { current?: ExtensionRunner } = {};

	const sessionManager = options.sessionManager ?? SessionManager.inMemory();
	const settings: Partial<Settings> = { loadShellStartupFiles: false, ...options.settings };
	const settingsManager = options.settingsManager ?? SettingsManager.inMemory(settings);

	const authStorage = AuthStorage.inMemory();
	if (withConfiguredAuth) {
		await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	}
	const modelRuntime = await ModelRuntime.create({
		credentials: authStorage,
		modelsPath: options.modelsPath ?? null,
		modelsStore: new InMemoryCodingAgentModelsStore(),
	});
	if (withConfiguredAuth) {
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			apiKey: "faux-key",
			api: fauxProvider.api,
			models: fauxProvider.models.map((registeredModel) => ({
				id: registeredModel.id,
				name: registeredModel.name,
				api: registeredModel.api,
				reasoning: registeredModel.reasoning,
				input: registeredModel.input,
				inputLimits: registeredModel.inputLimits,
				cost: registeredModel.cost,
				contextWindow: registeredModel.contextWindow,
				maxTokens: registeredModel.maxTokens,
				baseUrl: registeredModel.baseUrl,
			})),
		});
	}

	const agent = new Agent({
		streamFn: streamSimple,
		finishTurn: options.finishTurn,
		// As createAgentSession does: the session's settings decide how many queued messages a turn takes.
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		getApiKey: () => (withConfiguredAuth ? "faux-key" : undefined),
		initialState: {
			model,
			systemPrompt: options.systemPrompt ?? "",
			tools: [],
		},
		convertToLlm,
		onPayload: async (payload) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) {
				return payload;
			}
			return runner.emitBeforeProviderRequest(payload);
		},
		onResponse: async (response) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		transformContext: async (messages: AgentMessage[]) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
	});
	const extensionsResult = options.extensionFactories
		? await createTestExtensionsResult(options.extensionFactories, tempDir)
		: undefined;
	const resourceLoader =
		options.resourceLoader ?? createTestResourceLoader(extensionsResult ? { extensionsResult } : undefined);

	// As createAgentSession does, find where sessions are stored before the session exists (#6975), so tests
	// that count event loop turns do not count the file system's.
	await prepareSessionMemoryGuideline();
	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: options.cwd ?? tempDir,
		modelRuntime,
		resourceLoader,
		baseToolsOverride: toolMap,
		customTools: options.customTools,
		initialActiveToolNames: options.initialActiveToolNames,
		contextProjectionTransform: options.initialContextTransform,
		usesDefaultTools: options.initialActiveToolNames === undefined,
		allowedToolNames: options.allowedToolNames,
		excludedToolNames: options.excludedToolNames,
		extensionRunnerRef,
		subagentPolicy: options.subagentPolicy,
		storageAgentDir: options.storageAgentDir,
		...(options.childSessions !== undefined && options.childSessions !== false
			? {
					childSessionOptions: (child: CreateAgentSessionOptions): CreateAgentSessionOptions => ({
						cwd: tempDir,
						agentDir: tempDir,
						modelRuntime,
						model,
						settingsManager: SettingsManager.inMemory(settings),
						resourceLoader: createTestResourceLoader(),
						builtins: { subagents: false, mcp: false, "web-access": false, intercom: false },
						noTools: "builtin",
						...child,
						...(options.childSessions === true ? {} : options.childSessions),
					}),
				}
			: {}),
	});

	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => {
		events.push(event);
	});

	return {
		session,
		sessionManager,
		settingsManager,
		authStorage,
		faux: fauxProvider,
		models: fauxProvider.models,
		getModel: fauxProvider.getModel,
		setResponses: fauxProvider.setResponses,
		appendResponses: fauxProvider.appendResponses,
		getPendingResponseCount: fauxProvider.getPendingResponseCount,
		events,
		eventsOfType<T extends AgentSessionEvent["type"]>(type: T) {
			return events.filter((event): event is Extract<AgentSessionEvent, { type: T }> => event.type === type);
		},
		tempDir,
		async cleanup() {
			// #3105: persistence must settle before fixture files and providers disappear.
			try {
				await session.dispose();
			} finally {
				fauxProvider.unregister();
				if (existsSync(tempDir)) removeTestDirectory(tempDir, { retries: 10, retryDelayMs: 100 });
			}
		},
	};
}
