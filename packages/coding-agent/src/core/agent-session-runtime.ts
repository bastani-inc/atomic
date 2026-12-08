import { dirname } from "node:path";
import type { ThinkingLevel } from "@bastani/atomic-agent-core";
import { type AuthInteraction, drainPendingOAuthRotations, OAUTH_SHUTDOWN_DRAIN_MS } from "@bastani/atomic-ai";
import { type Api, type Model, modelsAreEqual } from "@bastani/atomic-ai/compat";
import { interactiveEngineStartupEnv } from "../utils/interactive-engine-env.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentRehydrateError, isLocalOnlySessionStorage } from "./agent-rehydrate-errors.ts";
import type { AgentSession } from "./agent-session.js";
import type { AgentSessionInternalSurface } from "./agent-session-methods.ts";
import { onSessionClose } from "./agent-session-release.ts";
import { type AtomicOAuthLoginCallbacks, loginRuntimeOAuthProvider } from "./agent-session-runtime-auth.ts";
import type { AgentSessionRuntimeDiagnostic, AgentSessionServices } from "./agent-session-services.ts";
import { saveRestoredFiles } from "./agent-session-snapshots.js";
import {
	finishFilesRestore,
	type NavigateTreeOptions,
	type NavigateTreeResult,
	prepareFilesRestore,
} from "./agent-session-tree.ts";
import type { AgentSessionEvent, AgentSessionEventListener } from "./agent-session-types.js";
import { asyncScope } from "./async-scope.ts";
import { reportDebugAsync } from "./debug.ts";
import type {
	ProjectTrustContext,
	ReplacedSessionContext,
	SessionShutdownEvent,
	SessionStartEvent,
} from "./extensions/index.js";
import { emitSessionShutdownEvent } from "./extensions/runner.ts";
import { interactiveQuitOf } from "./interactive-quit.js";
import type { ModelFallbackReason } from "./model-resolver-types.ts";
import type { SessionTrustDecisions } from "./project-trust-state.ts";
import type { AuthStatus } from "./provider-composer.ts";
import { blueprintBuildsRunning, stopBlueprintBuilds } from "./resume/blueprint/barrier.ts";
import type { ResumeEntryPoint } from "./resume/errors.ts";
import { RESUME_CATALOG_TIMEOUT_MS, resumeLookupError, withResumeLookupDeadline } from "./resume/not-found.ts";
import {
	continueSessionWhereItWorked,
	type PrepareSessionResumeOptions,
	parentHistoryNotices,
	prepareSessionResume,
	type ResumeNotice,
	savedProjectTrustAsync,
	sessionResumeOptions,
} from "./resume/session-resume.ts";
import type { CreateAgentSessionResult } from "./sdk.ts";
import { acquireLiveSessionClaim } from "./session-claims.js";
import { assertSessionCwdExists, findMissingSessionCwdIssueAsync, MissingSessionCwdError } from "./session-cwd.ts";
import { sessionLifecycleCreation, sessionLifecycleScopes } from "./session-lifecycle-scope.ts";
import {
	abortSessionWork,
	armSessionQuitStops,
	drainSessionWorkWithin,
	hasCallingSessionWork,
	limitQuitShutdownHandlers,
	ownedSessionManagerStores,
	ownedSessionStores,
	registerSessionRetirement,
	registerSessionWorkOwner,
	sessionLifetime,
	trackSessionWork,
} from "./session-lifecycle-work.ts";
import {
	observeSessionLoadHistory,
	replaySessionOpen,
	type SessionLoadPhase,
	withInitialSessionLoad,
	withSessionLoadEvents,
	withSessionLoadPhase,
} from "./session-load-events.js";
import { SessionEntryError, SessionManager } from "./session-manager.ts";
import { createSessionId } from "./session-manager-validation.ts";
import { sessionStoreReady } from "./session-store-binding.ts";
import { type StorageFailureCause, StorageRollbackError } from "./storage/errors.js";
import { JsonlSessionStore } from "./storage/session/jsonl-session-store.js";
import type { SessionImportResult } from "./storage/session/parent-links.js";
import type { SessionStore } from "./storage/session/types.js";
import { pathExists } from "./tools/path-utils.ts";
import { drainWindowsDirectorySecurityReads } from "./tools/windows-directory-security.ts";

/**
 * Result returned by runtime creation.
 *
 * The caller gets the created session, its cwd-bound services, and all
 * diagnostics collected during setup.
 */
export interface CreateAgentSessionRuntimeResult extends CreateAgentSessionResult {
	services: AgentSessionServices;
	diagnostics: AgentSessionRuntimeDiagnostic[];
}

export interface LogoutProviderResult {
	provider: string;
	authStatus: AuthStatus;
	models: Model<Api>[];
	scopedModels?: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }>;
}

/**
 * Creates a full runtime for a target cwd and session manager.
 *
 * The factory closes over process-global fixed inputs, recreates cwd-bound
 * services for the effective cwd, resolves session options against those
 * services, and finally creates the AgentSession.
 */
export interface CreateAgentSessionRuntimeOptions {
	cwd: string;
	agentDir: string;
	sessionManager: SessionManager;
	sessionStartEvent?: SessionStartEvent;
	projectTrustContext?: ProjectTrustContext;
	/**
	 * Services already created for this cwd that the factory may reuse instead of creating new ones, so sessions the
	 * runtime rehydrates share one resource loader, model runtime and settings. Set by `rehydrate` only.
	 */
	services?: AgentSessionServices;
}

export type CreateAgentSessionRuntimeFactory = {
	(options: CreateAgentSessionRuntimeOptions): Promise<CreateAgentSessionRuntimeResult>;
	prepareResume?: (
		options: CreateAgentSessionRuntimeOptions,
	) => Promise<() => Promise<CreateAgentSessionRuntimeResult>>;
};

const SESSION_REPLACEMENT_UI_PROMPT_SETTLEMENT_TIMEOUT_MS = 1_000;

/**
 * Thrown when /import references a JSONL file path that does not exist.
 */
export class SessionImportFileNotFoundError extends Error {
	readonly filePath: string;

	constructor(filePath: string) {
		super(`File not found: ${filePath}`);
		this.name = "SessionImportFileNotFoundError";
		this.filePath = filePath;
	}
}

function extractUserMessageText(content: string | Array<{ type: string; text?: string }>): string {
	if (typeof content === "string") {
		return content;
	}

	return content
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("");
}

function closeFailure(session: AgentSession, failure: Error): AgentRehydrateError {
	return new AgentRehydrateError(
		"release-failed",
		{ sessionId: session.sessionId, storage: session.sessionManager.getSessionStore().descriptor.adapter },
		{ cause: failure },
	);
}

/**
 * Owns the current AgentSession plus its cwd-bound services.
 *
 * Session replacement methods tear down the current runtime first, then create
 * and apply the next runtime. If creation fails, the error is propagated to the
 * caller. The caller is responsible for user-facing error handling.
 */
/**
 * @internal What an interactive engine passes to {@link AgentSessionRuntime.switchSession} for a session its host created
 * just before the switch.
 */
export const HOST_STARTED_SESSION: unique symbol = Symbol("host-started-session");

type ReserveReplacementClaim = (id: string, options?: { borrowHost?: boolean; persisted?: boolean }) => Promise<void>;

function interactiveEngineClaimHostPid(): number | undefined {
	const env = interactiveEngineStartupEnv();
	return env.child === "1" && env.hostPid !== undefined ? Number(env.hostPid) : undefined;
}

export class AgentSessionRuntime {
	private rebindSession?: (session: AgentSession) => Promise<void>;
	private readonly listeners = new Set<AgentSessionEventListener>();
	private unsubscribeSessionEvents?: () => void;
	private beforeSessionInvalidate?: () => void;
	private projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
	private closed = false;
	private endedBySignal = false;
	private closing?: Promise<void>;
	private readonly ownedStores = new Set<SessionStore>();
	private cleanupFailures: unknown[] = [];
	private candidates = new Set<AgentSession>();
	private replacements = 0;
	private publication: Promise<void> = Promise.resolve();
	private publicationContext = asyncScope<{ active: boolean }>();
	private retained = new Set<AgentSession>();
	private retirementCleanup = new Set<Promise<void>>();
	/** Sessions `rehydrate` brought back that are live now, by id. Released or closed sessions have no entry. */
	private readonly rehydrated = new Map<string, AgentSession>();
	private readonly rehydrating = new Map<string, Promise<AgentSession>>();
	declare private readonly sessionFactory: CreateAgentSessionRuntimeFactory;

	private retainRetirementCleanup(cleanup: Promise<void>): void {
		const receipt = cleanup.catch((error) => {
			this.cleanupFailures.push(error);
		});
		this.retirementCleanup.add(receipt);
		void receipt.then(() => this.retirementCleanup.delete(receipt));
	}

	private async finalizeRetained(): Promise<void> {
		const session = this.session;
		if (!this.retained.delete(session)) return;
		const finalize = async () => {
			await emitSessionShutdownEvent(session.extensionRunner, this.quitEvent());
		};
		if (hasCallingSessionWork(session)) {
			this.retainRetirementCleanup(
				session.dispose().then(finalize, async (error) => {
					try {
						await finalize();
					} catch (failure) {
						throw new AggregateError([error, failure], "Retained cleanup failed");
					}
					throw error;
				}),
			);
			return;
		}
		await finalize();
	}

	/** The isolated host views sessions already opened by its writer, the engine. */
	protected sessionClaimMirror = false;

	private claimSessionTarget(sessionId: string, borrowHost = false): Promise<() => Promise<void>> {
		return acquireLiveSessionClaim(sessionId, {
			agentDir: this.services.agentDir,
			mirror: this.sessionClaimMirror,
			hostPid: borrowHost ? interactiveEngineClaimHostPid() : undefined,
		});
	}

	private replace<T extends { cancelled: boolean }>(
		target: string,
		operation: (phase: SessionLoadPhase, claim: ReserveReplacementClaim) => Promise<T>,
	): Promise<T> {
		return withSessionLoadEvents(
			target,
			(event) => this.emitEvent(event),
			async (phase) => {
				// Another session lives in the store this one is still moving to: wait for that store, or fail as it does.
				await sessionStoreReady(this.session.sessionManager);
				return this.replaceOperation((claim) => operation(phase, claim));
			},
			({ cancelled }) => cancelled,
		);
	}

	private replaceOperation<T>(operation: (claim: ReserveReplacementClaim) => Promise<T>): Promise<T> {
		registerSessionRetirement(this.session);
		return this.admit(async () => {
			this.replacements++;
			let outcome: { value: T } | { error: unknown };
			let releaseClaim: (() => Promise<void>) | undefined;
			try {
				outcome = {
					value: await operation(
						async (id, { borrowHost, persisted = this.session.sessionManager.isPersisted() } = {}) => {
							if (persisted) releaseClaim = await this.claimSessionTarget(id, borrowHost);
							this.assertOpen();
						},
					),
				};
			} catch (error) {
				outcome = { error };
				this.retainCleanupFailures(error);
			} finally {
				await releaseClaim?.();
			}
			this.replacements--;
			if (this.replacements === 0 && (this.session as unknown as AgentSessionInternalSurface)._disposed) {
				try {
					await this.finalizeRetained();
				} catch (error) {
					this.cleanupFailures.push(error);
					throw Object.assign(
						new AggregateError(
							"error" in outcome ? [outcome.error, error] : [error],
							"Retained session cleanup failed",
						),
						{ code: "ShutdownFailed" },
					);
				}
			}
			if ("error" in outcome) throw outcome.error;
			return outcome.value;
		});
	}

	private assertOpen(): void {
		if (this.closed) throw Object.assign(new Error("Session is closed"), { code: "SessionClosed" });
	}

	private admit<T>(operation: () => Promise<T>): Promise<T> {
		try {
			this.assertOpen();
		} catch (error) {
			return Promise.reject(error);
		}
		return trackSessionWork(this, operation);
	}

	/** Subscribe to the active session's events across replacements. Replays this runtime's initial open. */
	subscribe(listener: AgentSessionEventListener): () => void {
		const subscription = (event: AgentSessionEvent) => listener(event);
		this.listeners.add(subscription);
		if (this.listeners.size === 1) this.bindSessionEvents();
		replaySessionOpen(this, subscription);
		return () => {
			this.listeners.delete(subscription);
			if (this.listeners.size === 0) this.bindSessionEvents();
		};
	}

	private bindSessionEvents(): void {
		this.unsubscribeSessionEvents?.();
		this.unsubscribeSessionEvents =
			this.listeners.size > 0 ? this._session.subscribe((event) => this.emitEvent(event)) : undefined;
	}

	private emitEvent(event: AgentSessionEvent): void {
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				/* A listener cannot interrupt other subscribers. */
			}
		}
	}

	/** Bind a process-local trust UI; closures never cross the engine RPC boundary. */
	setProjectTrustContextFactory(factory: (cwd: string) => ProjectTrustContext): void {
		this.projectTrustContextFactory = factory;
	}

	/** Return false for ordinary startup; otherwise finish the safe session in place. */
	async completeStartup(): Promise<boolean> {
		return this.admit(async () => {
			const complete = this.services.completeStartup;
			if (!complete) return false;
			if (!this.projectTrustContextFactory) throw new Error("Startup trust requires a bound session UI");
			await complete(this.projectTrustContextFactory(this.services.cwd));
			return true;
		});
	}

	/** Whether the current session's project trust decision is still to be made, so it is neither trusted nor untrusted yet. */
	isProjectTrustPending(): boolean {
		return this.services.projectTrust?.pending === true;
	}

	/**
	 * While the startup decision is still to be made: whether the project's own resources may load already, because its
	 * own decision is made or nothing can turn it untrusted. Other open questions, such as an `-e` source's, do not count.
	 */
	pendingProjectResourcesTrusted(): boolean {
		return this.services.projectTrust?.pending === true && this.services.projectTrust.resourcesTrusted === true;
	}

	/**
	 * Startup failed before `completeStartup` decided the project's trust, for example because an extension failed to
	 * start. No decision is coming, so the session stays as untrusted as its settings read.
	 */
	abandonStartupTrust(): void {
		this.services.projectTrust?.abandon();
	}

	/** The trust decisions made in this process: projects and `-e` extension sources. They are never saved. */
	trustDecisions(): SessionTrustDecisions {
		const trust = this.services.projectTrust;
		return {
			projects: Object.fromEntries(trust?.decisions ?? []),
			extensionSources: Object.fromEntries(trust?.extensionSourceDecisions ?? []),
		};
	}

	declare private _session: AgentSession;
	declare private _services: AgentSessionServices;
	declare private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	declare private _diagnostics: AgentSessionRuntimeDiagnostic[];
	declare private _modelFallbackMessage?: string;
	declare private _modelFallbackReason?: ModelFallbackReason;
	/** Whether a user interface shows this runtime's sessions, which decides how a resume waits for its build. */
	declare private readonly interactive: boolean;

	constructor(
		_session: AgentSession,
		_services: AgentSessionServices,
		createRuntime: CreateAgentSessionRuntimeFactory,
		_diagnostics: AgentSessionRuntimeDiagnostic[] = [],
		_modelFallbackMessage?: string,
		_modelFallbackReason?: ModelFallbackReason,
		interactive = false,
	) {
		registerSessionWorkOwner(this);
		this.interactive = interactive;
		this._session = _session;
		this.retainSessionStore(_session);
		this._services = _services;
		const scope = sessionLifecycleScopes.get(_session) ?? {};
		const context = () => {
			const current = this._session as unknown as AgentSessionInternalSurface;
			return {
				scope,
				replacement: true,
				bindings: {
					...this._session.extensionRunner.getChildHostBindings(),
					uiContext: current._extensionUIContext,
					mode: current._extensionMode,
					commandContextActions: current._extensionCommandContextActions,
					shutdownHandler: current._extensionShutdownHandler,
					onError: current._extensionErrorListener,
				},
			};
		};
		this.sessionFactory = createRuntime;
		this.createRuntime = (options) =>
			this.createReplacement(() => sessionLifecycleCreation.run(context(), () => createRuntime(options)));
		this.createRuntime.prepareResume = (options) =>
			sessionLifecycleCreation.run(context(), async () => {
				const complete = createRuntime.prepareResume
					? await createRuntime.prepareResume(options)
					: () => createRuntime(options);
				return () => this.createReplacement(() => sessionLifecycleCreation.run(context(), complete));
			});
		this._diagnostics = _diagnostics;
		this._modelFallbackMessage = _modelFallbackMessage;
		this._modelFallbackReason = _modelFallbackReason;
	}

	/** A wrapping runtime replaces, rather than borrows, the local lifetime owner. */
	protected adoptSessionStores(owner: AgentSessionRuntime): void {
		for (const store of owner.ownedStores) this.ownedStores.add(store);
		owner.ownedStores.clear();
	}

	private retainSessionStore(session: AgentSession): void {
		const store = ownedSessionStores.get(session);
		if (store) {
			ownedSessionStores.delete(session);
			this.ownedStores.add(store);
		}
	}

	private retainCleanupFailures(error: unknown): void {
		if (error instanceof Error && "code" in error && error.code === "ShutdownFailed") {
			this.cleanupFailures.push(error);
		} else if (error instanceof AggregateError) {
			for (const nested of error.errors) this.retainCleanupFailures(nested);
		}
	}

	private async createReplacement(
		create: () => Promise<CreateAgentSessionRuntimeResult>,
	): Promise<CreateAgentSessionRuntimeResult> {
		try {
			this.assertOpen();
			const candidate = await create();
			this.retainSessionStore(candidate.session);
			this.candidates.add(candidate.session);
			if (this.closed) {
				try {
					await (candidate.session as unknown as AgentSessionInternalSurface)._close(this.quitEvent());
				} catch (error) {
					this.cleanupFailures.push(error);
				}
				this.candidates.delete(candidate.session);
				this.assertOpen();
			}
			return candidate;
		} catch (cause) {
			this.retainCleanupFailures(cause);
			// The last admitted replacement finalizes retained scope only if no
			// live successor exists. A failed peer must not shut down a winner.
			throw cause;
		}
	}

	get services(): AgentSessionServices {
		return this._services;
	}

	get session(): AgentSession {
		return this._session;
	}

	get cwd(): string {
		return this._services.cwd;
	}

	get diagnostics(): readonly AgentSessionRuntimeDiagnostic[] {
		return this._diagnostics;
	}

	get modelFallbackMessage(): string | undefined {
		return this._modelFallbackMessage;
	}

	get modelFallbackReason(): ModelFallbackReason | undefined {
		return this._modelFallbackReason;
	}

	replaceModelFallback(message?: string, reason?: ModelFallbackReason): void {
		this._modelFallbackMessage = message;
		this._modelFallbackReason = reason;
	}

	resolveModelFallback(): void {
		this.replaceModelFallback();
	}

	resolveModelFallbackAfterExplicitModelSelection(
		previousModel: Model<Api> | undefined,
		selectedModel: Model<Api> | null | undefined,
	): void {
		if (selectedModel && !modelsAreEqual(previousModel, selectedModel)) this.resolveModelFallback();
	}

	async loginOAuthProvider(
		provider: string,
		callbacks: AtomicOAuthLoginCallbacks,
	): Promise<{ modelsRefreshed: boolean }> {
		return this.admit(async () => {
			await loginRuntimeOAuthProvider(this.session, provider, callbacks);
			return { modelsRefreshed: true };
		});
	}

	async loginApiKeyProvider(provider: string, interaction: AuthInteraction): Promise<{ modelsRefreshed: boolean }> {
		return this.admit(async () => {
			await this.session.modelRuntime.login(provider, "api_key", interaction);
			return { modelsRefreshed: true };
		});
	}

	async logoutProvider(provider: string): Promise<LogoutProviderResult> {
		return this.admit(async () => {
			const registry = this.session.modelRuntime;
			await registry.logout(provider);
			const availableIds = new Set(registry.getAvailableSnapshot().map((model) => `${model.provider}\0${model.id}`));
			const scopedModels = this.session.scopedModels.filter(({ model }) =>
				availableIds.has(`${model.provider}\0${model.id}`),
			);
			this.session.setScopedModels([...scopedModels]);
			await this.session.refreshCurrentModelFromRegistry();
			return {
				provider,
				authStatus: registry.getProviderAuthStatus(provider),
				models: [...registry.getAvailableSnapshot()],
				scopedModels: [...scopedModels],
			};
		});
	}

	setRebindSession(rebindSession?: (session: AgentSession) => Promise<void>): void {
		this.rebindSession = rebindSession;
	}

	/**
	 * Set a synchronous callback that runs after `session_shutdown` handlers finish
	 * but before the current session is invalidated.
	 *
	 * When a replacement is requested from inside the outgoing session's own tracked
	 * work (for example an extension command calling `ctx.switchSession()`), the
	 * outgoing session finishes closing only after that work ends, which is after the
	 * replacement is published. In that case the callback runs once when the outgoing
	 * session's extension authority is retired, before the replacement binds and
	 * before the outgoing `session_shutdown` handlers run, so it never resets UI that
	 * the replacement session has already set.
	 *
	 * This is for host-owned UI teardown that must not yield to the event loop,
	 * such as detaching extension-provided TUI components before the old extension
	 * context becomes stale.
	 */
	setBeforeSessionInvalidate(beforeSessionInvalidate?: () => void): void {
		this.beforeSessionInvalidate = beforeSessionInvalidate;
	}

	private async emitBeforeSwitch(reason: "new" | "resume", targetSessionId?: string): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_switch")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_switch",
			reason,
			targetSessionId,
		});
		this.assertOpen();
		return { cancelled: result?.cancel === true };
	}

	private async emitBeforeFork(
		entryId: string,
		options: { position: "before" | "at" },
	): Promise<{ cancelled: boolean }> {
		const runner = this.session.extensionRunner;
		if (!runner.hasHandlers("session_before_fork")) {
			return { cancelled: false };
		}

		const result = await runner.emit({
			type: "session_before_fork",
			entryId,
			...options,
		});
		this.assertOpen();
		return { cancelled: result?.cancel === true };
	}

	private quitEvent(): SessionShutdownEvent {
		return this.endedBySignal
			? { type: "session_shutdown", reason: "quit", fromSignal: true }
			: { type: "session_shutdown", reason: "quit" };
	}

	private disposeCurrentSession(event: SessionShutdownEvent): Promise<void> {
		const session = this.session;
		this.retainSessionStore(session);
		if (event.reason !== "quit") this.retained.add(session);
		const receipt = (session as unknown as AgentSessionInternalSurface)._close(event, this.beforeSessionInvalidate);
		if (event.reason !== "quit" && hasCallingSessionWork(session)) this.retainRetirementCleanup(session.dispose());
		return receipt;
	}

	/**
	 * Settle an active response before the session it belongs to is replaced, so the
	 * aborted turn (including its tool results) is persisted to the outgoing session
	 * rather than stranded.
	 *
	 * Overridable because the isolated engine must not re-enter its cooperative
	 * abort wait here: the child engine settles its own turn before it reports the
	 * replacement, and the host facade's `abort()` is an unbounded round trip that
	 * would hang teardown on an unresponsive or dead engine.
	 */
	protected async settleActiveResponseBeforeTeardown(): Promise<void> {
		if (!this.session.isStreaming) return;
		await this.session.abort();
	}

	private async serializePublication(operation: () => Promise<void>): Promise<void> {
		// Host callbacks may themselves await another supported replacement.
		if (this.publicationContext.getStore()?.active) return operation();
		const previous = this.publication;
		let release!: () => void;
		this.publication = new Promise<void>((resolve) => {
			release = resolve;
		});
		const context = { active: true };
		try {
			await previous;
			await this.publicationContext.run(context, operation);
		} finally {
			context.active = false;
			release();
		}
	}
	private async teardownCurrent(reason: SessionShutdownEvent["reason"], targetSessionId?: string): Promise<void> {
		return this.serializePublication(async () => {
			this.assertOpen();
			await this.settleActiveResponseBeforeTeardown();
			this.assertOpen();
			const { timedOut } = await this.session.extensionRunner.flushUIPromptNotifications(
				SESSION_REPLACEMENT_UI_PROMPT_SETTLEMENT_TIMEOUT_MS,
			);
			this.assertOpen();
			if (timedOut) {
				// Nothing the person using Atomic can act on: the replacement goes on, as it would have.
				void reportDebugAsync("engine", "session-replacement-ui-prompts-unsettled", {
					timeoutMs: SESSION_REPLACEMENT_UI_PROMPT_SETTLEMENT_TIMEOUT_MS,
				});
			}
			await this.disposeCurrentSession({ type: "session_shutdown", reason, targetSessionId });
		});
	}

	private async apply(
		result: CreateAgentSessionRuntimeResult,
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>,
		setup?: (sessionManager: SessionManager) => Promise<void>,
	): Promise<void> {
		return this.serializePublication(async () => {
			try {
				this.assertOpen();
				// A concurrently admitted factory may have published since preflight.
				// Retire that successor before displacing it.
				await this.disposeCurrentSession({ type: "session_shutdown", reason: "new" });
				this.assertOpen();
				this.candidates.delete(result.session);
				this.retained.delete(this.session);
				this._session = result.session;
				this._services = result.services;
				this._diagnostics = result.diagnostics;
				this._modelFallbackMessage = result.modelFallbackMessage;
				this._modelFallbackReason = result.modelFallbackReason;
				this.bindSessionEvents();
				if (setup) {
					await setup(result.session.sessionManager);
					this.assertOpen();
					if (this.session !== result.session) return;
					result.session.refreshContext();
				}
				if (this.rebindSession) {
					await this.rebindSession(result.session);
					this.assertOpen();
					if (this.session !== result.session) return;
				}
				if (withSession) await withSession(result.session.createReplacedSessionContext());
			} catch (cause) {
				if (this.candidates.delete(result.session)) {
					try {
						await (result.session as unknown as AgentSessionInternalSurface)._close(
							this.closed ? this.quitEvent() : { type: "session_shutdown", reason: "new" },
						);
					} catch (error) {
						this.cleanupFailures.push(error);
						throw Object.assign(
							new AggregateError([cause, error], "Replacement publication and candidate cleanup failed"),
							{ code: "ShutdownFailed" },
						);
					}
				}
				throw cause;
			}
		});
	}

	/**
	 * `lookup`, a read of session `sessionId` from this runtime's session store. In shared storage it fails as a
	 * retryable `ResumeCatalogTimeoutError` when the storage does not answer within {@link RESUME_CATALOG_TIMEOUT_MS},
	 * and as `ResumeCatalogUnavailableError` when it cannot be reached, instead of waiting for the network to give up.
	 */
	private boundedSessionLookup<T>(lookup: Promise<T>, sessionId: string): Promise<T> {
		const { adapter } = this.session.sessionManager.getSessionStore().descriptor;
		if (isLocalOnlySessionStorage(adapter)) return lookup;
		return withResumeLookupDeadline(
			lookup,
			{ subject: "session", id: sessionId, storage: adapter },
			RESUME_CATALOG_TIMEOUT_MS,
		).catch((error: unknown) => {
			throw resumeLookupError(error, "session", sessionId);
		});
	}

	/**
	 * Prepares a resumed session's checkout on this host (see {@link prepareSessionResume}) and returns the session
	 * opened where it continues. Without a UI here, a dirty checkout of the session's repository is never used; the
	 * snapshot is restored into a fresh worktree instead. `unrecorded` are the notices the session records nothing for
	 * (a checkout whose snapshot record it lacks, #4744), which the caller queues once the switch succeeds; a mirror of
	 * a resume another process prepared gets that process's notices instead, so it has none.
	 */
	private async resumeWorktree(
		sessionManager: SessionManager,
		sessionDirectory?: string,
		entryPoint: ResumeEntryPoint = "switch-session",
		onProgress?: PrepareSessionResumeOptions["onProgress"],
	): Promise<{ sessionManager: SessionManager; unrecorded: readonly ResumeNotice[] }> {
		const prepared = await prepareSessionResume(sessionManager, {
			...this.resumeOptions(entryPoint),
			sessionDirectory,
			onProgress,
		});
		if (prepared.status !== "ready") return { sessionManager, unrecorded: [] };
		this.resumeNoticeQueue.push(...prepared.blueprintNotices);
		return {
			sessionManager: prepared.sessionManager,
			unrecorded: this.resumeBlueprints === "build" ? [...parentHistoryNotices(prepared.sessionManager)] : [],
		};
	}

	private resumeNoticeQueue: ResumeNotice[] = [];

	/**
	 * Whether this runtime builds the blueprints of the worktrees a resume restores. A runtime that only mirrors a
	 * session another process already prepared sets `"skip"`, so one resume builds once.
	 */
	protected resumeBlueprints: "build" | "skip" = "build";

	/** Adds the warnings another process earned for a resume it prepared for this runtime's session. */
	queueResumeNotices(notices: readonly ResumeNotice[]): void {
		this.resumeNoticeQueue.push(...notices);
	}

	/**
	 * The warnings the blueprint builds of the last resumes in this runtime earned, which the caller shows to the user.
	 * Each is returned once.
	 */
	takeResumeNotices(): readonly ResumeNotice[] {
		const notices = this.resumeNoticeQueue;
		this.resumeNoticeQueue = [];
		return notices;
	}

	private resumeOptions(entryPoint: ResumeEntryPoint): PrepareSessionResumeOptions {
		const settings = this.services.settingsManager;
		return {
			...sessionResumeOptions(
				entryPoint,
				this.cwd,
				this.services.agentDir,
				settings,
				savedProjectTrustAsync(this.services.agentDir, settings),
				this.interactive,
			),
			blueprints: this.resumeBlueprints,
		};
	}

	async switchSession(
		sessionId: string,
		options?: {
			cwdOverride?: string;
			sessionDirectory?: string;
			withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
			projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
			history?: "tail" | "full";
			onProgress?: PrepareSessionResumeOptions["onProgress"];
			/**
			 * @internal The session was created just before this switch, as the fork a session whose directory is missing
			 * asks for, so it is a new session rather than a resumed one: the manager that created it, which hands its
			 * {@link SessionManager.startedSession} to the session this switch opens, or
			 * {@link HOST_STARTED_SESSION} from an interactive engine whose host created it.
			 */
			startedSession?: SessionManager | typeof HOST_STARTED_SESSION;
		},
	): Promise<{ cancelled: boolean }> {
		return this.replace(sessionId, async (phase, claim) => {
			const beforeResult = await this.emitBeforeSwitch("resume", sessionId);
			this.assertOpen();
			if (beforeResult.cancelled) {
				return beforeResult;
			}

			const previousSessionId = this.session.sessionId;
			await claim(sessionId, {
				borrowHost: sessionId === previousSessionId || options?.startedSession === HOST_STARTED_SESSION,
				persisted: options?.sessionDirectory !== undefined || this.session.sessionManager.isPersisted(),
			});
			const onProgress = options?.onProgress;
			const report: SessionLoadPhase = onProgress
				? (message, entries) => {
						onProgress(message);
						phase(message, entries);
					}
				: phase;
			const openHistory = () =>
				this.boundedSessionLookup(
					this.session.sessionManager.openSessionById(sessionId, options?.cwdOverride, options?.sessionDirectory, {
						history: options?.history,
					}),
					sessionId,
				);
			report("Reading session history");
			const opened = await observeSessionLoadHistory(report, openHistory);
			if (options?.startedSession === HOST_STARTED_SESSION) opened.markSessionStarted();
			else if (options?.startedSession instanceof SessionManager)
				await options.startedSession.handOverStartedSession(opened);
			const { sessionManager, unrecorded } = await this.resumeWorktree(
				opened,
				options?.sessionDirectory,
				"switch-session",
				report,
			);
			const missingCwd = await findMissingSessionCwdIssueAsync(sessionManager, this.cwd);
			if (missingCwd !== undefined) throw new MissingSessionCwdError(missingCwd);
			const runtimeOptions: CreateAgentSessionRuntimeOptions = {
				cwd: sessionManager.getCwd(),
				agentDir: this.services.agentDir,
				sessionManager,
				sessionStartEvent: { type: "session_start", reason: "resume", previousSessionId },
				projectTrustContext: (options?.projectTrustContextFactory ?? this.projectTrustContextFactory)?.(
					sessionManager.getCwd(),
				),
			};
			report("Preparing session");
			await this.settleActiveResponseBeforeTeardown();
			this.assertOpen();
			const complete = await this.createRuntime.prepareResume?.(runtimeOptions);
			this.assertOpen();
			await this.teardownCurrent("resume", sessionManager.getSessionId());
			await this.apply(await (complete ? complete() : this.createRuntime(runtimeOptions)), options?.withSession);
			this.resumeNoticeQueue.push(...unrecorded);
			return { cancelled: false };
		});
	}

	async newSession(options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
		withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
	}): Promise<{ cancelled: boolean }> {
		return this.replace(this.cwd, async (phase, claim) => {
			const beforeResult = await this.emitBeforeSwitch("new");
			this.assertOpen();
			if (beforeResult.cancelled) {
				return beforeResult;
			}

			phase("Starting session");
			const previousSessionId = this.session.sessionId;
			const id = createSessionId();
			await claim(id);
			const sessionManager = await SessionManager.create(this.session.sessionManager.getSessionStore(), this.cwd, {
				id,
				parentSession: options?.parentSession,
			});

			await this.teardownCurrent("new", sessionManager.getSessionId());
			await this.apply(
				await this.createRuntime({
					cwd: this.cwd,
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "new", previousSessionId },
				}),
				options?.withSession,
				options?.setup,
			);
			return { cancelled: false };
		});
	}

	async fork(
		entryId: string,
		options?: {
			position?: "before" | "at";
			withSession?: (ctx: ReplacedSessionContext) => Promise<void>;
			/**
			 * If true and the forked point has saved files that differ from the current ones, also restores the worktree's
			 * files to that point, after saving the current files in this session. If false or absent, no file changes.
			 */
			restoreFiles?: boolean;
			/** @internal As {@link NavigateTreeOptions.surface}. */
			surface?: NavigateTreeOptions["surface"];
		},
	): Promise<
		{ cancelled: boolean; selectedText?: string } & Pick<NavigateTreeResult, "filesRestored" | "filesRestoreError">
	> {
		return this.replace(this.session.sessionId, async (phase, claim) => {
			const position = options?.position ?? "before";
			const beforeResult = await this.emitBeforeFork(entryId, { position });
			this.assertOpen();
			if (beforeResult.cancelled) {
				return { cancelled: true };
			}
			// The current files are saved in this session before it is replaced by the fork.
			const filesRestore = await prepareFilesRestore(
				this.session as unknown as AgentSessionInternalSurface,
				entryId,
				options?.restoreFiles,
				options?.surface,
			);
			phase(position === "at" ? "Cloning session" : "Forking session");
			let targetLeafId: string | null;
			let selectedText: string | undefined;

			const selectedEntry = await this.session.sessionManager.readEntry(entryId);
			if (!selectedEntry) {
				throw new SessionEntryError(entryId, "missing");
			}

			if (position === "at") {
				targetLeafId = selectedEntry.id;
			} else {
				if (selectedEntry.type !== "message" || selectedEntry.message.role !== "user") {
					throw new SessionEntryError(entryId, "not-forkable");
				}
				targetLeafId = await this.session.sessionManager.readParentId(selectedEntry);
				selectedText = extractUserMessageText(selectedEntry.message.content);
			}

			this.assertOpen();
			const previousSessionId = this.session.sessionId;
			// The fork continues where the session works now: a resumed session's restored worktree, not the recorded
			// checkout its header names, which may be missing on this machine (#4748).
			const openHistory = () =>
				this.session.sessionManager.openSessionById(previousSessionId, this.session.sessionManager.getCwd());
			const sessionManager = await observeSessionLoadHistory(phase, openHistory);
			const id = createSessionId();
			await claim(id);
			if (!targetLeafId) {
				await sessionManager.newSession({ id, parentSession: previousSessionId });
			} else {
				await sessionManager.createBranchedSession(targetLeafId, { id });
			}
			await this.teardownCurrent("fork", sessionManager.getSessionId());
			await this.apply(
				await this.createRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "fork", previousSessionId },
				}),
				options?.withSession,
			);
			const forked = this.session as unknown as AgentSessionInternalSurface;
			const restored =
				filesRestore.error !== undefined
					? { filesRestoreError: filesRestore.error }
					: await finishFilesRestore(filesRestore.pending, () => saveRestoredFiles(forked));
			return { cancelled: false, selectedText, ...restored };
		});
	}

	/** Import a format-4 JSONL export into the active session store. */
	async importFromJsonl(inputPath: string, cwdOverride?: string): Promise<SessionImportResult> {
		return this.replace(inputPath, async (phase, claim) => {
			phase("Importing session");
			const resolvedPath = resolvePath(inputPath);
			if (!(await pathExists(resolvedPath))) throw new SessionImportFileNotFoundError(resolvedPath);
			const source = await JsonlSessionStore.open(dirname(resolvedPath), { scanExisting: false });
			let targetSessionId: string;
			try {
				targetSessionId = (await source.loadFile(resolvedPath, { persistUpgrade: false })).header.id;
			} finally {
				await source.close();
			}
			const beforeResult = await this.emitBeforeSwitch("resume", targetSessionId);
			this.assertOpen();
			if (beforeResult.cancelled) return beforeResult;
			const previousSessionId = this.session.sessionId;
			const importHistory = () => this.session.sessionManager.importFromJsonl(resolvedPath, cwdOverride, claim);
			const imported = await observeSessionLoadHistory(phase, importHistory);
			const repaired = imported.getImportRepairs();
			const { sessionManager, unrecorded } = await this.resumeWorktree(imported, undefined, "switch-session", phase);
			const missingCwd = await findMissingSessionCwdIssueAsync(sessionManager, this.cwd);
			if (missingCwd !== undefined) {
				const failure = new MissingSessionCwdError(missingCwd);
				await this.discardImportedSession(sessionManager, failure);
				throw failure;
			}
			await this.teardownCurrent("resume", sessionManager.getSessionId());
			await this.apply(
				await this.createRuntime({
					cwd: sessionManager.getCwd(),
					agentDir: this.services.agentDir,
					sessionManager,
					sessionStartEvent: { type: "session_start", reason: "resume", previousSessionId },
				}),
			);
			this.resumeNoticeQueue.push(...unrecorded);
			return { cancelled: false, ...(repaired.length === 0 ? {} : { repaired }) };
		});
	}

	/**
	 * Drops the record an import wrote for a session that cannot run in this cwd, so that retrying with a cwd override
	 * or forking it finds no copy of the id. A failed removal replaces `failure` with a
	 * {@link StorageRollbackError} that keeps both.
	 */
	private async discardImportedSession(imported: SessionManager, failure: MissingSessionCwdError): Promise<void> {
		try {
			await this.session.sessionManager.deleteSession(imported.getSessionId());
		} catch (cause) {
			throw new StorageRollbackError(failure, cause as StorageFailureCause);
		}
	}

	/**
	 * Bring a released session back from storage as a live session, built by this runtime's factory with the
	 * runtime's services when the cwd matches. It runs beside `session` and does not replace it; release it again
	 * with `release()`. A session that is live already is returned as it is, and concurrent calls for one id share
	 * one rehydration. A session this node's storage does not hold fails at once with a `session-not-found`
	 * {@link AgentRehydrateError}, before the factory runs. A session whose working directory is not on this node, as
	 * when another node released it, has its checkouts prepared first, as `/resume` prepares them, and continues where
	 * they were restored. Lookups in shared storage are bounded as `/resume`'s are.
	 */
	rehydrate(sessionId: string, options?: { readonly history?: "tail" | "full" }): Promise<AgentSession> {
		return withSessionLoadEvents(
			sessionId,
			(event) => this.emitEvent(event),
			(phase) => this.rehydrateSession(sessionId, options?.history, phase),
		);
	}

	private rehydrateSession(
		sessionId: string,
		history?: "tail" | "full",
		phase?: SessionLoadPhase,
	): Promise<AgentSession> {
		return this.admit(async () => {
			const current = this.session as unknown as AgentSessionInternalSurface;
			if (this.session.sessionId === sessionId && !current._disposed) return this.session;
			const live = this.rehydrated.get(sessionId);
			if (live !== undefined && !(live as unknown as AgentSessionInternalSurface)._disposed) return live;
			const pending = this.rehydrating.get(sessionId);
			if (pending !== undefined) return pending;
			const rehydration = this.rehydrateFromStore(sessionId, history, phase);
			this.rehydrating.set(sessionId, rehydration);
			try {
				return await rehydration;
			} finally {
				this.rehydrating.delete(sessionId);
			}
		});
	}

	/** Where a rehydrated session continues, decided checkout by checkout; see {@link continueSessionWhereItWorked}. */
	private continueWhereItWorked(
		opened: SessionManager,
		history?: "tail" | "full",
		onProgress?: SessionLoadPhase,
	): Promise<SessionManager> {
		const options = {
			...this.resumeOptions("rehydrate"),
			onProgress,
			onNotices: (notices: readonly ResumeNotice[]) => this.queueResumeNotices(notices),
		};
		return continueSessionWhereItWorked(opened, options, (cwd) =>
			this.boundedSessionLookup(
				opened.openSessionById(opened.getSessionId(), cwd, undefined, { history }),
				opened.getSessionId(),
			),
		);
	}

	private async rehydrateFromStore(
		sessionId: string,
		history?: "tail" | "full",
		phase?: SessionLoadPhase,
	): Promise<AgentSession> {
		await sessionStoreReady(this.session.sessionManager);
		phase?.("Reading session history");
		const store = this.session.sessionManager.getSessionStore();
		if ((await this.boundedSessionLookup(store.readHeader(sessionId), sessionId)) === undefined) {
			const storage = store.descriptor.adapter;
			throw new AgentRehydrateError("session-not-found", {
				sessionId,
				storage,
				localOnly: isLocalOnlySessionStorage(storage),
			});
		}
		const releaseClaim = this.session.sessionManager.isPersisted()
			? await this.claimSessionTarget(sessionId)
			: undefined;
		try {
			const openHistory = () =>
				this.boundedSessionLookup(
					this.session.sessionManager.openSessionById(sessionId, undefined, undefined, { history }),
					sessionId,
				);
			const opened = await (phase ? observeSessionLoadHistory(phase, openHistory) : openHistory());
			const sessionManager = await this.continueWhereItWorked(opened, history, phase);
			phase?.("Preparing session");
			const cwd = sessionManager.getCwd();
			const create = () =>
				sessionLifecycleCreation.run({ scope: {} }, () =>
					this.sessionFactory({
						cwd,
						agentDir: this.services.agentDir,
						sessionManager,
						sessionStartEvent: { type: "session_start", reason: "resume" },
						...(cwd === this.services.cwd ? { services: this.services } : {}),
					}),
				);
			const result = await (phase ? withSessionLoadPhase(phase, create) : create());
			const session = result.session;
			this.rehydrated.set(sessionId, session);
			onSessionClose(session as unknown as AgentSessionInternalSurface, () => this.rehydrated.delete(sessionId));
			if (this.closed) {
				const cleanupCause = await session.dispose().then(
					() => undefined,
					(failure: Error) => closeFailure(session, failure),
				);
				throw Object.assign(new Error("Session is closed"), {
					code: "SessionClosed",
					...(cleanupCause === undefined ? {} : { cleanupCause }),
				});
			}
			return session;
		} finally {
			await releaseClaim?.();
		}
	}

	/** Number of live sessions this runtime rehydrated; counted by tests. */
	get rehydratedSessionCount(): number {
		return this.rehydrated.size;
	}

	dispose(options?: { fromSignal?: boolean }): Promise<void> {
		if (this.closing) return this.closing;
		this.closed = true;
		const interactiveQuit = interactiveQuitOf(this);
		if (interactiveQuit) {
			const deadline =
				interactiveQuit.handlerLimitMs === undefined
					? undefined
					: performance.now() + interactiveQuit.handlerLimitMs;
			for (const session of [this.session, ...this.candidates, ...this.rehydrated.values()]) {
				armSessionQuitStops(session);
				if (deadline !== undefined) limitQuitShutdownHandlers(session, deadline);
			}
		}
		abortSessionWork(this, true);
		this.endedBySignal = options?.fromSignal === true;
		// Every graceful exit path (quit, signals, RPC shutdown, print mode) disposes the runtime before exiting.
		const oauthDrainDeadline = Date.now() + OAUTH_SHUTDOWN_DRAIN_MS;
		// A blueprint build still running behind a resumed session's first turn stops with the process, process tree
		// included, and records what ran before its session closes (#4748); the next resume builds it again.
		const current = blueprintBuildsRunning()
			? stopBlueprintBuilds().then(() => this.disposeCurrentSession(this.quitEvent()))
			: this.disposeCurrentSession(this.quitEvent());
		void current.catch(() => {});
		this.closing = (async () => {
			await drainWindowsDirectorySecurityReads(sessionLifetime(this));
			try {
				await drainSessionWorkWithin(this);
			} catch (error) {
				this.cleanupFailures.push(error);
			}
			for (const candidate of this.candidates) {
				try {
					await (candidate as unknown as AgentSessionInternalSurface)._close(this.quitEvent());
				} catch (error) {
					this.cleanupFailures.push(error);
				}
			}
			this.candidates.clear();
			for (const session of [...this.rehydrated.values()]) {
				try {
					await session.dispose();
				} catch (error) {
					this.cleanupFailures.push(closeFailure(session, error as Error));
				}
			}
			this.rehydrated.clear();
			try {
				await current;
			} catch (error) {
				this.cleanupFailures.push(error);
			}
			while (this.retirementCleanup.size) await Promise.all(this.retirementCleanup);
			try {
				await this.finalizeRetained();
			} catch (error) {
				this.cleanupFailures.push(error);
			}
			for (const store of this.ownedStores) {
				try {
					await store.close();
				} catch (error) {
					this.cleanupFailures.push(error);
				}
			}
			this.ownedStores.clear();
			// A token exchange whose caller already gave up may have rotated the login server-side; persist it if it
			// completes within the drain bound, measured from the start of the shutdown.
			await drainPendingOAuthRotations(Math.max(0, oauthDrainDeadline - Date.now()));
			if (this.cleanupFailures.length)
				throw Object.assign(new AggregateError(this.cleanupFailures, "Runtime shutdown failed"), {
					code: "ShutdownFailed",
				});
		})();
		return this.closing;
	}
}

/**
 * Create the initial runtime from a runtime factory and initial session target.
 *
 * The same factory is stored on the returned AgentSessionRuntime and reused for
 * later /new, /resume, /fork, and import flows.
 */
export async function createAgentSessionRuntime(
	createRuntime: CreateAgentSessionRuntimeFactory,
	options: {
		cwd: string;
		agentDir: string;
		sessionManager: SessionManager;
		sessionStartEvent?: SessionStartEvent;
		/**
		 * Whether a user interface shows the runtime's sessions. Without one (the default), a resume that restores a
		 * worktree starts the first turn while its blueprint build runs, unless `resume.waitForBlueprint` is set.
		 */
		interactive?: boolean;
	},
): Promise<AgentSessionRuntime> {
	return withInitialSessionLoad(
		options.sessionManager.getSessionId(),
		async (phase) => {
			phase("Preparing session");
			let releaseClaim: (() => Promise<void>) | undefined;
			try {
				if (options.sessionManager.isPersisted())
					releaseClaim = await acquireLiveSessionClaim(options.sessionManager.getSessionId(), {
						agentDir: options.agentDir,
						hostPid: interactiveEngineClaimHostPid(),
					});
				await assertSessionCwdExists(options.sessionManager, options.cwd);
				const result = await observeSessionLoadHistory(phase, () =>
					sessionLifecycleCreation.run({ scope: {} }, () => createRuntime(options)),
				);
				return new AgentSessionRuntime(
					result.session,
					result.services,
					createRuntime,
					result.diagnostics,
					result.modelFallbackMessage,
					result.modelFallbackReason,
					options.interactive,
				);
			} catch (error) {
				const store = ownedSessionManagerStores.get(options.sessionManager);
				ownedSessionManagerStores.delete(options.sessionManager);
				try {
					await store?.close();
				} catch (cause) {
					throw new StorageRollbackError(error as StorageFailureCause, cause as StorageFailureCause);
				}
				throw error;
			} finally {
				await releaseClaim?.();
			}
		},
		(runtime) => runtime,
	);
}

export {
	type AgentSessionRuntimeDiagnostic,
	type AgentSessionServices,
	type CreateAgentSessionFromServicesOptions,
	type CreateAgentSessionServicesOptions,
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "./agent-session-services.ts";
