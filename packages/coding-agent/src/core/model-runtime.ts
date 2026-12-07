import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
	type AnyModel,
	type Api,
	type AssistantImages,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type AuthCheck,
	type AuthInteraction,
	type AuthOperationOptions,
	type AuthResult,
	type AuthType,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierResult,
	type Context,
	type Credential,
	type CredentialInfo,
	createModels,
	type DeferredHandle,
	getGitHubCopilotError,
	type ImageApi,
	type ImageModel,
	type ImagesContext,
	isModelType,
	type LoginOptions,
	type Model,
	type Models,
	type ModelsApiStreamOptions,
	type ModelsClassifierOptions,
	type ModelsDeferredCancelOptions,
	type ModelsDeferredFetchOptions,
	type ModelsImagesApiOptions,
	type ModelsRefreshOptions,
	type ModelsRefreshResult,
	type ModelsStore,
	type ModelType,
	type ModelTypeMap,
	type MutableModels,
	normalizeProvider,
	normalizeProviderId,
	type Provider,
	type ProviderHeaders,
} from "@bastani/atomic-ai";
import * as builtinProviderCatalog from "@bastani/atomic-ai/providers/all";
import { discoverGitHubCopilotModels } from "@bastani/atomic-ai/providers/github-copilot";
import { personalizeOpenRouterCatalog } from "@bastani/atomic-ai/providers/openrouter";
import { withProviderTimeout } from "@bastani/atomic-ai/utils/provider-waits/timeout";
import { ENV_MODEL_CATALOG_URL, getAgentDir, getEnvValue } from "../config.js";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.js";
import { normalizePath } from "../utils/paths.ts";
import {
	AccountModelListReadError,
	accountModelListError,
	accountModelListProblems,
	accountModelListUnfetched,
	accountModelListUnreadable,
	readingAccountModelList,
	refusedWithoutModelList,
	retryAccountModelLists,
	withoutGuessedModels,
} from "./account-model-list.ts";
import { AuthStorage as DefaultAuthStorage } from "./auth-storage.ts";
import { normalizeModelProvider } from "./azure-provider-compat.js";
import { containsAuthConfig } from "./credential-screening.ts";
import {
	FAST_MODEL_ID_SUFFIX,
	type FastModelVariantDiagnostic,
	isGitHubCopilotModel,
	withFastModelVariants,
} from "./fast-model-variants.ts";
import { ModelConfig } from "./model-config.ts";
import { refreshRetryingSuperseded } from "./model-refresh-retry.ts";
import { POST_LOGOUT_AUTH_CHECK_TIMEOUT_MS } from "./model-refresh-timeout.ts";
import {
	addRuntimeApiKeyProvider,
	addStoredCredentialProvider,
	createEmptyModelRuntimeSnapshot,
	createModelRuntimeSnapshot,
	getSnapshotProviderAuthStatus,
	type ModelRuntimeSnapshot,
	removeStoredCredentialProvider,
	replaceStoredCredentialProviders,
	snapshotModelKey,
	updateSnapshotModels,
} from "./model-runtime-snapshot.ts";
import { FileModelsStore, InMemoryCodingAgentModelsStore } from "./models-store.ts";
import { collectOAuthProviderMetadata } from "./oauth-provider-metadata.ts";
import { isOfflineModeEnabled } from "./package-manager-env.ts";
import { createProviderAlias } from "./provider-alias.js";
import {
	type AuthStatus,
	type CompatibilityRequestConfig,
	composeModelProvider,
	configuredRequestAuthStatus,
	type ProviderConfigInput,
	resolveCompatibilityRequestConfig,
	resolveCompatibilityRequestConfigAsync,
	resolveConfiguredModelHeadersAsync,
	validateExtensionProvider,
} from "./provider-composer.ts";
import { configuredApiKey } from "./provider-composer-internal.ts";
import {
	type AccountCatalogObservation,
	observeAccountCatalog,
	withDiscoveredModels,
	withPersonalizedCatalog,
	withRemoteCatalog,
} from "./remote-catalog-provider.ts";
import { RuntimeCredentials } from "./runtime-credentials.ts";
import {
	readSelectedAccountModel,
	readSessionAccountModel,
	sessionAccountCheckpoint,
} from "./session-account-model.ts";
import { sessionLifecycleCreation } from "./session-lifecycle-scope.ts";
import { usageObservationStore } from "./storage/session/usage-observations.js";
import {
	readSubscriptionCredential,
	readSubscriptionUsageContext,
	type SubscriptionUsageContext,
	type UsageAccountKeyMatch,
} from "./subscription-usage-credential.js";
import {
	isUsageCredential,
	readUsageAccountKey,
	recordUsageAccountIdentity,
	type UsageAccountIdentity,
	type UsageProvider,
	usageAccountKey,
	usageCredentialToken,
} from "./subscription-usage-identity.js";
import { keepUsageNumbers } from "./subscription-usage-observations.js";

export type { CreateModelRuntimeOptions, ModelRuntimeAuthOverrides } from "./model-runtime-types.ts";

import { setLongTimeout } from "@bastani/atomic-timers";
import { mergeConfiguredAuthHeaders } from "./model-runtime-auth.ts";
import { configureBuiltinProviders } from "./model-runtime-providers.ts";
import { canRestoreUnknownModel as canRestoreUnknownModelProvider } from "./model-runtime-restoration.ts";
import {
	type ModelRuntimeSimpleStreamOptions,
	ModelRuntimeStreaming,
	mergeHeaders,
} from "./model-runtime-streaming.ts";
import type { CreateModelRuntimeOptions, ModelRuntimeAuthOverrides } from "./model-runtime-types.ts";

export type CredentialSynchronizationOperation =
	| "login"
	| "logout"
	| "saveCredential"
	| "setRuntimeApiKey"
	| "removeRuntimeApiKey";

function availabilityCredentialInputs(credential: Credential | undefined) {
	if (credential?.type !== "oauth") return credential;
	const { access: _access, refresh: _refresh, expires: _expires, ...inputs } = credential;
	return inputs;
}

/** Credentials changed successfully, but local model state could not be synchronized. */
export class CredentialSynchronizationError extends Error {
	readonly providerId: string;
	readonly operation: CredentialSynchronizationOperation;
	readonly credential: Credential | undefined;

	constructor(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		options: ErrorOptions,
	) {
		super(`Credential ${operation} committed for ${providerId}, but local synchronization failed`, options);
		this.name = "CredentialSynchronizationError";
		this.providerId = providerId;
		this.operation = operation;
		// One call rather than assign-then-redefine: the two-step form is
		// equivalent (defineProperty with only `enumerable` preserves the existing
		// value) but reads as a redundant write and trips static analysis. The
		// non-enumerable descriptor is the load-bearing part — it keeps the
		// credential out of JSON.stringify, console.log, and structured error
		// reporting.
		Object.defineProperty(this, "credential", {
			value: credential,
			enumerable: false,
			writable: true,
			configurable: true,
		});
	}
}
export interface ExtensionProviderTransaction {
	registerNativeProvider(provider: Provider): void;
	registerProvider(providerId: string, config: ProviderConfigInput): void;
	unregisterProvider(providerId: string): void;
	hasConfiguredAuth(providerId: string): boolean;
	commit(): Promise<void>;
}

export interface SaveCredentialOptions {
	/** Fetch the remote catalog before publishing the credential. Defaults to true. */
	refreshCatalog?: boolean;
}

/** How long a background usage write waits to read or stamp an opaque login's account key, matching close drain. */
const USAGE_ACCOUNT_KEY_WAIT_MS = 5_000;

/** Configured pi-ai Models collection used by coding-agent and SDK consumers. */
export class ModelRuntime implements Models {
	private readonly models: MutableModels;
	private readonly credentials: RuntimeCredentials;
	private readonly streaming: ModelRuntimeStreaming;
	private readonly defaultBuiltins: ReadonlyMap<string, Provider>;
	private readonly builtins = new Map<string, Provider>();
	private readonly nativeExtensionProviders = new Map<string, Provider>();
	private readonly extensionProviders = new Map<string, ProviderConfigInput>();
	private readonly compositionErrors = new Map<string, string>();
	private readonly fastModelVariantDiagnostics = new Map<string, readonly FastModelVariantDiagnostic[]>();
	private readonly modelsPath: string | undefined;
	private readonly modelNetworkEnabled: boolean;
	#sessionDiscoveryEnabled = false;
	#accountCatalog?: AccountCatalogObservation;
	/**
	 * The outcome of the newest network refresh, by the order refreshes started, of each provider whose account model
	 * list decides its models: the failure when the list couldn't be fetched or saved.
	 */
	private readonly accountListReads = new Map<
		string,
		{ readonly started: number; readonly failure?: AccountModelListReadError }
	>();
	private accountListReadsStarted = 0;
	private config: ModelConfig;
	private snapshot: ModelRuntimeSnapshot = createEmptyModelRuntimeSnapshot();
	private snapshotGeneration = 0;
	private catalogInputsGeneration = 0;
	private ownCatalogInputsGeneration = 0;
	private observedModelsFileToken: string | undefined;
	private modelsFileObservations: Promise<void> = Promise.resolve();
	private sameTickModelsFileObservation: Promise<string> | undefined;
	private readonly externalProviderAuthStatuses = new Map<string, AuthStatus>();
	private readonly usageAuthGenerations = new Map<string, number>();
	private readonly externalStatusCredentials = new Map<string, Credential | undefined>();
	private readonly availabilityCredentials = new Map<string, Credential | undefined>();
	private availabilityRefreshSeq = 0;
	private availabilityErrorSeq = 0;
	private readonly providerAvailabilitySeq = new Map<string, number>();
	private readonly credentialOperations = new Map<string, Promise<unknown>>();
	private availabilityError: string | undefined;
	private refreshSequence = 0;
	private fullRefreshSequence = 0;
	private configSequence = 0;
	private readonly scopedRefreshSequence = new Map<string, number>();
	private activeCommitRefreshes = 0;
	private readonly registrationRefreshes = new Set<Promise<void>>();
	/** The registration passes running one after another, while registrations keep arriving. */
	private registrationPasses: Promise<void> | undefined;
	/** A registration arrived while a pass ran: the passes run once more after it. */
	private registrationPassOwed = false;
	/**
	 * The refresh sequence of the latest registration. A registration pass carries it, as each registration's own pass
	 * did, so a newer foreground refresh still takes precedence over it for every provider that foreground refresh covers.
	 */
	private registrationSequence = 0;
	private startupCatalogRestoredMark: { readonly inputs: number; readonly seq: number } | undefined;
	private constructor(
		credentials: RuntimeCredentials,
		config: ModelConfig,
		modelsPath: string | undefined,
		modelsStore: ModelsStore,
		providers: readonly Provider[],
		modelNetworkEnabled: boolean,
	) {
		this.credentials = credentials;
		this.config = config;
		this.modelsPath = modelsPath;
		this.modelNetworkEnabled = modelNetworkEnabled;
		this.defaultBuiltins = new Map(providers.map((provider) => [provider.id, provider]));
		for (const [providerId, provider] of this.defaultBuiltins) this.builtins.set(providerId, provider);
		this.models = createModels({ credentials, modelsStore });
		this.streaming = new ModelRuntimeStreaming(
			this.models,
			(model, overrides) => this.getRequestAuth(model, overrides),
			(model) => this.ownsExtensionTransport(model),
			(model) => {
				const source = this.extensionProviders.get(model.provider)?.aliasOf;
				return source ? { ...model, provider: source } : model;
			},
			() => this.credentials.reload(),
			(provider, token) => {
				const store = usageObservationStore(this);
				if (!store || !this.getBuiltinAccountProvider(provider)) return undefined;
				const credential = this.credentials.peek(provider);
				return (kind, observation) => {
					const captured =
						isUsageCredential(kind, credential) && usageCredentialToken(credential) === token
							? usageAccountKey(kind, credential)
							: undefined;
					store.enqueue(captured ?? provider, async () => {
						const key =
							captured ??
							(await withProviderTimeout(
								USAGE_ACCOUNT_KEY_WAIT_MS,
								undefined,
								(signal) => this[readUsageAccountKey](provider, kind, signal, token),
								"Usage account key",
							));
						if (!key) return undefined;
						return [
							key,
							kind === "openai-direct" ? keepUsageNumbers(await store.read(key), observation) : observation,
						];
					});
				};
			},
			(provider) => this.credentials.peek(provider),
			(model) => this[accountModelListError](model.provider, model.id),
			(model, message) => this.explainRefusal(model, message),
		);
		this.rebuildProviders();
	}
	static async create(options: CreateModelRuntimeOptions = {}): Promise<ModelRuntime> {
		const credentials = new RuntimeCredentials(
			options.credentials ?? (await DefaultAuthStorage.createAsync(options.authPath)),
		);
		const modelsPath =
			options.modelsPath === null ? undefined : (options.modelsPath ?? join(getAgentDir(), "models.json"));
		const config = await ModelConfig.load(modelsPath);
		const modelsStore =
			options.modelsStore ??
			(modelsPath
				? new FileModelsStore(options.modelsStorePath ?? join(dirname(modelsPath), "models-store.json"))
				: new InMemoryCodingAgentModelsStore());
		const builtinModelDataGeneratedAt = builtinProviderCatalog.getBuiltinModelDataGeneratedAt();
		const catalogBaseUrl = options.catalogBaseUrl ?? (getEnvValue(ENV_MODEL_CATALOG_URL) || undefined);
		const providers = builtinProviderCatalog.builtinProviders().map((provider) => {
			// OpenRouter narrows the catalog to the models, limits and prices of the user's key.
			if (provider.id === "openrouter") {
				return withPersonalizedCatalog(
					provider,
					personalizeOpenRouterCatalog,
					catalogBaseUrl,
					builtinModelDataGeneratedAt,
				);
			}
			const catalog = withRemoteCatalog(provider, catalogBaseUrl, builtinModelDataGeneratedAt);
			return provider.id === "github-copilot"
				? withDiscoveredModels(catalog, readingAccountModelList(discoverGitHubCopilotModels))
				: catalog;
		});
		const runtime = new ModelRuntime(
			credentials,
			config,
			modelsPath,
			modelsStore,
			providers,
			!isOfflineModeEnabled(),
		);
		runtime.rebuildBuiltinProviders();
		runtime.rebuildProviders();
		const allowModelNetwork = runtime.modelNetworkEnabled && options.allowModelNetwork;
		runtime.#sessionDiscoveryEnabled = allowModelNetwork !== false;
		const refreshFromNetwork = allowModelNetwork === true;
		const controller = refreshFromNetwork ? new AbortController() : undefined;
		const timeout = controller
			? setLongTimeout(() => controller.abort(), options.modelRefreshTimeoutMs ?? 15_000)
			: undefined;
		try {
			if (options.refreshOnCreate !== false) {
				await runtime.refresh({ allowNetwork: refreshFromNetwork, signal: controller?.signal });
			}
		} finally {
			timeout?.clear();
		}
		return runtime;
	}
	/** Internal one-shot marker shared by `agent-session-services` and `sdk` to avoid an immediate duplicate restore. */
	static markStartupCatalogRestored(runtime: ModelRuntime): void {
		runtime.startupCatalogRestoredMark = {
			inputs: runtime.catalogInputsGeneration,
			seq: runtime.refreshSequence,
		};
	}
	/** Consumes the one-shot startup-restore marker; true only when no input or refresh changed since marking. */
	static consumeStartupCatalogRestored(runtime: ModelRuntime): boolean {
		const mark = runtime.startupCatalogRestoredMark;
		runtime.startupCatalogRestoredMark = undefined;
		return (
			mark !== undefined && mark.inputs === runtime.catalogInputsGeneration && mark.seq === runtime.refreshSequence
		);
	}
	/** Brand check without a property lookup on a borrowed or decorated runtime. */
	static [sessionAccountCheckpoint](runtime: ModelRuntime): boolean {
		return (
			typeof runtime === "object" &&
			runtime !== null &&
			#sessionDiscoveryEnabled in runtime &&
			runtime.#sessionDiscoveryEnabled
		);
	}
	/** Resolve one exact miss without refreshing or publishing the runtime's catalog. */
	[readSessionAccountModel](
		id: string,
		signal: AbortSignal | undefined,
		ownsSelection: () => boolean,
	): Promise<Model<Api> | null | undefined> | undefined {
		if (isOfflineModeEnabled() || signal?.aborted) return undefined;
		const providerId = "github-copilot";
		if (!this.credentials.hasRuntimeApiKey(providerId) && !this.credentials.hasCredentialSnapshot()) return undefined;
		const local = this.getModel(providerId, id);
		if (local) return Promise.resolve(local);
		return readSelectedAccountModel(
			id,
			signal,
			() => {
				if (
					!this.#accountCatalog?.missing ||
					this.nativeExtensionProviders.has(providerId) ||
					this.extensionProviders.has(providerId) ||
					this.compositionErrors.has(providerId) ||
					this.config.getError() ||
					!ownsSelection()
				)
					return undefined;
				const provider = this.models.getProvider(providerId);
				const snapshot = this.credentials.accountSnapshot(providerId);
				return provider && snapshot
					? { provider, config: this.config.getProvider(providerId), ...snapshot }
					: undefined;
			},
			() => this.getModel(providerId, id),
		);
	}
	private rebuildBuiltinProviders(): void {
		configureBuiltinProviders(this.builtins, this.defaultBuiltins, process.env, (providerId) =>
			this.credentials.peek(providerId),
		);
	}
	private providerIds(): Set<string> {
		return new Set([
			...this.builtins.keys(),
			...this.nativeExtensionProviders.keys(),
			...this.config.getProviderIds(),
			...this.extensionProviders.keys(),
		]);
	}

	/** Privacy boundary: no request auth resolution, credential commands, or OAuth refresh. */
	async containsConfiguredCredential(serialized: string): Promise<boolean> {
		if (await this.credentials.containsConfiguredCredential(serialized)) return true;
		for (const providerId of this.providerIds()) {
			if (
				containsAuthConfig(serialized, this.config.getProvider(providerId)) ||
				containsAuthConfig(serialized, this.extensionProviders.get(providerId))
			)
				return true;
		}
		return false;
	}
	/**
	 * Overlay derived selectable `-fast` model variants. Applied last so exact `-fast` IDs owned by the
	 * provider, models.json, or an extension are already present and win the collision.
	 */
	private withDerivedFastModels(provider: Provider): Provider {
		return withFastModelVariants(provider, {
			getModelOverrides: () => this.config.getProvider(provider.id)?.modelOverrides,
			getCustomModelIds: () => new Set(this.config.getProvider(provider.id)?.models?.map((model) => model.id)),
			getExtensionOwnedApis: () => this.extensionOwnedApis(provider.id),
			onDiagnostics: (id, diagnostics) => {
				if (diagnostics.length === 0) this.fastModelVariantDiagnostics.delete(id);
				else this.fastModelVariantDiagnostics.set(id, diagnostics);
			},
		});
	}
	/**
	 * Publish a provider through the fast-variant overlay. Every catalog accessor — `getProvider`,
	 * `getProviders`, `getModel`, `getModels`, `getAvailable` — then reports the same list. The overlay
	 * is `{ ...provider, getModels }`, so `auth`, `login`, `stream`, and `streamSimple` stay the same
	 * function references the caller registered.
	 */
	private publishProvider(provider: Provider): void {
		this.models.setProvider(this.withDerivedFastModels(provider));
	}
	private recomposeProvider(providerId: string): void {
		this.composeProvider(providerId);
		for (const [id, config] of this.extensionProviders) {
			if (config.aliasOf === providerId) this.composeProvider(id);
		}
	}
	private composeProvider(providerId: string): void {
		const native = this.nativeExtensionProviders.get(providerId);
		const base = native ? normalizeProvider(native) : this.builtins.get(providerId);
		const extension = this.extensionProviders.get(providerId);
		if (extension?.aliasOf !== undefined) {
			try {
				if (this.config.getProvider(providerId)) {
					throw new Error(
						`Provider alias ${providerId}: configure models.json on source ${extension.aliasOf}, not the alias.`,
					);
				}
				const sourceId = extension.aliasOf;
				this.publishProvider(
					createProviderAlias({ id: providerId, name: extension.name, provider: sourceId }, () => {
						if (this.extensionProviders.get(sourceId)?.aliasOf !== undefined) {
							throw new Error("Provider aliases must refer directly to a source provider, not another alias.");
						}
						const source = this.models.getProvider(sourceId);
						if (!source)
							throw new Error(`Provider alias ${providerId}: source provider ${sourceId} is unavailable.`);
						return source;
					}),
				);
				this.compositionErrors.delete(providerId);
			} catch (error) {
				this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
				this.models.deleteProvider(providerId);
			}
			return;
		}
		if (!base && !this.config.getProvider(providerId) && !extension) {
			this.models.deleteProvider(providerId);
			this.compositionErrors.delete(providerId);
			this.fastModelVariantDiagnostics.delete(providerId);
			return;
		}
		if (base && !this.config.getProvider(providerId) && !extension) {
			// No overlays: keep the builtin's auth/login/stream behavior exact and only add fast variants.
			this.publishProvider(base);
			this.compositionErrors.delete(providerId);
			return;
		}
		try {
			this.publishProvider(composeModelProvider(providerId, base, this.config, extension));
			this.compositionErrors.delete(providerId);
		} catch (error) {
			this.compositionErrors.set(providerId, error instanceof Error ? error.message : String(error));
			if (base) this.publishProvider(base);
			else this.models.deleteProvider(providerId);
		}
	}
	private rebuildProviders(): void {
		this.models.clearProviders();
		this.compositionErrors.clear();
		this.fastModelVariantDiagnostics.clear();
		const ids = [...this.providerIds()];
		for (const providerId of ids.filter((id) => this.extensionProviders.get(id)?.aliasOf === undefined)) {
			this.recomposeProvider(providerId);
		}
		for (const providerId of ids.filter((id) => this.extensionProviders.get(id)?.aliasOf !== undefined)) {
			this.recomposeProvider(providerId);
		}
		this.updateModelSnapshot();
	}
	private updateModelSnapshot(): void {
		this.snapshotGeneration += 1;
		this.snapshot = updateSnapshotModels(this.snapshot, [...this.models.getModels()]);
	}
	private async runAvailabilityRefresh(seq: number, errorSeq: number, signal: AbortSignal): Promise<boolean> {
		const inputsGeneration = this.catalogInputsGeneration;
		const providers = this.models.getProviders();
		const passFailed = new AbortController();
		const passSignal = AbortSignal.any([signal, passFailed.signal]);
		const [entries, credentials] = await Promise.all([
			Promise.all(
				providers.map(
					async (
						provider,
					): Promise<{
						provider: Provider;
						auth: AuthCheck | undefined;
						available: readonly Model<Api>[];
					}> => {
						const auth = await this.models.checkAuth(provider.id, { signal: passSignal });
						if (!auth) return { provider, auth, available: [] };
						const available = provider.filterModels
							? await this.models.getAvailable(provider.id, { signal: passSignal })
							: provider.getModels();
						return { provider, auth, available };
					},
				),
			),
			this.credentials.list({ signal: passSignal }),
		]).catch((error: unknown) => {
			passFailed.abort();
			throw error;
		});
		if (seq !== this.availabilityRefreshSeq || inputsGeneration !== this.catalogInputsGeneration) return false;
		const checks: [string, AuthCheck | undefined][] = entries.map(({ provider, auth }) => [provider.id, auth]);
		const available = entries.flatMap((entry) => entry.available);
		this.snapshot = createModelRuntimeSnapshot([...this.models.getModels()], available, checks, credentials);
		this.availabilityCredentials.clear();
		this.recordAvailabilityCredentials([...this.snapshot.auth.keys(), ...this.snapshot.storedProviders]);
		if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
		return true;
	}
	private queueAvailabilityRefresh(signal?: AbortSignal): Promise<boolean> {
		const seq = ++this.availabilityRefreshSeq;
		for (const [providerId, providerSeq] of this.providerAvailabilitySeq)
			this.providerAvailabilitySeq.set(providerId, providerSeq + 1);
		const errorSeq = ++this.availabilityErrorSeq;
		const effectiveSignal = operationSignal(signal);
		return this.runAvailabilityRefresh(seq, errorSeq, effectiveSignal).catch((error) => {
			if (errorSeq === this.availabilityErrorSeq && !effectiveSignal.aborted)
				this.availabilityError = error instanceof Error ? error.message : String(error);
			throw error;
		});
	}
	private async refreshProviderAvailability(providerId: string, signal: AbortSignal): Promise<void> {
		const inputsGeneration = this.catalogInputsGeneration;
		++this.availabilityRefreshSeq;
		const providerSeq = (this.providerAvailabilitySeq.get(providerId) ?? 0) + 1;
		this.providerAvailabilitySeq.set(providerId, providerSeq);
		const errorSeq = ++this.availabilityErrorSeq;
		try {
			const [available, auth, credential] = await Promise.all([
				this.models.getAvailable(providerId, { signal }),
				this.models.checkAuth(providerId, { signal }),
				this.credentials.read(providerId, { signal }),
			]);
			signal.throwIfAborted();
			if (
				this.providerAvailabilitySeq.get(providerId) !== providerSeq ||
				inputsGeneration !== this.catalogInputsGeneration
			)
				return;
			const configuredProviders = new Set(this.snapshot.configuredProviders),
				storedProviders = new Set(this.snapshot.storedProviders),
				storedCredentialTypes = new Map(this.snapshot.storedCredentialTypes),
				authByProvider = new Map(this.snapshot.auth);
			if (auth) {
				configuredProviders.add(providerId);
				authByProvider.set(providerId, auth);
			} else {
				configuredProviders.delete(providerId);
				authByProvider.delete(providerId);
			}
			if (credential) {
				storedProviders.add(providerId);
				storedCredentialTypes.set(providerId, credential.type);
			} else {
				storedProviders.delete(providerId);
				storedCredentialTypes.delete(providerId);
			}
			const all = [...this.models.getModels()];
			const availableById = new Map(
				[...this.snapshot.available.filter((model) => model.provider !== providerId), ...available].map((model) => [
					`${model.provider}\0${model.id}`,
					model,
				]),
			);
			this.recordAvailabilityCredentials([providerId]);
			this.snapshot = {
				all,
				available: all.flatMap((model) => availableById.get(`${model.provider}\0${model.id}`) ?? []),
				configuredProviders,
				storedProviders,
				storedCredentialTypes,
				auth: authByProvider,
			};
			if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
		} catch (error) {
			if (
				this.providerAvailabilitySeq.get(providerId) === providerSeq &&
				errorSeq === this.availabilityErrorSeq &&
				!signal.aborted
			)
				this.availabilityError = error instanceof Error ? error.message : String(error);
			throw error;
		}
	}

	getProviders(): readonly Provider[] {
		return this.models.getProviders();
	}
	getProvider(providerId: string): Provider | undefined {
		return this.models.getProvider(normalizeProviderId(providerId));
	}
	/**
	 * Whether an authenticated provider may reconstruct an absent saved model ID.
	 *
	 * Pass `modelId` whenever it is known. GitHub Copilot fast models come only from the account's
	 * model list, which Atomic caches after a catalog refresh, so an absent Copilot `-fast` ID is never
	 * reconstructed from another model's metadata: restoring it fails and asks for a refresh instead.
	 * Every other provider keeps the provider-scoped answer, so a provider-owned model whose upstream
	 * name merely ends in `-fast` (several exist under `vercel-ai-gateway`) still restores.
	 */
	canRestoreUnknownModel(providerId: string, modelId?: string): boolean {
		providerId = normalizeProviderId(providerId);
		if (
			modelId !== undefined &&
			isGitHubCopilotModel({ provider: providerId }) &&
			modelId.endsWith(FAST_MODEL_ID_SUFFIX)
		) {
			return false;
		}
		return canRestoreUnknownModelProvider(
			providerId,
			this.defaultBuiltins.get(providerId),
			this.config.getProvider(providerId),
			this.extensionProviders.get(providerId),
			this.nativeExtensionProviders.get(providerId),
		);
	}
	private resolveModelMetadata(model: Model<Api>): Model<Api> {
		const credential = this.credentials.peek(model.provider);
		if (credential !== undefined || this.credentials.hasCredentialSnapshot()) {
			const provider = this.models.getProvider(model.provider);
			return provider?.filterModels?.([model], credential).find((candidate) => candidate.id === model.id) ?? model;
		}
		return (
			this.snapshot.available.find(
				(candidate) => candidate.provider === model.provider && candidate.id === model.id,
			) ?? model
		);
	}
	getModels(providerId?: string): readonly Model<Api>[] {
		return this.models.getModels(providerId).map((model) => this.resolveModelMetadata(model));
	}
	getModel(providerId: string, modelId: string): Model<Api> | undefined {
		const model = this.models.getModel(normalizeProviderId(providerId), modelId);
		return model ? this.resolveModelMetadata(model) : undefined;
	}
	private resolveCatalogMetadata<TModel extends AnyModel>(model: TModel): TModel {
		return isModelType(model, "chat") ? { ...model, ...this.resolveModelMetadata(model) } : model;
	}
	getModelsOfType<TType extends ModelType>(type: TType, providerId?: string): readonly ModelTypeMap[TType][] {
		return this.models.getModelsOfType(type, providerId).map((model) => this.resolveCatalogMetadata(model));
	}
	getModelOfType<TType extends ModelType>(
		type: TType,
		providerId: string,
		modelId: string,
	): ModelTypeMap[TType] | undefined {
		const model = this.models.getModelOfType(type, normalizeProviderId(providerId), modelId);
		return model ? this.resolveCatalogMetadata(model) : undefined;
	}
	getAllModels(providerId?: string): readonly AnyModel[] {
		return this.models.getAllModels(providerId).map((model) => this.resolveCatalogMetadata(model));
	}
	getAvailableOfType<TType extends ModelType>(
		type: TType,
		providerId?: string,
		options?: AuthOperationOptions,
	): Promise<readonly ModelTypeMap[TType][]> {
		return this.models
			.getAvailableOfType(type, providerId, options)
			.then((models) => this.withoutUnlistedModels(models));
	}
	getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
		return this.models.getAllAvailable(providerId, options).then((models) => this.withoutUnlistedModels(models));
	}

	async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
		return this.models.checkAuth(providerId, options);
	}
	async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
		if (providerId) {
			const errorSeq = ++this.availabilityErrorSeq;
			try {
				const available = await this.models.getAvailable(providerId, options);
				if (errorSeq === this.availabilityErrorSeq) this.availabilityError = undefined;
				return this.withoutUnlistedModels(available);
			} catch (error) {
				if (errorSeq === this.availabilityErrorSeq && !options?.signal?.aborted)
					this.availabilityError = error instanceof Error ? error.message : String(error);
				throw error;
			}
		}
		for (let attempt = 0; attempt < 3 && !(await this.queueAvailabilityRefresh(options?.signal)); attempt++);
		return this.getAvailableSnapshot();
	}
	getAvailableSnapshot(): readonly Model<Api>[] {
		return this.withoutUnlistedModels(this.snapshot.available);
	}

	/**
	 * The failure of the newest network refresh of `providerId`'s account model list (GitHub Copilot's, or that of an
	 * extension alias of it) while the credential holds no list saved before, or undefined. A later refresh that reads the
	 * list, or a credential that holds one, clears it. A model the user defines in models.json (`modelId`) is their
	 * explicit choice, which no account model list hides, so no failure applies to it.
	 */
	private accountListFailure(providerId: string, modelId?: string): AccountModelListReadError | undefined {
		const failure = this.accountListReads.get(providerId)?.failure;
		return failure && this.lacksSavedModelList(providerId) && !this.isConfiguredModel(providerId, modelId)
			? failure
			: undefined;
	}

	/**
	 * Why a request for `modelId` of `providerId` must not be sent: Atomic couldn't save the account's model list on this
	 * machine, so a built-in model is only a guess at what the account offers. A list it failed to fetch stops nothing
	 * here (see {@link withoutGuessedModels}).
	 */
	[accountModelListError](providerId: string, modelId?: string): Error | undefined {
		providerId = normalizeProviderId(providerId);
		const failure = this.accountListFailure(providerId, modelId);
		return failure?.local ? accountModelListUnreadable(providerId, failure) : undefined;
	}

	/** Each provider whose account model list Atomic couldn't save or fetch, with the error that says so: saving first. */
	[accountModelListProblems](): readonly {
		readonly provider: string;
		readonly local: boolean;
		readonly error: Error;
	}[] {
		return [...this.accountListReads.keys()]
			.flatMap((provider) => {
				const failure = this.accountListFailure(provider);
				if (!failure) return [];
				const error = failure.local
					? accountModelListUnreadable(provider, failure)
					: accountModelListUnfetched(provider, failure);
				return [{ provider, local: failure.local, error }];
			})
			.sort((left, right) => Number(right.local) - Number(left.local));
	}

	/**
	 * `models` without the built-in models of a provider whose account model list Atomic couldn't fetch: they stay
	 * available to choose, but a model Atomic picks by itself must be one the account offers.
	 */
	[withoutGuessedModels]<TModel extends AnyModel>(models: readonly TModel[]): readonly TModel[] {
		return this.withoutModels(models, (failure) => !failure.local);
	}

	/**
	 * A failed read of an account model list is never kept: the next turn, picker or model listing reads the list again
	 * through this, over the network, and the first read that succeeds restores the provider's models.
	 */
	async [retryAccountModelLists](providerIds?: readonly string[], signal?: AbortSignal): Promise<boolean> {
		const failed = [...this.accountListReads.keys()].filter(
			(providerId) =>
				(providerIds === undefined || providerIds.map(normalizeProviderId).includes(providerId)) &&
				this.accountListFailure(providerId) !== undefined,
		);
		if (failed.length === 0) return false;
		await this.refresh({ providers: failed, allowNetwork: true, ...(signal ? { signal } : {}) });
		return true;
	}

	/** A failed refused request for `model` that a list Atomic couldn't fetch may explain, with that said in its message. */
	private explainRefusal(model: Model<Api>, message: AssistantMessage): AssistantMessage {
		const failure = this.accountListFailure(normalizeProviderId(model.provider), model.id);
		if (!failure || failure.local) return message;
		const refusal = getGitHubCopilotError(message);
		if (refusal?.code !== "model-unavailable") return message;
		return { ...message, errorMessage: refusedWithoutModelList(model.provider, model.id, refusal.code, failure) };
	}

	private lacksSavedModelList(providerId: string): boolean {
		const saved = (this.credentials.peek(providerId) as { availableModelIds?: unknown } | undefined)
			?.availableModelIds;
		return !Array.isArray(saved) || !saved.every((id) => typeof id === "string");
	}

	private isConfiguredModel(providerId: string, modelId: string | undefined): boolean {
		return (
			modelId !== undefined &&
			this.config.getProvider(providerId)?.models?.some((model) => model.id === modelId) === true
		);
	}

	/** `models` without the chat models of a provider whose account list failure `drops` selects, models.json's kept. */
	private withoutModels<TModel extends AnyModel>(
		models: readonly TModel[],
		drops: (failure: AccountModelListReadError) => boolean,
	): readonly TModel[] {
		const dropped = new Set(
			[...this.accountListReads.keys()].filter((providerId) => {
				const failure = this.accountListFailure(providerId);
				return failure !== undefined && drops(failure);
			}),
		);
		return dropped.size === 0
			? models
			: models.filter(
					(model) =>
						!dropped.has(model.provider) ||
						!isModelType(model, "chat") ||
						this.isConfiguredModel(model.provider, model.id),
				);
	}

	/** `models` without the built-in models {@link accountModelListError} stops. */
	private withoutUnlistedModels<TModel extends AnyModel>(models: readonly TModel[]): readonly TModel[] {
		return this.withoutModels(models, (failure) => failure.local);
	}

	/** Whether `providerId`'s chat models are the ones its account's model list names (see `filterModels`). */
	private readsAccountModelList(providerId: string): boolean {
		return providerId === "github-copilot" || this.extensionProviders.get(providerId)?.aliasOf === "github-copilot";
	}

	/**
	 * Keep the outcome of a network refresh that started as the `started`-th for each list-reading provider it covered,
	 * unless a refresh that started later already reported: a failure to read or save the account's list, or no failure.
	 * Any other failure (of the catalog, or before the list was read), a superseded read, and a refresh its caller
	 * aborted say nothing about the list.
	 */
	private recordAccountListReads(
		started: number,
		providerIds: readonly string[] | undefined,
		result: ModelsRefreshResult,
	): void {
		if (result.aborted) return;
		for (const providerId of providerIds ?? this.models.getProviders().map((provider) => provider.id)) {
			if (!this.readsAccountModelList(providerId)) continue;
			if ((this.accountListReads.get(providerId)?.started ?? 0) > started) continue;
			const error = result.errors.get(providerId);
			if (error && !(error instanceof AccountModelListReadError)) continue;
			this.accountListReads.set(providerId, error ? { started, failure: error } : { started });
		}
	}
	getError(): string | undefined {
		const errors: string[] = [];
		const configError = this.config.getError();
		if (configError) errors.push(configError);
		for (const [providerId, error] of this.compositionErrors) {
			errors.push(`Provider "${providerId}": ${error}`);
		}
		if (this.availabilityError) errors.push(`Availability refresh: ${this.availabilityError}`);
		return errors.length > 0 ? errors.join("\n\n") : undefined;
	}

	/**
	 * Derived fast model variants that were suppressed because a provider, models.json custom model, or
	 * extension already owns the exact `-fast` model ID. Reported as warnings, not composition errors.
	 */
	getFastModelVariantDiagnostics(): readonly FastModelVariantDiagnostic[] {
		return [...this.fastModelVariantDiagnostics.values()].flat();
	}

	/** Non-fatal catalog warnings, joined for display. */
	getWarning(): string | undefined {
		const warnings = this.getFastModelVariantDiagnostics().map((diagnostic) => diagnostic.message);
		return warnings.length > 0 ? warnings.join("\n\n") : undefined;
	}

	getRegisteredProviderConfig(providerId: string): ProviderConfigInput | undefined {
		return this.extensionProviders.get(normalizeProviderId(providerId));
	}

	/**
	 * The apis whose requests to this provider an extension streams itself: the api its `streamSimple` was registered
	 * for, and every api of a native provider that brings its own stream functions. Undefined when there are none.
	 */
	private extensionOwnedApis(providerId: string): Set<Api> | undefined {
		const ownedApis = new Set<Api>();
		const extension = this.extensionProviders.get(providerId);
		if (extension?.streamSimple !== undefined && extension.api) ownedApis.add(extension.api);
		const native = this.nativeExtensionProviders.get(providerId);
		if (native?.stream !== undefined || native?.streamSimple !== undefined) {
			for (const model of native.getModels()) ownedApis.add(model.api);
		}
		return ownedApis.size > 0 ? ownedApis : undefined;
	}

	/**
	 * Whether this model's requests reach an extension's own stream function instead of Atomic's built-in
	 * implementation of its api: its provider, or the source provider an alias names, is one whose apis an extension
	 * streams itself (see `extensionOwnedApis`).
	 */
	streamsThroughExtension(model: Pick<Model<Api>, "provider" | "api">): boolean {
		const requested = normalizeProviderId(model.provider);
		const providerId = this.extensionProviders.get(requested)?.aliasOf ?? requested;
		// A native provider with its own stream functions and nothing over it is published as it is (composeProvider):
		// every request of its models reaches its stream, including models it lists only later.
		const native = this.nativeExtensionProviders.get(providerId);
		if (
			(native?.stream !== undefined || native?.streamSimple !== undefined) &&
			!this.config.getProvider(providerId) &&
			!this.extensionProviders.has(providerId)
		)
			return true;
		return this.extensionOwnedApis(providerId)?.has(model.api) ?? false;
	}

	/**
	 * Whether an extension supplies the stream function for this model's api. Such a transport owns its
	 * own serialization, so Atomic must not attach first-party provider routing to it. This mirrors the
	 * `usesExtensionStream` check the agent session makes before dispatching.
	 */
	private ownsExtensionTransport(model: Model<Api>): boolean {
		const extension = this.extensionProviders.get(model.provider);
		return extension?.streamSimple !== undefined && model.api === extension.api;
	}

	getRegisteredProviderIds(): readonly string[] {
		return [...new Set([...this.extensionProviders.keys(), ...this.nativeExtensionProviders.keys()])];
	}

	getRegisteredNativeProvider(providerId: string): Provider | undefined {
		return this.nativeExtensionProviders.get(normalizeProviderId(providerId));
	}
	/** Built-in auth behind a provider or its independently signed-in alias. */
	getBuiltinAccountProvider(providerId: string): string | undefined {
		const source = this.extensionProviders.get(providerId)?.aliasOf ?? providerId;
		if (!this.defaultBuiltins.has(source) || this.nativeExtensionProviders.has(source)) return undefined;
		return this.extensionProviders.get(source)?.oauth === undefined ? source : undefined;
	}

	getOAuthProviderMetadata() {
		return collectOAuthProviderMetadata(this.getProviders(), this.extensionProviders);
	}
	/** Providers that offer API-key login in `/login`. */
	getApiKeyLoginProviderMetadata(): Array<{ id: string; name: string }> {
		return this.getProviders()
			.filter((provider) => provider.auth.apiKey?.login !== undefined)
			.map((provider) => ({ id: provider.id, name: provider.name ?? provider.id }));
	}
	/** @internal Compatibility fallback for ModelRegistry when provider auth is unconfigured. */
	getCompatibilityRequestConfig(model: Model<Api>): CompatibilityRequestConfig {
		model = normalizeModelProvider(model);
		return resolveCompatibilityRequestConfig(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
		);
	}
	getCompatibilityRequestConfigAsync(model: AnyModel): Promise<CompatibilityRequestConfig> {
		model = normalizeModelProvider(model);
		return resolveCompatibilityRequestConfigAsync(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
		);
	}

	/** Drawing can use the published snapshot without checking credential files on its synchronous path. */
	isUsingOAuth(providerId: string, options?: { readonly refresh?: boolean }): boolean {
		if (options?.refresh !== false) this.syncStoredCredentialChanges();
		return this.snapshot.auth.get(normalizeProviderId(providerId))?.type === "oauth";
	}

	hasConfiguredAuth(providerId: string): boolean {
		this.syncStoredCredentialChanges();
		return this.snapshot.configuredProviders.has(normalizeProviderId(providerId));
	}

	private syncStoredCredentialChanges(): void {
		if (!this.credentials.hasCredentialSnapshot()) return;
		this.credentials.reloadIfChanged();
		const providerIds = new Set([
			...this.models.getProviders().map((provider) => provider.id),
			...this.snapshot.storedProviders,
		]);
		let snapshot = this.snapshot;
		const changedProviderIds = new Set<string>();
		const removedProviderIds: string[] = [];
		for (const providerId of providerIds) {
			if (this.credentials.hasRuntimeApiKey(providerId)) continue;
			const credential = this.credentials.peek(providerId);
			const type = credential?.type;
			if (
				type === snapshot.storedCredentialTypes.get(providerId) &&
				!this.availabilityCredentialChanged(providerId, credential)
			)
				continue;
			if (
				this.externalProviderAuthStatuses.has(providerId) &&
				isDeepStrictEqual(credential, this.externalStatusCredentials.get(providerId))
			)
				continue;
			this.externalProviderAuthStatuses.delete(providerId);
			this.externalStatusCredentials.delete(providerId);
			changedProviderIds.add(providerId);
			if (type) {
				snapshot = addStoredCredentialProvider(snapshot, providerId, type);
			} else {
				snapshot = removeStoredCredentialProvider(snapshot, providerId);
				removedProviderIds.push(providerId);
			}
		}
		if (changedProviderIds.size === 0) return;
		this.markCatalogInputsChanged();
		this.snapshotGeneration += 1;
		this.snapshot = this.withCredentialAvailability(this.snapshot, snapshot, changedProviderIds);
		for (const providerId of removedProviderIds) {
			void this.refreshRemainingAuthAfterLogout(providerId, this.snapshotGeneration);
		}
	}

	private availabilityCredentialChanged(providerId: string, credential: Credential | undefined): boolean {
		if (!this.availabilityCredentials.has(providerId)) {
			this.availabilityCredentials.set(providerId, credential);
			return false;
		}
		const published = this.availabilityCredentials.get(providerId);
		if (credential === published) return false;
		if (!isDeepStrictEqual(availabilityCredentialInputs(credential), availabilityCredentialInputs(published)))
			return true;
		this.availabilityCredentials.set(providerId, credential);
		return false;
	}

	private recordAvailabilityCredentials(providerIds: Iterable<string>): void {
		for (const providerId of providerIds)
			this.availabilityCredentials.set(providerId, this.credentials.peek(providerId));
	}

	private withCredentialAvailability(
		previous: ModelRuntimeSnapshot,
		next: ModelRuntimeSnapshot,
		providerIds: ReadonlySet<string>,
	): ModelRuntimeSnapshot {
		const availableByKey = new Map(
			previous.available
				.filter((model) => !providerIds.has(model.provider))
				.map((model) => [snapshotModelKey(model), model]),
		);
		for (const providerId of providerIds) {
			const provider = this.models.getProvider(providerId);
			if (!provider || !next.configuredProviders.has(providerId)) continue;
			const models = provider.getModels();
			for (const model of provider.filterModels?.(models, this.credentials.peek(providerId)) ?? models)
				availableByKey.set(snapshotModelKey(model), model);
		}
		this.recordAvailabilityCredentials(providerIds);
		const all = [...this.models.getModels()];
		return {
			...next,
			all,
			available: all.flatMap((model) => availableByKey.get(snapshotModelKey(model)) ?? []),
		};
	}

	private bumpUsageAuthGeneration(providerId: string): void {
		const normalized = normalizeProviderId(providerId);
		this.usageAuthGenerations.set(normalized, (this.usageAuthGenerations.get(normalized) ?? 0) + 1);
	}

	[readSubscriptionCredential](provider: string, signal: AbortSignal): Promise<Credential | undefined> {
		return this.credentials.read(provider, { signal });
	}

	async [readSubscriptionUsageContext](provider: string, signal: AbortSignal): Promise<SubscriptionUsageContext> {
		const normalized = normalizeProviderId(provider);
		const isRuntimeOverride = this.credentials.hasRuntimeApiKey(normalized);
		const rawCredential = await this.credentials.readRaw(normalized, { signal });
		const providerConfig = this.config.getProvider(normalized);
		const extensionConfig = this.extensionProviders.get(normalized);
		const aliasOf = extensionConfig?.aliasOf ? normalizeProviderId(extensionConfig.aliasOf) : undefined;
		const aliasBaseUrl = aliasOf
			? (this.extensionProviders.get(aliasOf)?.baseUrl ?? this.config.getProvider(aliasOf)?.baseUrl)
			: undefined;
		return {
			rawCredential,
			isRuntimeOverride,
			hasConfiguredApiKey: configuredApiKey(providerConfig, extensionConfig) !== undefined,
			configuredBaseUrl: extensionConfig?.baseUrl ?? providerConfig?.baseUrl ?? aliasBaseUrl,
			authGeneration: this.usageAuthGenerations.get(normalized) ?? 0,
			storedType: rawCredential?.type ?? this.snapshot.storedCredentialTypes.get(normalized),
		};
	}

	[readUsageAccountKey](
		provider: string,
		kind: UsageProvider,
		signal: AbortSignal,
		expected?: string | UsageAccountKeyMatch,
	): Promise<string | undefined> {
		return this.credentials.usageAccountKey(provider, kind, signal, expected);
	}

	[recordUsageAccountIdentity](
		provider: string,
		token: string,
		identity: UsageAccountIdentity,
		signal: AbortSignal,
	): Promise<void> {
		return this.credentials.recordUsageAccountIdentity(provider, token, identity, signal);
	}

	/** Return stored credential metadata synchronously without refreshing auth. */
	getCredentialSnapshot(providerId: string): Credential | undefined {
		return this.credentials.peek(normalizeProviderId(providerId));
	}

	getAuth(providerId: string, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	getAuth(model: AnyModel, overrides?: ModelRuntimeAuthOverrides): Promise<AuthResult | undefined>;
	async getAuth(
		providerOrModel: string | AnyModel,
		overrides: ModelRuntimeAuthOverrides = {},
	): Promise<AuthResult | undefined> {
		if (typeof providerOrModel === "string")
			return this.models.getAuth(normalizeProviderId(providerOrModel), overrides);
		providerOrModel = normalizeModelProvider(providerOrModel);
		const resolution = await this.models.getAuth(providerOrModel, overrides);
		if (!resolution) return undefined;
		return mergeConfiguredAuthHeaders(
			resolution,
			providerOrModel,
			this.config,
			this.extensionProviders.get(providerOrModel.provider),
			overrides,
		);
	}

	/**
	 * Resolve request-owned auth/config headers without copying the model's static
	 * catalog headers into the per-request override layer. The API provider reads
	 * static headers from the model itself; duplicating them in auth would make
	 * them override API-computed defaults that intentionally replace catalog values.
	 */
	async getRequestAuth(model: Model<Api>, overrides: ModelRuntimeAuthOverrides = {}): Promise<AuthResult | undefined> {
		model = normalizeModelProvider(model);
		const resolution = await this.getAuth(model.provider, overrides);
		if (!resolution) return undefined;
		return mergeConfiguredAuthHeaders(
			resolution,
			model,
			this.config,
			this.extensionProviders.get(model.provider),
			overrides,
		);
	}

	/**
	 * Monotonic count of changes to any input a catalog refresh reads.
	 *
	 * `refresh()` reloads models.json, recomposes every provider from it, the
	 * extension registrations, and the builtin catalog, resolves credentials as
	 * it runs, and publishes ONE snapshot at the end. So a pass belongs to the
	 * inputs it started under, and joining a pass across a bump is unsound in
	 * both directions: the joiner reads models and credentials the user has
	 * already replaced, and the pass's late publish overwrites the newer state
	 * with them.
	 *
	 * Every mutation source bumps this counter:
	 *
	 * - credential writes — `login`, `logout`, `saveCredential`,
	 *   `setRuntimeApiKey`, `removeRuntimeApiKey`, an external
	 *   `reloadCredentials`, and an applied external auth status;
	 * - provider registrations — `registerProvider`, `registerNativeProvider`,
	 *   and `unregisterProvider`, through the refresh they schedule;
	 * - models.json content — provider `baseUrl`, `apiKey`, `api`, headers,
	 *   model definitions, and overrides, which every pass reloads.
	 *
	 * The first two are this runtime's own writes and bump where they happen.
	 * The third is an external edit nothing here observes, so reading the
	 * generation reads the file and bumps when its content moved since the
	 * last read. It hashes content rather than trusting an mtime: a same-size
	 * rewrite inside one filesystem timestamp tick — an edited key, a renamed
	 * model — is exactly the change a shared pass must not hide.
	 */
	getCatalogInputsGeneration(): number {
		this.observeModelsFileSync();
		return this.catalogInputsGeneration;
	}

	async getCatalogInputsGenerationAsync(): Promise<number> {
		await this.observeModelsFile();
		return this.catalogInputsGeneration;
	}

	readCatalogInputsKey(): Promise<string> {
		const generation = this.ownCatalogInputsGeneration;
		return this.observeModelsFile().then((modelsFile) => `${generation}:${modelsFile}`);
	}

	/**
	 * Record that an input a catalog refresh reads changed. Every pass started
	 * before this call answers for inputs that no longer exist.
	 */
	private markCatalogInputsChanged(): void {
		this.catalogInputsGeneration += 1;
		this.ownCatalogInputsGeneration += 1;
	}

	private applyObservedModelsFileToken(token: string): string {
		if (this.observedModelsFileToken !== token) {
			const first = this.observedModelsFileToken === undefined;
			this.observedModelsFileToken = token;
			// The first observation is a baseline, not a change: no pass can predate it.
			if (!first) this.catalogInputsGeneration += 1;
		}
		return token;
	}

	private observeModelsFileSync(): string {
		return this.applyObservedModelsFileToken(this.readModelsFileTokenSync());
	}

	private observeModelsFile(): Promise<string> {
		if (this.sameTickModelsFileObservation) return this.sameTickModelsFileObservation;
		const observation = this.modelsFileObservations.then(async () =>
			this.applyObservedModelsFileToken(await this.readModelsFileToken()),
		);
		this.modelsFileObservations = observation.then(() => undefined);
		this.sameTickModelsFileObservation = observation;
		queueMicrotask(() => {
			if (this.sameTickModelsFileObservation === observation) this.sameTickModelsFileObservation = undefined;
		});
		return observation;
	}

	private readModelsFileTokenSync(): string {
		if (!this.modelsPath) return "none";
		try {
			return createHash("sha256")
				.update(readFileSync(normalizePath(this.modelsPath)))
				.digest("hex");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			return code === "ENOENT" ? "missing" : `unreadable:${code ?? "unknown"}`;
		}
	}

	private async readModelsFileToken(): Promise<string> {
		if (!this.modelsPath) return "none";
		try {
			return createHash("sha256")
				.update(await readFile(normalizePath(this.modelsPath)))
				.digest("hex");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			// An absent file is a stable state passes can share; any other read
			// failure keys on its own code rather than pretending the file is empty.
			return code === "ENOENT" ? "absent" : `unreadable:${code ?? "unknown"}`;
		}
	}

	/** Reload credentials changed by the authoritative isolated engine and update auth status snapshots. */
	async reloadCredentials(options: { refreshAvailability?: boolean } = {}): Promise<void> {
		await this.credentials.reload();
		this.markCatalogInputsChanged();
		if (options.refreshAvailability === false) {
			const credentials = await this.credentials.list();
			for (const credential of credentials) this.externalProviderAuthStatuses.delete(credential.providerId);
			this.snapshotGeneration += 1;
			this.snapshot = replaceStoredCredentialProviders(this.snapshot, credentials);
			this.recordAvailabilityCredentials([...this.snapshot.auth.keys(), ...this.snapshot.storedProviders]);
			return;
		}
		await this.queueAvailabilityRefresh();
	}

	private assertCredentialRefreshSucceeded(
		providerId: string,
		result: ModelsRefreshResult,
		signal?: AbortSignal,
	): void {
		if (result.aborted) {
			signal?.throwIfAborted();
			throw new Error(`Model refresh aborted for ${providerId}`);
		}
		const refreshError = result.errors.get(providerId);
		if (refreshError) throw refreshError;
		const compositionError = this.compositionErrors.get(providerId);
		if (compositionError) throw new Error(compositionError);
	}

	private enqueueCredentialOperation<T>(providerId: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
		const previous = this.credentialOperations.get(providerId) ?? Promise.resolve();
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const operation = (async () => {
			await previous.catch(() => {});
			signal.throwIfAborted();
			markStarted?.();
			return task();
		})();
		const tail = operation.catch(() => {});
		this.credentialOperations.set(providerId, tail);
		void tail.then(() => {
			if (this.credentialOperations.get(providerId) === tail) this.credentialOperations.delete(providerId);
		});
		return raceWithAbortSignal(started, signal).then(() => operation);
	}
	private async synchronizeCredentialState(
		providerId: string,
		operation: CredentialSynchronizationOperation,
		credential: Credential | undefined,
		synchronize: () => void | Promise<void>,
	): Promise<void> {
		try {
			await synchronize();
		} catch (cause) {
			if (cause instanceof CredentialSynchronizationError) throw cause;
			throw new CredentialSynchronizationError(providerId, operation, credential, { cause });
		}
	}
	private async refreshRemainingAuthAfterLogout(providerId: string, logoutGeneration: number): Promise<void> {
		// Environment/runtime auth can remain after stored auth is removed. The
		// probe is normally synchronous, but its deadline is authoritative because
		// extension checks are third-party code and need not honor cancellation.
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const remainingAuth = await Promise.race([
				this.checkAuth(providerId).catch(() => undefined),
				new Promise<undefined>((resolve) => {
					timeout = setTimeout(() => resolve(undefined), POST_LOGOUT_AUTH_CHECK_TIMEOUT_MS);
				}),
			]);
			if (logoutGeneration === this.snapshotGeneration && !this.snapshot.storedProviders.has(providerId)) {
				this.snapshot = this.withCredentialAvailability(
					this.snapshot,
					removeStoredCredentialProvider(this.snapshot, providerId, remainingAuth),
					new Set([providerId]),
				);
			}
		} finally {
			if (timeout) clearTimeout(timeout);
		}
	}

	/**
	 * Persist a credential acquired elsewhere.
	 *
	 * `refreshCatalog` defaults to true so the saved credential is published against
	 * a freshly fetched catalog. Callers that acquired the key through a login dialog
	 * pass false: that transaction ends at persistence, and a remote catalog fetch
	 * would make an offline save fail after the credential was already committed.
	 */
	async saveCredential(
		providerId: string,
		credential: Credential,
		options: SaveCredentialOptions = {},
	): Promise<void> {
		providerId = normalizeProviderId(providerId);
		const refreshCatalog = options.refreshCatalog ?? true;
		const signal = operationSignal(undefined);
		await this.enqueueCredentialOperation(providerId, signal, async () => {
			const { usageObservationId: _oldUsageId, ...login } = credential;
			await this.credentials.modify(providerId, async () => login);
			this.bumpUsageAuthGeneration(providerId);
			this.markCatalogInputsChanged();
			await this.synchronizeCredentialState(providerId, "saveCredential", credential, async () => {
				if (!refreshCatalog) {
					this.updateModelSnapshot();
					this.externalProviderAuthStatuses.delete(providerId);
					this.snapshot = addStoredCredentialProvider(this.snapshot, providerId, credential.type);
					this.recordAvailabilityCredentials([providerId]);
					return;
				}
				const result = await refreshRetryingSuperseded(this, { providers: [providerId] });
				this.assertCredentialRefreshSucceeded(providerId, result);
				// A concurrent catalog refresh can supersede this provider's availability
				// publication. The committed credential must still be visible when save returns.
				this.snapshotGeneration += 1;
				this.externalProviderAuthStatuses.delete(providerId);
				this.snapshot = {
					...addStoredCredentialProvider(this.snapshot, providerId, credential.type),
					// Keep credential-filtered model availability from the refresh intact.
					available: this.snapshot.available,
				};
				this.recordAvailabilityCredentials([providerId]);
			});
		});
	}
	/**
	 * Apply a process-scoped API key override. This publishes the provider against
	 * the current snapshot and deliberately does not refresh the model catalog;
	 * callers needing catalog freshness call refresh({ providers: [providerId], signal })
	 * separately.
	 */
	async setRuntimeApiKey(providerId: string, apiKey: string, options: AuthOperationOptions): Promise<void> {
		providerId = normalizeProviderId(providerId);
		const signal = operationSignal(options.signal);
		await this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.setRuntimeApiKey(providerId, apiKey);
			this.bumpUsageAuthGeneration(providerId);
			this.markCatalogInputsChanged();
			await this.synchronizeCredentialState(providerId, "setRuntimeApiKey", { type: "api_key", key: apiKey }, () => {
				this.snapshot = addRuntimeApiKeyProvider(this.snapshot, providerId);
			});
		});
	}

	async removeRuntimeApiKey(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		providerId = normalizeProviderId(providerId);
		const signal = operationSignal(options.signal);
		await this.enqueueCredentialOperation(providerId, signal, async () => {
			this.credentials.removeRuntimeApiKey(providerId);
			this.bumpUsageAuthGeneration(providerId);
			this.markCatalogInputsChanged();
			await this.synchronizeCredentialState(providerId, "removeRuntimeApiKey", undefined, async () => {
				const result = await refreshRetryingSuperseded(this, { allowNetwork: this.modelNetworkEnabled, signal });
				this.assertCredentialRefreshSucceeded(providerId, result, signal);
			});
		});
	}

	listCredentials(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
		return this.credentials.list(options);
	}

	getStoredCredentialType(providerId: string): CredentialInfo["type"] | undefined {
		this.syncStoredCredentialChanges();
		return this.snapshot.storedCredentialTypes.get(normalizeProviderId(providerId));
	}

	getProviderAuthStatus(providerId: string, options?: { refresh?: boolean }): AuthStatus {
		if (options?.refresh !== false) this.syncStoredCredentialChanges();
		providerId = normalizeProviderId(providerId);
		const localStatus = getSnapshotProviderAuthStatus(
			this.snapshot,
			providerId,
			this.credentials.hasRuntimeApiKey(providerId),
			configuredRequestAuthStatus(this.config.getProvider(providerId), this.extensionProviders.get(providerId)),
		);
		if (localStatus.source === "stored" || localStatus.source === "runtime") return localStatus;
		return this.externalProviderAuthStatuses.get(providerId) ?? localStatus;
	}

	/** Apply authoritative auth state returned by an isolated engine mutation. */
	applyExternalProviderAuthStatus(providerId: string, status: AuthStatus): void {
		providerId = normalizeProviderId(providerId);
		this.markCatalogInputsChanged();
		this.snapshotGeneration += 1;
		const remainingAuth =
			status.configured && status.source === "environment"
				? ({ type: "api_key", source: status.label ?? "environment" } as const)
				: undefined;
		this.snapshot = removeStoredCredentialProvider(this.snapshot, providerId, remainingAuth);
		this.externalProviderAuthStatuses.set(providerId, status);
		this.externalStatusCredentials.set(providerId, this.credentials.peek(providerId));
	}

	stream<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): AssistantMessageEventStream {
		return this.streaming.stream(model, context, options);
	}

	complete<TApi extends Api>(
		model: Model<TApi>,
		context: Context,
		options?: ModelsApiStreamOptions<TApi>,
	): Promise<AssistantMessage> {
		return this.streaming.complete(model, context, options);
	}

	streamSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelRuntimeSimpleStreamOptions,
	): AssistantMessageEventStream {
		return this.streaming.streamSimple(model, context, options);
	}

	completeSimple(
		model: Model<Api>,
		context: Context,
		options?: ModelRuntimeSimpleStreamOptions,
	): Promise<AssistantMessage> {
		return this.streaming.completeSimple(model, context, options);
	}

	fetchDeferred(
		model: Model<Api>,
		handle: DeferredHandle,
		options?: ModelsDeferredFetchOptions,
	): Promise<AssistantMessage> {
		return this.streaming.fetchDeferred(model, handle, options);
	}

	cancelDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredCancelOptions): Promise<void> {
		return this.streaming.cancelDeferred(model, handle, options);
	}

	private async operationHeaders(
		model: AnyModel,
		headers: ProviderHeaders,
		env?: Record<string, string>,
	): Promise<ProviderHeaders> {
		const configured = await resolveConfiguredModelHeadersAsync(
			model,
			this.config.getProvider(model.provider),
			this.extensionProviders.get(model.provider),
			env,
		);
		return mergeHeaders(configured, headers) ?? {};
	}

	generateImages<TApi extends ImageApi>(
		model: ImageModel<TApi>,
		context: ImagesContext,
		options?: ModelsImagesApiOptions<TApi>,
	): Promise<AssistantImages> {
		return this.models.generateImages(model, context, {
			...options,
			transformHeaders: async (headers) => {
				const prepared = await this.operationHeaders(model, headers, options?.env);
				return (await options?.transformHeaders?.(prepared)) ?? prepared;
			},
		} as ModelsImagesApiOptions<TApi>);
	}

	classify(
		model: ClassifierModel<ClassifierApi>,
		context: ClassifierContext,
		options?: ModelsClassifierOptions,
	): Promise<ClassifierResult> {
		return this.models.classify(model, context, {
			...options,
			transformHeaders: async (headers) => {
				const prepared = await this.operationHeaders(model, headers, options?.env);
				return (await options?.transformHeaders?.(prepared)) ?? prepared;
			},
		});
	}

	async login(
		providerId: string,
		type: AuthType,
		interaction: AuthInteraction,
		options?: LoginOptions,
	): Promise<Credential> {
		providerId = normalizeProviderId(providerId);
		const signal = operationSignal(interaction.signal);
		return this.enqueueCredentialOperation(providerId, signal, async () => {
			const credential = await this.models.login(providerId, type, { ...interaction, signal }, options);
			this.bumpUsageAuthGeneration(providerId);
			this.markCatalogInputsChanged();
			await this.synchronizeCredentialState(providerId, "login", credential, () => {
				// Credential acquisition and persistence are the login transaction. Publish
				// the provider against the current snapshot immediately; catalog restoration,
				// ambient availability checks, and networking belong to /model's bounded
				// background refresh and must never keep a successful login dialog open.
				this.updateModelSnapshot();
				this.externalProviderAuthStatuses.delete(providerId);
				this.snapshot = addStoredCredentialProvider(this.snapshot, providerId, credential.type);
				this.recordAvailabilityCredentials([providerId]);
			});
			return credential;
		});
	}

	async logout(providerId: string, options: AuthOperationOptions = {}): Promise<void> {
		providerId = normalizeProviderId(providerId);
		const signal = operationSignal(options.signal);
		const logoutGeneration = await this.enqueueCredentialOperation(providerId, signal, async () => {
			await this.models.logout(providerId, { signal });
			this.bumpUsageAuthGeneration(providerId);
			this.markCatalogInputsChanged();
			let generation = 0;
			await this.synchronizeCredentialState(providerId, "logout", undefined, () => {
				// Reset credential-dependent compatibility projections, then publish the
				// persisted deletion without waiting for model stores or remote catalogs.
				this.recomposeProvider(providerId);
				this.updateModelSnapshot();
				this.externalProviderAuthStatuses.delete(providerId);
				this.snapshot = removeStoredCredentialProvider(this.snapshot, providerId);
				this.recordAvailabilityCredentials([providerId]);
				generation = this.snapshotGeneration;
			});
			return generation;
		});
		await this.refreshRemainingAuthAfterLogout(providerId, logoutGeneration);
	}

	/**
	 * The network policy a refresh with an omitted `allowNetwork` resolves to.
	 *
	 * Callers that share one in-flight refresh key on the effective policy, so
	 * they need the same answer `runRefresh` computes rather than a second guess
	 * at the offline setting this runtime was created under.
	 */
	isNetworkRefreshEnabled(): boolean {
		return this.modelNetworkEnabled;
	}
	async refresh(options: ModelsRefreshOptions = {}): Promise<ModelsRefreshResult> {
		const sequence = ++this.refreshSequence;
		if (options.providers) {
			if (this.registrationPasses !== undefined || this.activeCommitRefreshes > 0) {
				for (const providerId of options.providers) {
					this.scopedRefreshSequence.set(normalizeProviderId(providerId), sequence);
				}
			}
		} else {
			this.fullRefreshSequence = sequence;
			this.scopedRefreshSequence.clear();
		}
		return this.runRefresh(options, sequence);
	}

	/**
	 * A registration's offline catalog pass must not publish after a newer refresh
	 * that resolves configured credentials.
	 *
	 * The registration is also a catalog-input change: it adds, replaces, or drops
	 * a provider every later pass composes from, so no pass that predates it can
	 * answer for the provider set a caller now sees.
	 */
	private scheduleRegistrationRefresh(): void {
		this.markCatalogInputsChanged();
		// A running pass that has not loaded its config yet answers for inputs that changed: it is discarded.
		this.registrationSequence = ++this.refreshSequence;
		if (this.registrationPasses !== undefined) {
			// Registrations that arrive while a pass runs, as when many sessions open at once, share one more pass.
			this.registrationPassOwed = true;
			return;
		}
		let finishPasses!: () => void;
		const passes = new Promise<void>((resolve) => {
			finishPasses = resolve;
		});
		// Publish the worker promise before runRegistrationPasses runs synchronously, so a re-entrant registration
		// or waiter inside the first load sees this loop immediately.
		this.registrationPasses = passes;
		this.registrationRefreshes.add(passes);
		void this.runRegistrationPasses(passes, finishPasses);
	}

	/** Runs registration passes until one ends with no registration owed a pass of its own. */
	private async runRegistrationPasses(passes: Promise<void>, finishPasses: () => void): Promise<void> {
		try {
			for (;;) {
				this.registrationPassOwed = false;
				try {
					await this.runRefresh({ allowNetwork: false }, this.registrationSequence, true);
				} catch {
					// Registration refreshes run in the background; a failing pass does not stop an owed pass.
				}
				if (this.registrationPassOwed) continue;
				return;
			}
		} finally {
			// Cleared in the same turn that stops the loop, so a registration after it starts passes of its own.
			if (this.registrationPasses === passes) this.registrationPasses = undefined;
			this.registrationRefreshes.delete(passes);
			if (this.registrationPasses === undefined && this.activeCommitRefreshes === 0) {
				this.scopedRefreshSequence.clear();
			}
			finishPasses();
		}
	}

	private providersSupersededSince(sequence: number): Set<string> | undefined {
		if (this.scopedRefreshSequence.size === 0) return undefined;
		let excluded: Set<string> | undefined;
		for (const [providerId, refreshSeq] of this.scopedRefreshSequence) {
			if (refreshSeq > sequence) {
				excluded ??= new Set();
				excluded.add(providerId);
			}
		}
		return excluded;
	}

	private remainingProviderIds(requested: readonly string[] | undefined, excluded: ReadonlySet<string>): string[] {
		const ids = requested
			? [...new Set(requested)]
			: [
					...new Set([
						...this.providerIds(),
						...this.models.getProviders().map((provider) => provider.id),
						...this.snapshot.configuredProviders,
						...this.snapshot.auth.keys(),
						...this.snapshot.storedProviders,
						...this.snapshot.storedCredentialTypes.keys(),
						...this.compositionErrors.keys(),
						...this.fastModelVariantDiagnostics.keys(),
					]),
				];
		const remaining = ids.filter((id) => !excluded.has(id));
		return [
			...remaining.filter((id) => this.extensionProviders.get(id)?.aliasOf === undefined),
			...remaining.filter((id) => this.extensionProviders.get(id)?.aliasOf !== undefined),
		];
	}

	/**
	 * Resolves once no catalog refresh started by `registerProvider`, `registerNativeProvider` or
	 * `unregisterProvider` is running, including one a registration starts while this waits. Those
	 * refreshes run in the background, so this is how a caller knows their credential checks and
	 * timers are done.
	 */
	async whenRegistrationRefreshesSettled(): Promise<void> {
		while (this.registrationRefreshes.size > 0) await Promise.allSettled(this.registrationRefreshes);
	}

	private async runRefresh(
		options: ModelsRefreshOptions,
		sequence: number,
		discardIfSuperseded = false,
	): Promise<ModelsRefreshResult> {
		const creation = sessionLifecycleCreation.getStore();
		const receipt =
			creation?.catalogRestore === options && !creation.copilotObservation && creation.catalogRuntime === this
				? options
				: undefined;
		if (receipt) creation!.copilotObservation = "restoring";
		if (discardIfSuperseded && (sequence < this.fullRefreshSequence || sequence < this.registrationSequence)) {
			return { aborted: true, errors: new Map<string, Error>() };
		}
		const config = await ModelConfig.load(this.modelsPath);
		if (discardIfSuperseded && (sequence < this.fullRefreshSequence || sequence < this.registrationSequence)) {
			return { aborted: true, errors: new Map<string, Error>() };
		}
		const excluded = discardIfSuperseded ? this.providersSupersededSince(sequence) : undefined;
		if (sequence > this.configSequence) {
			this.config = config;
			this.configSequence = sequence;
			this.rebuildBuiltinProviders();
		}
		if (options.providers) options = { ...options, providers: options.providers.map(normalizeProviderId) };
		if (excluded && excluded.size > 0) {
			const remaining = this.remainingProviderIds(options.providers, excluded);
			if (remaining.length === 0) {
				return { aborted: true, errors: new Map<string, Error>() };
			}
			for (const providerId of remaining) this.composeProvider(providerId);
			this.updateModelSnapshot();
			options = { ...options, providers: remaining };
		} else if (options.providers) {
			for (const providerId of new Set(options.providers)) this.recomposeProvider(providerId);
			this.updateModelSnapshot();
		} else this.rebuildProviders();
		const refreshOptions = { ...options, allowNetwork: options.allowNetwork ?? this.isNetworkRefreshEnabled() };
		if (receipt) this.#accountCatalog ??= observeAccountCatalog(this.defaultBuiltins.get("github-copilot"));
		const observation = #accountCatalog in this ? this.#accountCatalog : undefined;
		// A later Copilot pass supersedes this pass's publisher; unrelated scoped refreshes do not.
		if (
			observation &&
			(receipt || observation.publishing) &&
			(!refreshOptions.providers || refreshOptions.providers.includes("github-copilot"))
		)
			observation.publishing = receipt;
		let result: ModelsRefreshResult;
		const listReadStarted = refreshOptions.allowNetwork ? ++this.accountListReadsStarted : undefined;
		try {
			result = await this.models.refresh(refreshOptions);
		} finally {
			if (observation && observation.publishing === receipt) observation.publishing = undefined;
		}
		if (listReadStarted !== undefined) this.recordAccountListReads(listReadStarted, refreshOptions.providers, result);
		const errors = new Map(result.errors);
		this.updateModelSnapshot();
		const availabilityProviders =
			options.providers ??
			(() => {
				if (!discardIfSuperseded) return undefined;
				const lateExcluded = this.providersSupersededSince(sequence);
				return lateExcluded && lateExcluded.size > 0
					? this.remainingProviderIds(undefined, lateExcluded)
					: undefined;
			})();
		if (availabilityProviders) {
			await Promise.all(
				[...new Set(availabilityProviders)].map(async (providerId) => {
					if (
						discardIfSuperseded &&
						(sequence < this.fullRefreshSequence || (this.scopedRefreshSequence.get(providerId) ?? 0) > sequence)
					)
						return;
					try {
						await this.refreshProviderAvailability(providerId, operationSignal(options.signal));
					} catch (error) {
						if (!options.signal?.aborted)
							errors.set(providerId, error instanceof Error ? error : new Error(String(error)));
					}
				}),
			);
		} else if (!discardIfSuperseded || sequence >= this.fullRefreshSequence) {
			try {
				await this.queueAvailabilityRefresh(options.signal);
			} catch {
				// Availability errors are recorded by the latest pass; refreshed models remain usable.
			}
		}
		const aborted = result.aborted || (options.signal?.aborted ?? false);
		if (
			receipt &&
			creation?.catalogRestore === receipt &&
			creation.copilotObservation === "absent" &&
			!aborted &&
			!errors.has("github-copilot")
		)
			creation.copilotObservation = "confirmed";
		return { aborted, errors };
	}

	private validateAliasRegistration(
		id: string,
		config: ProviderConfigInput,
		providers: ReadonlyMap<string, ProviderConfigInput>,
		nativeProviders: ReadonlyMap<string, Provider>,
	): void {
		const source = config.aliasOf;
		if (source === undefined) return;
		if (
			this.builtins.has(id) ||
			nativeProviders.has(id) ||
			this.config.getProvider(id) ||
			(providers.has(id) && providers.get(id)?.aliasOf === undefined)
		) {
			throw new Error(`Provider alias ${id} cannot replace an existing provider.`);
		}
		if (providers.get(source)?.aliasOf !== undefined) {
			throw new Error("Provider aliases must refer directly to a source provider, not another alias.");
		}
		if (
			!this.builtins.has(source) &&
			!nativeProviders.has(source) &&
			!providers.has(source) &&
			!this.config.getProvider(source)
		) {
			throw new Error(`Provider alias ${id}: source provider ${source} is unavailable.`);
		}
	}

	createExtensionProviderTransaction(replacedProviderIds: Iterable<string> = []): ExtensionProviderTransaction {
		replacedProviderIds = Array.from(replacedProviderIds, normalizeProviderId);
		const nativeProviders = new Map(this.nativeExtensionProviders);
		const providers = new Map(this.extensionProviders);
		for (const providerId of replacedProviderIds) {
			nativeProviders.delete(providerId);
			providers.delete(providerId);
		}
		const configuredProviders = new Set(this.snapshot.configuredProviders);
		for (const providerId of replacedProviderIds) configuredProviders.delete(providerId);
		return {
			registerNativeProvider: (provider) => {
				const id = normalizeProviderId(provider.id);
				if (!id.trim()) throw new Error("Provider id must not be empty.");
				providers.delete(id);
				if (this.snapshot.storedProviders.has(id)) configuredProviders.add(id);
				nativeProviders.set(id, provider);
			},
			registerProvider: (providerId, config) => {
				providerId = normalizeProviderId(providerId);
				if (config.aliasOf !== undefined) config = { ...config, aliasOf: normalizeProviderId(config.aliasOf) };
				validateExtensionProvider(
					providerId,
					this.builtins.get(providerId),
					this.config.getProvider(providerId),
					config,
				);
				this.validateAliasRegistration(providerId, config, providers, nativeProviders);
				nativeProviders.delete(providerId);
				const previous = providers.get(providerId);
				const effective: ProviderConfigInput =
					config.aliasOf !== undefined || previous?.aliasOf !== undefined ? {} : { ...previous };
				for (const [key, value] of Object.entries(config)) {
					if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
				}
				if (
					this.snapshot.storedProviders.has(providerId) ||
					configuredRequestAuthStatus(this.config.getProvider(providerId), effective)?.configured
				) {
					configuredProviders.add(providerId);
				} else configuredProviders.delete(providerId);
				providers.set(providerId, effective);
			},
			unregisterProvider: (providerId) => {
				providerId = normalizeProviderId(providerId);
				providers.delete(providerId);
				configuredProviders.delete(providerId);
				nativeProviders.delete(providerId);
			},
			hasConfiguredAuth: (providerId) => configuredProviders.has(normalizeProviderId(providerId)),
			commit: async () => {
				const previous = {
					extensionProviders: new Map(this.extensionProviders),
					nativeExtensionProviders: new Map(this.nativeExtensionProviders),
					builtins: new Map(this.builtins),
					config: this.config,
					snapshot: this.snapshot,
					compositionErrors: new Map(this.compositionErrors),
				};
				try {
					this.extensionProviders.clear();
					for (const [providerId, config] of providers) this.extensionProviders.set(providerId, config);
					this.nativeExtensionProviders.clear();
					for (const [providerId, provider] of nativeProviders)
						this.nativeExtensionProviders.set(providerId, provider);
					this.rebuildProviders();
					this.markCatalogInputsChanged();
					const sequence = ++this.refreshSequence;
					this.fullRefreshSequence = sequence;
					this.scopedRefreshSequence.clear();
					this.activeCommitRefreshes += 1;
					try {
						await this.runRefresh({ allowNetwork: false }, sequence, true);
					} finally {
						this.activeCommitRefreshes -= 1;
						if (this.registrationPasses === undefined && this.activeCommitRefreshes === 0) {
							this.scopedRefreshSequence.clear();
						}
					}
				} catch (error) {
					this.extensionProviders.clear();
					for (const [providerId, config] of previous.extensionProviders)
						this.extensionProviders.set(providerId, config);
					this.nativeExtensionProviders.clear();
					for (const [providerId, provider] of previous.nativeExtensionProviders)
						this.nativeExtensionProviders.set(providerId, provider);
					this.builtins.clear();
					for (const [providerId, provider] of previous.builtins) this.builtins.set(providerId, provider);
					this.config = previous.config;
					this.rebuildProviders();
					this.snapshot = previous.snapshot;
					this.compositionErrors.clear();
					for (const [providerId, message] of previous.compositionErrors)
						this.compositionErrors.set(providerId, message);
					throw error;
				}
			},
		};
	}

	registerNativeProvider(provider: Provider): void {
		const id = normalizeProviderId(provider.id);
		if (!id.trim()) throw new Error("Provider id must not be empty.");
		this.extensionProviders.delete(id);
		this.nativeExtensionProviders.set(id, provider);
		this.recomposeProvider(id);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			id,
			configuredRequestAuthStatus(this.config.getProvider(id), undefined),
			provider.auth?.oauth && !provider.auth.apiKey ? "oauth" : "api_key",
		);
		this.scheduleRegistrationRefresh();
	}

	registerProvider(providerId: string, config: ProviderConfigInput): void {
		providerId = normalizeProviderId(providerId);
		if (config.aliasOf !== undefined) config = { ...config, aliasOf: normalizeProviderId(config.aliasOf) };
		// Validate the incoming registration on its own, like the legacy registry:
		// a broken re-registration must throw without touching the stored config.
		validateExtensionProvider(providerId, this.builtins.get(providerId), this.config.getProvider(providerId), config);
		this.validateAliasRegistration(providerId, config, this.extensionProviders, this.nativeExtensionProviders);
		this.nativeExtensionProviders.delete(providerId);
		// Re-registration merges defined values over the previous registration and
		// preserves undefined ones, matching the legacy ModelRegistry contract.
		const previous = this.extensionProviders.get(providerId);
		const effective: ProviderConfigInput =
			config.aliasOf !== undefined || previous?.aliasOf !== undefined ? {} : { ...previous };
		for (const [key, value] of Object.entries(config)) {
			if (value !== undefined) (effective as Record<string, unknown>)[key] = value;
		}
		this.extensionProviders.set(providerId, effective);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		this.markProvisionallyConfigured(
			providerId,
			configuredRequestAuthStatus(this.config.getProvider(providerId), effective),
			this.models.getProvider(providerId)?.auth.oauth && !this.models.getProvider(providerId)?.auth.apiKey
				? "oauth"
				: "api_key",
		);
		this.scheduleRegistrationRefresh();
	}

	private markProvisionallyConfigured(
		providerId: string,
		configuredStatus: AuthStatus | undefined,
		type: AuthType,
	): void {
		if (!this.snapshot.storedProviders.has(providerId) && !configuredStatus?.configured) return;
		const configuredProviders = new Set(this.snapshot.configuredProviders).add(providerId);
		const auth = new Map(this.snapshot.auth);
		if (!auth.has(providerId)) auth.set(providerId, { type, source: "configured provider" });
		// Preserve credential-filtered availability for providers already configured.
		let available = this.snapshot.available;
		if (!this.snapshot.configuredProviders.has(providerId)) {
			const preserved = new Set(available.map(snapshotModelKey));
			available = this.snapshot.all.filter(
				(model) => model.provider === providerId || preserved.has(snapshotModelKey(model)),
			);
		}
		this.snapshot = { ...this.snapshot, auth, configuredProviders, available };
	}

	unregisterProvider(providerId: string): void {
		providerId = normalizeProviderId(providerId);
		this.extensionProviders.delete(providerId);
		this.nativeExtensionProviders.delete(providerId);
		this.recomposeProvider(providerId);
		this.updateModelSnapshot();
		this.scheduleRegistrationRefresh();
	}
}
