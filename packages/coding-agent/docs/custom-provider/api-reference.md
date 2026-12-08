---
title: "Custom provider API reference"
sidebarTitle: "Custom Provider API"
description: "Package imports, TypeScript interfaces, and method signatures for registerProvider(), registerProviderAlias(), unregisterProvider(), OAuth callbacks, and native Provider registrations."
---

This reference lists the package exports, extension methods, and TypeScript interfaces for registering custom model providers, OAuth flows, multi-account aliases, and native `Provider` implementations. For step-by-step guides, see [Build custom providers](/custom-provider).

## Package imports

Extension registration interfaces live in `@bastani/atomic`, while core provider, streaming, and OAuth credential types live in `@bastani/atomic-ai`. The following table lists the public exports from each package:

| Package | Exports |
| --- | --- |
| `@bastani/atomic` | `ExtensionAPI`, `ProviderConfig`, `ProviderModelConfig`, `ProviderChatModelConfig`, `ProviderImageModelConfig`, `ProviderClassifierModelConfig`, `ProviderCompactorModelConfig`, `ProviderAliasConfig`, `AtomicProviderCompat`, `OAuthRefreshRejectedError`, `isOAuthRefreshRejectedError` |
| `@bastani/atomic-ai` | `Provider`, `ProviderAuth`, `ApiKeyAuth`, `OAuthAuth`, `ProviderImages`, `ProviderClassifier`, `RefreshModelsContext`, `ModelsStoreEntry`, `ModelsPublication`, `Credential`, `OAuthCredentials`, `OAuthLoginCallbacks`, `OAuthRefreshRejectedError`, `Api`, `ImageApi`, `ClassifierApi`, `CompactorApi`, `Model`, `ModelThinkingLevel`, `Context`, `TranscriptContext`, `SimpleStreamOptions`, `AssistantMessageEventStream`, `createAssistantMessageEventStream`, `calculateCost`, `getCurrentSystemPrompt`, `getCurrentTools`, `ToolCallArgumentsStream`, `SystemOneCompat`, `ImageModelCapabilities`, `ModelInputLimits` |

## Extension methods

Extensions register, alias, and unregister providers through `ExtensionAPI` (including inline `extensionFactories` in SDK hosts; see [SDK extensions](/sdk/reference#extensions)):

```typescript
interface ExtensionAPI {
  registerProvider(name: string, config: ProviderConfig): Promise<void>;
  registerProvider(provider: Provider): Promise<void>;
  registerProviderAlias(config: ProviderAliasConfig): Promise<void>;
  unregisterProvider(name: string): Promise<void>;
}
```

The following table summarizes each method's parameters, return value, and error conditions:

| Method | Description |
| --- | --- |
| `registerProvider(name, config)` | Registers or updates a provider from a `ProviderConfig` object. `name` is the provider ID; `config` is the provider configuration. Calling again for the same `name` merges defined fields over the previous registration, except when setting or replacing `aliasOf`, which resets it. Returns a `Promise<void>`. Thrown when `config` is missing, an alias registration is invalid (empty or equal IDs, extra fields besides `name`, existing non-alias target, alias of an alias, or unavailable source), `streamSimple` omits `api`, custom models omit `api` or `baseUrl`, or model limits (`contextWindow`, `maxTokens`, `timeoutMs`) are invalid. |
| `registerProvider(provider)` | Registers a native `Provider` instance from `@bastani/atomic-ai`. Returns a `Promise<void>`. Thrown when `provider.id` is empty. |
| `registerProviderAlias(config)` | Creates an account alias for an existing provider from `ProviderAliasConfig`. Returns a `Promise<void>`. Thrown when `config.id` or `config.provider` is empty or equal, `config.id` matches an existing non-alias provider, or `config.provider` is unavailable or itself an alias. |
| `unregisterProvider(name)` | Removes the extension-registered provider or alias matching `name` and restores any overridden built-in provider. Calling with an unknown `name` is a no-op. Returns a `Promise<void>`. |

Calls made after initial extension loading take effect immediately without running `/reload`.

## ProviderConfig

`ProviderConfig` defines a provider override, a custom provider, an alias, or an OAuth integration passed to `atomic.registerProvider(name, config)`:

```typescript
interface ProviderConfig {
  /** Display name for the provider in UI such as /login. */
  name?: string;

  /**
   * Source provider ID to alias (equivalent to registerProviderAlias).
   * Only `name` can be set alongside `aliasOf`.
   */
  aliasOf?: string;

  /**
   * API endpoint URL. Required at provider or model level when defining
   * models, unless overriding a built-in provider.
   */
  baseUrl?: string;

  /**
   * Optional API key literal or config value ("$ENV_VAR", "${ENV_VAR}",
   * or "!command"). Omit to let callers authenticate with /login <provider>.
   */
  apiKey?: string;

  /**
   * Default API for chat and compactor models. Required at provider level
   * with `streamSimple`, and at provider or model level with `models`.
   */
  api?: Api;

  /** Custom streaming implementation for non-standard chat APIs. */
  streamSimple?: (
    model: Model<Api>,
    context: Context,
    options?: SimpleStreamOptions,
  ) => AssistantMessageEventStream;

  /** Image API implementations keyed by each image model's `api`. */
  images?: Partial<Record<ImageApi, ProviderImages>>;

  /** Classifier API implementations keyed by each classifier model's `api`. */
  classifiers?: Partial<Record<ClassifierApi, ProviderClassifier>>;

  /**
   * Custom headers sent with every request. Values use the same
   * config-value syntax as `apiKey`.
   */
  headers?: Record<string, string>;

  /**
   * If true, sends `Authorization: Bearer <apiKey>` from the resolved `apiKey`.
   * If false, sends no bearer header automatically. Fails if no key resolves.
   */
  authHeader?: boolean;

  /**
   * Models to register. Replaces all existing chat, image, classifier,
   * and compactor models for this provider.
   */
  models?: ProviderModelConfig[];

  /**
   * Refreshes this provider's catalog. Returned definitions replace
   * extension-provided models.
   */
  refreshModels?(context: RefreshModelsContext): Promise<ProviderModelConfig[]>;

  /**
   * OAuth provider configuration for /login support.
   * See OAuthLoginCallbacks and OAuthCredentials.
   */
  oauth?: {
    name: string;
    loginLabel?: string;
    usesCallbackServer?: boolean;
    login(
      callbacks: OAuthLoginCallbacks,
      signal: AbortSignal,
    ): Promise<OAuthCredentials>;
    refreshToken(
      credentials: OAuthCredentials,
      signal: AbortSignal,
    ): Promise<OAuthCredentials>;
    getApiKey(credentials: OAuthCredentials): string;
    /**
     * Adjusts chat models from credentials. Image, classifier, and
     * compactor models pass through unchanged.
     */
    modifyModels?(
      models: Model<Api>[],
      credentials: OAuthCredentials,
    ): Model<Api>[];
  };
}
```

## ProviderModelConfig

`ProviderModelConfig` is a discriminated union of chat (`type?: "chat"`), image (`type: "image"`), classifier (`type: "classifier"`), and compactor (`type: "compactor"`) definitions:

```typescript
interface ProviderModelConfigBase {
  /** Model ID (for example "claude-sonnet-4-5"). */
  id: string;

  /** Display name (for example "Claude Sonnet 4.5"). */
  name: string;

  /** API type override for this model. */
  api?: string;

  /** API endpoint URL override for this model. */
  baseUrl?: string;

  /** Supported input modalities. */
  input: ("text" | "image" | "pdf")[];

  /** Optional request size and image preprocessing limits. */
  inputLimits?: ModelInputLimits;

  /** Base cost per million tokens plus optional long-context tiers. */
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: Array<{
      /**
       * Threshold in tokens. Tier applies when
       * `input + cacheRead + cacheWrite` strictly exceeds this value.
       */
      inputTokensAbove: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
    }>;
  };

  /** Custom headers for this model. */
  headers?: Record<string, string>;
}

/** Chat models are the default when `type` is omitted. */
interface ProviderChatModelConfig extends ProviderModelConfigBase {
  type?: "chat";
  api?: Api;
  reasoning: boolean;
  /**
   * Maps ModelThinkingLevel ("off" | "minimal" | "low" | "medium" | "high" |
   * "xhigh" | "max") to provider values; null marks a level unsupported.
   */
  thinkingLevelMap?: Partial<Record<ModelThinkingLevel, string | null>>;
  contextWindow: number;
  maxTokens: number;
  /** Prompt cache lifetimes in seconds for short and long retention tiers. */
  promptCache?: { short?: number; long?: number };
  samplingParams?: Record<string, unknown>;
  /**
   * Sampling parameter overrides applied per ModelThinkingLevel
   * on top of `samplingParams`.
   */
  samplingParamsByThinkingLevel?: Partial<
    Record<ModelThinkingLevel, Record<string, unknown>>
  >;
  /**
   * API-specific compatibility overrides (including Atomic's
   * `supportsGrammarTools` alias).
   */
  compat?: AtomicProviderCompat;
}

interface ProviderImageModelConfig extends ProviderModelConfigBase {
  type: "image";
  api?: ImageApi;
  output: ("text" | "image")[];
  capabilities?: ImageModelCapabilities;
}

interface ProviderClassifierModelConfig extends ProviderModelConfigBase {
  type: "classifier";
  api?: ClassifierApi;
  contextWindow: number;
  /**
   * Compatibility overrides for System One classifier APIs
   * (`typesafe-system-one`, `cloudflare-workers-ai-system-one`).
   */
  compat?: SystemOneCompat;
}

interface ProviderCompactorModelConfig extends ProviderModelConfigBase {
  type: "compactor";
  /**
   * Compactor API identifier. Required at model or provider level
   * unless overriding an existing compactor model.
   */
  api?: CompactorApi;
  /**
   * Endpoint path appended to `baseUrl` (default `"/compact"`).
   * Set `""` to POST directly to `baseUrl`.
   */
  endpointPath?: string;
  /**
   * API-specific request-body parameters merged into
   * `{ messages, query, model }`. Omit to use remote API defaults.
   */
  compactionParams?: Record<string, unknown>;
  /** Wall-clock request timeout in milliseconds (default `120000`). */
  timeoutMs?: number;
  /**
   * Optional upper bound on compacted output in estimated tokens;
   * longer output clears the context instead. Omit for no limit.
   */
  maxTokens?: number;
}

type ProviderModelConfig =
  | ProviderChatModelConfig
  | ProviderImageModelConfig
  | ProviderClassifierModelConfig
  | ProviderCompactorModelConfig;
```

For how Atomic sends requests to `ProviderCompactorModelConfig` endpoints, see [Compactor request contract](/compaction/reference#compactor-request-contract).

### Cost and pricing tiers

`cost` matches `Model<Api>["cost"]`. Base rates and every tier must specify all four fields (`input`, `output`, `cacheRead`, and `cacheWrite`). When multiple thresholds match `input + cacheRead + cacheWrite`, `calculateCost()` applies the highest matching tier to all four buckets.

### Compatibility and capability flags

For the complete list of per-API `compat` fields, see [`models.json` compatibility fields](/models-configuration#compatibility). Keep these rules in mind when declaring capabilities on custom providers:

- **Capability flags are enforcement claims, not preferences.**
  - `supportsStrictMode` enables strict JSON-schema tools for OpenAI-compatible APIs and Amazon Bedrock Converse (`bedrock-converse-stream`).
  - `supportsStrictTools` applies only to Anthropic Messages (`anthropic-messages`).
  - `supportsOpenAIGrammarTools` enables OpenAI Lark or regex custom tools. The alias of Atomic is `supportsGrammarTools`. On a conflict, the canonical field wins.

  Keep these unset or `false`, unless the endpoint actually enforces them. See [Constrained sampling](/extensions/authoring#constrained-sampling).
- **Session affinity headers differ by OpenAI API.** With `compat.sessionAffinityFormat: "openai"`, `openai-responses` sends `session-id` (with `-`), and `openai-completions` sends `session_id` (with `_`) and `x-session-affinity`. `"openai-nosession"` omits the `session-id` or `session_id` header; `"openrouter"` uses `x-session-id`. Compatible endpoints explicitly using either OpenAI format can still receive `x-client-request-id` as an affinity header. Direct `api.openai.com` requests instead use that header for [per-attempt tracing](/models#request-tracing-and-duplicate-charges).
- **Responses gateway options.** Set `supportsToolSearch: true` only on `openai-responses` providers that support deferred tool loading. `supportsMaxOutputTokens` defaults to `true`; set it to `false` for Responses-compatible gateways that reject `max_output_tokens` with `HTTP 400`.

## OAuthLoginCallbacks

`callbacks` exposes the interactive sign-in surface passed to `ProviderConfig.oauth.login()` (see [Add OAuth login to a provider](/custom-provider/oauth)):

```typescript
interface OAuthLoginCallbacks {
  /** Opens a URL in the browser (for OAuth redirects). */
  onAuth(info: { url: string; instructions?: string }): void;

  /** Shows a device code (for device authorization flows). */
  onDeviceCode(info: {
    userCode: string;
    verificationUri: string;
    /** If true, opens the browser on confirm. Defaults to true. */
    openBrowserOnConfirm?: boolean;
    /** If true, copies `userCode` on confirm. Defaults to true. */
    copyCodeOnConfirm?: boolean;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }): void;

  /** Prompts for manual input (such as a code or token). */
  onPrompt(prompt: {
    message: string;
    placeholder?: string;
    allowEmpty?: boolean;
  }): Promise<string>;

  /** Reports non-blocking status updates during sign-in. */
  onProgress?(message: string): void;

  /** Reads a manually pasted redirect URL or authorization code. */
  onManualCodeInput?(): Promise<string>;

  /**
   * Presents a list of options (for example tenant or workspace)
   * and returns the selected ID.
   */
  onSelect(prompt: {
    message: string;
    options: Array<{ id: string; label: string }>;
  }): Promise<string | undefined>;

  /** Cancellation signal for the active sign-in attempt. */
  signal?: AbortSignal;
}
```

In `/login`, pressing **Enter** on a device-code prompt opens the verification URL and copies `userCode` by default. Set `openBrowserOnConfirm: false` or `copyCodeOnConfirm: false` to disable either action.

## OAuthCredentials

OAuth credentials persist to `~/.atomic/agent/auth.json` (Atomic also reads legacy `~/.pi/agent/auth.json` as a fallback):

```typescript
interface OAuthCredentials {
  /** Refresh token passed to refreshToken(). */
  refresh: string;

  /** Access token returned by getApiKey(). */
  access: string;

  /** Expiration timestamp in Unix milliseconds. */
  expires: number;

  /** Optional provider-specific metadata persisted with the tokens. */
  [key: string]: unknown;
}
```

## ProviderAliasConfig

Passed to `atomic.registerProviderAlias(config)` to create an account alias for an existing provider:

```typescript
interface ProviderAliasConfig {
  /**
   * Unique alias ID. Can't match an existing built-in, models.json,
   * or non-alias extension provider.
   */
  id: string;

  /** Optional display name shown in /login and /model. */
  name?: string;

  /** Registered source provider ID (can't be another alias). */
  provider: string;
}
```

## RefreshModelsContext

Passed to `refreshModels(context)` on both `ProviderConfig` and native `Provider` registrations:

```typescript
interface ModelsStoreEntry {
  /** Persisted models of every type (chat, image, classifier, compactor). */
  models: readonly AnyModel[];
  /** Optional Last-Modified Unix timestamp from the remote catalog. */
  lastModified?: number;
  /** Optional Unix timestamp of the last completed remote check. */
  checkedAt?: number;
  /** Optional opaque ETag validator echoed back as If-None-Match. */
  etag?: string;
}

interface ModelsPublication {
  /**
   * Persisted catalog entry for models-store.json.
   * Omit to leave storage unchanged; null deletes it.
   */
  persist?: ModelsStoreEntry | null;
  /** Optional synchronous callback to update provider-private catalog state. */
  update?: () => void;
}

interface RefreshModelsContext {
  /**
   * Effective configured credential (`ApiKeyCredential | OAuthCredential`).
   * OAuth tokens are refreshed before network access.
   */
  credential?: Credential;

  /**
   * Immutable provider-scoped catalog snapshot read from
   * models-store.json before this refresh.
   */
  stored?: Readonly<ModelsStoreEntry>;

  /**
   * Generation-checked catalog publication for native Provider registrations.
   */
  publish(publication: ModelsPublication): Promise<boolean>;

  /** False during offline or cache-only startup restoration. */
  allowNetwork: boolean;

  /** True if the caller asked to bypass freshness checks; false otherwise. */
  force?: boolean;

  /** Cancellation signal (always provided). */
  signal: AbortSignal;

  /** Effective base URL of the provider, including overrides. */
  baseUrl?: string;

  /**
   * Persists account metadata alongside a stored OAuth login or saved
   * API key during network refresh.
   */
  updateCredential?(
    update: (current: Credential) => Credential | undefined,
  ): Promise<void>;
}
```

## Image and classifier handlers

Implement these interfaces for `ProviderConfig.images` and `ProviderConfig.classifiers`:

```typescript
interface ProviderImages {
  /** Generates or edits images for the given model and context. */
  generateImages(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ImagesOptions,
  ): Promise<AssistantImages>;
}

interface ProviderClassifier {
  /** Evaluates typed classification questions for the given model and state. */
  classify(
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ClassifierOptions,
  ): Promise<ClassifierResult>;
}
```

## Native Provider registration

For full control over authentication flows, credential-scoped model filtering, deferred batch operations, and persisted catalog state, use a native `Provider<TApi>` object. Give it from `@bastani/atomic-ai` directly to `atomic.registerProvider(provider)`:

```typescript
/** At least one of `apiKey` or `oauth` is required. */
interface ProviderAuth {
  apiKey?: ApiKeyAuth;
  oauth?: OAuthAuth;
}

interface Provider<TApi extends Api = Api> {
  readonly id: string;
  readonly name: string;
  readonly baseUrl?: string;
  readonly headers?: ProviderHeaders;
  readonly auth: ProviderAuth;

  /** Gets the current synchronous chat model list. */
  getModels(): readonly Model<TApi>[];

  /** Gets all models across chat, image, classifier, and compactor types. */
  getAllModels?(): readonly AnyModel[];

  /** Restores stored catalogs and optionally refreshes from the network. */
  refreshModels?(context: RefreshModelsContext): Promise<void>;
  readonly refreshModelsAuth?: "credential" | "configured";

  /** Filters chat models for the active credential. */
  filterModels?(
    models: readonly Model<TApi>[],
    credential: Credential | undefined,
  ): readonly Model<TApi>[];

  /** Filters all model types for the active credential. */
  filterAllModels?(
    models: readonly AnyModel[],
    credential: Credential | undefined,
  ): readonly AnyModel[];

  /** Streams a normalized transcript using API-specific options. */
  stream<T extends TApi>(
    model: Model<T>,
    context: TranscriptContext,
    options?: ApiStreamOptions<T>,
  ): AssistantMessageEventStream;

  /** Streams a normalized transcript using provider-neutral options. */
  streamSimple(
    model: Model<TApi>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream;

  /** Fetches results for an asynchronous deferred batch request. */
  fetchDeferred?(
    model: Model<TApi>,
    handle: DeferredHandle,
    options?: DeferredFetchOptions,
  ): AssistantMessageEventStream;

  /** Cancels an in-progress deferred batch request. */
  cancelDeferred?(
    model: Model<TApi>,
    handle: DeferredHandle,
    options?: DeferredCancelOptions,
  ): Promise<void>;

  /** Generates or edits images for image models owned by this provider. */
  generateImages?(
    model: ImageModel<ImageApi>,
    context: ImagesContext,
    options?: ImagesOptions,
  ): Promise<AssistantImages>;

  /**
   * Evaluates classifier questions for classifier models owned by this
   * provider.
   */
  classify?(
    model: ClassifierModel<ClassifierApi>,
    context: ClassifierContext,
    options?: ClassifierOptions,
  ): Promise<ClassifierResult>;
}
```

Key auth interface details:

- **`ApiKeyAuth`:** Needs `name` and `resolve()`. These fields are optional:
  - `login()`. Omit it for ambient-only providers.
  - `check()`, an availability probe without side effects.
  - `borrowCredentialsFrom`, ordered provider IDs whose stored API keys this provider uses again.
- **`OAuthAuth`:** Requires `name`, `login()`, `refresh()`, and `toAuth()`, with optional `isSubscription`, `loginLabel`, `usesCallbackServer`, and `needsRefresh()`.
- **`Credential`:** The union of stored API-key credentials (`{ type: "api_key"; key?: string; env?: Record<string, string> }`) and stored OAuth credentials (`{ type: "oauth"; refresh: string; access: string; expires: number; [key: string]: unknown }`).
