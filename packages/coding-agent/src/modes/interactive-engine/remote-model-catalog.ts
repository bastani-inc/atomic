import {
	type ClassifierApi,
	type ClassifierModel,
	type CompactorModel,
	type ModelsRefreshResult,
	type ModelType,
	normalizeProviderId,
} from "@bastani/atomic-ai";
import type { Api, Model } from "@bastani/atomic-ai/compat";
import type { AgentSession } from "../../core/agent-session.js";
import { INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS } from "../../core/model-refresh-timeout.ts";
import type { ModelRuntime } from "../../core/model-runtime.js";
import type { AuthStatus } from "../../core/provider-composer.ts";
import type { RpcClient } from "../rpc/rpc-client.ts";
import type { RpcModelCatalog } from "../rpc/rpc-types.ts";

/** The host runtime's own auth answers, captured before the first patch replaces them. */
const localRuntimeAuth = new WeakMap<
	ModelRuntime,
	Pick<ModelRuntime, "getProviderAuthStatus" | "getApiKeyLoginProviderMetadata" | "getModelsOfType" | "getModelOfType">
>();

interface ScopeSnapshot {
	epoch: number;
	synchronized: boolean;
}

interface RemoteModelRefreshOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
	force?: boolean;
	allowNetwork?: boolean;
}

export class RemoteModelCatalog {
	private readonly client: RpcClient;
	private models: Model<Api>[] = [];
	private modelError: string | undefined;
	private scopedModels: Array<{ model: Model<Api>; thinkingLevel?: AgentSession["thinkingLevel"] }> = [];
	private compactorModels: CompactorModel[] | undefined;
	private classifierModels: ClassifierModel<ClassifierApi>[] | undefined;
	private oauthProviders: NonNullable<RpcModelCatalog["oauthProviders"]> = [];
	private apiKeyLoginProviders: RpcModelCatalog["apiKeyLoginProviders"];
	private customAuthProviders: RpcModelCatalog["customAuthProviders"] = [];
	private readonly providerAuthStatuses = new Map<string, AuthStatus>();
	private refreshGeneration = 0;
	private scopeEpoch = 0;
	private pendingScopeSyncs = 0;

	constructor(client: RpcClient) {
		this.client = client;
	}

	getScopeSnapshot(): ScopeSnapshot {
		return { epoch: this.scopeEpoch, synchronized: this.pendingScopeSyncs === 0 };
	}

	async syncScopedModels(
		scopedModels: ReadonlyArray<{ model: Model<Api>; thinkingLevel?: AgentSession["thinkingLevel"] }>,
		synchronize: () => Promise<RpcModelCatalog>,
	): Promise<void> {
		const epoch = ++this.scopeEpoch;
		this.pendingScopeSyncs += 1;
		this.scopedModels = scopedModels.map((scoped) => ({
			model: scoped.model,
			...(scoped.thinkingLevel !== undefined ? { thinkingLevel: scoped.thinkingLevel } : {}),
		}));
		try {
			this.apply(await synchronize(), { epoch, synchronized: true });
		} finally {
			this.pendingScopeSyncs -= 1;
		}
	}

	apply(catalog: RpcModelCatalog, scope = this.getScopeSnapshot()): void {
		this.applyModels(catalog, scope);
		this.modelError = catalog.modelError;
		if (catalog.compactorModels) this.compactorModels = catalog.compactorModels;
		if (catalog.classifierModels) this.classifierModels = catalog.classifierModels;
		if (catalog.oauthProviders) this.oauthProviders = catalog.oauthProviders;
		this.apiKeyLoginProviders = catalog.apiKeyLoginProviders;
		if (catalog.customAuthProviders) this.customAuthProviders = catalog.customAuthProviders;
		if (catalog.providerAuthStatuses) {
			this.providerAuthStatuses.clear();
			for (const { provider, status } of catalog.providerAuthStatuses)
				this.applyProviderAuthStatus(provider, status);
		}
	}

	applyModels(catalog: Pick<RpcModelCatalog, "models" | "scopedModels">, scope = this.getScopeSnapshot()): void {
		this.models = catalog.models;
		if (scope.synchronized && scope.epoch === this.scopeEpoch) {
			this.scopedModels = catalog.scopedModels;
		}
	}

	/** Record the engine's authoritative status for one provider, e.g. after a logout. */
	applyProviderAuthStatus(provider: string, status: AuthStatus): void {
		provider = normalizeProviderId(provider);
		// The host reads stored credentials from the shared store itself.
		if (status.source === "stored") this.providerAuthStatuses.delete(provider);
		else this.providerAuthStatuses.set(provider, status);
	}

	hasEngineApiKeyLogin(provider: string): boolean {
		provider = normalizeProviderId(provider);
		return (this.apiKeyLoginProviders ?? this.customAuthProviders).some((entry) => entry.id === provider);
	}

	patch(session: AgentSession): void {
		const runtime = session.modelRuntime;
		// Every engine (re)initialization patches again; keep wrapping the runtime's own methods.
		let local = localRuntimeAuth.get(runtime);
		if (!local) {
			local = {
				getProviderAuthStatus: runtime.getProviderAuthStatus.bind(runtime),
				getApiKeyLoginProviderMetadata: runtime.getApiKeyLoginProviderMetadata.bind(runtime),
				getModelsOfType: runtime.getModelsOfType.bind(runtime),
				getModelOfType: runtime.getModelOfType.bind(runtime),
			};
			localRuntimeAuth.set(runtime, local);
		}
		const {
			getProviderAuthStatus: localAuthStatus,
			getApiKeyLoginProviderMetadata: localApiKeyLoginProviders,
			getModelsOfType: localModelsOfType,
			getModelOfType: localModelOfType,
		} = local;
		Object.defineProperties(runtime, {
			refresh: { configurable: true, value: (options = {}) => this.refresh(options) },
			getAvailableSnapshot: { configurable: true, value: () => [...this.models] },
			getError: { configurable: true, value: () => this.modelError },
			getModels: {
				configurable: true,
				value: (provider?: string) =>
					provider ? this.models.filter((model) => model.provider === provider) : [...this.models],
			},
			getModel: {
				configurable: true,
				value: (provider: string, modelId: string) =>
					this.models.find((model) => model.provider === provider && model.id === modelId),
			},
			getModelsOfType: {
				configurable: true,
				value: <T extends ModelType>(type: T, providerId?: string) => {
					const filterProvider = providerId !== undefined ? normalizeProviderId(providerId) : undefined;
					if (type === "compactor" && this.compactorModels !== undefined) {
						const list = filterProvider
							? this.compactorModels.filter((model) => normalizeProviderId(model.provider) === filterProvider)
							: [...this.compactorModels];
						return list as ReturnType<ModelRuntime["getModelsOfType"]>;
					}
					if (type === "classifier" && this.classifierModels !== undefined) {
						const list = filterProvider
							? this.classifierModels.filter((model) => normalizeProviderId(model.provider) === filterProvider)
							: [...this.classifierModels];
						return list as ReturnType<ModelRuntime["getModelsOfType"]>;
					}
					return localModelsOfType(type, providerId);
				},
			},
			getModelOfType: {
				configurable: true,
				value: <T extends ModelType>(type: T, providerId: string, modelId: string) => {
					const normalized = normalizeProviderId(providerId);
					if (type === "compactor" && this.compactorModels !== undefined) {
						return this.compactorModels.find(
							(model) => normalizeProviderId(model.provider) === normalized && model.id === modelId,
						) as ReturnType<ModelRuntime["getModelOfType"]>;
					}
					if (type === "classifier" && this.classifierModels !== undefined) {
						return this.classifierModels.find(
							(model) => normalizeProviderId(model.provider) === normalized && model.id === modelId,
						) as ReturnType<ModelRuntime["getModelOfType"]>;
					}
					return localModelOfType(type, providerId, modelId);
				},
			},
			getProviderAuthStatus: {
				configurable: true,
				value: (provider: string): AuthStatus => {
					const local = localAuthStatus(provider);
					if (local.source === "stored" || local.source === "runtime") return local;
					const remote = this.providerAuthStatuses.get(normalizeProviderId(provider));
					return remote ?? (this.apiKeyLoginProviders ? { configured: false } : local);
				},
			},
			hasConfiguredAuth: {
				configurable: true,
				value: (provider: string) =>
					runtime.getProviderAuthStatus(provider).configured ||
					this.models.some((model) => model.provider === provider),
			},
			getOAuthProviderMetadata: { configurable: true, value: () => [...this.oauthProviders] },
			getApiKeyLoginProviderMetadata: {
				configurable: true,
				value: () => {
					if (this.apiKeyLoginProviders) return [...this.apiKeyLoginProviders];
					const local = localApiKeyLoginProviders();
					const localIds = new Set(local.map((provider) => provider.id));
					return [...local, ...this.customAuthProviders.filter((provider) => !localIds.has(provider.id))];
				},
			},
		});
		Object.defineProperty(session, "scopedModels", { configurable: true, get: () => this.scopedModels });
	}

	private async refresh(options: RemoteModelRefreshOptions = {}): Promise<ModelsRefreshResult> {
		const generation = ++this.refreshGeneration;
		const scope = this.getScopeSnapshot();
		if (options.signal?.aborted) return { aborted: true, errors: new Map() };
		const remoteRefresh = this.client.refreshModels({
			// AbortSignal cannot cross the RPC boundary. Give the engine the same
			// deadline so an abandoned frontend refresh cannot occupy its command
			// scheduler after the selector has already returned to cached models.
			timeoutMs: options.timeoutMs ?? (options.signal ? INTERACTIVE_MODEL_REFRESH_TIMEOUT_MS : undefined),
			force: options.force,
			allowNetwork: options.allowNetwork,
		});
		const result = await this.waitForRefresh(remoteRefresh, options.signal);
		if (!result || options.signal?.aborted) return { aborted: true, errors: new Map() };
		if (generation === this.refreshGeneration) this.apply(result, scope);
		return {
			aborted: result.aborted,
			errors: new Map(result.errors.map(({ provider, message }) => [provider, new Error(message)])),
		};
	}

	private async waitForRefresh(
		remoteRefresh: ReturnType<RpcClient["refreshModels"]>,
		signal: AbortSignal | undefined,
	): Promise<Awaited<typeof remoteRefresh> | undefined> {
		if (!signal) return remoteRefresh;
		let abort: (() => void) | undefined;
		const aborted = new Promise<undefined>((resolve) => {
			abort = () => resolve(undefined);
			signal.addEventListener("abort", abort, { once: true });
		});
		try {
			return await Promise.race([remoteRefresh, aborted]);
		} finally {
			if (abort) signal.removeEventListener("abort", abort);
		}
	}
}
