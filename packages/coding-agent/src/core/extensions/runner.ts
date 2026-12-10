import { AsyncLocalStorage } from "node:async_hooks";
import { type LongTimeout, setLongTimeout } from "@bastani/atomic-timers";
import { raceWithAbortSignal } from "../../utils/abort.js";
import { interactiveEngineStartupEnv } from "../../utils/interactive-engine-env.ts";
import type {
	CacheWarmingAction,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
} from "../cache-warmer.ts";
import type { ExecuteToolOptions, ExtensionToolContext } from "./context-types.ts";
import { snapshotEventHandlers } from "./runner-events.ts";
import type { SessionStartEvent } from "./session-events.ts";

/**
 * Extension runner - executes extensions and manages their lifecycle.
 */

import type { AgentMessage } from "@bastani/atomic-agent-core";
import type { Provider, ProviderHeaders } from "@bastani/atomic-ai";
import type { Api, ImageContent, Model } from "@bastani/atomic-ai/compat";
import type { KeyId } from "@bastani/atomic-tui";
import type { ResourceDiagnostic } from "../diagnostics.ts";
import type { KeybindingsConfig } from "../keybindings.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import { lifecycleScopeForOwner, sessionLifecycleScopes } from "../session-lifecycle-scope.ts";
import type { SessionManager } from "../session-manager.ts";
import type { BuildSystemPromptOptions } from "../system-prompt.ts";
import { normalizeBuildSystemPromptOptions } from "../system-prompt.ts";
import { runNestedCall } from "../tasks/foreground-calls.ts";
import { presentQuestionnaire } from "../tools/ask-user-question/ask-user-question.js";
import type { ProjectHistory } from "../tools/history-protocol.ts";
import { bindBuiltinChildRecordSession } from "./builtin-subagent-record-writer.js";
import {
	assertExtensionAction,
	bindExtensionWork,
	drainExtensionWork,
	extensionSessionSignal,
	extensionWorkOpen,
	resumeExtensionWork,
	revokeExtensionAuthority,
	runExtensionCleanup,
	sealExtensionWork,
	watchExtensionSessionQuit,
} from "./extension-work.ts";
import {
	childPresentationInput,
	hasTaskPromptHost,
	heldPromptInput,
	isHeldPromptInput,
	isPresentationHostInput,
	presentationHostInput,
} from "./held-prompts.ts";
import {
	copyHostQuestionnaire,
	type HostDiagnostic,
	type HostInput,
	HostInputBridge,
	hostInputError,
} from "./host-input.js";
import { originalRegistrationCallback } from "./loader-bindings.ts";
import { boundExtensionRuntimes, runResourceRegistrationBatch } from "./loader-runtime.ts";
import {
	createExtensionCommandContext,
	createExtensionContext,
	type ExtensionCommandContextSource,
	retireExtensionContextEffects,
} from "./runner-context.ts";
import {
	type BeforeAgentStartCombinedResult,
	type BoundaryBaseEvent,
	type BoundaryDispatchResult,
	type ResourcesDiscoverCombinedResult,
	type RunnerEmitEvent,
	type RunnerEmitResult,
	runBeforeAgentStartHandlers,
	runBeforeProviderRequestHandlers,
	runBoundaryHandlers,
	runContextHandlers,
	runGenericHandlers,
	runInputHandlers,
	runMessageEndHandlers,
	runResourcesDiscoverHandlers,
	runSessionRecoveryHandlers,
	runToolCallHandlers,
	runToolResultHandlers,
	runUserBashHandlers,
	type SessionRecoveryCombinedResult,
} from "./runner-events.ts";
import type {
	ExtensionErrorListener,
	ForkHandler,
	NavigateTreeHandler,
	NewSessionHandler,
	ReloadHandler,
	ShutdownHandler,
	SwitchSessionHandler,
} from "./runner-handlers.ts";
import {
	collectFlags,
	collectMarkdownTransformers,
	collectRegisteredTools,
	findEntryRenderer,
	findMessageRenderer,
	findToolDefinition,
	hasExtensionHandlers,
	resolveRegisteredCommands,
} from "./runner-registries.ts";
import { resolveExtensionShortcuts } from "./runner-shortcuts.ts";
import { noOpUIContext } from "./runner-ui.ts";
import { STALE_EXTENSION_CONTEXT_MESSAGE } from "./stale-context.ts";
import type {
	BoundaryContextPreview,
	CompactOptions,
	ContextUsage,
	EntryRenderer,
	Extension,
	ExtensionActions,
	ExtensionCommandContext,
	ExtensionCommandContextActions,
	ExtensionContext,
	ExtensionContextActions,
	ExtensionError,
	ExtensionFlag,
	ExtensionMode,
	ExtensionRuntime,
	ExtensionShortcut,
	ExtensionUIContext,
	InputEventResult,
	InputSource,
	MarkdownTransformer,
	MessageEndEvent,
	MessageRenderer,
	ProviderConfig,
	RegisteredTool,
	ResolvedCommand,
	ResourcesDiscoverEvent,
	SessionBoundaryDraft,
	SessionRecoveryReplayEvent,
	SessionRecoveryRestoreEvent,
	SessionShutdownEvent,
	SubagentChildPolicy,
	ToolCallEvent,
	ToolCallEventResult,
	ToolRendererResolver,
	ToolRenderers,
	ToolResultEvent,
	ToolResultEventResult,
	UIPromptKind,
	UserBashEvent,
	UserBashEventResult,
} from "./types.ts";

export type {
	ExtensionErrorListener,
	ForkHandler,
	NavigateTreeHandler,
	NewSessionHandler,
	ReloadHandler,
	ShutdownHandler,
	SwitchSessionHandler,
} from "./runner-handlers.ts";
export { emitProjectTrustEvent } from "./runner-project-trust.ts";

/** What a quit with withheld shutdown hooks checks right before they would run, and how it says what it skipped. */
export interface QuitHooksWithhold {
	/** Whether the session's worktree is seen mounted now: `true` only when that is seen, never when it can't be told. */
	worktreeSeenMounted(): Promise<boolean>;
	/** Says which extensions' hooks were skipped (their paths). */
	reportSkipped(extensionPaths: readonly string[]): void | Promise<void>;
}

const quitHooksWithheld = new WeakMap<ExtensionRunner, QuitHooksWithhold>();

/** Whether `extension` is one of Atomic's own: its loader marks it, and its handlers write nothing in a worktree. */
function isAtomicOwn(extension: Extension): boolean {
	return extension.sourceInfo.configurationOrigin === "bundled";
}

/**
 * Keeps the `session_shutdown` handlers of `extensionRunner`'s extensions other than Atomic's own from running when its
 * session quits while its snapshot worktree isn't seen mounted (or this process has stepped out of it): the folder is
 * then the bare folder underneath, where the next mount would hide what they write, and this process's current folder
 * may be the one that holds it. Right before they would run, `withhold` checks the worktree again: when it is seen
 * mounted they all run; otherwise Atomic's own still run and `withhold` says which were skipped.
 */
export function withholdQuitShutdownHooks(extensionRunner: ExtensionRunner, withhold: QuitHooksWithhold): void {
	quitHooksWithheld.set(extensionRunner, withhold);
}

/** Lets every extension's `session_shutdown` handlers run again when the session quits. */
export function releaseQuitShutdownHooks(extensionRunner: ExtensionRunner): void {
	quitHooksWithheld.delete(extensionRunner);
}

/** Right before a quit's hooks run: a withheld quit whose worktree is seen mounted again runs them all after all. */
async function settleWithheldQuitHooks(extensionRunner: ExtensionRunner): Promise<void> {
	const withhold = quitHooksWithheld.get(extensionRunner);
	if (withhold === undefined) return;
	if (await withhold.worktreeSeenMounted().catch(() => false)) {
		quitHooksWithheld.delete(extensionRunner);
		return;
	}
	const skipped = extensionRunner.extensionsHandling("session_shutdown", (extension) => !isAtomicOwn(extension));
	if (skipped.length > 0) await Promise.resolve(withhold.reportSkipped(skipped)).catch(() => {});
}

/** The extensions whose handlers `event` reaches: at a withheld quit, only Atomic's own. */
function shutdownAudience(extensionRunner: ExtensionRunner, extensions: Extension[], event: RunnerEmitEvent) {
	if (event.type !== "session_shutdown" || event.reason !== "quit" || !quitHooksWithheld.has(extensionRunner)) {
		return extensions;
	}
	return extensions.filter(isAtomicOwn);
}

/**
 * Helper function to emit session_shutdown event to extensions.
 * Returns true if the event was emitted, false if there were no handlers.
 */
export async function emitSessionShutdownEvent(
	extensionRunner: ExtensionRunner,
	event: SessionShutdownEvent,
): Promise<boolean> {
	if (event.reason === "quit") await settleWithheldQuitHooks(extensionRunner);
	if (extensionRunner.hasHandlers("session_shutdown")) {
		const failures: Error[] = [];
		const unsubscribe = extensionRunner.onError((failure) => {
			if (failure.event === "session_shutdown")
				failures.push(new Error(`${failure.extensionPath}: ${failure.error}`));
		});
		try {
			await extensionRunner.emit(event);
		} catch (error) {
			const causes = error instanceof AggregateError ? error.errors : [error];
			failures.push(...causes.map((cause) => (cause instanceof Error ? cause : new Error(String(cause)))));
		} finally {
			unsubscribe();
		}
		// Shutdown may start tracked cleanup without returning its promise. Join it
		// after dispatch leaves its own work frame, including when a handler failed.
		try {
			await extensionRunner.drainWork();
		} catch (error) {
			failures.push(error instanceof Error ? error : new Error(String(error)));
		}
		if (failures.length)
			throw Object.assign(new AggregateError(failures, "Extension shutdown failed"), { code: "ShutdownFailed" });
		return true;
	}
	return false;
}

/** Exact renderer registrations introduced by an in-place deferred startup attach. */
export interface RendererChange {
	readonly messageTypes: ReadonlySet<string>;
	readonly toolNames: ReadonlySet<string>;
	readonly hasToolResolvers: boolean;
}

/** Tool renderer resolution result together with the resolver identity (or `"base"`) that supplied it. */
export interface ResolvedToolRenderers {
	readonly renderers: ToolRenderers | undefined;
	readonly source: ToolRendererResolver | "base";
	readonly base: ToolRenderers | undefined;
}

interface RendererChangeSubscription {
	readonly listener: (change: RendererChange) => void;
	readonly onRetire?: () => void;
}

function collectRendererChange(extensions: readonly Extension[]): RendererChange | undefined {
	const messageTypes = new Set<string>();
	const toolNames = new Set<string>();
	let hasToolResolvers = false;
	for (const ext of extensions) {
		for (const customType of ext.messageRenderers.keys()) messageTypes.add(customType);
		for (const toolName of ext.tools.keys()) toolNames.add(toolName);
		if ((ext.toolRenderers?.length ?? 0) > 0) hasToolResolvers = true;
	}
	if (messageTypes.size === 0 && toolNames.size === 0 && !hasToolResolvers) return undefined;
	return { messageTypes, toolNames, hasToolResolvers };
}

export class ExtensionRunner {
	private extensions: Extension[];
	private runtime: ExtensionRuntime;
	private readonly reportedMcpServers = new Set<string>();
	private mcpDiagnosticUnsubscriber?: () => void;
	private uiContext: ExtensionUIContext;
	private presentationUI?: ExtensionUIContext;
	private presentationInput?: HostInput;
	private hadPresentation = false;
	private humanInput?: HostInput | null;
	private humanInputBindingRevision = 0;
	private inputBridge = new HostInputBridge(
		() => this.sessionManager.getSessionId(),
		() => this.getSignalFn(),
	);
	private onDiagnostic?: (diagnostic: HostDiagnostic) => void;
	private statusSink?: (statusKey: string, text: string | undefined) => void;
	private mode: ExtensionMode = "print";
	private presentationOnly = false;
	private cwd: string;
	private sessionManager: SessionManager;
	private modelRegistry: ModelRegistry;
	private subagentPolicy: SubagentChildPolicy | undefined;
	private intercomPolicy: import("../intercom-policy.ts").IntercomPolicyView | undefined;
	private taskHostBinding: (() => import("../tasks/agent-adapter.js").AgentTaskHost) | undefined;
	private inheritedHistory: ProjectHistory | undefined;
	/** @internal Attach dispatch receipts to the owning session before startup. */
	bindWorkOwner(owner: { readonly sessionManager: SessionManager; readonly _disposed: boolean }): void {
		bindExtensionWork(this.runtime, owner);
		bindBuiltinChildRecordSession(this.runtime, owner);
	}
	bindTaskHost(binding: () => import("../tasks/agent-adapter.js").AgentTaskHost): void {
		this.taskHostBinding = binding;
	}
	bindChildSessionOptions(
		resolver: import("../child-session-options.ts").ChildSessionOptionsResolver | undefined,
	): void {
		this.runtime.getChildSessionOptions = resolver;
	}
	bindStorageAgentDir(storageAgentDir: string | undefined): void {
		this.runtime.storageAgentDir = storageAgentDir;
	}
	getAgentPanelSourceHub(): import("../tasks/agent-panel-source.ts").AgentPanelSourceHub {
		return this.runtime.agentPanelSourceHub;
	}
	/** The history of the session that launched this subagent. */
	bindInheritedHistory(history: ProjectHistory | undefined): void {
		this.inheritedHistory = history;
	}
	/**
	 * Where history:// reads this project's sessions: the launching session's store, else this session's.
	 */
	getProjectHistory(): ProjectHistory {
		return {
			sessionStore: () => this.inheritedHistory?.sessionStore() ?? this.sessionManager.getSessionStore(),
		};
	}
	getChildHostBindings(): import("../agent-session-types.js").ExtensionBindings {
		const inherited =
			(isHeldPromptInput(this.humanInput) || isPresentationHostInput(this.humanInput)) && this.hadPresentation
				? undefined
				: this.humanInput;
		return {
			humanInput:
				inherited !== undefined
					? inherited
					: hasTaskPromptHost(this.presentationUI)
						? heldPromptInput
						: (childPresentationInput(this.presentationUI) ?? this.presentationInput),
			onDiagnostic: this.onDiagnostic,
		};
	}
	private errorListeners: Set<ExtensionErrorListener> = new Set();
	private getModel: () => Model<Api> | undefined = () => undefined;
	private getScopedModels: () => readonly ScopedModel[] = () => [];
	private isIdleFn: () => boolean = () => true;
	private isProjectTrustedFn: () => boolean = () => true;
	private getSignalFn: () => AbortSignal | undefined = () => undefined;
	private waitForIdleFn: () => Promise<void> = async () => {};
	private abortFn: () => void = () => {};
	private hasPendingMessagesFn: () => boolean = () => false;
	private isSessionSummaryEnabledFn: ExtensionContextActions["isSessionSummaryEnabled"];
	private getContextUsageFn: () => ContextUsage | undefined = () => undefined;
	private getSubscriptionUsageFn: ExtensionContextActions["getSubscriptionUsage"];
	private compactFn: (options?: CompactOptions) => void = () => {};
	private getSystemPromptFn: () => string = () => "";
	private getSystemPromptOptionsFn: () => BuildSystemPromptOptions = () =>
		normalizeBuildSystemPromptOptions({ cwd: this.cwd });
	private getSkillCatalogFn: ExtensionContextActions["getSkillCatalog"] = undefined;
	private getPackageAgentsFn: ExtensionContextActions["getPackageAgents"] = undefined;
	private getDecisionModelFn: ExtensionContextActions["getDecisionModel"] = undefined;
	private getHttpIdleTimeoutMsFn: ExtensionContextActions["getHttpIdleTimeoutMs"] = undefined;
	private executeToolFn: ExtensionContextActions["executeTool"];
	private getCallableToolsFn: NonNullable<ExtensionContextActions["getCallableTools"]> = () => [];
	private newSessionHandler: NewSessionHandler = async () => ({ cancelled: false });
	private forkHandler: ForkHandler = async () => ({ cancelled: false });
	private navigateTreeHandler: NavigateTreeHandler = async () => ({ cancelled: false });
	private switchSessionHandler: SwitchSessionHandler = async () => ({ cancelled: false });
	private reloadHandler: ReloadHandler = async () => {};
	private shutdownHandler: ShutdownHandler = () => {};
	private shortcutDiagnostics: ResourceDiagnostic[] = [];
	private commandDiagnostics: ResourceDiagnostic[] = [];
	private staleMessage: string | undefined;
	private authorityRevoked = false;
	private readonly contextOwner = {};
	private uiPromptBinding = 0;
	private activeUIPrompt:
		| { depth: number; reason: "ui_prompt" | "project_trust"; kind: UIPromptKind; title: string | undefined }
		| undefined;
	private readonly rendererChangeListeners = new Set<RendererChangeSubscription>();

	constructor(
		extensions: Extension[],
		runtime: ExtensionRuntime,
		cwd: string,
		sessionManager: SessionManager,
		modelRegistry: ModelRegistry,
		// Keep the positions of both session policy arguments for existing SDK hosts.
		_reserved?: undefined,
		subagentPolicy?: SubagentChildPolicy,
		intercomPolicy?: import("../intercom-policy.ts").IntercomPolicyView,
	) {
		this.extensions = extensions;
		this.runtime = runtime;
		sessionLifecycleScopes.set(this, lifecycleScopeForOwner(runtime));
		this.uiContext = noOpUIContext;
		this.cwd = cwd;
		this.sessionManager = sessionManager;
		this.modelRegistry = modelRegistry;
		this.subagentPolicy = subagentPolicy;
		this.intercomPolicy = intercomPolicy;
	}

	/** Subscribe to renderer registry changes caused by in-place deferred startup attachment. */
	onRenderersChanged(listener: (change: RendererChange) => void, onRetire?: () => void): () => void {
		const subscription: RendererChangeSubscription = { listener, onRetire };
		this.rendererChangeListeners.add(subscription);
		return () => {
			this.rendererChangeListeners.delete(subscription);
		};
	}

	private notifyRenderersChanged(change: RendererChange): void {
		for (const subscription of [...this.rendererChangeListeners]) {
			try {
				subscription.listener(change);
			} catch {
				// Listener failure must not abort startup attachment.
			}
		}
	}

	private retireRendererChangeListeners(): void {
		const subscriptions = [...this.rendererChangeListeners];
		this.rendererChangeListeners.clear();
		for (const subscription of subscriptions) {
			try {
				subscription.onRetire?.();
			} catch {
				// Listener cleanup must not block runner retirement.
			}
		}
	}

	bindCore(
		actions: ExtensionActions,
		contextActions: ExtensionContextActions,
		providerActions?: {
			registerProvider?: (providerOrName: Provider | string, config?: ProviderConfig) => Promise<void>;
			restoreProvider?: (providerOrName: Provider | string, config?: ProviderConfig) => void;
			unregisterProvider?: (name: string) => Promise<void>;
		},
	): void {
		// Copy actions into the shared runtime (all extension APIs reference this)
		this.runtime.sendMessage = actions.sendMessage;
		this.runtime.sendMessages = actions.sendMessages;
		this.runtime.sendUserMessage = actions.sendUserMessage;
		boundExtensionRuntimes.add(this.runtime);
		this.runtime.appendEntry = actions.appendEntry;
		this.runtime.appendEntries = actions.appendEntries;
		this.runtime.setSessionName = actions.setSessionName;
		this.runtime.getSessionName = actions.getSessionName;
		this.runtime.setLabel = actions.setLabel;
		this.runtime.getActiveTools = actions.getActiveTools;
		this.runtime.getAllTools = actions.getAllTools;
		this.runtime.setActiveTools = actions.setActiveTools;
		this.runtime.refreshTools = actions.refreshTools;
		this.runtime.getCommands = actions.getCommands;
		this.runtime.setModel = actions.setModel;
		this.runtime.getThinkingLevel = actions.getThinkingLevel;
		this.runtime.setThinkingLevel = actions.setThinkingLevel;

		// Context actions (required)
		this.getModel = contextActions.getModel;
		this.getScopedModels = contextActions.getScopedModels;
		this.isIdleFn = contextActions.isIdle;
		this.isProjectTrustedFn = contextActions.isProjectTrusted;
		this.getSignalFn = contextActions.getSignal;
		this.abortFn = contextActions.abort;
		this.hasPendingMessagesFn = contextActions.hasPendingMessages;
		this.isSessionSummaryEnabledFn = contextActions.isSessionSummaryEnabled;
		this.shutdownHandler = contextActions.shutdown;
		this.getContextUsageFn = contextActions.getContextUsage;
		this.getSubscriptionUsageFn = contextActions.getSubscriptionUsage;
		this.compactFn = contextActions.compact;
		this.getSystemPromptFn = contextActions.getSystemPrompt;
		this.getSystemPromptOptionsFn =
			contextActions.getSystemPromptOptions ?? (() => normalizeBuildSystemPromptOptions({ cwd: this.cwd }));
		this.getSkillCatalogFn = contextActions.getSkillCatalog;
		this.getPackageAgentsFn = contextActions.getPackageAgents;
		this.getDecisionModelFn = contextActions.getDecisionModel;
		this.getHttpIdleTimeoutMsFn = contextActions.getHttpIdleTimeoutMs;
		this.executeToolFn = contextActions.executeTool;
		this.getCallableToolsFn = contextActions.getCallableTools ?? (() => []);
		this.runtime.getSettings = contextActions.getSettings;

		// Flush provider registrations queued during extension loading.
		for (const registration of this.runtime.pendingProviderRegistrations) {
			try {
				if ("provider" in registration) {
					(
						providerActions?.restoreProvider ??
						((provider: Provider) => this.modelRegistry.registerProvider(provider))
					)(registration.provider);
				} else {
					(
						providerActions?.restoreProvider ??
						((name: string, config?: ProviderConfig) => this.modelRegistry.registerProvider(name, config!))
					)(registration.name, registration.config);
				}
			} catch (error) {
				this.emitError({
					extensionPath: registration.extensionPath,
					event: "register_provider",
					error: error instanceof Error ? error.message : String(error),
					stack: error instanceof Error ? error.stack : undefined,
				});
			}
		}
		this.runtime.pendingProviderRegistrations = [];

		// From this point on, provider registration/unregistration takes effect immediately
		// without requiring a /reload.
		this.runtime.registerProvider = (async (
			providerOrName: Provider | string,
			configOrPath?: ProviderConfig | string,
		) => {
			if (typeof providerOrName === "string") {
				const config = configOrPath as ProviderConfig;
				if (providerActions?.registerProvider) await providerActions.registerProvider(providerOrName, config);
				else this.modelRegistry.registerProvider(providerOrName, config);
			} else if (providerActions?.registerProvider) await providerActions.registerProvider(providerOrName);
			else this.modelRegistry.registerProvider(providerOrName);
		}) as ExtensionRuntime["registerProvider"];
		this.runtime.unregisterProvider = async (name) => {
			if (providerActions?.unregisterProvider) {
				await providerActions.unregisterProvider(name);
				return;
			}
			this.modelRegistry.unregisterProvider(name);
		};
	}

	bindCommandContext(actions?: ExtensionCommandContextActions): void {
		if (actions) {
			this.waitForIdleFn = actions.waitForIdle;
			this.newSessionHandler = actions.newSession;
			this.forkHandler = actions.fork;
			this.navigateTreeHandler = actions.navigateTree;
			this.switchSessionHandler = actions.switchSession;
			this.reloadHandler = actions.reload;
			return;
		}

		this.waitForIdleFn = async () => {};
		this.newSessionHandler = async () => ({ cancelled: false });
		this.forkHandler = async () => ({ cancelled: false });
		this.navigateTreeHandler = async () => ({ cancelled: false });
		this.switchSessionHandler = async () => ({ cancelled: false });
		this.reloadHandler = async () => {};
	}

	setHostBindings(
		humanInput: HostInput | null | undefined,
		onDiagnostic?: (diagnostic: HostDiagnostic) => void,
		bindingRevision = 0,
	): void {
		this.humanInput = humanInput;
		this.humanInputBindingRevision = bindingRevision;
		this.onDiagnostic = onDiagnostic;
		// Internal builtin bridge: no new extension API and no interception of console.
		const scope = lifecycleScopeForOwner(this.runtime);
		// The reporter is the store of every async context a builtin service runs in, so any resource started there
		// outlives this runner holding it: it reaches the runner only while the session keeps the runner alive.
		const runner = new WeakRef<ExtensionRunner>(this);
		const report = (diagnostic: Omit<HostDiagnostic, "sessionId">) => {
			const live = runner.deref();
			try {
				live?.onDiagnostic?.({ ...diagnostic, sessionId: live.sessionManager.getSessionId() });
			} catch {
				// Observers cannot replace the primary service failure.
			}
		};
		// Rebinding replaces the reporter, not the builtin service owner.
		Object.defineProperty(report, Symbol.for("atomic.builtin-owner.v1"), { value: scope });
		Reflect.set(scope, Symbol.for("atomic.builtin-diagnostic.v1"), report);
		this.refreshHostInput();
	}

	/**
	 * Receive the status writes of a session that has no UI of its own (a subagent child), without
	 * giving it one: `hasUI` stays false. A presentation UI, when bound, owns status writes instead.
	 */
	setStatusSink(sink: ((statusKey: string, text: string | undefined) => void) | undefined): void {
		this.statusSink = sink;
	}

	cancelHostInput(): void {
		this.inputBridge.cancel();
	}
	/** @internal Join this generation's callbacks without draining its reload caller. */
	drainWork(): Promise<void> {
		return drainExtensionWork(this.runtime);
	}

	/**
	 * @internal Runs `operation` as this generation's cleanup, as its `session_shutdown` handlers run: its extensions may
	 * still act through their contexts while their input is sealed.
	 */
	runCleanup<T>(operation: () => Promise<T>): Promise<T> {
		return runExtensionCleanup(this.runtime, operation);
	}

	/** @internal Seal input admission without invalidating shutdown handlers. */
	sealHostInput(): void {
		this.inputBridge.close();
		sealExtensionWork(this.runtime);
	}

	/** @internal A rejected transaction retains the live runner, but never revives captured dialogs. */
	resumeAfterRejectedReload(): void {
		if (this.staleMessage) return;
		resumeExtensionWork(this.runtime);
		this.inputBridge = new HostInputBridge(
			() => this.sessionManager.getSessionId(),
			() => this.getSignalFn(),
		);
		this.refreshHostInput();
	}

	private resolvedHostInput(): HostInput | undefined {
		const bound = this.humanInput;
		if (bound === null) return undefined;
		if (bound === undefined) return this.presentationInput;
		if ((isHeldPromptInput(bound) || isPresentationHostInput(bound)) && this.hadPresentation)
			return this.presentationInput;
		return bound;
	}

	private refreshHostInput(): void {
		const ui = this.presentationUI;
		this.inputBridge.bind(this.resolvedHostInput(), this.humanInput, this.humanInputBindingRevision);
		const bridged = this.inputBridge.wrap(
			ui ?? {
				...noOpUIContext,
				setStatus: (statusKey, text) => this.statusSink?.(statusKey, text),
				custom: async () => {
					throw hostInputError("HumanInputUnavailable");
				},
			},
			this.presentationInput,
		);
		this.uiContext = this.wrapUIPromptContext(bridged, this.uiPromptBinding);
		copyHostQuestionnaire(bridged, this.uiContext);
	}

	setUIContext(uiContext?: ExtensionUIContext, mode: ExtensionMode = "print", isPresentationOnly = false): void {
		this.presentationOnly = isPresentationOnly;
		if (uiContext !== undefined) this.hadPresentation = true;
		if (uiContext !== this.presentationUI) {
			this.endActiveUIPrompt();
			++this.uiPromptBinding;
			this.presentationUI = uiContext;
			const ui = uiContext;
			this.presentationInput = ui
				? presentationHostInput({
						confirm: (title, message, options) => ui.confirm(title, message, options),
						select: (title, choices, options) => ui.select(title, choices, options),
						input: (title, placeholder, options) => ui.input(title, placeholder, options),
						editor: (title, initial, options) => ui.editor(title, initial, options),
						questionnaire: (params, options) => presentQuestionnaire(ui, params, options.signal),
					})
				: undefined;
			this.refreshHostInput();
		}
		this.mode = mode;
	}

	private wrapUIPromptContext(ui: ExtensionUIContext, binding: number): ExtensionUIContext {
		return {
			...ui,
			select: (title, options, opts) =>
				this.withUIPrompt(binding, "select", title, () => ui.select(title, options, opts)),
			confirm: (title, message, opts) =>
				this.withUIPrompt(binding, "confirm", title, () => ui.confirm(title, message, opts)),
			input: (title, placeholder, opts) =>
				this.withUIPrompt(binding, "input", title, () => ui.input(title, placeholder, opts)),
			editor: (title, prefill, opts) =>
				this.withUIPrompt(binding, "editor", title, () => ui.editor(title, prefill, opts)),
			custom: (factory, options) => {
				const lifetime = extensionSessionSignal(this.runtime);
				const scopedOptions = {
					...options,
					signal: options?.signal ? AbortSignal.any([options.signal, lifetime]) : lifetime,
				};
				return options?.purpose === "navigation"
					? ui.custom(factory, scopedOptions)
					: this.withUIPrompt(binding, "custom", undefined, () => ui.custom(factory, scopedOptions));
			},
		};
	}

	/** Track a host-owned trust dialog using the current session's prompt lifecycle. */
	withProjectTrustPrompt<T>(kind: UIPromptKind, title: string, run: () => Promise<T>): Promise<T> {
		return this.withUIPrompt(this.uiPromptBinding, kind, title, run, "project_trust");
	}

	/** Begin a host-owned trust span whose end arrives as a separate control frame. */
	beginProjectTrustPrompt(kind: UIPromptKind, title: string): () => void {
		return this.beginUIPrompt(kind, title, "project_trust");
	}

	private withUIPrompt<T>(
		binding: number,
		kind: UIPromptKind,
		title: string | undefined,
		run: () => Promise<T>,
		reason: "ui_prompt" | "project_trust" = "ui_prompt",
	): Promise<T> {
		if (binding !== this.uiPromptBinding) return run();
		const finish = this.beginUIPrompt(kind, title, reason);
		try {
			return run().finally(finish);
		} catch (error) {
			finish();
			throw error;
		}
	}

	private beginUIPrompt(
		kind: UIPromptKind,
		title: string | undefined,
		reason: "ui_prompt" | "project_trust",
	): () => void {
		let prompt = this.activeUIPrompt;
		if (!prompt) {
			prompt = { depth: 0, reason, kind, title };
			this.activeUIPrompt = prompt;
			this.emitUIPromptEvent({
				type: "ui_prompt_start",
				reason,
				kind,
				...(title === undefined ? {} : { title }),
			});
		}
		prompt.depth += 1;

		let finished = false;
		return () => {
			if (finished) return;
			finished = true;
			if (this.activeUIPrompt !== prompt) return;

			prompt.depth -= 1;
			if (prompt.depth === 0) this.endActiveUIPrompt(prompt);
		};
	}

	private endActiveUIPrompt(prompt = this.activeUIPrompt): void {
		if (!prompt || this.activeUIPrompt !== prompt) return;
		this.activeUIPrompt = undefined;
		prompt.depth = 0;
		this.emitUIPromptEvent({
			type: "ui_prompt_end",
			reason: prompt.reason,
			kind: prompt.kind,
			...(prompt.title === undefined ? {} : { title: prompt.title }),
		});
	}

	private uiPromptObserver:
		| ((event: Extract<RunnerEmitEvent, { type: "ui_prompt_start" | "ui_prompt_end" }>) => void)
		| undefined;

	setUIPromptObserver(observer: typeof this.uiPromptObserver): void {
		this.uiPromptObserver = observer;
	}

	private readonly pendingUIPromptNotifications = new Set<Promise<void>>();

	private emitUIPromptEvent(event: Extract<RunnerEmitEvent, { type: "ui_prompt_start" | "ui_prompt_end" }>): void {
		try {
			this.uiPromptObserver?.(event);
		} catch {}
		const delivery = Promise.resolve().then(async () => {
			await this.emit(event);
		});
		this.pendingUIPromptNotifications.add(delivery);
		void delivery.finally(() => this.pendingUIPromptNotifications.delete(delivery)).catch(() => {});
	}

	/** Settle only the deliveries pending at this boundary, without delaying prompt UI. */
	async flushUIPromptNotifications(timeoutMs: number): Promise<{ timedOut: boolean }> {
		const pending = [...this.pendingUIPromptNotifications];
		if (pending.length === 0) return { timedOut: false };
		let timer: LongTimeout | undefined;
		try {
			return await Promise.race([
				Promise.allSettled(pending).then(() => ({ timedOut: false })),
				new Promise<{ timedOut: boolean }>((resolve) => {
					timer = setLongTimeout(() => resolve({ timedOut: true }), timeoutMs);
				}),
			]);
		} finally {
			timer?.clear();
		}
	}

	getUIContext(): ExtensionUIContext {
		return this.uiContext;
	}

	hasUI(): boolean {
		return this.presentationUI !== undefined;
	}

	getExtensionPaths(): string[] {
		return this.extensions.map((extension) => extension.path);
	}

	/** @internal The paths of the extensions `which` selects that handle `eventType`. */
	extensionsHandling(eventType: string, which: (extension: Extension) => boolean): string[] {
		return this.extensions
			.filter((extension) => which(extension) && (extension.handlers.get(eventType)?.length ?? 0) > 0)
			.map((extension) => extension.path);
	}

	/** Get all registered tools from all extensions (first registration per name wins). */
	getAllRegisteredTools(): RegisteredTool[] {
		return collectRegisteredTools(this.extensions);
	}

	/** Get a tool definition by name. Returns undefined if not found. */
	getToolDefinition(toolName: string): RegisteredTool["definition"] | undefined {
		return findToolDefinition(this.extensions, toolName);
	}

	getFlags(): Map<string, ExtensionFlag> {
		return collectFlags(this.extensions);
	}

	setFlagValue(name: string, value: boolean | string): void {
		this.runtime.flagValues.set(name, value);
		this.runtime.explicitFlagNames ??= new Set();
		this.runtime.explicitFlagNames.add(name);
	}

	getFlagValues(): Map<string, boolean | string> {
		return new Map(this.runtime.flagValues);
	}

	getExplicitFlagValues(): Map<string, boolean | string> {
		const explicitFlagNames = this.runtime.explicitFlagNames ?? new Set<string>();
		return new Map([...this.runtime.flagValues].filter(([name]) => explicitFlagNames.has(name)));
	}

	getShortcuts(resolvedKeybindings: KeybindingsConfig): Map<KeyId, ExtensionShortcut> {
		const resolution = resolveExtensionShortcuts(this.extensions, resolvedKeybindings, this.hasUI());
		this.shortcutDiagnostics = resolution.diagnostics;
		for (const [key, shortcut] of resolution.shortcuts) {
			resolution.shortcuts.set(key, {
				...shortcut,
				handler: (context) => {
					if (!extensionWorkOpen(this.runtime)) return Promise.reject(hostInputError("SessionClosed"));
					return runResourceRegistrationBatch(this.runtime, async () => shortcut.handler(context));
				},
			});
		}
		return resolution.shortcuts;
	}

	getShortcutDiagnostics(): ResourceDiagnostic[] {
		return this.shortcutDiagnostics;
	}

	retireObservation(): void {
		retireExtensionContextEffects(this.contextOwner);
		this.mcpDiagnosticUnsubscriber?.();
		this.mcpDiagnosticUnsubscriber = undefined;
	}

	/** A retired session's late cleanup must not write into presentation its successor now owns. */
	detachPresentation(): void {
		this.setUIContext(undefined, this.mode, this.presentationOnly);
	}

	revokeAuthority(): void {
		this.retireRendererChangeListeners();
		try {
			this.retireObservation();
		} finally {
			this.authorityRevoked = true;
			revokeExtensionAuthority(this.runtime);
		}
	}

	invalidate(message = STALE_EXTENSION_CONTEXT_MESSAGE): void {
		this.retireRendererChangeListeners();
		this.sealHostInput();
		try {
			this.retireObservation();
		} finally {
			if (!this.staleMessage) {
				this.staleMessage = message;
				this.runtime.invalidate(message);
			}
		}
	}

	reportUnhandledMcpServers(): void {
		this.mcpDiagnosticUnsubscriber ??= this.runtime.mcpServerRegistry.subscribe(
			() => this.reportUnhandledMcpServers(),
			{ consumer: false },
		);
		if (this.runtime.mcpServerRegistry.hasConsumers()) return;
		for (const server of this.runtime.mcpServerRegistry.list()) {
			if (this.reportedMcpServers.has(server.name)) continue;
			this.reportedMcpServers.add(server.name);
			this.emitError({
				extensionPath: server.sourceInfo.path,
				event: "register_mcp_server",
				error: `MCP server "${server.name}" is registered, but no loaded extension connects MCP servers; another extension may have replaced the built-in MCP support`,
			});
		}
	}

	private assertActive(): void {
		if (this.authorityRevoked) this.runtime.assertActive();
		if (this.staleMessage) {
			throw new Error(this.staleMessage);
		}
	}

	onError(listener: ExtensionErrorListener): () => void {
		this.errorListeners.add(listener);
		return () => this.errorListeners.delete(listener);
	}

	emitError(error: ExtensionError): void {
		this.onDiagnostic?.({
			level: "error",
			source: error.extensionPath,
			message: `Extension ${error.event} failed`,
			sessionId: this.sessionManager.getSessionId(),
		});
		for (const listener of this.errorListeners) {
			listener(error);
		}
	}

	hasHandlers(eventType: string): boolean {
		return hasExtensionHandlers(this.extensions, eventType);
	}

	getMessageRenderer(customType: string): MessageRenderer | undefined {
		return findMessageRenderer(this.extensions, customType);
	}

	/** Markdown transformers in extension load order; each one leaves Markdown of unregistered surfaces unchanged. */
	getMarkdownTransformers(): MarkdownTransformer[] {
		return collectMarkdownTransformers(this.extensions);
	}

	/** Renderers of calls to `toolName` together with the resolver identity (or `"base"`) that produced them. */
	resolveToolRenderersWithSource(toolName: string, base: () => ToolRenderers | undefined): ResolvedToolRenderers {
		const resolvers = this.extensions.flatMap((ext) => ext.toolRenderers ?? []);
		let baseResult: ToolRenderers | undefined;
		const resolve = (
			index: number,
		): { renderers: ToolRenderers | undefined; source: ToolRendererResolver | "base" } => {
			if (index >= resolvers.length) {
				baseResult = base();
				return { renderers: baseResult, source: "base" };
			}
			const resolver = resolvers[index]!;
			let downstream: { renderers: ToolRenderers | undefined; source: ToolRendererResolver | "base" } | undefined;
			const result = resolver(toolName, () => {
				downstream = resolve(index + 1);
				return downstream.renderers;
			});
			if (downstream !== undefined && result === downstream.renderers) {
				return downstream;
			}
			return { renderers: result, source: resolver };
		};
		const resolved = resolve(0);
		return { renderers: resolved.renderers, source: resolved.source, base: baseResult };
	}

	/** Renderers of calls to `toolName`: extension resolvers in load order, then `base`. */
	resolveToolRenderers(toolName: string, base: () => ToolRenderers | undefined): ToolRenderers | undefined {
		return this.resolveToolRenderersWithSource(toolName, base).renderers;
	}

	getEntryRenderer(customType: string): EntryRenderer | undefined {
		const renderer = findEntryRenderer(this.extensions, customType);
		return renderer ? originalRegistrationCallback(renderer) : undefined;
	}

	/** Invoke the session-owned registration without changing discovery identity. */
	renderEntry(customType: string, ...args: Parameters<EntryRenderer>): ReturnType<EntryRenderer> {
		this.assertActive();
		return findEntryRenderer(this.extensions, customType)?.(...args);
	}

	getRegisteredCommands(): ResolvedCommand[] {
		this.commandDiagnostics = [];
		return resolveRegisteredCommands(this.extensions);
	}

	getCommandDiagnostics(): ResourceDiagnostic[] {
		return this.commandDiagnostics;
	}

	getCommand(name: string, quitSignal?: AbortSignal): ResolvedCommand | undefined {
		const command = resolveRegisteredCommands(this.extensions).find((entry) => entry.invocationName === name);
		if (!command) return undefined;
		return {
			...command,
			handler: (args, context) =>
				runResourceRegistrationBatch(this.runtime, async () => {
					quitSignal?.throwIfAborted();
					const execution = command.handler(args, context);
					return quitSignal ? raceWithAbortSignal(execution, quitSignal) : execution;
				}),
		};
	}

	/**
	 * Request a graceful shutdown. Called by extension tools and event handlers.
	 * The actual shutdown behavior is provided by the mode via bindExtensions().
	 */
	shutdown(): void {
		this.shutdownHandler();
	}

	createContext(): ExtensionContext {
		return createExtensionContext(this.createContextSource(), this.contextOwner);
	}

	private readonly nestedTool = new AsyncLocalStorage<{ id: string; parentId: string }>();

	runNestedTool<T>(id: string, parentId: string, run: () => T): T {
		this.assertActive(); // A retired runner runs no more nested tool calls.
		return this.nestedTool.run({ id, parentId }, run);
	}

	/** The exact call this runner is executing, not a later direct call in work it started. */
	parentToolCallId(id: string): string | undefined {
		const nested = this.nestedTool.getStore();
		return nested?.id === id ? nested.parentId : undefined;
	}

	/** Bound to the actual executing parent, not an extension-supplied caller identity. */
	createToolContext(toolCallId: string, signal: AbortSignal | undefined): ExtensionToolContext {
		const invoke = AsyncLocalStorage.bind(async (name: string, args: unknown, options: ExecuteToolOptions = {}) => {
			this.assertActive();
			if (signal?.aborted) throw new Error("Calling tool execution has ended");
			if (!this.executeToolFn)
				return {
					toolCall: { type: "toolCall" as const, id: `${toolCallId}/0`, name, arguments: {} },
					result: {
						content: [{ type: "text" as const, text: "Nested tool calls are not available in this context" }],
						details: {},
					},
					isError: true,
				};
			const callSignal =
				signal && options.signal ? AbortSignal.any([signal, options.signal]) : (options.signal ?? signal);
			const execute = this.executeToolFn;
			// The call runs as the own call of this run of the calling tool, by its own signal, not by its call id.
			return runNestedCall(signal, () => execute(toolCallId, name, args, { ...options, signal: callSignal }));
		});
		return Object.defineProperties(this.createContext() as ExtensionToolContext, {
			parentToolCallId: { value: this.parentToolCallId(toolCallId) },
			tools: {
				get: () => {
					this.assertActive();
					return this.getCallableToolsFn();
				},
			},
			executeTool: { value: invoke },
		});
	}

	createCommandContext(): ExtensionCommandContext {
		return createExtensionCommandContext(this.createContextSource(), this.contextOwner);
	}

	private createContextSource(): ExtensionCommandContextSource {
		return {
			assertActive: () => this.assertActive(),
			assertAction: () => assertExtensionAction(this.runtime),
			getChildSessionOptions: (options) => this.runtime.getChildSessionOptions?.(options) ?? options,
			getExtensionPaths: () => this.getExtensionPaths(),
			getProjectHistory: () => this.getProjectHistory(),
			...(this.taskHostBinding ? { getAgentTaskHost: this.taskHostBinding } : {}),
			getUIContext: () => this.uiContext,
			getMode: () => this.mode,
			hasUI: () => this.hasUI(),
			hasHumanInput: () => this.inputBridge.available,
			isPresentationOnly: () => this.presentationOnly,
			getCwd: () => this.cwd,
			getSessionManager: () => this.sessionManager,
			getModelRegistry: () => this.modelRegistry,
			getModel: () => this.getModel(),
			getSubagentPolicy: () => this.subagentPolicy,
			getIntercomPolicy: () => this.intercomPolicy,
			getScopedModels: () => this.getScopedModels(),
			getThinkingLevel: () => this.runtime.getThinkingLevel(),
			isIdle: () => this.isIdleFn(),
			isProjectTrusted: () => this.isProjectTrustedFn(),
			getSignal: () => this.getSignalFn(),
			getSessionSignal: () => extensionSessionSignal(this.runtime),
			watchSessionQuit: (watcher) => watchExtensionSessionQuit(this.runtime, watcher),
			abort: () => this.abortFn(),
			hasPendingMessages: () => this.hasPendingMessagesFn(),
			isSessionSummaryEnabled: () => this.isSessionSummaryEnabledFn?.() ?? false,
			shutdown: () => this.shutdownHandler(),
			getContextUsage: () => this.getContextUsageFn(),
			getSubscriptionUsage: this.getSubscriptionUsageFn,
			compact: (options) => this.compactFn(options),
			getSystemPrompt: () => this.getSystemPromptFn(),
			...(this.getSkillCatalogFn ? { getSkillCatalog: () => this.getSkillCatalogFn!() } : {}),
			...(this.getPackageAgentsFn ? { getPackageAgents: () => this.getPackageAgentsFn!() } : {}),
			...(this.getDecisionModelFn ? { getDecisionModel: () => this.getDecisionModelFn!() } : {}),
			...(this.getHttpIdleTimeoutMsFn ? { getHttpIdleTimeoutMs: () => this.getHttpIdleTimeoutMsFn!() } : {}),
			getSystemPromptOptions: () => this.getSystemPromptOptionsFn(),
			waitForIdle: () => this.waitForIdleFn(),
			newSession: (options) => this.newSessionHandler(options),
			fork: (entryId, options) => this.forkHandler(entryId, options),
			navigateTree: (targetId, options) => this.navigateTreeHandler(targetId, options),
			switchSession: (sessionId, options) => this.switchSessionHandler(sessionId, options),
			reload: () => this.reloadHandler(),
		};
	}

	/** @internal Whether the runner holds exactly `extensions` in order. */
	hasExactExtensions(extensions: readonly Extension[]): boolean {
		return (
			this.extensions.length === extensions.length &&
			this.extensions.every((extension, index) => extension === extensions[index])
		);
	}

	/**
	 * Keep startup reporters bound while adding the now-authorized extension set. The newcomers see `startEvent`, the
	 * session's own start (a session reopened from its snapshot is a resume).
	 */
	attachStartupExtensions(
		extensions: Extension[],
		onError: (error: ExtensionError) => void = (error) => this.emitError(error),
		startEvent: SessionStartEvent = {
			type: "session_start",
			reason: "startup",
			...(interactiveEngineStartupEnv().restarted ? { engineRestart: true as const } : {}),
		},
	): () => Promise<void> {
		const newcomers = extensions.filter((extension) => !this.extensions.includes(extension));
		const retained = this.extensions.filter((extension) => !extensions.includes(extension));
		this.extensions = [...extensions, ...retained];
		return async () => {
			try {
				await runResourceRegistrationBatch(this.runtime, () =>
					runGenericHandlers(
						this.extensions.filter((extension) => newcomers.includes(extension)),
						this.createContext(),
						startEvent,
						onError,
					),
				);
			} finally {
				const change = collectRendererChange(newcomers);
				if (change) this.notifyRenderersChanged(change);
			}
		};
	}

	async emit<TEvent extends RunnerEmitEvent>(
		event: TEvent,
		isCurrent?: () => boolean,
		admitted = false,
	): Promise<RunnerEmitResult<TEvent>> {
		if (!admitted && event.type !== "session_shutdown" && !extensionWorkOpen(this.runtime))
			return undefined as RunnerEmitResult<TEvent>;
		// An event no extension handles, such as each streamed `message_update` with no listener, has nothing to run.
		if (event.type !== "session_shutdown" && !this.hasHandlers(event.type))
			return undefined as RunnerEmitResult<TEvent>;
		const observerFailures: Error[] = [];
		const dispatch = () =>
			runGenericHandlers(
				shutdownAudience(this, this.extensions, event),
				this.createContext(),
				event,
				(error) => {
					try {
						this.emitError(error);
					} catch (cause) {
						if (event.type !== "session_shutdown") throw cause;
						observerFailures.push(
							new Error(`${error.extensionPath}: ${error.error}`),
							new Error("Shutdown observer failed", { cause }),
						);
					}
				},
				isCurrent,
			);
		const result = await runResourceRegistrationBatch(
			this.runtime,
			() => (event.type === "session_shutdown" ? runExtensionCleanup(this.runtime, dispatch) : dispatch()),
			admitted || event.type === "session_shutdown",
		);
		if (observerFailures.length)
			throw Object.assign(new AggregateError(observerFailures, "Shutdown observers failed"), {
				code: "ShutdownFailed",
			});
		return result;
	}

	async emitMessageEnd(event: MessageEndEvent, admitted = false): Promise<AgentMessage | undefined> {
		return runResourceRegistrationBatch(
			this.runtime,
			() => runMessageEndHandlers(this.extensions, this.createContext(), event, (error) => this.emitError(error)),
			admitted,
		);
	}

	async emitToolResult(event: ToolResultEvent, admitted = false): Promise<ToolResultEventResult | undefined> {
		return runResourceRegistrationBatch(
			this.runtime,
			() => runToolResultHandlers(this.extensions, this.createContext(), event, (error) => this.emitError(error)),
			admitted,
		);
	}

	async emitToolCall(event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runToolCallHandlers(this.extensions, this.createContext(), event),
		);
	}

	async emitUserBash(event: UserBashEvent): Promise<UserBashEventResult | undefined> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runUserBashHandlers(this.extensions, this.createContext(), event, (error) => this.emitError(error)),
		);
	}

	/** `sessionContext` defers the preview without drafts to its first read; see `runBoundaryHandlers`. */
	async emitBoundary(
		baseEvent: BoundaryBaseEvent,
		buildContext: (entries: SessionBoundaryDraft[]) => BoundaryContextPreview | Promise<BoundaryContextPreview>,
		sessionContext?: () => () => BoundaryContextPreview,
	): Promise<BoundaryDispatchResult> {
		return runResourceRegistrationBatch(
			this.runtime,
			() =>
				runBoundaryHandlers(
					this.extensions,
					this.createContext(),
					baseEvent,
					buildContext,
					(error) => this.emitError(error),
					sessionContext,
				),
			true,
		);
	}

	async emitContext(messages: AgentMessage[]): Promise<AgentMessage[]> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runContextHandlers(this.extensions, this.createContext(), messages, (error) => this.emitError(error)),
		);
	}

	emitBeforeProviderRequest(payload: unknown): Promise<unknown> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runBeforeProviderRequestHandlers(this.extensions, this.createContext(), payload, (error) =>
				this.emitError(error),
			),
		);
	}

	async emitCacheWarmingDecision(event: CacheWarmingDecisionEvent): Promise<CacheWarmingAction> {
		let action = event.action;
		const ctx = this.createContext();
		for (const { ext, handlers } of snapshotEventHandlers(this.extensions, event.type)) {
			for (const handler of handlers) {
				try {
					const result = (await handler({ ...event, action }, ctx)) as CacheWarmingDecisionEventResult | undefined;
					if (result?.action === "warm" || result?.action === "stop") action = result.action;
				} catch (error) {
					this.emitError({
						extensionPath: ext.path,
						event: event.type,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
		return action;
	}

	async emitBeforeProviderHeaders(headers: ProviderHeaders): Promise<ProviderHeaders> {
		return runResourceRegistrationBatch(this.runtime, async () => {
			for (const { ext: extension, handlers } of snapshotEventHandlers(this.extensions, "before_provider_headers")) {
				for (const handler of handlers) {
					try {
						await handler({ type: "before_provider_headers", headers }, this.createContext());
					} catch (error) {
						this.emitError({
							extensionPath: extension.path,
							event: "before_provider_headers",
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				}
			}
			return headers;
		});
	}

	emitBeforeAgentStart(
		prompt: string,
		images: ImageContent[] | undefined,
		systemPromptOptions: BuildSystemPromptOptions,
		customMessage?: import("../messages.ts").CustomMessage,
	): Promise<BeforeAgentStartCombinedResult> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runBeforeAgentStartHandlers(
				this.extensions,
				this.createContext(),
				() => this.assertActive(),
				prompt,
				images,
				systemPromptOptions,
				(error) => this.emitError(error),
				customMessage,
			),
		);
	}

	/** `reportError` receives each failing handler's error instead of `emitError`, for a caller that filters them. */
	emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
		reportError?: (error: ExtensionError) => void,
	): Promise<ResourcesDiscoverCombinedResult>;
	emitResourcesDiscover(
		cwd: string,
		reason: ResourcesDiscoverEvent["reason"],
		reportError: (error: ExtensionError) => void = (error) => this.emitError(error),
		admission?: { closed?: Error },
	): Promise<ResourcesDiscoverCombinedResult> {
		return runResourceRegistrationBatch(
			this.runtime,
			() => runResourcesDiscoverHandlers(this.extensions, this.createContext(), cwd, reason, reportError),
			false,
			admission,
		);
	}

	/** Collect recovery notices and replay decisions from every handler, in registration order. */
	emitSessionRecovery(
		event: SessionRecoveryRestoreEvent | SessionRecoveryReplayEvent,
	): Promise<SessionRecoveryCombinedResult> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runSessionRecoveryHandlers(this.extensions, this.createContext(), event, (error) => this.emitError(error)),
		);
	}

	/** Emit input event. Transforms chain, "handled" short-circuits. */
	emitInput(
		text: string,
		images: ImageContent[] | undefined,
		source: InputSource,
		streamingBehavior?: "steer" | "followUp",
	): Promise<InputEventResult> {
		return runResourceRegistrationBatch(this.runtime, () =>
			runInputHandlers(this.extensions, this.createContext(), text, images, source, streamingBehavior, (error) =>
				this.emitError(error),
			),
		);
	}
}

// An SDK discovery override can report an independent failure, even after calling the stock method.
export const stockResourceDiscovery: (
	this: ExtensionRunner,
	cwd: string,
	reason: ResourcesDiscoverEvent["reason"],
	reportError: ((error: ExtensionError) => void) | undefined,
	admission: { closed?: Error },
) => Promise<ResourcesDiscoverCombinedResult> = ExtensionRunner.prototype.emitResourcesDiscover;
