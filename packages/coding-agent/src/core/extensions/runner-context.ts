import { join } from "node:path";
import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import type { Api, Model } from "@bastani/atomic-ai/compat";
import { getAgentDir } from "../../config.js";
import { DecisionModelUnavailableError } from "../decision/errors.js";
import { initialMcpRegistrations } from "../mcp-child-policy.ts";
import type { ModelRegistry } from "../model-registry.ts";
import type { ScopedModel } from "../model-resolver.ts";
import type { SessionManager } from "../session-manager.ts";
import type { SkillCatalog } from "../skill-catalog.ts";
import { sessionScratchDir } from "../storage/session/scratch-directory.js";
import type { BuildSystemPromptOptions } from "../system-prompt.ts";
import { createArtifactRouter, registerArtifactDir } from "../tools/artifact-protocol.ts";
import { createHistoryRouter, type ProjectHistory } from "../tools/history-protocol.ts";
import { composeInternalRouters } from "../tools/resource-selectors.ts";
import { createSkillRouter } from "../tools/skill-protocol.ts";
import { createToolOutputRouter } from "../tools/tool-output-protocol.ts";
import type {
	ForkHandler,
	NavigateTreeHandler,
	NewSessionHandler,
	ReloadHandler,
	SwitchSessionHandler,
} from "./runner-handlers.ts";
import type {
	CompactOptions,
	ContextUsage,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionMode,
	ExtensionUIContext,
	SubagentChildPolicy,
} from "./types.ts";
export interface ExtensionContextSource {
	/** Where history:// reads the project's sessions. */
	getProjectHistory(): ProjectHistory;
	getChildSessionOptions?: ExtensionContext["getChildSessionOptions"];
	getExtensionPaths?(): string[];
	assertActive(): void;
	assertAction?(): void;
	getUIContext(): ExtensionUIContext;
	getMode(): ExtensionMode;
	hasUI(): boolean;
	hasHumanInput?(): boolean;
	isPresentationOnly?(): boolean;
	getCwd(): string;
	getSessionManager(): SessionManager;
	getModelRegistry(): ModelRegistry;
	getModel(): Model<Api> | undefined;
	getScopedModels(): readonly ScopedModel[];
	getThinkingLevel(): ThinkingLevel | undefined;
	getSubagentPolicy(): SubagentChildPolicy | undefined;
	getIntercomPolicy?(): import("../intercom-policy.ts").IntercomPolicyView | undefined;
	isIdle(): boolean;
	isProjectTrusted(): boolean;
	getSignal(): AbortSignal | undefined;
	getSessionSignal(): AbortSignal;
	watchSessionQuit?(watcher: () => void): (() => void) | undefined;
	abort(): void;
	hasPendingMessages(): boolean;
	isSessionSummaryEnabled?(): boolean;
	shutdown(): void;
	getContextUsage(): ContextUsage | undefined;
	getSubscriptionUsage?: ExtensionContext["getSubscriptionUsage"];
	compact(options?: CompactOptions): void;
	getSystemPrompt(): string;
	getDecisionModel?(): string;
	getHttpIdleTimeoutMs?(): number;
	getSkillCatalog?(): SkillCatalog;
	getPackageAgents?(): readonly import("../resource-loader-types.ts").PackageAgentFile[];
	getAgentTaskHost?(): import("../tasks/agent-adapter.js").AgentTaskHost;
}

export interface ExtensionCommandContextSource extends ExtensionContextSource {
	getSystemPromptOptions(): BuildSystemPromptOptions;
	waitForIdle(): Promise<void>;
	newSession: NewSessionHandler;
	fork: ForkHandler;
	navigateTree: NavigateTreeHandler;
	switchSession: SwitchSessionHandler;
	reload: ReloadHandler;
}

/**
 * A copy of `value` that shares no mutable structure with it, frozen through.
 *
 * Arrays and plain objects are rebuilt; everything else — primitives, and any
 * value carrying a prototype this does not own, such as a function or a class
 * instance — is passed through untouched rather than mangled into a plain
 * object. A `Model` is plain data (`input`, `cost.tiers`, `headers`,
 * `thinkingLevelMap`, `compat`), so the whole of one is rebuilt.
 */
function deepFrozenCopy<T>(value: T): T {
	if (Array.isArray(value)) return Object.freeze(value.map(deepFrozenCopy)) as T;
	if (typeof value !== "object" || value === null) return value;
	const prototype: unknown = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return value;
	const copied: Record<string, unknown> = {};
	for (const [key, nested] of Object.entries(value)) copied[key] = deepFrozenCopy(nested);
	return Object.freeze(copied) as T;
}

/**
 * A defensive copy of the model scope, entries included.
 *
 * `readonly ScopedModel[]` is a compile-time claim only, so the array is
 * copied: a JavaScript extension, or one asserting the `readonly` away, could
 * otherwise push onto the session's own array and have `cycleModel()` treat the
 * entry as in scope.
 *
 * Copying the array alone is not enough. The entries are the session's objects,
 * so mutating `entry.model` or `entry.thinkingLevel` in place reaches the very
 * array `cycleModel()` reads, and swaps the model it selects without ever
 * touching the array.
 *
 * Nor is copying the entry and its model one level deep. `Object.freeze` and a
 * spread both stop at the first level, so `model.headers`, `model.input`,
 * `model.cost.tiers`, `model.thinkingLevelMap` and `model.compat` stayed the
 * session's own objects: writing through any of them changed the model used for
 * selection and request composition, and the freeze reported nothing. The copy
 * goes all the way down, and freezes all the way down with it, so an attempt
 * fails loudly under strict mode instead of silently succeeding.
 *
 * The accessor reports the scope; it must not be a way to change it.
 */
export function copyScopedModels(scoped: readonly ScopedModel[]): readonly ScopedModel[] {
	return Object.freeze(scoped.map((entry) => deepFrozenCopy(entry)));
}

// Private host/builtin bridge, also read by intercom/context-owner.ts. Separate
// bundles share identity without exposing guarded capabilities or retaining UI.
const CONTEXT_OWNERS_KEY = Symbol.for("atomic-coding-agent/extension-context-owners@1");
const contextOwnerBag = globalThis as typeof globalThis & { [CONTEXT_OWNERS_KEY]?: WeakMap<object, object> };
contextOwnerBag[CONTEXT_OWNERS_KEY] ??= new WeakMap<object, object>();
const contextOwners = contextOwnerBag[CONTEXT_OWNERS_KEY];

/** Internal lifecycle identity; contexts themselves are recreated for every dispatch. */
export function getExtensionContextOwner(context: object): object {
	return contextOwners.get(context) ?? context;
}

// Private host/builtin bridge, also read by intercom/context-quit.ts: watches for the owning session's quit, which runs
// the watcher as the quit begins, before the session closes its tasks and runs `session_shutdown` handlers, and not on a
// reload. A registration outlives a reload, including one the host rejects.
type QuitWatch = (watcher: () => void) => (() => void) | undefined;
const CONTEXT_QUIT_WATCHES_KEY = Symbol.for("atomic-coding-agent/extension-context-quit-watches@1");
const contextQuitWatchBag = globalThis as typeof globalThis & {
	[CONTEXT_QUIT_WATCHES_KEY]?: WeakMap<object, QuitWatch>;
};
contextQuitWatchBag[CONTEXT_QUIT_WATCHES_KEY] ??= new WeakMap<object, QuitWatch>();
const contextQuitWatches = contextQuitWatchBag[CONTEXT_QUIT_WATCHES_KEY];

/**
 * Runs `watcher` once the session that owns `context` starts to quit. Returns the unregistration, or undefined when its
 * host offers no such watch.
 */
export function watchExtensionContextQuit(context: object, watcher: () => void): (() => void) | undefined {
	return contextQuitWatches.get(context)?.(watcher);
}

type ContextEffect = () => void | Promise<void>;
export type ExtensionContextEffectPhase = "start" | "commit";
type ContextPublication = (effect: ContextEffect, phase: ExtensionContextEffectPhase) => void;
const contextPublications = new WeakMap<object, ContextPublication>();
const contextRetirements = new WeakMap<object, Set<() => void>>();

export function bindExtensionContextPublication(context: object, stage: ContextPublication | undefined): void {
	const owner = getExtensionContextOwner(context);
	if (stage) contextPublications.set(owner, stage);
	else contextPublications.delete(owner);
}

export function runSynchronousExtensionContextEffect(effect: () => void): void {
	if (effect.constructor.name === "AsyncFunction") {
		throw new TypeError("Extension commit and retirement effects must be synchronous");
	}
	const result: unknown = effect();
	if (
		result &&
		(typeof result === "object" || typeof result === "function") &&
		"then" in result &&
		typeof result.then === "function"
	) {
		void Promise.resolve(result).catch((error: unknown) =>
			console.error("Invalid asynchronous extension effect failed", error),
		);
		throw new TypeError("Extension commit and retirement effects must be synchronous");
	}
}

export function publishExtensionContextEffect(context: object, effect: () => void, phase: "commit"): Promise<void>;
export function publishExtensionContextEffect(context: object, effect: ContextEffect, phase?: "start"): Promise<void>;
export async function publishExtensionContextEffect(
	context: object,
	effect: ContextEffect,
	phase: ExtensionContextEffectPhase = "start",
): Promise<void> {
	const stage = contextPublications.get(getExtensionContextOwner(context));
	if (stage) stage(effect, phase);
	else if (phase === "commit") runSynchronousExtensionContextEffect(effect);
	else await effect();
}

export function registerExtensionContextRetirementEffect(context: object, effect: () => void): () => void {
	const owner = getExtensionContextOwner(context);
	let effects = contextRetirements.get(owner);
	if (!effects) {
		effects = new Set();
		contextRetirements.set(owner, effects);
	}
	effects.add(effect);
	return () => effects.delete(effect);
}

export function retireExtensionContextEffects(owner: object): void {
	const effects = contextRetirements.get(owner);
	contextRetirements.delete(owner);
	const failures: unknown[] = [];
	for (const effect of effects ?? []) {
		try {
			runSynchronousExtensionContextEffect(effect);
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length) throw new AggregateError(failures, "Extension observation retirement failed");
}

type TaskHost = import("../tasks/agent-adapter.js").AgentTaskHost;
// Reached through a host's class, so that this module does not load the task supervisor.
type TaskHostClass = typeof import("../tasks/agent-adapter.js").AgentTaskHost;
/** Each extension generation's view of its session's task owner, by context owner and task owner. */
const generationTaskHosts = new WeakMap<object, WeakMap<TaskHost, TaskHost>>();

/**
 * The session's task owner as the extension generation of `owner` holds it. The owner outlives a reload; what the
 * retired generation kept of it refuses every use once that generation is stale, as the rest of its context does, and
 * the task watches it opened end as the generation retires.
 */
function generationTaskHost(owner: object, source: ExtensionContextSource, host: TaskHost): TaskHost {
	let hosts = generationTaskHosts.get(owner);
	if (!hosts) {
		hosts = new WeakMap();
		generationTaskHosts.set(owner, hosts);
	}
	let held = hosts.get(host);
	if (!held) {
		const view = (host.constructor as TaskHostClass).generationView(host, () => source.assertActive());
		// A retiring generation's cleanup can still watch the owner; each later retirement step ends those watches too.
		const retire = () => {
			view.retire();
			registerExtensionContextRetirementEffect(owner, retire);
		};
		registerExtensionContextRetirementEffect(owner, retire);
		held = view.host;
		hosts.set(host, held);
	}
	return held;
}

/**
 * Create an ExtensionContext for use in event handlers and tool execution.
 * Context values are resolved at call time, so host changes are reflected.
 */
export function createExtensionContext(source: ExtensionContextSource, owner: object = source): ExtensionContext {
	const context: ExtensionContext = {
		sessionSignal: source.getSessionSignal(),
		getCurrentSessionSignal: () => source.getSessionSignal(),
		getChildSessionOptions: (options) => {
			source.assertActive();
			source.assertAction?.();
			return source.getChildSessionOptions?.(options) ?? options;
		},
		getChildSessionOptionsResolver: () => {
			source.assertActive();
			source.assertAction?.();
			const resolve = source.getChildSessionOptions;
			const lifetime = source.getSessionSignal();
			return async (options, mcpDirectTools, signal) => {
				const wait = initialMcpRegistrations.get(lifetime);
				if (wait && !lifetime.aborted) await wait({ tools: options.tools, mcpDirectTools }, signal);
				return resolve?.(options) ?? options;
			};
		},
		getExtensionPaths: () => {
			source.assertActive();
			return source.getExtensionPaths?.() ?? [];
		},
		...(source.getAgentTaskHost
			? {
					getAgentTaskHost: () => {
						source.assertActive();
						source.assertAction?.();
						return generationTaskHost(owner, source, source.getAgentTaskHost!());
					},
				}
			: {}),
		get ui() {
			source.assertActive();
			return source.getUIContext();
		},
		get mode() {
			source.assertActive();
			return source.getMode();
		},
		get hasHumanInput() {
			source.assertActive();
			return source.hasHumanInput?.() ?? source.hasUI();
		},
		get hasUI() {
			source.assertActive();
			return source.hasUI();
		},
		get isPresentationOnly() {
			source.assertActive();
			return source.isPresentationOnly?.() ?? false;
		},
		get cwd() {
			source.assertActive();
			return source.getCwd();
		},
		get sessionManager() {
			source.assertActive();
			return source.getSessionManager();
		},
		get modelRegistry() {
			source.assertActive();
			return source.getModelRegistry();
		},
		get model() {
			source.assertActive();
			return source.getModel();
		},
		get scopedModels() {
			source.assertActive();
			return copyScopedModels(source.getScopedModels());
		},
		get thinkingLevel() {
			source.assertActive();
			return source.getThinkingLevel();
		},
		get internalResourceRouter() {
			source.assertActive();
			const manager = source.getSessionManager();
			const sessionDir =
				manager.getSessionDir() ||
				(manager.isPersisted()
					? sessionScratchDir(getAgentDir(), manager.getCwd(), manager.getSessionId())
					: undefined);
			const history = createHistoryRouter({
				cwd: source.getCwd(),
				currentSessionId: manager.getSessionId(),
				sessionStore: () => manager.getSessionStore(),
				projectSessionStore: () => source.getProjectHistory().sessionStore(),
			});
			const sessionRouters = composeInternalRouters(
				createSkillRouter(() => source.getSkillCatalog?.()),
				createToolOutputRouter({
					sessionId: () => manager.getSessionId(),
					sessionStore: () => manager.getSessionStore(),
				}),
				history,
			);
			if (!sessionDir) return sessionRouters;
			const artifactsDir = join(sessionDir, "artifacts");
			registerArtifactDir(artifactsDir);
			return composeInternalRouters(
				createArtifactRouter(() => [artifactsDir]),
				sessionRouters,
			);
		},
		get subagentPolicy() {
			source.assertActive();
			return source.getSubagentPolicy();
		},
		get intercomPolicy() {
			source.assertActive();
			return source.getIntercomPolicy?.();
		},
		isIdle: () => {
			source.assertActive();
			return source.isIdle();
		},
		isProjectTrusted: () => {
			source.assertActive();
			return source.isProjectTrusted();
		},
		get signal() {
			source.assertActive();
			return source.getSignal();
		},
		abort: () => {
			source.assertActive();
			source.assertAction?.();
			source.abort();
		},
		hasPendingMessages: () => {
			source.assertActive();
			return source.hasPendingMessages();
		},
		isSessionSummaryEnabled: () => {
			source.assertActive();
			return source.isSessionSummaryEnabled?.() ?? false;
		},
		shutdown: () => {
			source.assertActive();
			source.assertAction?.();
			source.shutdown();
		},
		getContextUsage: () => {
			source.assertActive();
			return source.getContextUsage();
		},
		getSubscriptionUsage: async (options) => {
			source.assertActive();
			source.assertAction?.();
			const sessionSignal = source.getSessionSignal();
			const signal = options?.signal ? AbortSignal.any([sessionSignal, options.signal]) : sessionSignal;
			signal.throwIfAborted();
			try {
				if (source.getSubscriptionUsage) return await source.getSubscriptionUsage({ ...options, signal });
			} catch {
				signal.throwIfAborted();
			}
			throw new Error("Could not read usage for this session.");
		},
		compact: (options) => {
			source.assertActive();
			source.assertAction?.();
			source.compact(options);
		},
		getDecisionModel: () => {
			source.assertActive();
			if (!source.getDecisionModel) throw new DecisionModelUnavailableError({ reason: "host-unsupported" });
			return source.getDecisionModel();
		},
		...(source.getHttpIdleTimeoutMs
			? {
					getHttpIdleTimeoutMs: () => {
						source.assertActive();
						return source.getHttpIdleTimeoutMs!();
					},
				}
			: {}),
		getSystemPrompt: () => {
			source.assertActive();
			return source.getSystemPrompt();
		},
		...(source.getSkillCatalog
			? {
					getSkillCatalog: () => {
						source.assertActive();
						return source.getSkillCatalog!();
					},
				}
			: {}),
		...(source.getPackageAgents
			? {
					getPackageAgents: () => {
						source.assertActive();
						return source.getPackageAgents!();
					},
				}
			: {}),
	};
	contextOwners.set(context, owner);
	contextQuitWatches.set(context, (watcher) => source.watchSessionQuit?.(watcher));
	return context;
}

export function createExtensionCommandContext(
	source: ExtensionCommandContextSource,
	owner: object = source,
): ExtensionCommandContext {
	// Use property descriptors instead of object spread so the guarded getters from
	// createExtensionContext() stay lazy. A spread would eagerly read them once and
	// freeze old values into the returned object, bypassing stale-instance checks.
	const context = Object.defineProperties(
		{},
		Object.getOwnPropertyDescriptors(createExtensionContext(source, owner)),
	) as ExtensionCommandContext;
	context.getSystemPromptOptions = () => {
		source.assertActive();
		return source.getSystemPromptOptions();
	};
	context.waitForIdle = () => {
		source.assertActive();
		return source.waitForIdle();
	};
	context.newSession = (options) => {
		source.assertActive();
		source.assertAction?.();
		return source.newSession(options);
	};
	context.fork = (entryId, options) => {
		source.assertActive();
		source.assertAction?.();
		return source.fork(entryId, options);
	};
	context.navigateTree = (targetId, options) => {
		source.assertActive();
		source.assertAction?.();
		return source.navigateTree(targetId, options);
	};
	context.switchSession = (sessionId, options) => {
		source.assertActive();
		source.assertAction?.();
		return source.switchSession(sessionId, options);
	};
	context.reload = () => {
		source.assertActive();
		source.assertAction?.();
		return source.reload();
	};
	contextOwners.set(context, owner);
	contextQuitWatches.set(context, (watcher) => source.watchSessionQuit?.(watcher));
	return context;
}
