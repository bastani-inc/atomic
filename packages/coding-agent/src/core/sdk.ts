import { join, relative, sep } from "node:path";
import { isProxy } from "node:util/types";
import { Agent, type AgentMessage, setDefaultStreamFn, type ThinkingLevel } from "@bastani/atomic-agent-core";
import { getOpenCodeSessionHeaders, normalizeProviderId } from "@bastani/atomic-ai";
import { stageAnthropicSerializedBody } from "@bastani/atomic-ai/api/anthropic-serialized-body";
import {
	type Api,
	clampThinkingLevel,
	type Message,
	type Model,
	modelsAreEqual,
	type ProviderHeaders,
	streamSimple,
	type Usage,
} from "@bastani/atomic-ai/compat";
import { getAtomicEnvValue } from "@bastani/atomic-ai/utils/provider-env";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { getAgentDir } from "../config.js";
import { RESOURCE_TOOL_NAMES } from "../extensions/mcp/tool-records.ts";
import { nativeModuleProblem, nativeModuleUnavailable } from "../utils/native-module.ts";
import { resolvePath } from "../utils/paths.ts";
import { isPowerShellAvailableAsync } from "../utils/shell.ts";
import { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import { markRuntimeStreamFunction } from "./agent-session-models.ts";
import {
	enableReleaseWhenIdle,
	notReopenable,
	parseReleaseWhenIdle,
	type ReleaseWhenIdleOptions,
} from "./agent-session-release.ts";
import { openSessionSnapshots } from "./agent-session-snapshots.js";
import { bindChildTaskNotices, childCommandTaskHost, openChildCommandTaskHost } from "./agent-session-tasks.js";
import { type ForkReplayHook, restoreAnthropicReplayThinkingBlocks } from "./anthropic-thinking-guard.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { getBuiltinPackageLocations, getBuiltinPackagePaths } from "./builtin-packages.ts";
import { withBuiltinResourceLoader } from "./builtin-resource-loader.ts";
import { getDefaultCacheRetention } from "./cache-retention.ts";
import { CacheWarmer } from "./cache-warmer.ts";
import { inheritChildSessionOptionsWithDefaults } from "./child-session-options.ts";
import { getClientIdentity } from "./client-identity.ts";
import { migrateCompactionModelSettings } from "./compaction/model-resolver.js";
import { findUnansweredToolCall } from "./compaction/turn-safety.js";
import { markTrustedContextTransform } from "./context-tool-pairing.js";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import { startupCleanupFailureMessage } from "./extension-startup-failure.ts";
import type { ExtensionRunner } from "./extensions/index.js";
import {
	factoryAcquisitions,
	factoryRollbackError,
	rollbackFactoryAcquisitions,
} from "./extensions/loader-rollback.ts";
import { getModelFastRoute, streamWithFastRoute, withFastRouteStreamOptions } from "./fast-model-routing.ts";
import { deferFirstPromptModel } from "./first-prompt-model.ts";
import {
	acceptsForkReplay,
	captureForkReplayPair,
	type ForkReplayFilter,
	type ForkReplayPair,
	forkReplayFilter,
	isForkHeader,
} from "./fork-replay-pair.ts";
import { type ForkReplayWire, repairSerializedForkReplay } from "./fork-replay-wire.ts";
import { SessionIntercomPolicy, validateIntercomSessionOptions } from "./intercom-policy.ts";
import { markLifecycleTiming } from "./lifecycle-timings.ts";
import {
	isMandatoryResourceLoader,
	isolateMandatoryResourceLoader,
	mandatoryLoaderCoversBuiltins,
	withMandatoryResourceLoader,
} from "./mandatory-resource-loader.ts";
import { getNativeMcpToolIdentity, matchesMcpDirectToolSelection } from "./mcp-child-policy.ts";
import {
	convertToLlm,
	convertToLlmWithForkBoundaries,
	LlmConversion,
	repairOrphanToolResults,
	withImagesBlocked,
} from "./messages.ts";
import { prewarmModelApi } from "./model-api-prewarm.ts";
import { modelCallUsage } from "./model-call-usage.ts";
import { formatModelLabel } from "./model-label.ts";
import { findInitialModel, resolveRestoredModelReference, uncachedCopilotModelHint } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.js";
import { type ModelRuntimeSimpleStreamOptions, mergeHeaders } from "./model-runtime-streaming.ts";
import { sanitizeOpenAIResponsesPayload } from "./openai-responses-payload-sanitizer.ts";
import { scrubPreCompactionAssistantUsageForSession } from "./provider-context-usage.ts";
import { providerAdmissionTimeout } from "./provider-request-admission.js";
import { notifySessionProviderRequestDispatched } from "./provider-request-dispatch.ts";
import { rememberRequestSecrets, requestSecrets } from "./request-secret-redaction.ts";
import { currentResourceAdmission } from "./resource-admission-scope.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import {
	adoptDedicatedSessionLoader,
	canCloneDefaultResourceDiscovery,
	defaultLoaderCoversBuiltins,
} from "./resource-loader-core.ts";
import { restoredCacheCheckpoint, restoredThinkingBudgets, withCacheCheckpoint } from "./resume-cache-checkpoint.ts";
import type { CreateAgentSessionOptions, CreateAgentSessionResult, ResourceAdmission } from "./sdk-types.ts";
import { sessionAccountCheckpoint } from "./session-account-model.ts";
import { acquireLiveSessionClaim } from "./session-claims.js";
import { sessionLifecycleCreation, sessionLifecycleScopes } from "./session-lifecycle-scope.ts";
import {
	ownedSessionManagerStores,
	ownedSessionPermits,
	ownedSessionStores,
	sessionGenerationClosing,
	sessionLifetime,
	trackSessionWork,
} from "./session-lifecycle-work.ts";
import { observeSessionLoadHistory, type SessionLoadPhase, withInitialSessionLoad } from "./session-load-events.js";
import { SessionManager } from "./session-manager.ts";
import { physicalForkHeader } from "./session-manager-core.ts";
import { createSessionId } from "./session-manager-validation.ts";
import { prepareSessionOpenMarkers } from "./session-open-markers.js";
import { registerStartupRollback, rollbackStartup } from "./session-startup-rollback.ts";
import { resolveSessionStore } from "./session-storage.js";
import { sessionStoreBinding, sessionStoreMove } from "./session-store-binding.ts";
import { SettingsManager } from "./settings-manager.ts";
import { applyToolModifiers, getToolListError, isToolModifier } from "./settings-merge.js";
import { ownedSettingsManagers } from "./settings-write-ownership.ts";
import type { SnapshotRestoreReport } from "./snapshots/index.js";
import { defaultSessionDatabasePathAsync } from "./storage/file-identity.js";
import { validateProcessStorageAsync } from "./storage/process-selection.js";
import { selectStorageAsync } from "./storage/selection.js";
import { MemorySessionStore } from "./storage/session/memory-session-store.js";
import { admitSessionManagerOpen, releaseSessionManagerReadHold } from "./storage/session/session-open-fence.js";
import type { SessionStore } from "./storage/session/types.js";
import { setUsageObservationStore, usageObservationStore } from "./storage/session/usage-observations.js";
import { migrateDecisionModelSettings } from "./structured-output/resolver.js";
import { prepareSessionMemoryGuideline } from "./system-prompt.ts";
import { createChildCommandTaskOwner } from "./tasks/child-command-owner.js";
import { time } from "./timings.ts";
import { isToolDeclarationHidden } from "./tool-loadout.js";
import { createToolNameMatcher, isMcpToolName } from "./tool-selection.ts";
import { refreshConfig as refreshAskUserQuestionConfig } from "./tools/ask-user-question/config.ts";
import type { ProjectHistory } from "./tools/history-protocol.ts";
import { allToolNames, defaultToolSelectionFor } from "./tools/index.js";
import { forkCacheSessionId } from "./transformed-system-prompt.ts";
import {
	assertSessionManagerInWorktreeAsync,
	bindSessionWorkspace,
	recordSessionWorkspace,
	WORKSPACE_WRITE_TOOL_NAMES,
	workspaceSessionCwdAsync,
} from "./workspace/session.ts";

export type { ModelFallbackReason } from "./model-resolver-types.ts";
export { withResourceAdmission } from "./resource-admission-scope.ts";
export * from "./sdk-exports.ts";
export type {
	AtomicBuiltin,
	CreateAgentSessionOptions,
	CreateAgentSessionResult,
	ResourceAdmission,
	ResourceAdmissionRequest,
	ResourcePermit,
	ResourceProcessIdentity,
	SessionStorageOption,
} from "./sdk-types.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn.
setDefaultStreamFn(streamSimple);

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/** Keep static model headers visible to hooks without promoting unchanged defaults to request overrides. */
function removeUnownedModelHeaders(
	headers: ProviderHeaders | undefined,
	modelHeaders: ProviderHeaders | undefined,
	requestHeaders: ProviderHeaders | undefined,
): ProviderHeaders | undefined {
	if (!headers || !modelHeaders) return headers;
	const requestOwned = new Set(Object.keys(requestHeaders ?? {}).map((name) => name.toLowerCase()));
	const filtered = { ...headers };
	for (const [modelName, modelValue] of Object.entries(modelHeaders)) {
		const lowerName = modelName.toLowerCase();
		if (requestOwned.has(lowerName)) continue;
		for (const [name, value] of Object.entries(filtered)) {
			if (name.toLowerCase() === lowerName && value === modelValue) delete filtered[name];
		}
	}
	return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@bastani/atomic-ai/compat';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
function sessionIntercomPolicyFor(options: CreateAgentSessionOptions): SessionIntercomPolicy | undefined {
	const parent = options.parentIntercomPolicy;
	if (parent !== undefined) {
		const own = options.subagentPolicy?.intercomGroup;
		return SessionIntercomPolicy.forChild(own !== undefined && own.trim().length > 0 ? own : parent.home, parent);
	}
	return options.intercom === undefined ? undefined : SessionIntercomPolicy.fromOptions(options.intercom);
}

export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	if (sessionLifecycleCreation.getStore()?.replacement) return createScopedSession(options, false);
	const target = options.sessionManager?.getSessionId() ?? options.cwd ?? process.cwd();
	return withInitialSessionLoad(
		target,
		(phase) => {
			phase("Preparing session");
			return observeSessionLoadHistory(phase, () => createScopedSession(options, false, true, true, phase));
		},
		(result) => result.session,
	);
}

/** Internal CLI assembly seam. Not exported from the package entrypoint. */
export function createUnstartedAgentSession(
	options: CreateAgentSessionOptions,
	persistInitialState = true,
	recoverMissingModel = false,
	restoreSnapshots = true,
): Promise<CreateAgentSessionResult> {
	return createScopedSession(options, true, persistInitialState, recoverMissingModel, undefined, restoreSnapshots);
}

function createScopedSession(
	options: CreateAgentSessionOptions,
	deferStart: boolean,
	persistInitialState = true,
	recoverMissingModel = !deferStart,
	phase?: SessionLoadPhase,
	restoreSnapshots = true,
): Promise<CreateAgentSessionResult> {
	let releaseWhenIdle: ReleaseWhenIdleOptions | undefined;
	try {
		// A session cannot run without Atomic's native module: say why it cannot load before anything opens.
		const nativeProblem = nativeModuleProblem();
		if (nativeProblem !== undefined) return nativeModuleUnavailable(nativeProblem);
		releaseWhenIdle = parseReleaseWhenIdle(options.releaseWhenIdle);
		if (options.intercom !== undefined) validateIntercomSessionOptions(options.intercom);
	} catch (error) {
		return Promise.reject(error);
	}
	if (releaseWhenIdle !== undefined && options.sessionManager !== undefined) {
		const unreopenable = notReopenable(
			options.sessionManager.getSessionId(),
			options.sessionManager.getSessionStore(),
		);
		if (unreopenable !== undefined) return Promise.reject(unreopenable);
	}
	const inherited = sessionLifecycleCreation.getStore();
	const canInherit = Boolean(inherited && !inherited.claimed);
	const adopted = canInherit ? undefined : adoptDedicatedSessionLoader(options.resourceLoader);
	const context = canInherit ? inherited! : { scope: adopted?.scope ?? {} };
	return sessionLifecycleCreation.run({ ...context, claimed: true }, async () => {
		const result = await factoryAcquisitions.run(
			{ pending: adopted ? adopted.acquired : new Map(), replacement: context.replacement },
			async () => {
				const acquisition: SessionAcquisition = {
					store: options.sessionManager ? ownedSessionManagerStores.get(options.sessionManager) : undefined,
				};
				if (options.sessionManager) ownedSessionManagerStores.delete(options.sessionManager);
				const admission =
					options.resourceAdmission === null
						? undefined
						: (options.resourceAdmission ?? currentResourceAdmission());
				try {
					acquisition.release = await acquireSessionPermit(admission, options);
					const scopedOptions = {
						...options,
						extensionBindings: options.extensionBindings ?? context.bindings,
						resourceAdmission: admission,
					};
					// Only inspect the fresh spread's own data. Selection still reads the model after the history filter.
					return await constructAgentSession(
						scopedOptions,
						deferStart,
						persistInitialState,
						acquisition,
						recoverMissingModel &&
							(Object.hasOwn(scopedOptions, "model") ? !scopedOptions.model : !("model" in scopedOptions)),
						restoreSnapshots,
						phase,
					);
				} catch (error) {
					const failures = await rollbackFactoryAcquisitions();
					if (acquisition.store) {
						try {
							// A resume's open mark that the session's admission did not take over goes before its store closes.
							if (options.sessionManager) await releaseSessionManagerReadHold(options.sessionManager);
							await acquisition.store.close();
						} catch (cause) {
							failures.push(cause);
						}
					}
					if (!failures.length) await acquisition.release?.();
					throw factoryRollbackError(error, failures);
				} finally {
					await acquisition.releaseClaim?.();
					await acquisition.releaseOpenMarker?.();
				}
			},
		);
		sessionLifecycleScopes.set(result.session, context.scope);
		if (releaseWhenIdle !== undefined)
			enableReleaseWhenIdle(result.session as unknown as AgentSessionInternalSurface, releaseWhenIdle);
		return result;
	});
}

/** The session's permit, telling `onResourceAdmissionWait` while the session waits for it. */
async function acquireSessionPermit(
	admission: ResourceAdmission | undefined,
	options: CreateAgentSessionOptions,
): Promise<Awaited<ReturnType<ResourceAdmission["acquire"]>> | undefined> {
	if (!admission) return undefined;
	options.onResourceAdmissionWait?.(true);
	try {
		return await admission.acquire(
			"session",
			options.resourceAdmissionSignal,
			options.resourceAdmissionDelegated ? { delegated: true } : undefined,
		);
	} finally {
		options.onResourceAdmissionWait?.(false);
	}
}

/** What creating a session acquired, released when creation fails. */
interface SessionAcquisition {
	store?: SessionStore;
	release?: () => Promise<void>;
	releaseClaim?: () => Promise<void>;
	releaseOpenMarker?: () => Promise<void>;
	/** The supplied session as its resume opened it, holding the pooled worktrees it continues in (#4748). */
	resumed?: SessionManager;
}

async function constructAgentSession(
	options: CreateAgentSessionOptions,
	deferStart: boolean,
	persistInitialState: boolean,
	acquisition: SessionAcquisition,
	recoverMissingModel: boolean,
	restoreSnapshots: boolean,
	_phase?: SessionLoadPhase,
): Promise<CreateAgentSessionResult> {
	const workspace =
		options.workspace === undefined
			? undefined
			: await bindSessionWorkspace(options.workspace, options.sessionManager, options.resourceAdmissionSignal);
	if (workspace !== undefined) await assertSessionManagerInWorktreeAsync(workspace, options.sessionManager);
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	await validateProcessStorageAsync(agentDir);
	// CLI assembly has already claimed the session; public SDK sessions open it here.
	if (!deferStart && options.sessionManager?.isPersisted()) {
		acquisition.releaseClaim = await acquireLiveSessionClaim(options.sessionManager.getSessionId(), { agentDir });
	}
	const suppliedSession = options.sessionManager;
	acquisition.resumed = suppliedSession;
	const cwd =
		workspace === undefined
			? resolvePath(options.cwd ?? suppliedSession?.getCwd() ?? process.cwd())
			: await workspaceSessionCwdAsync(workspace, options.cwd);
	let resourceLoader = options.resourceLoader;
	// The concrete default can rediscover into private storage (including deferred
	// CLI configuration). Custom discovery stays delegated; composition instantiates
	// its extensions independently without replacing overridden resource policy.
	if (canCloneDefaultResourceDiscovery(resourceLoader)) {
		resourceLoader = await resourceLoader.createSessionLoader(sessionLifecycleCreation.getStore()!.scope);
	}
	if (resourceLoader) resourceLoader = await isolateMandatoryResourceLoader(resourceLoader);

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime =
		options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath, refreshOnCreate: false }));
	const restore = { allowNetwork: false };
	const observing =
		recoverMissingModel && ModelRuntime[sessionAccountCheckpoint](modelRuntime)
			? sessionLifecycleCreation.getStore()
			: undefined;
	let missingCatalog = false;
	const skipRedundantRestore = !observing && ModelRuntime.consumeStartupCatalogRestored(modelRuntime);
	if (!skipRedundantRestore) {
		if (observing) {
			observing.catalogRuntime = modelRuntime;
			observing.catalogRestore = restore;
		}
		try {
			await modelRuntime.refresh(restore);
			missingCatalog = observing?.copilotObservation === "confirmed";
		} finally {
			if (observing) {
				observing.catalogRuntime = undefined;
				observing.catalogRestore = undefined;
				observing.copilotObservation = undefined;
			}
		}
	}

	const settingsManager = options.settingsManager ?? (await SettingsManager.createAsync(cwd, agentDir));
	migrateCompactionModelSettings(settingsManager, () => modelRuntime.getAllModels());
	migrateDecisionModelSettings(settingsManager, () => modelRuntime.getAllModels());
	const effectiveSettings = settingsManager.getSettings();
	let sessionManager = suppliedSession;
	if (!sessionManager) {
		const sessionStore =
			options.sessionStore ??
			(options.storage === undefined
				? undefined
				: await selectStorageAsync(options.storage, "sdk", "storage", () =>
						defaultSessionDatabasePathAsync(agentDir, effectiveSettings),
					));
		const store = await resolveSessionStore(cwd, {
			agentDir,
			settings: effectiveSettings,
			sessionStore,
		});
		if (store !== options.sessionStore) acquisition.store = store;
		const id = createSessionId();
		if (!(store instanceof MemorySessionStore))
			acquisition.releaseClaim = await acquireLiveSessionClaim(id, { agentDir });
		sessionManager = await SessionManager.create(store, cwd, { id });
	}
	if (sessionManager.isPersisted()) {
		// Commit and await the open marker before inspecting history or constructing AgentSession; reloads if a
		// concurrent trim changed the session's revision since it was opened.
		acquisition.releaseOpenMarker = await admitSessionManagerOpen(sessionManager, agentDir);
	}
	const sessionMemoryLookup = prepareSessionMemoryGuideline();
	setUsageObservationStore(modelRuntime, usageObservationStore(sessionManager.getSessionStore()));
	sessionStoreBinding(sessionManager)?.watch((state) => {
		if (state.status === "open")
			setUsageObservationStore(modelRuntime, usageObservationStore(sessionManager.getSessionStore()));
	});

	if (workspace !== undefined && persistInitialState) await recordSessionWorkspace(sessionManager, workspace);

	if (!resourceLoader) {
		const disabledBuiltins = options.builtins
			? Object.entries(options.builtins)
					.filter(([, enabled]) => enabled === false)
					.map(([name]) => name)
			: undefined;
		resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			builtinPackagePaths: getBuiltinPackagePaths(options.builtins),
			...(disabledBuiltins && disabledBuiltins.length > 0 ? { disabledBuiltinExtensions: disabledBuiltins } : {}),
			reportUnreadableContextFiles: options.reportUnreadableContextFiles,
		});
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}
	if (
		(options.resourceLoader || options.builtins) &&
		(!isMandatoryResourceLoader(resourceLoader) ||
			(options.builtins !== undefined && !mandatoryLoaderCoversBuiltins(resourceLoader, options.builtins))) &&
		!defaultLoaderCoversBuiltins(resourceLoader, options.builtins)
	) {
		resourceLoader = await withBuiltinResourceLoader(resourceLoader, cwd, agentDir, options.builtins);
	}
	if (options.builtins?.intercom !== false) {
		resourceLoader = await withMandatoryResourceLoader(resourceLoader, cwd, agentDir);
	}

	// Check if session has existing data to restore
	const existingSession = sessionManager.buildSessionContext();
	const repairedMessages = repairOrphanToolResults(existingSession.messages, { repairTrailing: true });
	const existingMessages = options.initialContextTransform
		? options.initialContextTransform(repairedMessages)
		: repairedMessages;
	const hasExistingSession = existingMessages.length > 0;
	const branch = sessionManager.getBranch();
	const recoveringToolCall =
		repairedMessages !== existingSession.messages &&
		findUnansweredToolCall(branch) !== undefined &&
		!isForkHeader(physicalForkHeader(sessionManager));
	const hasThinkingEntry = branch.some((entry) => entry.type === "thinking_level_change");
	// Only the matching built-in filter opts in. A caller's filter remains an ordinary unary method.
	const filter: ForkReplayFilter | undefined =
		existingMessages !== repairedMessages &&
		!isProxy(options) &&
		Object.getOwnPropertyDescriptor(options, "subagentPolicy")?.value
			? Object.getOwnPropertyDescriptor(options, forkReplayFilter)?.value
			: undefined;
	let header =
		filter && filter.project === Object.getOwnPropertyDescriptor(options, "initialContextTransform")?.value
			? physicalForkHeader(sessionManager)
			: undefined;
	let openingPair =
		filter && isForkHeader(header) && (!options.model || acceptsForkReplay(options.model))
			? captureForkReplayPair(repairedMessages, existingMessages, filter, branch, options.model)
			: undefined;
	if (!openingPair) header = undefined;
	let activeForkPair = openingPair;
	const requestContextProjectionTransform =
		openingPair &&
		((messages: AgentMessage[]) => {
			const projected = filter!.project(messages);
			activeForkPair =
				acceptsForkReplay(agent.state.model) &&
				physicalForkHeader(sessionManager) === header &&
				openingPair!.matches(
					messages,
					projected,
					(session as unknown as AgentSessionInternalSurface)._entryIdsByMessage,
				)
					? openingPair
					: undefined;
			return projected;
		});

	let model = options.model;
	let missingAccountModel: string | undefined;
	let modelFallbackMessage: string | undefined;
	let modelFallbackReason: import("./model-resolver-types.ts").ModelFallbackReason | undefined;

	// If session has data, try to restore model from it
	if (!model && hasExistingSession && existingSession.model) {
		model = await resolveRestoredModelReference(
			existingSession.model.provider,
			existingSession.model.modelId,
			modelRuntime,
		);
		if (!model) {
			const { provider, modelId } = existingSession.model;
			const uncachedHint = uncachedCopilotModelHint(provider, modelId, modelRuntime);
			if (
				uncachedHint &&
				missingCatalog &&
				(!deferStart ||
					(settingsManager.getDefaultProvider() === "github-copilot" &&
						settingsManager.getDefaultModel() === modelId))
			)
				missingAccountModel = modelId;
			const label = formatModelLabel({ provider, id: modelId });
			modelFallbackMessage = uncachedHint
				? `Could not restore model ${label}: ${uncachedHint}, or choose another model with /model.`
				: `Could not restore model ${label}`;
			// A saved Copilot model that is only missing from the cache must not be replaced silently.
			modelFallbackReason = uncachedHint ? "configured-provider-unsupported" : "session-restore";
		}
	}
	if (!model && modelFallbackReason !== "configured-provider-unsupported") {
		const defaultProvider = settingsManager.getDefaultProvider();
		const defaultModelId = settingsManager.getDefaultModel();
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			defaultProvider,
			defaultModelId,
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		if (!model) {
			if (result.fallbackReason === "configured-provider-unsupported") {
				if (missingCatalog && defaultProvider === "github-copilot") missingAccountModel = defaultModelId;
				modelFallbackMessage = result.fallbackMessage;
				modelFallbackReason = result.fallbackReason;
			} else if (!modelFallbackMessage) {
				modelFallbackMessage = result.fallbackMessage ?? formatNoModelsAvailableMessage();
				modelFallbackReason = result.fallbackReason ?? "no-models-available";
			}
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${formatModelLabel(model)}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	const requestedThinking = thinkingLevel;
	// Fall back to per-model override, then global default
	if (thinkingLevel === undefined && model) {
		thinkingLevel = settingsManager.getModelThinkingLevel(model.provider, model.id);
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	// `defaultTools` narrows only the initial BUILT-IN selection. It must not
	// narrow `allowedToolNames`: a narrow allowlist would drop every extension
	// and SDK custom tool (subagent, intercom, mcp, web_search, ...)
	// for any user who configures it (upstream 4d9aa837 + companion fix 541045ae).
	const toolListError = options.tools ? getToolListError(options.tools) : undefined;
	if (toolListError) throw new Error(`Invalid tools option: ${toolListError}`);
	const powerShellAvailable = await isPowerShellAvailableAsync();
	const builtinDefaultToolNames = defaultToolSelectionFor(powerShellAvailable, resourceLoader);
	const defaultToolNames = options.noTools
		? []
		: (settingsManager.getDefaultToolsWith(builtinDefaultToolNames) ?? builtinDefaultToolNames);
	const toolModifiers = options.tools?.some(isToolModifier) ? options.tools : undefined;
	const suppressedBuiltins =
		options.noTools === "builtin" && options.parentToolPolicy?.inherit
			? new Set<string>([...allToolNames, ...builtinDefaultToolNames])
			: undefined;
	const replaceInheritedMcp =
		options.parentToolPolicy?.inherit && options.subagentPolicy?.mcpDirectTools !== undefined;
	const allowedToolNames =
		options.noTools === "all"
			? []
			: toolModifiers
				? undefined
				: options.tools?.filter(
						(name) => !suppressedBuiltins?.has(name) && !(replaceInheritedMcp && isMcpToolName(name)),
					);
	const selectedToolNames = toolModifiers ? applyToolModifiers(defaultToolNames, toolModifiers) : allowedToolNames;
	const inheritedActive = options.parentToolPolicy?.inherit
		? new Set([...(options.parentToolNames ?? []), ...(options.parentHiddenTools ?? [])])
		: undefined;
	// A read-only workspace excludes the file-writing tools, which wins over any tool selection, also after a reload.
	const excludedTools =
		workspace?.sandbox === "read-only"
			? [...(options.excludedTools ?? []), ...WORKSPACE_WRITE_TOOL_NAMES]
			: options.excludedTools;
	const isExcludedTool = excludedTools ? createToolNameMatcher(excludedTools) : undefined;
	const initialActiveToolNames = (options.noTools === "all" ? [] : (selectedToolNames ?? defaultToolNames)).filter(
		(name) => !isExcludedTool?.(name) && (!inheritedActive || inheritedActive.has(name)),
	);
	const intercomPolicy = sessionIntercomPolicyFor(options);
	let subagentPolicy = options.subagentPolicy;
	if (subagentPolicy && (subagentPolicy.depth ?? 0) >= 1) {
		const selectors = options.noTools === "all" ? [] : subagentPolicy.mcpDirectTools;
		const parent = options.parentToolPolicy;
		const mcpToolGrants = parent?.mcpTools
			.filter(
				({ name, server, tool }) =>
					allowedToolNames?.includes(name) || matchesMcpDirectToolSelection(selectors ?? [], server, tool),
			)
			.map(({ name, server, tool, deferred }) => ({
				server,
				tool,
				deferred: parent.inherit && deferred,
				active: inheritedActive?.has(name) ?? false,
			}));
		subagentPolicy = {
			...subagentPolicy,
			fanoutAuthorized:
				subagentPolicy.fanoutAuthorized &&
				options.builtins?.subagents !== false &&
				(!selectedToolNames || createToolNameMatcher(selectedToolNames)("subagent")) &&
				!createToolNameMatcher(options.excludedTools ?? [])("subagent"),
			tools: allowedToolNames,
			mcpDirectTools:
				mcpToolGrants?.map(({ server, tool }) => `${server}/${tool}`) ?? selectors ?? (allowedToolNames && []),
			mcpToolGrants,
			activeMcpResourceTools: inheritedActive
				? initialActiveToolNames.filter((name) => RESOURCE_TOOL_NAMES.has(name))
				: undefined,
			...(parent?.codemodeRoutingOnly ? { codemodeRoutingOnly: true } : {}),
		};
	}
	const childBuiltins = { ...options.builtins };

	let agent: Agent;

	let lastConvertedLlmMessages: Message[] | undefined;
	let requestForkBoundaries: ForkReplayPair | undefined;
	let cacheCheckpoint = restoredCacheCheckpoint(existingMessages);
	/** The provider message each input message of the latest conversion became, by input position. */
	let convertedRows: readonly (Message | undefined)[] | undefined;
	// Each request converts what the previous one did not.
	const conversion = new LlmConversion();
	const convertRecordingRows = (messages: AgentMessage[]): Message[] =>
		cacheCheckpoint
			? conversion.convert(messages, (normalized) => {
					convertedRows = normalized;
				})
			: conversion.convert(messages);

	let convertForRequest = convertRecordingRows;
	if (openingPair) {
		convertForRequest = (messages) => {
			const pair = activeForkPair;
			requestForkBoundaries = undefined;
			return pair
				? convertToLlmWithForkBoundaries(messages, (normalized) => {
						requestForkBoundaries = pair.converted(messages, normalized);
					})
				: convertToLlm(messages);
		};
	}
	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
		let converted = convertForRequest(messages);
		// A fork's opening request matches its replay pair by message identity, so it is left as it is.
		if (cacheCheckpoint && !openingPair && convertedRows) {
			const checkpoint = withCacheCheckpoint(messages, convertedRows, converted, cacheCheckpoint);
			converted = checkpoint.converted;
			if (!checkpoint.keep) cacheCheckpoint = undefined;
		}
		convertedRows = undefined;
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			lastConvertedLlmMessages = converted;
			return converted;
		}
		const filtered = withImagesBlocked(converted);
		lastConvertedLlmMessages = filtered;
		return filtered;
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const cacheWarmer = new CacheWarmer(
		{
			streamSimple: (model, context, requestOptions) => {
				const extension = modelRuntime.getRegisteredProviderConfig(model.provider);
				return getModelFastRoute(model)?.serviceTier !== undefined &&
					extension?.aliasOf === undefined &&
					!(extension?.streamSimple && extension.api === model.api)
					? streamWithFastRoute(model, context, requestOptions)
					: modelRuntime.streamSimple(model, context, requestOptions);
			},
		},
		sessionManager,
		() => settingsManager.getCacheWarmingMode(),
		async (event) => {
			const runner = extensionRunnerRef.current;
			if (!runner) {
				return event.action;
			}
			return (await runner.emitCacheWarmingDecision(event)) ?? event.action;
		},
		(refresh) => trackSessionWork(session, refresh),
	);

	const handleProviderStreamEvent: NonNullable<ModelRuntimeSimpleStreamOptions["onProviderStreamEvent"]> = async (
		data,
		model,
	) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("provider_stream_event")) return;
		await runner.emit({
			type: "provider_stream_event",
			provider: model.provider,
			api: model.api,
			model: model.id,
			data,
		});
	};

	// Keep the ordinary SDK callback a payload callback. Only our own first native stream gets the
	// private receipt and transport; manual callback calls, warmers and later streams never do.
	type OpeningRequest = { pair: ForkReplayPair; header: typeof header };
	const preparePayload = async (
		payload: unknown,
		model: Model<Api>,
		first?: OpeningRequest,
		receiveWire?: (wire: ForkReplayWire) => void,
	) => {
		// A turn's tools read and write the store this session is still moving to: the request waits for that move.
		const moving = sessionStoreMove(sessionManager);
		if (moving !== undefined) await moving;
		const sourceMessages = lastConvertedLlmMessages;
		const pair = first && physicalForkHeader(sessionManager) === first.header ? first.pair : undefined;
		const hook: ForkReplayHook | undefined = pair ? {} : undefined;
		const guarded = sourceMessages
			? restoreAnthropicReplayThinkingBlocks(payload, sourceMessages, model, pair, hook)
			: payload;
		let finalPayload = guarded;
		const runner = extensionRunnerRef.current;
		if (runner?.hasHandlers("before_provider_request")) {
			if (hook) {
				hook.original = hook.matched;
				hook.matched = undefined;
			}
			finalPayload = await runner.emitBeforeProviderRequest(guarded);
			const samePair =
				hook?.original && first && physicalForkHeader(sessionManager) === first.header ? pair : undefined;
			if (sourceMessages)
				finalPayload = restoreAnthropicReplayThinkingBlocks(finalPayload, sourceMessages, model, samePair, hook);
		}
		if (hook?.matched) {
			const { model, index, earlierContent, laterContent } = hook.matched;
			receiveWire?.({
				model: JSON.stringify(model),
				index,
				earlier: `{"role":"assistant","content":${earlierContent}}`,
				later: `{"role":"assistant","content":${laterContent}}`,
			});
		}
		const sanitizedPayload = sanitizeOpenAIResponsesPayload(finalPayload, model);
		markLifecycleTiming("before-provider-request");
		notifySessionProviderRequestDispatched(session);
		return sanitizedPayload;
	};
	const READONLY_PAYLOAD_HOOK = Symbol.for("atomic.ai.readonly-payload-hook@1");
	const PER_MESSAGE_TRANSFORM = Symbol.for("atomic.context-transform/per-message@1");
	const hasUntrustedContextTransform =
		options.initialContextTransform !== undefined &&
		typeof (options.initialContextTransform as unknown as Record<symbol, unknown>)[PER_MESSAGE_TRANSFORM] !==
			"function";
	const isPreparePayloadReadonly = (): boolean =>
		!hasUntrustedContextTransform &&
		!extensionRunnerRef.current?.hasHandlers("before_provider_request") &&
		!extensionRunnerRef.current?.hasHandlers("context") &&
		!extensionRunnerRef.current?.hasHandlers("context_with_system");
	const onPayload: NonNullable<ModelRuntimeSimpleStreamOptions["onPayload"]> = (payload, model) =>
		preparePayload(payload, model);
	(onPayload as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] = isPreparePayloadReadonly;
	// A forked subagent keeps the prompt-cache key of the session whose conversation it continues.
	const sections = options.systemPromptSections;
	const fork = sections?.fork;
	const cacheSessionId = fork && forkCacheSessionId(existingMessages, fork.sessionId);
	const requestSessionId = () => cacheSessionId ?? sessionManager.getSessionId();

	agent = new Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
			messages: existingMessages,
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, streamOptions) => {
			// The credentials of each request this call prepares stay remembered until the stream's final reply is
			// redacted with all of them, as it settles and before any caller reads it.
			const finishRequests: Array<() => void> = [];
			let streamEnded = false;
			const endRequests = () => {
				streamEnded = true;
				for (const finish of finishRequests.splice(0)) finish();
			};
			const tracked = <T extends { result(): Promise<AgentMessage> }>(stream: T): T => {
				void stream.result().then((reply) => {
					try {
						// A process that loaded an earlier agent-core before an in-place update has no such method.
						agent.redactReplyErrorText?.(reply);
					} finally {
						endRequests();
					}
				}, endRequests);
				return stream;
			};
			let first: OpeningRequest | undefined;
			if (openingPair) {
				if (requestForkBoundaries && streamOptions?.onPayload === onPayload && acceptsForkReplay(model)) {
					first = { pair: requestForkBoundaries, header };
				}
				// Consume even if authentication, a hook, or the transport fails.
				openingPair = undefined;
				activeForkPair = undefined;
				convertForRequest = convertRecordingRows;
				requestForkBoundaries = undefined;
				header = undefined;
				(session as unknown as AgentSessionInternalSurface)._requestContextProjectionTransform = undefined;
			}
			const onProviderStreamEvent = streamOptions?.onProviderStreamEvent ?? handleProviderStreamEvent;
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
			// An explicit provider timeout of 0 expires immediately; a disabled default never starts a timer.
			const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? Infinity : httpIdleTimeoutMs;
			const timeoutMs = streamOptions?.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs;
			const prepareRequest = async (signal: AbortSignal) => {
				const authResult = await modelRuntime.getRequestAuth(model, {
					apiKey: streamOptions?.apiKey,
					env: streamOptions?.env,
					signal,
				});
				const compatibility = authResult ? undefined : await modelRuntime.getCompatibilityRequestConfigAsync(model);
				if (!authResult && compatibility?.authHeader) {
					throw new Error(`No API key found for "${model.provider}"`);
				}
				const auth = {
					apiKey: authResult?.auth.apiKey,
					headers: authResult?.auth.headers ?? compatibility?.headers,
					baseUrl: authResult?.auth.baseUrl,
					env: authResult?.env,
				};
				const requestModel =
					auth.baseUrl !== undefined && auth.baseUrl !== model.baseUrl
						? { ...model, baseUrl: auth.baseUrl }
						: model;
				const websocketConnectTimeoutMs =
					streamOptions?.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs();
				const streamDeadlineMs = streamOptions?.streamDeadlineMs ?? settingsManager.getStreamDeadlineMs();
				// The OpenCode session header joins here, not in `ModelRuntimeStreaming`, so `before_provider_headers`
				// handlers see it and can change or remove it.
				const requestHeaders = mergeHeaders(
					mergeHeaders(getOpenCodeSessionHeaders(requestModel, streamOptions?.sessionId), auth.headers),
					streamOptions?.headers,
				);
				const mergedHeaders = mergeHeaders(model.headers, requestHeaders);
				const headerRunner = extensionRunnerRef.current;
				const assembledHeaders = headerRunner?.hasHandlers("before_provider_headers")
					? await headerRunner.emitBeforeProviderHeaders(mergedHeaders ?? {})
					: mergedHeaders;
				signal.throwIfAborted();
				const extensionProvider = modelRuntime.getRegisteredProviderConfig(requestModel.provider);
				const usesExtensionStream =
					extensionProvider?.streamSimple !== undefined && requestModel.api === extensionProvider.api;
				if (first && (usesExtensionStream || extensionProvider?.aliasOf)) first = undefined;
				const transportHeaders = usesExtensionStream
					? assembledHeaders
					: removeUnownedModelHeaders(assembledHeaders, model.headers, requestHeaders);
				// Fast-vs-normal is the selected model's own identity, so the canonical `-fast` model is what
				// dispatch, the recorded assistant message, session state, and usage all see. The provider
				// adapter reads `fastRoute.upstreamModelId` when it serializes the outbound request.
				const fastRoute = getModelFastRoute(requestModel);
				if (fastRoute?.serviceTier !== undefined && !usesExtensionStream && !authResult) {
					throw new Error(`No API key found for "${model.provider}"`);
				}
				const env = auth.env || streamOptions?.env ? { ...auth.env, ...streamOptions?.env } : undefined;
				// Before the request goes out, so its failure never shows the credentials it was sent with.
				const finish = rememberRequestSecrets(session, requestSecrets(auth.apiKey, transportHeaders, env));
				// A request prepared after the stream ended, such as a later cache-warming request, shows no failure here.
				if (streamEnded) finish();
				else finishRequests.push(finish);
				const cacheRetentionEnv = getAtomicEnvValue("CACHE_RETENTION", env);
				// Shared by the main chat and subagents; provider capability gates still apply.
				const cacheRetention =
					streamOptions?.cacheRetention ??
					(cacheRetentionEnv === "none"
						? "none"
						: !cacheRetentionEnv
							? getDefaultCacheRetention(requestModel)
							: cacheRetentionEnv === "long"
								? "long"
								: "short");
				const fastRouteStreamOptions = withFastRouteStreamOptions(fastRoute, {
					...streamOptions,
					anthropicThinkingDisplay:
						streamOptions?.anthropicThinkingDisplay ?? settingsManager.getAnthropicThinkingDisplay(),
					apiKey: auth.apiKey,
					env,
					cacheRetention,
					timeoutMs,
					websocketConnectTimeoutMs,
					streamDeadlineMs,
					// Replaces the agent loop's default identity; read per request so telemetry changes apply at once.
					identity: getClientIdentity(settingsManager),
					maxRetries: streamOptions?.maxRetries ?? providerRetrySettings.maxRetries,
					maxRetryDelayMs: streamOptions?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
					headers: transportHeaders,
				});
				const nativeFastRoute =
					fastRoute?.serviceTier !== undefined && !usesExtensionStream && extensionProvider?.aliasOf === undefined;
				const requestOptions: ModelRuntimeSimpleStreamOptions = {
					...fastRouteStreamOptions,
					[providerAdmissionTimeout]: effectiveTimeoutMs,
					onProviderStreamEvent,
					preparedRequestAuth: {
						resolution: authResult,
						reprepare: async () => {
							const next = await prepare();
							return { model: next.requestModel, options: next.requestOptions };
						},
						streamSimple: nativeFastRoute
							? (routeModel, routeContext, routeOptions) =>
									streamWithFastRoute(routeModel, routeContext, routeOptions)
							: undefined,
					},
				};
				return { authResult, requestModel, fastRouteStreamOptions, requestOptions, usesExtensionStream };
			};
			const prepare = () =>
				withProviderTimeout(
					timeoutMs === 0 ? effectiveTimeoutMs : timeoutMs,
					streamOptions?.signal,
					prepareRequest,
					"Provider request setup",
				);
			const { authResult, requestModel, fastRouteStreamOptions, requestOptions, usesExtensionStream } =
				await prepare().catch((error: unknown) => {
					// The first setup failed, so this call has no stream to end its requests.
					endRequests();
					throw error;
				});
			if (streamOptions?.sessionId === requestSessionId()) {
				// The conversation's first request after a resume that sends the session's prompt as it is now is on its
				// way: a later run is no longer the first. A summary request (it has its own session id), a provider setup
				// that failed, or a request without the prompt update the resume needs, such as an interrupt's, leaves the
				// resume's budget check to the request that follows.
				const internal = session as unknown as AgentSessionInternalSurface;
				const update = internal._resumePromptUpdate;
				if (
					internal._resumeBudgetCheckpoint &&
					(update === null || (update !== undefined && agent.state.messages.lastIndexOf(update) !== -1))
				) {
					internal._resumeBudgetCheckpoint = undefined;
					internal._resumePromptUpdate = undefined;
					internal._resumeHeldUpdate = undefined;
				}
				const prefix = [...agent.state.messages];
				const warmOptions: ModelRuntimeSimpleStreamOptions = {
					...fastRouteStreamOptions,
					preparedRequestAuth: {
						resolution: authResult,
						reprepare: requestOptions.preparedRequestAuth?.reprepare,
					},
				};
				cacheWarmer.start({ model: requestModel, context, options: warmOptions }, () => {
					const current = agent.state.model;
					return (
						!sessionLifetime(session).aborted &&
						!sessionGenerationClosing.has(session) &&
						!(session as unknown as AgentSessionInternalSurface)._agentRunAbortRequested &&
						current?.provider === model.provider &&
						current.id === model.id &&
						prefix.every((message, index) => agent.state.messages[index] === message)
					);
				});
			}
			// The Codex routing identity is attached by ModelRuntimeStreaming, after auth headers are
			// merged. Applying it here would be inert: `mergeHeaders` copies the header object the
			// wrapper mutates.
			if (first) {
				let withdraw: (() => void) | undefined;
				let closed = false;
				const openingPayloadHook: NonNullable<ModelRuntimeSimpleStreamOptions["onPayload"]> = (payload, target) => {
					const receipt = first;
					first = undefined;
					return preparePayload(payload, target, receipt, (wire) => {
						if (!closed && typeof payload === "object" && payload !== null) {
							withdraw = stageAnthropicSerializedBody(payload, repairSerializedForkReplay.bind(undefined, wire));
						}
					});
				};
				(openingPayloadHook as unknown as Record<symbol, () => boolean>)[READONLY_PAYLOAD_HOOK] =
					isPreparePayloadReadonly;
				requestOptions.onPayload = openingPayloadHook;
				const release = () => {
					closed = true;
					first = undefined;
					withdraw?.();
					withdraw = undefined;
				};
				try {
					const stream = modelRuntime.streamSimple(requestModel, context, requestOptions);
					// Also retire if the stream fails before reaching serialization.
					void stream.result().then(release, release);
					return tracked(stream);
				} catch (error) {
					release();
					throw error;
				}
			}
			const stream = modelRuntime.streamSimple(requestModel, context, requestOptions);
			// Extension-streamed providers bypass `onPayload`, so notify dispatch directly here.
			if (usesExtensionStream) notifySessionProviderRequestDispatched(session);
			return tracked(stream);
		},
		onPayload,
		onResponse: async (response, _model) => {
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
		sessionId: requestSessionId(),
		transformContext: markTrustedContextTransform(async (messages) => {
			const runner = extensionRunnerRef.current;
			const transformed = runner ? await runner.emitContext(messages) : messages;
			return scrubPreCompactionAssistantUsageForSession(transformed, sessionManager);
		}),
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: restoredThinkingBudgets(
			existingMessages,
			model,
			thinkingLevel,
			settingsManager.getThinkingBudgets(),
		),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});
	// This stream resolves auth through modelRuntime, so summaries must not pre-resolve it (upstream #11520).
	markRuntimeStreamFunction(agent.streamFunction, modelRuntime);

	// Setup's model, thinking level and name entries go to the store with its next other entry, or when setup ends.
	const releaseStartWrites = persistInitialState ? sessionManager.holdStartWrites() : async () => {};
	/** A failed setup still saves the start entries it wrote before it failed, as it did when each was written at once. */
	const releaseAfterFailure = () => releaseStartWrites().catch(() => undefined);
	// The isolated host mirrors child-owned storage without writing startup metadata.
	if (persistInitialState) {
		if (hasExistingSession) {
			if (!hasThinkingEntry) {
				await sessionManager.appendThinkingLevelChange(thinkingLevel);
			}
		} else {
			const savedModel = existingSession.model;
			const matchesSavedModel =
				model !== undefined &&
				savedModel !== null &&
				savedModel !== undefined &&
				normalizeProviderId(savedModel.provider) === normalizeProviderId(model.provider) &&
				savedModel.modelId === model.id;
			const modelToRecord = model !== undefined && !matchesSavedModel ? model : undefined;
			const needsThinking = !hasThinkingEntry || existingSession.thinkingLevel !== thinkingLevel;
			if (modelToRecord !== undefined && needsThinking) {
				await sessionManager.appendStartState(
					{ provider: modelToRecord.provider, modelId: modelToRecord.id },
					thinkingLevel,
				);
			} else if (modelToRecord !== undefined) {
				await sessionManager.appendModelChange(modelToRecord.provider, modelToRecord.id);
			} else if (needsThinking) {
				await sessionManager.appendThinkingLevelChange(thinkingLevel);
			}
		}
		if (!subagentPolicy && !recoveringToolCall) {
			await sessionManager.pinSubagentMaxDepth(settingsManager.getSubagentMaxDepth());
		}
	}

	await refreshAskUserQuestionConfig();
	void prepareSessionOpenMarkers();
	const providerRollback = modelRuntime.createExtensionProviderTransaction();
	let session: AgentSession;
	let snapshotRestore: SnapshotRestoreReport | undefined;
	const childCommandTaskOwner = createChildCommandTaskOwner(
		() => childCommandTaskHost(session as unknown as AgentSessionInternalSurface),
		() => openChildCommandTaskHost(session as unknown as AgentSessionInternalSurface),
	);
	const childHistory: ProjectHistory = {
		sessionStore: () => session.extensionRunner.getProjectHistory().sessionStore(),
	};
	try {
		// One sink per session, so every resolved child configuration carries the same callback identity.
		const reportChildUsage = (usage: Usage): void =>
			(session as unknown as import("./agent-session-methods.ts").AgentSessionInternalSurface)._emit({
				type: "child_session_usage",
				usage,
			});
		await sessionMemoryLookup;
		const snapshotOpening = restoreSnapshots
			? await openSessionSnapshots({
					cwd,
					agentDir,
					sessionManager,
					snapshots: options.snapshots,
					signal: options.signal,
				})
			: undefined;
		snapshotRestore = snapshotOpening?.report;
		session = new AgentSession({
			agent,
			sessionManager,
			settingsManager,
			cwd,
			powerShellAvailable,
			storageAgentDir: agentDir,
			snapshotsOptions: options.snapshots,
			snapshotOpening,
			childSessionOptions: (child) => {
				const active = session.getActiveToolNames();
				const callable = session.getCallableToolNames();
				const enabled = new Set([...active, ...callable]);
				const ceiling = [...enabled].filter(
					(name) => !child.tools || !isMcpToolName(name) || child.tools.includes(name),
				);
				const registered = session.getAllTools().map((tool) => tool.name);
				const available = new Set([...allToolNames, ...registered]);
				const parentScopedModels = session.scopedModels;
				const scopeGate =
					parentScopedModels.length > 0
						? (model: Model<Api>) => parentScopedModels.some((scoped) => modelsAreEqual(scoped.model, model))
						: undefined;
				const parentFallbackGate =
					options.isFallbackModelAllowed && scopeGate
						? (model: Model<Api>, effort: string | undefined) =>
								options.isFallbackModelAllowed!(model, effort) && scopeGate(model)
						: (options.isFallbackModelAllowed ?? scopeGate);
				return {
					...inheritChildSessionOptionsWithDefaults(
						{
							cwd,
							agentDir,
							modelRuntime,
							settingsManager,
							model: session.model,
							thinkingLevel: session.thinkingLevel,
							...(parentScopedModels.length > 0 ? { scopedModels: [...parentScopedModels] } : {}),
							fallbackModels: options.fallbackModels ?? settingsManager.getFallbackModels(),
							isFallbackModelAllowed: parentFallbackGate,
							builtins: childBuiltins,
							tools: ceiling,
							// The live ceiling already reflects builtin suppression and any later host activation.
							noTools: options.noTools === "all" ? "all" : undefined,
							excludedTools: [...(excludedTools ?? []), ...[...available].filter((name) => !enabled.has(name))],
							customTools: options.customTools,
							extensionBindings: session.extensionRunner.getChildHostBindings(),
							parentCommandTaskOwner: childCommandTaskOwner,
							inheritedHistory: childHistory,
							resourceAdmission: options.resourceAdmission,
							workspace,
							parentUsageSink: reportChildUsage,
							...(intercomPolicy === undefined ? {} : { parentIntercomPolicy: intercomPolicy }),
							// An interactive session lists the files it cannot read; its children do not warn about them.
							reportUnreadableContextFiles:
								resourceLoader.getInheritanceSnapshot?.().reportUnreadableContextFiles,
						},
						child,
						ceiling,
						builtinDefaultToolNames,
					),
					parentToolPolicy: {
						codemodeRoutingOnly: subagentPolicy?.codemodeRoutingOnly,
						inherit: child.tools === undefined,
						mcpTools: callable.flatMap((name) => {
							const definition = session.getToolDefinition(name);
							const identity = definition && getNativeMcpToolIdentity(definition);
							return identity ? [{ ...identity, name, deferred: definition?.exposure === "deferred" }] : [];
						}),
					},
					parentHiddenTools: active.filter((name) =>
						isToolDeclarationHidden(session as unknown as AgentSessionInternalSurface, name),
					),
					parentToolNames: active.filter(
						(name) => !isToolDeclarationHidden(session as unknown as AgentSessionInternalSurface, name),
					),
				};
			},
			scopedModels: options.scopedModels,
			// Undefined follows the settings' current `fallbackModels`, also once a project is trusted later.
			fallbackModels: options.fallbackModels,
			isFallbackModelAllowed: options.isFallbackModelAllowed,
			resourceLoader,
			customTools: options.customTools,
			modelRuntime,
			cacheWarmer,
			initialActiveToolNames,
			usesDefaultTools: (options.tools === undefined || toolModifiers !== undefined) && !options.noTools,
			defaultToolModifiers: toolModifiers,
			allowedToolNames: subagentPolicy?.mcpToolGrants
				? allowedToolNames?.filter((name) => !name.startsWith("mcp__"))
				: allowedToolNames,
			excludedToolNames: excludedTools,
			extensionRunnerRef,
			sessionStartEvent: options.sessionStartEvent,
			subagentPolicy,
			intercomPolicy,
			parentCommandTaskOwner: options.parentCommandTaskOwner,
			inheritedHistory: options.inheritedHistory,
			resourceAdmission: options.resourceAdmission ?? undefined,
			systemPromptTransform: options.systemPromptTransform,
			systemPromptSections:
				fork && options.parentToolNames
					? { ...sections, fork: { ...fork, activeTools: options.parentToolNames } }
					: sections,
			contextProjectionTransform: options.initialContextTransform,
			workspace,
		});
		if (requestContextProjectionTransform) {
			(session as unknown as AgentSessionInternalSurface)._requestContextProjectionTransform =
				requestContextProjectionTransform;
		}
		// A fork's opening request continues its parent's request and is not a resume.
		if (cacheCheckpoint && !openingPair)
			(session as unknown as AgentSessionInternalSurface)._resumeBudgetCheckpoint = cacheCheckpoint;
	} catch (error) {
		// The constructor releases its own leases/subscriptions; restore borrowed provider state here.
		await releaseAfterFailure();
		const cleanup = await Promise.allSettled([providerRollback.commit(), settingsManager.flush()]);
		const failures = cleanup.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (failures.length)
			throw new AggregateError([error, ...failures], "Session construction failed and rollback reported errors");
		throw error;
	}
	// Only the selected factories transfer. Discovery may have acquired omitted factories.
	const acquisitions = factoryAcquisitions.getStore();
	const selected = resourceLoader.getExtensions();
	for (const extension of selected.extensions) acquisitions?.pending?.delete(extension);
	if (!options.settingsManager) ownedSettingsManagers.set(settingsManager, session);
	const rollbackReason = sessionLifecycleCreation.getStore()?.replacement ? "new" : "quit";
	registerStartupRollback(session.extensionRunner, async (error) => {
		const results = await Promise.allSettled([
			(session as unknown as AgentSessionInternalSurface)._close({
				type: "session_shutdown",
				reason: rollbackReason,
			}),
			providerRollback.commit(),
		]);
		const cleanupErrors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (cleanupErrors.length) {
			const errors = [error, ...cleanupErrors];
			throw new AggregateError(
				errors,
				startupCleanupFailureMessage("Extension startup failed and rollback reported errors", errors),
			);
		}
		throw error;
	});
	if (acquisition.store) {
		ownedSessionStores.set(session, acquisition.store);
		acquisition.store = undefined;
	}
	if (acquisition.release) {
		ownedSessionPermits.set(session, acquisition.release);
		acquisition.release = undefined;
	}
	try {
		// Omitted factories may share the selected runtime: release their acquisitions,
		// but leave that runtime and its selected subscriptions owned by the runner.
		const failures = await rollbackFactoryAcquisitions(new Set([selected.runtime]));
		if (failures.length)
			throw Object.assign(new AggregateError(failures, "Unselected extension cleanup failed"), {
				code: "ShutdownFailed",
			});
		const extensionsResult = resourceLoader.getExtensions();
		for (const failure of extensionsResult.errors) {
			const builtin = getBuiltinPackageLocations().find(({ packageDir }) => {
				const path = relative(packageDir, failure.path);
				return path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep);
			});
			if (builtin)
				throw Object.assign(new Error(`Builtin unavailable: ${builtin.packageName}: ${failure.error}`), {
					code: "BuiltinUnavailable",
				});
		}
		if (options.parentUsageSink !== undefined) forwardUsage(session, options.parentUsageSink);
		const unresolved = missingAccountModel ? session.model : undefined;
		if (!deferStart) {
			await session.bindExtensions(options.extensionBindings ?? {});
			// Once binding has registered the extensions' providers, so a model an extension streams itself loads nothing.
			if (session.model) void prewarmModelApi(session.model, modelRuntime);
		}
		bindChildTaskNotices(session as unknown as AgentSessionInternalSurface);
		if (missingAccountModel && modelFallbackMessage && unresolved && session.model === unresolved) {
			deferFirstPromptModel(session, {
				id: missingAccountModel,
				original: unresolved,
				fallbackMessage: modelFallbackMessage,
				caller: options.signal,
				thinking: requestedThinking,
				print: deferStart,
				ready: !deferStart,
			});
		}
		await releaseStartWrites();
		return {
			session,
			extensionsResult,
			modelFallbackMessage,
			modelFallbackReason,
			...(workspace !== undefined ? { workspace } : {}),
			...(snapshotRestore !== undefined ? { snapshotRestore } : {}),
		};
	} catch (error) {
		await releaseAfterFailure();
		return rollbackStartup(session.extensionRunner, error instanceof Error ? error : new Error(String(error)));
	}
}

/**
 * Report each model call of `session` and of its own children to its parent: assistant responses, compaction
 * requests, auxiliary usage entries (cache warming) and the calls its children report (#5053).
 */
function forwardUsage(session: AgentSession, sink: (usage: Usage) => void): void {
	session.subscribe((event) => {
		const usage = modelCallUsage(event);
		if (usage !== undefined) sink(usage);
	});
}
