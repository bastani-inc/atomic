---
title: "@bastani/atomic-ai"
sidebarTitle: "@bastani/atomic-ai"
description: "Call LLM providers through one unified TypeScript API for chat streaming, tool calling, image generation, classification, auth, and reasoning."
---

Use `@bastani/atomic-ai` to call large language model (LLM) providers through one TypeScript API. It has these features:

- Model catalogs, and automatic auth resolution.
- Token and cost tracking.
- Tool calling, image generation, and classification.
- JSON-serializable contexts for model handoffs during a session.

If you want a stateful agent loop that runs tools and manages turns automatically, see [`@bastani/atomic-agent-core`](/libraries/agent-core). If you want Atomic's full session runtime, built-in tools, compaction, and extensions, see [TypeScript SDK](/sdk). For all published packages and legacy import aliases inside extensions, see [Standalone libraries](/libraries).

## Before you begin

Make sure your environment meets these requirements:

- **Node.js 24.20 or later** (or a modern browser or worker bundler for client-side use).
- **An LLM provider API key** (for example, `OPENAI_API_KEY`) to run the quick start examples.

Inside an Atomic extension, import `@bastani/atomic-ai` directly without installing it because the host process provides it.

## Install the package

Install `@bastani/atomic-ai` with npm:

```bash
npm install @bastani/atomic-ai
```

The package exposes a minimal, side-effect-free root entry point plus focused subpaths:

- **Root `@bastani/atomic-ai`:** `createModels`, `createProvider`, `getApiKeyEnvVars`, `Type`/`Static`/`TSchema` (re-exported from TypeBox), thinking helpers (`DEFAULT_THINKING_BUDGETS`, `fittedThinkingBudget`, `thinkingBudgetForLevel`, `getSupportedThinkingLevels`, `clampThinkingLevel`), `OAuthRefreshRejectedError`, `GitHubCopilot*Error`, `cleanupSessionResources`, and `PI_AI_VERSION`. `PI_AI_VERSION` keeps its legacy `PI_` prefix intentionally, for compatibility.
- **Subpaths:** `@bastani/atomic-ai/models`, `@bastani/atomic-ai/providers/<provider>` (for any provider ID), `@bastani/atomic-ai/providers/all`, `@bastani/atomic-ai/api/<api-id>` (for any API ID), `@bastani/atomic-ai/utils/*`, `@bastani/atomic-ai/session-resources`, `@bastani/atomic-ai/bedrock-provider`, `@bastani/atomic-ai/lazy-bedrock-provider`, `@bastani/atomic-ai/oauth`, `@bastani/atomic-ai/bun-oauth`, `@bastani/atomic-ai/lazy-oauth`, and `@bastani/atomic-ai/compat`.

## Quick start

Export `OPENAI_API_KEY`, then build a `Models` collection and run a streaming or non-streaming request. `builtinModels()` registers every built-in provider; apps optimizing bundle size register individual provider factories instead (see [Provider factories](#provider-factories) and [Bundle and tree-shake](#bundling-and-tree-shaking)).

### Stream with tool calls

The following example does these steps:

1. It registers built-in providers.
2. It streams a response with a `get_time` tool.
3. It runs the tool call, and sends the tool result back.
4. It shows token usage and cost.

```typescript
import { Type, type Context, type Tool } from "@bastani/atomic-ai";
import { builtinModels } from "@bastani/atomic-ai/providers/all";

const models = builtinModels();

const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model not found");

const tools: Tool[] = [
  {
    name: "get_time",
    description: "Get the current time",
    parameters: Type.Object({
      timezone: Type.Optional(
        Type.String({
          description: "Optional IANA timezone, for example America/New_York",
        }),
      ),
    }),
  },
];

const context: Context = {
  systemPrompt: "You are a helpful assistant.",
  messages: [
    { role: "user", content: "What time is it?", timestamp: Date.now() },
  ],
  tools,
};

// Auth resolves through the provider (OPENAI_API_KEY from the environment).
const stream = models.stream(model, context);

for await (const event of stream) {
  switch (event.type) {
    case "start":
      console.log(`Starting with ${event.partial.model}`);
      break;
    case "text_start":
      console.log("\n[Text started]");
      break;
    case "text_delta":
      process.stdout.write(event.delta);
      break;
    case "text_end":
      console.log("\n[Text ended]");
      break;
    case "thinking_start":
      console.log("[Model is thinking...]");
      break;
    case "thinking_delta":
      process.stdout.write(event.delta);
      break;
    case "thinking_end":
      console.log("[Thinking complete]");
      break;
    case "toolcall_start":
      console.log(`\n[Tool call started: index ${event.contentIndex}]`);
      break;
    case "toolcall_delta": {
      const partialCall = event.partial.content[event.contentIndex];
      if (partialCall?.type === "toolCall") {
        console.log(`[Streaming args for ${partialCall.name}]`);
      }
      break;
    }
    case "toolcall_end":
      console.log(`\nTool called: ${event.toolCall.name}`);
      console.log(`Arguments: ${JSON.stringify(event.toolCall.arguments)}`);
      break;
    case "done":
      console.log(`\nFinished: ${event.reason}`);
      break;
    case "error":
      console.error(`Error: ${event.error.errorMessage}`);
      break;
  }
}

const finalMessage = await stream.result();
context.messages.push(finalMessage);

const toolCalls = finalMessage.content.filter(
  (block) => block.type === "toolCall",
);
for (const call of toolCalls) {
  const timeZone =
    typeof call.arguments.timezone === "string"
      ? call.arguments.timezone
      : "UTC";
  const result =
    call.name === "get_time"
      ? new Date().toLocaleString("en-US", {
          timeZone,
          dateStyle: "full",
          timeStyle: "long",
        })
      : "Unknown tool";

  context.messages.push({
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: result }],
    isError: false,
    timestamp: Date.now(),
  });
}

if (toolCalls.length > 0) {
  const continuation = await models.complete(model, context);
  context.messages.push(continuation);
  console.log("After tool execution:", continuation.content);
}

const { input, output, cost } = finalMessage.usage;
console.log(`Total tokens: ${input} in, ${output} out`);
console.log(`Cost: $${cost.total.toFixed(4)}`);
```

### Run a non-streaming completion

Use `models.complete()` when you want the final `AssistantMessage` without iterating over streaming events:

```typescript
import { type Context } from "@bastani/atomic-ai";
import { builtinModels } from "@bastani/atomic-ai/providers/all";

const models = builtinModels();
const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model not found");

const context: Context = {
  systemPrompt: "You are a concise assistant.",
  messages: [
    {
      role: "user",
      content: "Summarize HTTP 429 in one sentence.",
      timestamp: Date.now(),
    },
  ],
};

const response = await models.complete(model, context);

for (const block of response.content) {
  if (block.type === "text") {
    console.log(block.text);
  } else if (block.type === "toolCall") {
    console.log(`Tool: ${block.name}(${JSON.stringify(block.arguments)})`);
  }
}
```

Confirm that running the script prints a one-sentence summary of HTTP 429 without errors. Snippets throughout the rest of this page assume a `models` collection configured with the relevant providers.

`usage.cost.total` holds the best available total cost. `usage.cost.totalFromProvider` is `true` when `usage.cost.total` comes directly from provider billing. An example is OpenRouter chat responses, with the OpenRouter fee and the upstream Bring Your Own Key (BYOK) inference cost. It is `false`, or omitted, when the total is an estimate from catalog rates. The `input`, `output`, `cacheRead`, and `cacheWrite` breakdown fields remain catalog estimates and might not sum to a provider-reported total.

## Supported providers

The chat catalog includes only models that support tool calling (function calling). Image and classifier catalogs track their own operation-specific capabilities.

The following providers ship built in:

- **OpenAI:**
  - `openai`: API key, or Sign in with ChatGPT OAuth.
  - `openai-api` (`openaiApiProvider()`): API key only. As a result, API billing stays separate from ChatGPT OAuth.
  - `openai-images` and `openai-decisions`: they share OpenAI API keys.
- **OpenAI Codex:** ChatGPT subscription through OAuth.
- **Anthropic:** `anthropic` (API key, bearer token, workload identity federation, or Claude Pro/Max OAuth) and `anthropic-api` (`anthropicApiProvider()`, API-key-only so API billing stays separate from Claude Pro/Max OAuth).
- **Google:**
  - `google`: Gemini API key.
  - `google-decisions` (`googleDecisionsProvider()`): the Gemini Decisions classifier. It shares the `google` API key.
  - `google-images` (`googleImagesProvider()`): the Nano Banana image models. It shares the `google` API key.
- **Vertex AI:** Gemini models through Google Cloud Vertex AI.
- **Azure:** Azure OpenAI Responses and Microsoft Foundry Chat Completions.
- **Amazon Bedrock:** AWS Converse streaming models.
- **GitHub Copilot:** Token or OAuth subscription.
- **OpenRouter:** API key or OAuth Proof Key for Code Exchange (PKCE) (chat, image, and classifier models).
- **Vercel AI Gateway:** Chat and classifier models.
- **Cloudflare AI Gateway** and **Cloudflare Workers AI** (chat and classifier models).
- **TypeSafe:** System One classifier API.
- **xAI:** API key or SuperGrok/X Premium OAuth.
- **Meta:** API key or Meta Muse subscription OAuth (OpenAI Responses-compatible API).
- **Kimi For Coding:** API key or Kimi Code subscription OAuth.
- **Mistral**, **DeepSeek**, **Groq**, **Cerebras**, **Fireworks** (OpenAI- and Anthropic-compatible APIs), **Together AI**, **Baseten**, **Hugging Face**, **NVIDIA NIM**, **Ant Ling**, and **Morph** (compaction API).
- **OpenCode Zen** and **OpenCode Go.**
- **ZAI Coding Plan**, **MiniMax**, and **Moonshot AI** (each with separate global and China providers).
- **Qwen Token Plan:** Separate Team and Individual providers, each with global and China variants.
- **Xiaomi MiMo:** API billing endpoint plus separate Token Plan providers for `cn`, `ams`, and `sgp` regions.
- **Any OpenAI-compatible API:** Ollama, vLLM, LM Studio, and custom gateways through `createProvider()`.

## Providers and models

A **provider** is the runtime unit that owns its model catalog, auth (API key resolution and OAuth flows), and stream behavior. A `Models` collection holds registered providers and routes each request to the provider that owns the model.

Providers share **API implementations** (the wire protocols): Anthropic models use `anthropic-messages`, OpenAI uses `openai-responses`, and xAI, Groq, Cerebras, OpenRouter, and most others share `openai-completions`. Mixed-API providers such as Azure, GitHub Copilot, and OpenCode Zen dispatch per model.

### Provider factories

To keep bundles small, import only the provider factories you need so your bundle includes only their catalogs:

```typescript
import { createModels } from "@bastani/atomic-ai";
import {
  amazonBedrockProvider,
} from "@bastani/atomic-ai/providers/amazon-bedrock";
import { anthropicProvider } from "@bastani/atomic-ai/providers/anthropic";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";
import { openrouterProvider } from "@bastani/atomic-ai/providers/openrouter";

const models = createModels();
models.setProvider(anthropicProvider());
models.setProvider(openrouterProvider());
models.setProvider(openaiProvider());
models.setProvider(amazonBedrockProvider());
```

Each provider factory imports its own model catalog and a lazy API wrapper without pulling in other providers. With bundler code splitting, provider SDK packages (`@anthropic-ai/sdk`, `openai`, `@google/genai`, and others) stay in lazy chunks loaded on the first request to that API.

For a minimal collection without TypeBox, built-in catalogs, or provider SDKs, import `createModels` and `createProvider` from `@bastani/atomic-ai/models` and import provider factories separately.

### Register all built-in providers

To register all built-in providers at the same time, call `builtinModels()`. It accepts the same `credentials`, `authContext`, `identity`, and `modelsStore` options as `createModels()`. To get the provider array directly, call `builtinProviders()`:

```typescript
import { builtinModels } from "@bastani/atomic-ai/providers/all";

const models = builtinModels();
```

### Query models

Model reads are synchronous and return the last-known lists from registered providers:

```typescript
// Registered Provider objects and single-provider lookup
const providers = models.getProviders();
const provider = models.getProvider("anthropic");

// Every chat model across providers
const all = models.getModels();
const anthropicModels = models.getModels("anthropic");
const model = models.getModel("anthropic", "claude-sonnet-4-6");

for (const m of anthropicModels) {
  console.log(`${m.id}: ${m.name}`);
  console.log(`  API: ${m.api}`);
  console.log(`  Context: ${m.contextWindow} tokens`);
  console.log(`  Vision: ${m.input.includes("image")}`);
  console.log(`  Reasoning: ${m.reasoning}`);
}
```

The unqualified methods `getModels()`, `getModel()`, and `getAvailable()` return chat models (`Model<Api>`) for `stream()`. Use the `*OfType` methods for a specific model type, and `getAllModels()` or `getAllAvailable()` for mixed `AnyModel` lists:

```typescript
const images = models.getModelsOfType("image", "openrouter");
const flux = models.getModelOfType(
  "image",
  "openrouter",
  "black-forest-labs/flux.2-pro",
);
const jev = models.getModelOfType("classifier", "typesafe", "jev-latest");
const availableImages = await models.getAvailableOfType("image");
const everything = models.getAllModels(); // AnyModel[]
```

The `type` of each model decides which operation accepts it:

- Chat models (`type` omitted or `"chat"`) run with `stream()`.
- `"image"` models run with `generateImages()`.
- `"classifier"` models run with `classify()`.
- `"compactor"` models are dedicated remote compaction endpoints, such as Morph. Chat selection excludes them.

To narrow mixed lists, use `isModelType()`. To read the effective type, use `getModelType()`. Do not check `model.type` directly:

```typescript
import { isModelType } from "@bastani/atomic-ai";

for (const entry of models.getAllModels()) {
  if (isModelType(entry, "image")) {
    // entry is narrowed to ImageModel<ImageApi>
  }
}
```

Model IDs are unique within each provider and type; one upstream model can have separate entries for chat, image, or classification. Dynamically looked-up chat models have type `Model<Api>`; narrow with `hasApi()` when you need API-specific option typing:

```typescript
import { hasApi } from "@bastani/atomic-ai";

const haiku = models.getModel("anthropic", "claude-haiku-4-5");
if (haiku && hasApi(haiku, "anthropic-messages")) {
  // haiku is Model<"anthropic-messages"> with full AnthropicOptions typing
  models.stream(haiku, context, {
    thinkingEnabled: true,
    thinkingBudgetTokens: 2048,
  });
}
```

### Read static catalogs directly

To read the generated built-in catalogs with literal provider and model ID autocomplete without creating a `Models` collection, import the static getters from `@bastani/atomic-ai/providers/all`:

```typescript
import {
  getAllBuiltinModels,
  getBuiltinClassifierModel,
  getBuiltinClassifierModels,
  getBuiltinImageModel,
  getBuiltinImageModels,
  getBuiltinModel,
  getBuiltinModels,
  getBuiltinProviders,
} from "@bastani/atomic-ai/providers/all";

// Typed as Model<"openai-responses">
const mini = getBuiltinModel("openai", "gpt-4o-mini");
const flux = getBuiltinImageModel("openrouter", "black-forest-labs/flux.2-pro");
const jev = getBuiltinClassifierModel("typesafe", "jev-latest");
const providers = getBuiltinProviders();
const openrouterChat = getBuiltinModels("openrouter");
const openrouterImages = getBuiltinImageModels("openrouter");
const typesafeClassifiers = getBuiltinClassifierModels("typesafe");
const openrouterAll = getAllBuiltinModels("openrouter");
```

### Refresh dynamic providers

Providers backed by live endpoints (such as `llama.cpp` or a live OpenRouter listing) refresh asynchronously while keeping synchronous reads fast:

```typescript
// getModels() returns the last-known list (empty before the first refresh)
await models.refresh({ providers: ["llamacpp"] }); // Refresh one provider
await models.refresh(); // Refresh all providers concurrently, best-effort
const fresh = models.getModel("llamacpp", "qwen3-30b");
```

Static built-in providers treat `refresh()` as a no-op. See [Build a custom provider](#createprovider) to implement a dynamic provider.

## Authentication and request headers

Each provider owns its auth. This covers stored credentials, environment variables, and ambient cloud identities, such as AWS profiles and Google Application Default Credentials (ADC). It also covers OAuth sign-in and refresh flows.

### How auth resolves

When you call `models.stream()` or `models.complete()`, the collection resolves auth through the owning provider and merges it into the request. Explicit per-request `apiKey` values always take precedence:

```typescript
// Resolved through the provider (stored credential, env var, or OAuth token)
await models.complete(model, context);

// Explicit apiKey overrides provider resolution
await models.complete(model, context, { apiKey: "API_KEY" });
```

Replace the following:

- `API_KEY`: your provider API key.

To examine auth resolution without an LLM request, call `models.getAuth()` with a provider ID or a `Model`. If you give a model, it also merges static `model.headers`:

```typescript
const providerAuth = await models.getAuth(model.provider);
const modelAuth = await models.getAuth(model);

if (modelAuth) {
  // Source label, for example "ANTHROPIC_API_KEY" or "OAuth"
  console.log(`Configured from ${modelAuth.source}`);
  // Provider auth headers merged with model.headers
  console.log(modelAuth.auth.headers);
} else {
  console.log("Not configured");
}
```

`getAuth()` refreshes expired OAuth tokens when needed and can return auth-derived `apiKey`, `headers`, or `baseUrl`. It resolves `undefined` for unconfigured providers. On failure, it rejects with `ModelsError`:

- `"oauth"` when token refresh fails. It keeps the stored credential for a new authentication.
- `"auth"` for key resolution or credential-store errors.

Streaming calls report the same failures as stream `error` events.

A provider can reuse another provider's stored API key instead of requiring a separate sign-in by listing provider IDs in `ApiKeyAuth.borrowCredentialsFrom` or using `sharedApiKeyAuth(name, envVars, providerIds)`. Borrowing skips stored OAuth credentials and falls back to environment variables when no stored key qualifies. The following built-in providers borrow API keys:

- `openai-images` and `openai-decisions` borrow from `["openai-api", "openai"]`, then fall back to `OPENAI_API_KEY`.
- `google-decisions` and `google-images` borrow from `["google"]`, then fall back to `GEMINI_API_KEY` and `GOOGLE_API_KEY`.

`getAuth()`, `checkAuth()`, `getAvailable()`, `login()`, and `logout()` accept optional cancellation signals and remain unbounded when omitted. Provider `login`, `ApiKeyAuth.check`, `ApiKeyAuth.resolve`, and `OAuthAuth.refresh` implementations always receive a concrete `AbortSignal` and must honor it for blocking work.

### Transform request headers

All `Models` request methods accept a `Models`-only `transformHeaders` callback. These methods are `stream()`, `complete()`, `streamSimple()`, `completeSimple()`, `fetchDeferred()`, `cancelDeferred()`, `generateImages()`, and `classify()`. The callback runs one time after provider auth, `model.headers`, and explicit `options.headers` merge, immediately before provider dispatch:

```typescript
const response = await models.completeSimple(model, context, {
  headers: { "X-Client": "my-app" },
  transformHeaders: async (headers) => ({
    ...headers,
    "X-Request-ID": crypto.randomUUID(),
  }),
});
```

Headers merge case-insensitively in this exact order:

```text
provider auth headers -> model.headers -> explicit options.headers
  -> transformHeaders -> provider request
```

If you return `null` for a header, it suppresses lower-level defaults that support deletion, also `model.headers`. If you omit a key from the object that `transformHeaders` returns, `model.headers` stays intact when the provider adapter dispatches the request. Use `transformHeaders` instead of calling `getAuth(model)` before streaming so auth resolves only once.

### Inspect resolved request auth

To inspect the resolved auth options for a request without modifying the request, pass `observeRequestAuth`. Every `Models` request method accepts `observeRequestAuth`, including `classify()` and `generateImages()`. The callback runs one time, after `transformHeaders`. It gets copies of the resolved `apiKey`, `headers`, and `env`. `headers` are the assembled request headers merged over `model.headers`, not wire headers that provider adapters add later. Mutating those copies does not change the outgoing request.

For example, use `observeRequestAuth` to give the resolved credentials to an error redactor before you log or show provider failures. Redaction must cover credential headers, `env` secrets, and encoded forms such as URL-encoded or JSON-escaped values. An exact `apiKey` match is not sufficient:

```typescript
import type { ModelsRequestAuth } from "@bastani/atomic-ai";

let sent: ModelsRequestAuth = {};
const result = await models.classify(classifierModel, classifierContext, {
  observeRequestAuth: (auth) => {
    sent = auth;
  },
});
if (result.errorMessage) {
  reportError(redactRequestError(result.errorMessage, sent));
}
```

### Set client identity and attribution

Use `identity` on `createModels()` (as a default) or per request (overriding field by field) to control how requests identify your app to providers:

```typescript
const models = createModels({
  identity: {
    userAgent: "detailed",
    version: "2.1.0",
    attribution: {
      name: "my-app",
      url: "https://my-app.example",
      categories: ["cloud-agent"],
    },
  },
});

// Disable attribution for a single request
await models.completeSimple(model, context, {
  identity: { attribution: null },
});
```

`identity` accepts three fields:

- **`userAgent`:** `"detailed"` (default) sends `atomic/<version> (<platform>; <runtime>; <arch>)`, `"short"` sends `atomic`, and `{ custom: "my-app/1.0" }` sends your custom string. On Bedrock, this value appends to the AWS SDK user agent.
- **`version`:** Version included in the detailed `User-Agent`. Defaults to the `@bastani/atomic-ai` package version.
- **`attribution`:** Absent (default) or `null` sends no attribution headers (`null` suppresses an inherited default). Passing `{ name, url, categories? }` sets provider-specific headers:
  - OpenRouter: `HTTP-Referer`, `X-OpenRouter-Title`, and comma-separated `X-OpenRouter-Categories`.
  - NVIDIA NIM: `X-BILLING-INVOKE-ORIGIN` (first letter capitalized).
  - OpenCode: `x-opencode-client`.

`ATOMIC_ATTRIBUTION` is Atomic's own attribution (`{ name: "Atomic", url: "https://github.com/bastani-inc/atomic", categories: ["cli-agent"] }`). Pass your own app's attribution instead.

Identity headers take lower precedence than provider, model, and explicit request headers, so configured headers win and a `null` request header removes an identity header. Providers that mandate a fixed identity (such as GitHub Copilot and Anthropic OAuth) keep their own identity. Use `withClientIdentity(models, identity)` to wrap an existing `Models` or `MutableModels` instance with layered identity defaults.

### Persist credentials with `CredentialStore`

Stored interactive API keys and OAuth tokens live in a `CredentialStore`, holding one type-tagged credential per provider. `@bastani/atomic-ai` defaults to an in-memory store; pass a persistent store to `createModels()` or `builtinModels()`:

```typescript
import { createModels, type CredentialStore } from "@bastani/atomic-ai";

const models = createModels({ credentials: myFileBackedStore });
```

`CredentialStore` defines four methods. Each method accepts optional cancellation:

- `read(providerId)`.
- `list()`: only non-secret `{ providerId, type }` metadata. It never resolves secrets or key commands.
- `modify(providerId, fn)`: serialized read-modify-write.
- `delete(providerId)`.

OAuth refreshes run in `modify()`. As a result, concurrent requests and processes cannot refresh rotated tokens two times. A stored credential owns its provider. Environment variables apply only when nothing is stored. A failed OAuth refresh never silently falls back to an environment key.

API-key credentials match Atomic's `auth.json` discriminator and can bundle provider-scoped environment values:

```typescript
const credential = {
  type: "api_key",
  key: "API_KEY",
  env: {
    CLOUDFLARE_ACCOUNT_ID: "ACCOUNT_ID",
    CLOUDFLARE_GATEWAY_ID: "GATEWAY_ID",
  },
} as const;
```

Replace the following:

- `API_KEY`: your provider API key.
- `ACCOUNT_ID`: your Cloudflare account ID.
- `GATEWAY_ID`: your Cloudflare AI Gateway ID.

### Environment variables

Built-in providers read these environment variables in Node.js (in browsers, pass `apiKey` or a `CredentialStore`):

| Provider | Environment variable(s) |
| --- | --- |
| OpenAI (plus `openai-api`, `openai-images`, `openai-decisions`) | `OPENAI_API_KEY` |
| Ant Ling | `ANT_LING_API_KEY` |
| Azure | `AZURE_OPENAI_API_KEY` plus `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`. Optional: `AZURE_OPENAI_API_VERSION` (default `v1`), `AZURE_OPENAI_DEPLOYMENT_NAME_MAP`. |
| Anthropic (`anthropic`, `anthropic-api`) | `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, or workload identity federation (`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, plus optional `ANTHROPIC_SERVICE_ACCOUNT_ID`, `ANTHROPIC_WORKSPACE_ID`). `anthropic-api` uses `ANTHROPIC_API_KEY` only. |
| TypeSafe | `TYPESAFE_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| NVIDIA NIM | `NVIDIA_API_KEY` |
| Google | `GEMINI_API_KEY` (`google-decisions` and `google-images` borrow from `google`, then check `GEMINI_API_KEY` and `GOOGLE_API_KEY`) |
| Vertex AI | `GOOGLE_CLOUD_API_KEY`, or `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) plus `GOOGLE_CLOUD_LOCATION` and ADC |
| Mistral | `MISTRAL_API_KEY` |
| Groq | `GROQ_API_KEY` |
| Cerebras | `CEREBRAS_API_KEY` |
| Cloudflare AI Gateway | `CLOUDFLARE_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_GATEWAY_ID` |
| Cloudflare Workers AI | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |
| xAI | `XAI_API_KEY` |
| Fireworks | `FIREWORKS_API_KEY` |
| Together AI | `TOGETHER_API_KEY` |
| Baseten | `BASETEN_API_KEY` |
| OpenRouter | `OPENROUTER_API_KEY` |
| Vercel AI Gateway | `AI_GATEWAY_API_KEY` |
| ZAI Coding Plan (Global / China) | `ZAI_API_KEY` / `ZAI_CODING_CN_API_KEY` |
| MiniMax (Global / China) | `MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY` |
| Moonshot AI (Global / China) | `MOONSHOT_API_KEY` |
| Morph | `MORPH_API_KEY` |
| Hugging Face | `HF_TOKEN` |
| OpenCode Zen / OpenCode Go | `OPENCODE_API_KEY` |
| Kimi For Coding | `KIMI_API_KEY` |
| Meta | `META_API_KEY` |
| Qwen Token Plan (Team / Individual, Global) | `QWEN_TOKEN_PLAN_TEAM_API_KEY` or `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` (each falls back to `QWEN_TOKEN_PLAN_API_KEY`) |
| Qwen Token Plan (Team / Individual, China) | `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY` or `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY` (each falls back to `QWEN_TOKEN_PLAN_CN_API_KEY`) |
| Xiaomi MiMo (API billing) | `XIAOMI_API_KEY` |
| Xiaomi MiMo Token Plan (`cn` / `ams` / `sgp`) | `XIAOMI_TOKEN_PLAN_CN_API_KEY` / `XIAOMI_TOKEN_PLAN_AMS_API_KEY` / `XIAOMI_TOKEN_PLAN_SGP_API_KEY` |
| GitHub Copilot | `COPILOT_GITHUB_TOKEN` |

Amazon Bedrock resolves ambient AWS credentials (`AWS_PROFILE`, access key pairs, `AWS_BEARER_TOKEN_BEDROCK`, Amazon Elastic Container Service (ECS) task roles, and web identity tokens). Vertex AI resolves either an explicit API key or gcloud ADC plus project and location.

To find these names in code, call `getApiKeyEnvVars(providerId)`. It returns the variables from which a built-in provider reads its API key, in the order that it reads them. For an unknown provider ID, or a provider that reads none, it returns `undefined`. A provider that also accepts ambient credentials returns only its API key variables. It never reads their values:

```typescript
import { getApiKeyEnvVars } from "@bastani/atomic-ai";

getApiKeyEnvVars("openai"); // ["OPENAI_API_KEY"]
// undefined: Bedrock uses ambient AWS credentials
getApiKeyEnvVars("amazon-bedrock");
// ["GOOGLE_CLOUD_API_KEY"]: Application Default Credentials aren't listed
getApiKeyEnvVars("google-vertex");
```

### Override environment variables per request

Pass `env` in stream options to scope provider configuration to one request. Values in `env` override process environment variables for provider auth and configuration. Examples are Cloudflare account/gateway IDs, Azure OpenAI settings, Vertex project/location, Bedrock settings, `ATOMIC_CACHE_RETENTION` / legacy `PI_CACHE_RETENTION`, and `HTTP_PROXY` / `HTTPS_PROXY`:

```typescript
const model = models.getModel(
  "cloudflare-ai-gateway",
  "workers-ai/@cf/moonshotai/kimi-k2.6",
);
if (!model) throw new Error("Model not found");

const response = await models.complete(model, context, {
  env: {
    CLOUDFLARE_API_KEY: "CLOUDFLARE_API_KEY",
    CLOUDFLARE_ACCOUNT_ID: "ACCOUNT_ID",
    CLOUDFLARE_GATEWAY_ID: "GATEWAY_ID",
  },
});
```

Replace the following:

- `CLOUDFLARE_API_KEY`: your Cloudflare API token.
- `ACCOUNT_ID`: your Cloudflare account ID.
- `GATEWAY_ID`: your Cloudflare AI Gateway ID.

## Tools and streaming events

`@bastani/atomic-ai` defines tool parameters with TypeBox (plain JSON Schema objects that serialize cleanly across processes) and streams partial tool-call arguments progressively.

### Define tools

Use `Type` and `StringEnum` to define typed tool parameter schemas. For Google API compatibility, use `StringEnum`, not `Type.Enum`. `Type.Enum` emits `anyOf`/`const` patterns that Google rejects:

```typescript
import { StringEnum, Type, type Tool } from "@bastani/atomic-ai";

const weatherTool: Tool = {
  name: "get_weather",
  description: "Get current weather for a location",
  parameters: Type.Object({
    location: Type.String({ description: "City name or coordinates" }),
    units: StringEnum(["celsius", "fahrenheit"], { default: "celsius" }),
  }),
};

const bookMeetingTool: Tool = {
  name: "book_meeting",
  description: "Schedule a meeting",
  parameters: Type.Object({
    title: Type.String({ minLength: 1 }),
    startTime: Type.String({ format: "date-time" }),
    endTime: Type.String({ format: "date-time" }),
    attendees: Type.Array(Type.String({ format: "email" }), { minItems: 1 }),
  }),
};
```

### Enable constrained sampling

Tools can opt in to provider-side constrained sampling:

- **JSON-schema strict mode:**
  - `strict: "prefer"` enables provider-side strict enforcement when it is supported. If not, it falls back to normal tool calling.
  - `strict: "require"` fails the request if the model or provider cannot enforce it.
  - `constrainedSampling: false` opts out explicitly.
- **Supported providers:** OpenAI, Anthropic, capable Amazon Bedrock Converse models (`compat.supportsStrictMode`), and Mistral. Also Gemini 3 tool calls on Google Generative AI and Vertex AI. These use `VALIDATED` function-calling mode, or `ANY` when requested. Earlier Gemini versions fall back under `"prefer"`, and reject `"require"`.

The following example enables preferred strict JSON-schema enforcement:

```typescript
const strictTool: Tool = {
  name: "edit_file",
  description: "Edit a file",
  parameters: Type.Object(
    { path: Type.String(), content: Type.String() },
    { additionalProperties: false },
  ),
  constrainedSampling: { type: "json_schema", strict: "prefer" },
};
```

OpenAI Responses and Chat Completions also support grammar-constrained custom tools with OpenAI Lark or regex variants. If both are given, Lark has priority. When they are not supported, normal function tools are the fallback.

`compat.supportsOpenAIGrammarTools` controls grammar tool support. The generated catalog enables it for GPT-5+ models on endpoints that pass custom tools through: OpenAI, OpenAI Codex, Azure OpenAI Responses, GitHub Copilot, OpenCode, and Cloudflare AI Gateway. It is off on gateways that rewrite schemas, such as OpenRouter. Native grammar tools require an object schema with one required string property:

```typescript
const patchTool: Tool = {
  name: "apply_patch",
  description: "Apply a patch",
  parameters: Type.Object(
    { input: Type.String() },
    { additionalProperties: false },
  ),
  constrainedSampling: {
    type: "grammar",
    variants: {
      openai_lark: "start: /.+/s",
    },
  },
};
```

### Handle tool calls and return results

Inspect `toolCall` blocks in the assistant response, run your tools, and append `toolResult` messages (which can include both text and base64 images for vision models):

```typescript
import { readFileSync } from "node:fs";

const context: Context = {
  messages: [
    {
      role: "user",
      content: "What is the weather in London?",
      timestamp: Date.now(),
    },
  ],
  tools: [weatherTool],
};

const response = await models.complete(model, context);

for (const block of response.content) {
  if (block.type === "toolCall") {
    const result = await executeWeatherApi(block.arguments);
    context.messages.push({
      role: "toolResult",
      toolCallId: block.id,
      toolName: block.name,
      content: [{ type: "text", text: JSON.stringify(result) }],
      isError: false,
      timestamp: Date.now(),
    });
  }
}

// Tool results can also return images for vision-capable models
const imageBuffer = readFileSync("chart.png");
context.messages.push({
  role: "toolResult",
  toolCallId: "tool_xyz",
  toolName: "generate_chart",
  content: [
    { type: "text", text: "Generated chart showing temperature trends" },
    {
      type: "image",
      data: imageBuffer.toString("base64"),
      mimeType: "image/png",
    },
  ],
  isError: false,
  timestamp: Date.now(),
});
```

### Stream partial tool-call arguments

During streaming, `toolcall_delta` events parse partial JSON progressively so you can update your UI before full arguments arrive:

```typescript
const stream = models.stream(model, context);

for await (const event of stream) {
  if (event.type === "toolcall_delta") {
    const toolCall = event.partial.content[event.contentIndex];
    if (toolCall?.type === "toolCall" && toolCall.arguments) {
      // Check fields defensively because partial arguments might be incomplete
      if (toolCall.name === "write_file" && toolCall.arguments.path) {
        console.log(`Writing to: ${toolCall.arguments.path}`);
        if (typeof toolCall.arguments.content === "string") {
          console.log(
            `Preview: ${toolCall.arguments.content.substring(0, 100)}...`,
          );
        }
      }
    }
  }

  if (event.type === "toolcall_end") {
    // Arguments are complete here, though not yet validated
    console.log(
      `Tool completed: ${event.toolCall.name}`,
      event.toolCall.arguments,
    );
  }
}
```

Keep these partial-argument behaviors in mind:

- Fields, nested objects, arrays, and strings can be partial or truncated during `toolcall_delta`. Always check field presence and type before reading.
- `arguments` is at least `{}` and never `undefined`.
- Google models do not stream function calls incrementally; they emit a single `toolcall_delta` event with the complete arguments.

### Validate tool arguments

When building your own tool loop, validate every tool call with `validateToolCall()` before running it so invalid arguments return cleanly to the model:

```typescript
import { validateToolCall, type Tool } from "@bastani/atomic-ai";

const tools: Tool[] = [weatherTool, bookMeetingTool];
const stream = models.stream(model, { messages, tools });

for await (const event of stream) {
  if (event.type === "toolcall_end") {
    const toolCall = event.toolCall;
    try {
      const validatedArgs = validateToolCall(tools, toolCall);
      const result = await runTool(toolCall.name, validatedArgs);
      context.messages.push({
        role: "toolResult",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: false,
        timestamp: Date.now(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      context.messages.push({
        role: "toolResult",
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        content: [{ type: "text", text: message }],
        isError: true,
        timestamp: Date.now(),
      });
    }
  }
}
```

### Streaming event reference

Successful generation emits `start -> updates* -> done`, and failures after generation starts emit `start -> updates* -> error`. Request setup failures before generation starts emit only `error`; `done` and update events never appear before `start`. Tool-call arguments at `toolcall_start` are provider-specific, with subsequent JSON updates arriving in `toolcall_delta`.

The following table lists every `AssistantMessageEvent` type:

| Event type | Description | Key properties |
| --- | --- | --- |
| `start` | Stream begins | `partial`: Initial assistant message |
| `text_start` | Text block starts | `contentIndex`: Position in `content` |
| `text_delta` | Text chunk arrives | `delta`: Appended text, `contentIndex`: Position |
| `text_end` | Text block finishes | `content`: Full text, `contentIndex`: Position |
| `thinking_start` | Thinking block starts | `contentIndex`: Position in `content` |
| `thinking_delta` | Thinking chunk arrives | `delta`: Appended text, `contentIndex`: Position |
| `thinking_end` | Thinking block finishes | `content`: Full thinking, `contentIndex`: Position |
| `toolcall_start` | Tool call starts | `contentIndex`: Position in `content` |
| `toolcall_delta` | Tool arguments stream | `delta`: JSON chunk, `partial.content[contentIndex].arguments`: Partial parsed args |
| `toolcall_end` | Tool call finishes | `toolCall`: Complete tool call with `id`, `name`, and `arguments` |
| `done` | Stream finishes | `reason`: Stop reason (`"stop"`, `"length"`, `"toolUse"`, or `"deferred"`), `message`: Final assistant message |
| `error` | Error or cancellation | `reason`: `"error"` or `"aborted"`, `error`: Assistant message with partial content |

Events for different content blocks are not guaranteed to arrive contiguously (for example, `text_start`, `text_delta`, `toolcall_start`, `text_delta`, `toolcall_delta` can interleave). Always key each delta and end event by `contentIndex`.

## Send image input {#image-input}

Vision-capable models accept base64 image blocks in user and tool-result messages. Check `model.input.includes("image")` first; non-vision models ignore image blocks:

```typescript
import { readFileSync } from "node:fs";

const model = models.getModel("openai", "gpt-4o-mini");
if (!model) throw new Error("Model not found");

if (model.input.includes("image")) {
  const base64Image = readFileSync("diagram.png").toString("base64");
  const response = await models.complete(model, {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is in this image?" },
          { type: "image", data: base64Image, mimeType: "image/png" },
        ],
        timestamp: Date.now(),
      },
    ],
  });

  for (const block of response.content) {
    if (block.type === "text") console.log(block.text);
  }
}
```

## Image generation

Image models live in the same `Models` collection and on the same `Provider` as chat models, sharing provider auth. They have `type: "image"` (`ImageModel`) and run through `models.generateImages()`, which returns `AssistantImages`. Never pass an `ImageModel` to `stream()`, which rejects it. Built-in image generation ships on `openrouter`, `openai-images`, and `google-images`.

### Generate images

Find an image model with `getModelOfType("image", ...)`. Give text blocks, and optionally input image blocks, to `generateImages()`:

```typescript
import { builtinModels } from "@bastani/atomic-ai/providers/all";

const models = builtinModels();
const model = models.getModelOfType(
  "image",
  "openrouter",
  "google/gemini-2.5-flash-image",
);
if (!model) throw new Error("Image model not found");

// Auth resolves through the provider (OPENROUTER_API_KEY); explicit apiKey wins
const result = await models.generateImages(model, {
  input: [
    {
      type: "text",
      text: "Generate a red circle on a plain white background.",
    },
  ],
});

for (const block of result.output) {
  if (block.type === "text") {
    console.log(block.text);
  } else if (block.type === "image") {
    console.log(block.mimeType, block.data.substring(0, 32));
  }
}
```

`generateImages()` never rejects on failure: unknown providers, unconfigured auth, missing image implementations, and provider errors return an `AssistantImages` with `stopReason: "error"`. Outputs in `AssistantImages.output` can include both `ImageContent` and `TextContent` blocks, and calls accept common options (`apiKey`, `signal`, `headers`, `onPayload`, `onResponse`). Check `model.input` and `model.output` to see whether a model accepts input images or returns text alongside images.

To edit an existing image, include an image block alongside your text prompt:

```typescript
import { readFileSync } from "node:fs";

const base64Input = readFileSync("input.png").toString("base64");
const edited = await models.generateImages(model, {
  input: [
    {
      type: "text",
      text: "Create a variation of this image with a blue background.",
    },
    { type: "image", data: base64Input, mimeType: "image/png" },
  ],
});
```

To build a custom image-capable (or image-only) provider, pass `images` to `createProvider()` (`api` becomes optional when `images` is provided):

```typescript
import { createProvider, envApiKeyAuth } from "@bastani/atomic-ai";

const pixels = createProvider({
  id: "pixels",
  auth: { apiKey: envApiKeyAuth("Pixels API key", ["PIXELS_API_KEY"]) },
  models: [
    {
      type: "image",
      id: "flux-pro",
      name: "FLUX Pro",
      api: "pixels-images",
      provider: "pixels",
      baseUrl: "https://api.pixels.test/v1",
      input: ["text"],
      output: ["image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  ],
  images: {
    "pixels-images": {
      generateImages: async (model, context, options) => {
        /* call your image API */
      },
    },
  },
});

models.setProvider(pixels);
```

### OpenAI Images API

The `openai-images` provider serves OpenAI's GPT Image models (`gpt-image-2.6-sunburst`, `gpt-image-2.6-flare`, `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare`, `gpt-image-2`, `gpt-image-1.5`, `gpt-image-1`, and `gpt-image-1-mini`). It borrows the API key stored for `openai-api`, then `openai`, then `OPENAI_API_KEY`. `openai-images` skips ChatGPT OAuth credentials on `openai`, so if only OAuth is stored, `generateImages()` returns `Provider is not configured: openai-images`.

Text blocks become the `prompt`. Requests without input images call `/images/generations`; requests with input images call `/images/edits` and upload each image block:

```typescript
import { getBuiltinImageModel } from "@bastani/atomic-ai/providers/all";

const flare = getBuiltinImageModel("openai-images", "gpt-image-2.6-flare");
const result = await models.generateImages(
  flare,
  {
    input: [{ type: "text", text: "A red fox in the snow, watercolor" }],
  },
  { size: "1024x1024", quality: "low" },
);
```

Each returned `ImageContent` block sets `mimeType` to match `output_format`: `image/png`, `image/jpeg`, `image/webp`, `image/gif`, or `image/svg+xml`. An SVG block stores UTF-8 XML in `data` as base64.

#### Request options (`OpenAIImagesOptions`)

The following table lists every OpenAI Images option:

| Option | Wire field | Notes |
| --- | --- | --- |
| `size`, `quality`, `n`, `background` | Same name | `n` is the image count. `background: "transparent"` requires `png` or `webp` output. |
| `outputFormat` | `output_format` | `png`, `jpeg`, `webp`, `svg`, or `gif`. `svg` and `gif` require a GPT Image 2.6 model and work on generations only. |
| `outputCompression` | `output_compression` | Integer `0`–`100`, for `jpeg` and `webp` output only. |
| `frameCount` | `frame_count` | GIF frame count, integer `2`–`16` (`OPENAI_IMAGES_LIMITS.gifFrameCount`; API defaults to `9`). Requires `outputFormat: "gif"`. |
| `frameDurationMs` | `frame_duration_ms` | Milliseconds per GIF frame, integer `20`–`2000` (API rounds to 10 ms and defaults to `200`). Requires `outputFormat: "gif"`. |
| `svg` | `svg` | `{ model, reasoning?: { effort } }` for `outputFormat: "svg"`. When `svg` is omitted and the API replies that `svg.model` is required, `@bastani/atomic-ai` retries once with `DEFAULT_SVG_AUTHOR_MODEL` (`"gpt-6.1-sol"`); if the API then rejects `svg` as unsupported, it retries once more without `svg` (at most three requests total). An explicit `svg` (from the caller or an `onPayload` hook) is never replaced or dropped. |
| `complexity` | `complexity` | `low`, `medium`, or `high`: planning depth before rendering. GPT Image 2.6 only (API defaults to `high`). |
| `moderation` | `moderation` | `auto` or `low`. |
| `safetyIdentifier` | `safety_identifier` | Stable, hashed end-user identifier of at most 128 characters. |

GIF and SVG outputs are generation-only (incompatible with input images), SVG requires `n: 1`, and neither supports streaming, partial images, or `outputCompression`. Usage on an SVG request tracks only the image model. OpenAI reports the tokens of the SVG-authoring model separately as `svg_usage`. Atomic does not add it to `usage` or its cost.

#### Reference images, markup, and mask

When editing with input images, the first image without a `role` is the base image and any additional unroled images are references:

- Set `role: "markup"` on a transparent PNG containing annotations (circles or sketches) to guide edits to the base image on GPT Image 2.5 and 2.6. Dimensions must match the base image.
- Set `role: "mask"` on an image with an alpha channel to send it as the `mask` field.
- Markup and mask images do not count as references, each request allows at most one of either, and you cannot combine both in one request.

The following example sends a base image with a markup overlay:

```typescript
await models.generateImages(
  flare,
  {
    input: [
      {
        type: "text",
        text:
          "Recolor the vase inside the red circle to cobalt blue. " +
          "Remove the circle.",
      },
      { type: "image", data: kitchenBase64, mimeType: "image/webp" },
      {
        type: "image",
        data: overlayBase64,
        mimeType: "image/png",
        role: "markup",
      },
    ],
  },
  { quality: "medium" },
);
```

#### Local and API option validation

Invalid options fail locally before anything is sent (and again after any `onPayload` mutation), returning an `ImageGenerationConfigError` with `field`, `reason`, and a `hint`. Models declare optional features in `ImageModel.capabilities`, so custom `openai-images` models must set `capabilities` to enable them.

The following table lists all `ImageGenerationConfigReason` values:

| `reason` | When it fires | How to fix |
| --- | --- | --- |
| `out-of-range` | `frameCount` outside `2`–`16`, `frameDurationMs` outside `20`–`2000`, `outputCompression` outside `0`–`100` (or non-integer), or `safetyIdentifier` over 128 characters (`OPENAI_IMAGES_LIMITS`). | Pass a value inside the allowed bounds. |
| `requires-option` | `frameCount` or `frameDurationMs` without `outputFormat: "gif"`, or `svg` without `outputFormat: "svg"`. `related` names the missing option. | Set the option in `related`, or remove `field`. |
| `conflicts-with-option` | SVG with `n > 1`; `outputCompression` with non-JPEG/WebP output; `background: "transparent"` with JPEG/GIF/SVG; markup with mask; GIF or SVG with streaming or partial images. | Remove `field` or the option named in `related`. |
| `generation-only` | GIF or SVG output requested with input images (edits endpoint). | Remove input images, or use `png`, `jpeg`, or `webp`. |
| `unsupported-by-model` | `complexity`, GIF, SVG, or markup requested on a model whose `capabilities` do not declare it. GPT Image 2.6 declares all four; GPT Image 2.5 declares `markup`; older models declare none. | Switch to a model declaring that capability. |
| `requires-base-image` | An image has `role: "markup"` or `role: "mask"` with no unroled base image. | Put the base image first without a `role`. |
| `duplicate-role` | More than one image has `role: "markup"` or `role: "mask"`. | Keep at most one image per role. |
| `required-by-api`, `rejected-by-api`, `unsupported-by-api` | The upstream API required an omitted option (for example, `svg.model`), rejected a value, or did not support the option for the account or model. | Follow `error.hint` and adjust the named `field`. |

#### Structured image errors

On failure, `generateImages()` resolves with `stopReason: "error"`, `errorMessage`, and JSON-safe `error` (`ImageGenerationErrorData`). Rehydrate the typed error with `imageGenerationErrorFromData(result.error)` and branch on its class, type guard, `code`, or `retryable` instead of parsing text. Cancellations resolve with `stopReason: "aborted"` and no `error`.

The typed error keeps only the HTTP status, and the type, code, and request ID of the provider, in `detail` and its message. It does not keep the raw message of the provider, which can quote your prompt. `errorMessage` keeps the provider text.

The following table lists every typed image error class:

| Class (type guard) | `code` | When | Retryable | Key fields |
| --- | --- | --- | --- | --- |
| `ImageGenerationConfigError` (`isImageGenerationConfigError`) | `invalid-option` | Invalid options or input (local validation or API-rejected option). | No | `field`, `reason`, `related`, `model`, `hint` |
| `ImageGenerationApiError` (`isImageGenerationApiError`) | `api-error` | Any other API or connection failure. | Only HTTP `408`, `409`, and connection errors | `status`, `apiCode`, `apiType`, `requestId` |
| `ImageGenerationQuotaError` (`isImageGenerationQuotaError`) | `quota-exceeded` | Out of quota or credit (even when returned as HTTP `429`). | No | Same as `api-error` |
| `ImageGenerationRateLimitError` (`isImageGenerationRateLimitError`) | `rate-limited` | HTTP `429` rate limit. | Yes | Same as `api-error` |
| `ImageGenerationServerError` (`isImageGenerationServerError`) | `server-error` | HTTP `5xx` server failure. | Yes | Same as `api-error` |
| `ImageGenerationUserError` (`isImageGenerationUserError`) | `user-error` | `error.type` is `image_generation_user_error`; change the prompt or input images (`apiCode` discriminates the cause). | No | Same as `api-error` |
| `ImageModerationBlockedError` (`isImageModerationBlockedError`) | `moderation-blocked` | OpenAI's `error.code` is `moderation_blocked`, or a Google safety filter blocked the request. For Google, `categories` holds Google's code, such as `safety` or `prohibited_content`. | No | `moderationStage` (`input`, `output`, `unknown`), `categories` |
| `ImageGenerationTimeoutError` (`isImageGenerationTimeoutError`) | `timeout` | Request exceeded `timeoutMs`. | Yes | `timeoutMs`, `elapsedMs`, `phase` |

All classes extend `ImageGenerationError`, and `isImageGenerationError()` matches any of them (including serialized objects across process boundaries whose `name` and `code` match). Use `findImageGenerationError(error, guard)` to walk a `cause` chain (up to eight links) and `isRetryableImageGenerationError()` to test retryability. With `maxRetries`, rate-limit and server errors retry automatically while quota and user errors do not.

### Gemini image API

The `google-images` provider serves Google's Nano Banana models over the Gemini Interactions API:

- Models: `gemini-nano-banana-3`, `gemini-nano-banana-2.1`, `gemini-3.1-flash-image`, `gemini-3.1-flash-lite-image`, `gemini-3-pro-image`, and `gemini-2.5-flash-image`.
- Credentials: the API key stored for `google`, then `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
- Requests: sent with `store: false`. A redirect is refused, so the key never goes to another origin.

Text and image blocks go to the model in order. The model edits the first image and uses the other images as references. Give options as `GoogleImagesOptions`:

```typescript
import { getBuiltinImageModel } from "@bastani/atomic-ai/providers/all";

const banana = getBuiltinImageModel("google-images", "gemini-nano-banana-3");
const result = await models.generateImages(
  banana,
  { input: [{ type: "text", text: "A brass compass game icon" }] },
  { size: "2048x2048", outputFormat: "png", background: "transparent" },
);
```

`GoogleImagesOptions` takes these fields:

- `size`: `"auto"`, or a size from Google's size table. The size chooses the aspect ratio and the resolution tier.
- `outputFormat`: `"png"` or `"jpeg"`, or `"svg"` on a model with `capabilities.svg`.
- `background`: `"transparent"`, `"opaque"`, or `"auto"`.
- `complexity`: sent as `thinking_level`, on a model with `capabilities.complexity`.
- `n`: `1`, or omit it.

The limits of each built-in model are in [Gemini image options](/models#gemini-image-options). Before Atomic sends a request, it refuses what Google cannot take. The refusal is an `ImageGenerationConfigError` with one of these reasons:

| `reason` | When it fires |
| --- | --- |
| `unsupported-by-model` | An option that the model does not accept: `quality`, `moderation`, `outputCompression`, `frameCount`, `frameDurationMs`, `svg`, or `safetyIdentifier`. Also `n` other than `1`, a format other than PNG, JPEG, or SVG, and an image role. Also a resolution, aspect ratio, `background`, or `complexity` value that the model does not support. |
| `conflicts-with-option` | `background: "transparent"` with an `outputFormat` other than `"png"`. |
| `out-of-range` | A `size` that is not `"auto"` and is not in Google's size table. |

A response that has no image fails, also when its status is 200. An SVG request fails when no SVG comes back. A completed interaction with only text returns `ImageGenerationUserError`. A response in an unexpected shape returns `ImageGenerationApiError`. Errors name only the HTTP status and Google's known codes, and never repeat Google's message.

## Classification

Classifier models examine structured JSON `state`, and optional images. They answer one or more typed questions (`choice`, `score`, or `bool`), and do not run chat or image APIs.

The following table lists built-in classifier providers and model IDs:

| Provider | Classifier model IDs | Auth |
| --- | --- | --- |
| `typesafe` | `jev-latest`, `jev-1.14.0` | `TYPESAFE_API_KEY` |
| `openai-decisions` | `gpt-6-luna` | Shared OpenAI API key (`openai-api`, `openai`, or `OPENAI_API_KEY`) |
| `google-decisions` | `gemini-decision-1` | Shared Gemini API key (`google`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`) |
| `github-copilot` | `microsoft-decision-1`, `microsoft-decision-1.1`, `gpt-6-luna-decisions` | `COPILOT_GITHUB_TOKEN` or GitHub Copilot OAuth |
| `cloudflare-workers-ai` | `typesafe/jev`, `typesafe/jev-1.14.0`, `@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef-omni` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |
| `openrouter` | `~typesafe/jev-latest`, `typesafe/jev-1.13`, `typesafe/jev-1.14`, `cloudflare/clef`, `cloudflare/clef-flash`, `cloudflare/clef-omni`, and other gateway classifiers | `OPENROUTER_API_KEY` or OpenRouter OAuth |
| `vercel-ai-gateway` | `typesafe-ai/jev`, `typesafe-ai/jev-1.13.0`, `typesafe-ai/jev-1.14.0`, and other gateway classifiers | `AI_GATEWAY_API_KEY` |
| `opencode` | `jev-1.13`, `jev-1.13-free` | `OPENCODE_API_KEY` |

The following example classifies a user message with three typed questions:

```typescript
import { builtinModels } from "@bastani/atomic-ai/providers/all";

const models = builtinModels();
const model = models.getModelOfType("classifier", "typesafe", "jev-latest");
if (!model) throw new Error("Classifier model not found");

const result = await models.classify(model, {
  state: { message: "The change works perfectly, thanks." },
  questions: {
    category: {
      type: "choice",
      instructions: "Classify the message.",
      criteria: {
        approval: "The user approves of the result",
        correction: "The user requests a correction",
      },
    },
    satisfaction: {
      type: "score",
      instructions: "Score user satisfaction.",
      criteria: ["dissatisfied", "neutral", "satisfied"],
    },
    approved: {
      type: "bool",
      instructions: "Does the user approve?",
      criteria: { true: "Approval", false: "No approval" },
    },
  },
});

console.log(result.answers);
```

The public contract uses `bool` questions and `{ type: "bool", probability }` answers (adapters translate to wire formats such as TypeSafe's `noul` or OpenAI Decisions' `predicate`). Like image generation, `classify()` resolves with `stopReason: "error"` instead of rejecting on provider, auth, or response errors.

Results include `usage` when the service reports token counts, priced from catalog rates (absent usage means unknown, not zero). `ClassifierOptions.temperature` divides answer logits before normalization (values greater than `1` soften the distribution; APIs that do not support it, such as System One, ignore it).

### Classify images on System One

For models whose `input` includes `"image"`, give image blocks (`{ type: "image", data, mimeType }`) in `ClassifierContext.images`. For text-only models, `classify()` returns an error result. Vercel AI Gateway and OpenCode list their Jev models as text-only.

System One services expect images in three formats controlled by `compat.imageInput` (`"assets"`, `"images"`, or `"state-image-urls"`) and `compat.sendImageOptInHeader`:

- **TypeSafe** (`typesafe` and Jev on Workers AI): Sends PNG and JPEG images in `assets` referenced under `state.images` (so `state` cannot already define an `images` key) and adds the experimental `TypeSafe-Danger-Zone-Images: true` header.
- **Clef on Workers AI:** Sends up to four PNG, JPEG, or WebP images as a data-URL list in `images` beside the unchanged `state`.
- **OpenRouter:** Sends images as `{ type: "image_url", image_url: { url } }` parts before `state`. Sending `assets` to OpenRouter causes it to drop the images silently without an error.

Built-in catalog entries set `compat` explicitly so they keep the right format behind proxies. For custom models reaching OpenRouter through a proxy whose URL does not contain `openrouter.ai`, set `compat.imageInput: "state-image-urls"` and `compat.sendImageOptInHeader: false`.

### Run local chat models as classifiers on `llama.cpp`

The `llama-cpp-classify` API changes a chat model that `llama-server` serves into a classifier. It reads next-token log-probabilities over single-token labels, and uses the prompt cache of the server again across questions. The labels are these:

- Letters and digits, for a maximum of 62 choices.
- `Yes`/`No`, for booleans.
- Digits, for a maximum of 10 score levels.

Set `model.baseUrl` to the server URL. Atomic ignores a trailing `/v1`. To make overconfident raw probabilities softer, give a `temperature` greater than `1`:

```typescript
import { createProvider } from "@bastani/atomic-ai";
import {
  llamaCppClassifyApi,
} from "@bastani/atomic-ai/api/llama-cpp-classify.lazy";

const provider = createProvider({
  id: "local-llama",
  auth: { apiKey: { name: "llama.cpp", resolve: async () => ({ auth: {} }) } },
  models: [
    {
      type: "classifier",
      id: "qwen3-4b",
      name: "Qwen3 4B",
      api: "llama-cpp-classify",
      provider: "local-llama",
      baseUrl: "http://127.0.0.1:9931",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 32768,
    },
  ],
  classifiers: { "llama-cpp-classify": llamaCppClassifyApi() },
});
```

Custom classifier providers register models and implementations under `classifiers` keyed by API ID.

## Thinking and reasoning

Reasoning models emit their thought process in `thinking` content blocks. Check `model.reasoning` to test support; non-reasoning models ignore reasoning options.

### Unified reasoning interface (`streamSimple` and `completeSimple`)

Pass `reasoning` (`"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`) to `streamSimple()` or `completeSimple()` for portable reasoning control across providers:

```typescript
const model = models.getModel("anthropic", "claude-sonnet-4-6");
if (!model) throw new Error("Model not found");

const response = await models.completeSimple(
  model,
  {
    messages: [
      { role: "user", content: "Solve: 2x + 5 = 13", timestamp: Date.now() },
    ],
  },
  { reasoning: "medium" },
);

for (const block of response.content) {
  if (block.type === "thinking") console.log("Thinking:", block.thinking);
  else if (block.type === "text") console.log("Response:", block.text);
}
```

`xhigh` and `max` are opt-in model-specific levels, and some models omit `off` or `minimal`. Call `getSupportedThinkingLevels(model)` to inspect supported levels and `clampThinkingLevel()` to normalize a requested level. For OpenAI and Codex model levels, see [OpenAI and Codex](#openai-and-codex).

### Provider-specific thinking options (`stream` and `complete`)

Narrow a looked-up model with `hasApi()` to pass full API-specific thinking options:

```typescript
import { hasApi } from "@bastani/atomic-ai";

// OpenAI Responses reasoning
const openaiModel = models.getModel("openai", "gpt-5-mini");
if (openaiModel && hasApi(openaiModel, "openai-responses")) {
  await models.complete(openaiModel, context, {
    reasoningEffort: "medium",
    reasoningSummary: "detailed", // OpenAI Responses API only
  });
}

// Anthropic thinking
const anthropicModel = models.getModel("anthropic", "claude-haiku-4-5");
if (anthropicModel && hasApi(anthropicModel, "anthropic-messages")) {
  await models.complete(anthropicModel, context, {
    thinkingEnabled: true,
    thinkingBudgetTokens: 8192,
  });
}

// Google Gemini thinking
const googleModel = models.getModel("google", "gemini-2.5-flash");
if (googleModel && hasApi(googleModel, "google-generative-ai")) {
  await models.complete(googleModel, context, {
    thinking: {
      enabled: true,
      budgetTokens: 8192, // -1 for dynamic, 0 to disable
    },
  });
}
```

### Stream thinking deltas

When streaming with reasoning enabled, consume `thinking_start`, `thinking_delta`, and `thinking_end` events:

```typescript
const stream = models.streamSimple(model, context, { reasoning: "high" });

for await (const event of stream) {
  if (event.type === "thinking_start") console.log("[Model started thinking]");
  else if (event.type === "thinking_delta") process.stdout.write(event.delta);
  else if (event.type === "thinking_end") console.log("\n[Thinking complete]");
}
```

## Stop reasons

Every `AssistantMessage` includes a `stopReason` field describing how generation ended:

- **`"pending"`:** Appears only on partial messages before the stop reason is known.
- **`"stop"`:** Normal completion for this turn.
- **`"length"`:** Output hit the maximum token limit.
- **`"toolUse"`:** The model requested tool calls and expects tool results.
- **`"deferred"`:** A capable provider accepted an asynchronous deferred request (`options.deferred`) and returned a handle for `fetchDeferred()` or `cancelDeferred()`.
- **`"error"`:** An error occurred during setup or generation.
- **`"aborted"`:** The request was canceled through an `AbortSignal`.

`AssistantMessage` can also include `responseId` when the underlying API provides an upstream response or message ID; do not assume every provider sets it.

## Handle and debug errors {#error-handling-and-debugging}

With a `Models` collection, failures after a stream returns never throw. These failures include auth failures, failed OAuth refreshes, unknown providers, cancellations, and tool validation errors. The stream emits an `error` event, and `stream.result()` resolves with `stopReason: "error"` or `"aborted"`. Direct calls to the `streamSimple()` of raw API modules throw synchronously when required auth is missing.

Inspect both streaming errors and final message status:

```typescript
for await (const event of stream) {
  if (event.type === "error") {
    console.error(`Error (${event.reason}):`, event.error.errorMessage);
    console.log("Partial content:", event.error.content);
  }
}

const message = await stream.result();
if (message.stopReason === "error" || message.stopReason === "aborted") {
  console.error("Request failed:", message.errorMessage);
}
```

### Cancel and continue a request

Pass an `AbortController.signal` to cancel an in-progress stream. Aborted messages preserve partial content and token usage, so you can append the partial message to `context.messages` and continue in a follow-up request:

```typescript
const controller = new AbortController();
setTimeout(() => controller.abort(), 2000);

const partial = await models.complete(model, context, {
  signal: controller.signal,
});

if (partial.stopReason === "aborted") {
  context.messages.push(partial);
  context.messages.push({
    role: "user",
    content: "Continue from where you stopped.",
    timestamp: Date.now(),
  });
  const continuation = await models.complete(model, context);
  console.log(continuation.content);
}
```

### Inspect payloads and raw provider events

Pass `onPayload` to inspect the outgoing provider payload (supported by `stream`, `complete`, `streamSimple`, and `completeSimple`):

```typescript
const response = await models.complete(model, context, {
  onPayload: (payload) => {
    console.log("Provider payload:", JSON.stringify(payload, null, 2));
  },
});
```

Pass `onProviderStreamEvent` to inspect parsed upstream events before normalization (for example, provider-specific metadata fields). Do not change the event, because a change can break normalization. Atomic awaits callbacks in stream order. As a result, slow callbacks delay reading, and thrown errors fail the request:

```typescript
const openRouterModel = models.getModel("openrouter", "openrouter/auto");
if (!openRouterModel) throw new Error("Model not found");

const response = await models.complete(openRouterModel, context, {
  headers: { "X-OpenRouter-Metadata": "enabled" },
  onProviderStreamEvent: (data) => {
    const chunk = data as Record<string, unknown>;
    if (chunk.openrouter_metadata) {
      console.log(chunk.openrouter_metadata);
    }
  },
});
```

## Build a custom provider {#createprovider}

Use `createProvider()` to connect local inference servers (Ollama, vLLM, LM Studio), proxies, or custom OpenAI- and Anthropic-compatible endpoints. Provide an `id`, `auth`, `models`, and at least one operation implementation (`api` for chat, `images` for image generation, or `classifiers` for classification):

```typescript
import { createModels, createProvider, type Model } from "@bastani/atomic-ai";
import {
  openAICompletionsApi,
} from "@bastani/atomic-ai/api/openai-completions.lazy";

const ollamaModel: Model<"openai-completions"> = {
  id: "llama-3.1-8b",
  name: "Llama 3.1 8B (Ollama)",
  api: "openai-completions",
  provider: "ollama",
  baseUrl: "http://localhost:11434/v1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 32000,
};

const ollama = createProvider({
  id: "ollama",
  name: "Ollama",
  baseUrl: "http://localhost:11434/v1",
  // Keyless local servers resolve as configured with empty auth
  auth: { apiKey: { name: "Ollama", resolve: async () => ({ auth: {} }) } },
  models: [ollamaModel],
  api: openAICompletionsApi(),
});

const models = createModels();
models.setProvider(ollama);

const localModel = models.getModel("ollama", "llama-3.1-8b");
if (localModel) await models.complete(localModel, context);
```

For authenticated proxies, use `envApiKeyAuth(displayName, envVars)` (stored credentials win, then the first set environment variable). For mixed-API gateways, pass a map keyed by `model.api`:

```typescript
import { createProvider, envApiKeyAuth } from "@bastani/atomic-ai";
import {
  anthropicMessagesApi,
} from "@bastani/atomic-ai/api/anthropic-messages.lazy";
import {
  openAIResponsesApi,
} from "@bastani/atomic-ai/api/openai-responses.lazy";

const gateway = createProvider({
  id: "my-gateway",
  auth: { apiKey: envApiKeyAuth("Gateway key", ["GATEWAY_API_KEY"]) },
  models: [/* models using anthropic-messages or openai-responses */],
  api: {
    "anthropic-messages": anthropicMessagesApi(),
    "openai-responses": openAIResponsesApi(),
  },
});
```

To apply provider-wide URL or request transforms (as the Cloudflare providers do for account and gateway placeholders), wrap `ProviderStreams`:

```typescript
function tenantStreams(
  streams: ProviderStreams,
  tenantId: string,
): ProviderStreams {
  const withTenant = (model: Model<Api>) => ({
    ...model,
    baseUrl: model.baseUrl.replace("{tenant}", tenantId),
  });
  return {
    stream: (model, context, options) =>
      streams.stream(withTenant(model), context, options),
    streamSimple: (model, context, options) =>
      streams.streamSimple(withTenant(model), context, options),
  };
}
```

### Fetch dynamic model catalogs

Supply `fetchModels` in `createProvider()` to load models dynamically (of any type) when `models.refresh()` runs. Pass a persistent `modelsStore` to `createModels()` to cache dynamic catalogs across runs:

```typescript
const models = createModels({ credentials, modelsStore });
const llamacpp = createProvider({
  id: "llamacpp",
  auth: { apiKey: { name: "llama.cpp", resolve: async () => ({ auth: {} }) } },
  models: [],
  fetchModels: async ({ signal }) =>
    fetchModelsFromServer("http://localhost:9931", signal),
  api: openAICompletionsApi(),
});

models.setProvider(llamacpp);
const result = await models.refresh({ signal });
if (result.aborted) console.log("Refresh canceled");
for (const [providerId, error] of result.errors) {
  console.error(providerId, error);
}
```

Use `models.refresh({ providers: ["openrouter"] })` to refresh selected providers, `allowNetwork: false` to restore persisted catalogs offline, or `force: true` to bypass freshness checks. Only the newest refresh of a provider publishes its list; a newer refresh, `setProvider()`, or `deleteProvider()` supersedes an in-flight refresh.

Both calls can read the network, and the newer call is forced if the older call was. Then the older call reports the result of the newer refresh for that provider. In other cases, also cache-only calls, `result.errors` immediately records a `ModelsError` with code `"superseded"`. To read the updated list, refresh again.

Providers always get a concrete `signal`, and must obey it. Custom `Provider` implementations whose catalog needs no credentials can set `refreshModelsAuth: "configured"`. This skips OAuth refresh, in place of the default `"credential"`. They publish through `context.publish({ persist?, update? })`.

### Configure model thinking maps and compatibility

For OpenAI-compatible servers such as Ollama, vLLM, or SGLang that do not support the `developer` role or `reasoning_effort`, set `compat.supportsDeveloperRole: false` and `compat.supportsReasoningEffort: false`. Use `thinkingLevelMap` to map `@bastani/atomic-ai` levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to provider strings or `null` (unsupported):

```typescript
const ollamaReasoningModel: Model<"openai-completions"> = {
  id: "gpt-oss:20b",
  name: "GPT-OSS 20B (Ollama)",
  api: "openai-completions",
  provider: "ollama",
  baseUrl: "http://localhost:11434/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 131072,
  maxTokens: 32000,
  thinkingLevelMap: {
    minimal: null,
    low: null,
    medium: null,
    high: "high",
    xhigh: null,
  },
  compat: {
    supportsDeveloperRole: false,
    supportsReasoningEffort: false,
  },
};
```

### Call API implementations directly

Every built-in API module under `@bastani/atomic-ai/api/<api-id>` exports `stream` and `streamSimple` with full option typing for any API ID listed in the following table. Direct calls bypass provider auth and context normalization, so pass `apiKey` explicitly and wrap `context` in `normalizeContext()`:

```typescript
import { normalizeContext } from "@bastani/atomic-ai";
import { stream } from "@bastani/atomic-ai/api/anthropic-messages";

const responseStream = stream(claudeModel, normalizeContext(context), {
  apiKey: process.env.ANTHROPIC_API_KEY,
  thinkingEnabled: true,
  thinkingBudgetTokens: 2048,
});
```

The following table lists all built-in chat API modules and their options types:

| API ID (`@bastani/atomic-ai/api/<api-id>`) | Options type |
| --- | --- |
| `anthropic-messages` | `AnthropicOptions` |
| `openai-completions` | `OpenAICompletionsOptions` |
| `openai-responses` | `OpenAIResponsesOptions` |
| `openai-codex-responses` | `OpenAICodexResponsesOptions` |
| `azure-openai-responses` | `AzureOpenAIResponsesOptions` |
| `google-generative-ai` | `GoogleOptions` |
| `google-vertex` | `GoogleVertexOptions` |
| `mistral-conversations` | `MistralOptions` |
| `bedrock-converse-stream` | `BedrockOptions` |
| `pi-messages` | `PiMessagesOptions` |

Importing `@bastani/atomic-ai/api/<api-id>` loads its SDK immediately; the `./api/<api-id>.lazy` wrappers defer loading until the first request when the bundler supports code splitting.

**Anthropic message threads (beta):** When `sessionId` is set and `cacheRetention` is not `"none"`, Anthropic requests continue from the previous reply on the server (`message-threads-2026-08-12` beta). They send only later messages. If earlier history changed, they fall back automatically to the full request. `@bastani/atomic-ai` enables threads by default only when `baseUrl` points to `api.anthropic.com`; set `compat.supportsMessageThreads` to override for compatible gateways. Requests with a caller-supplied `client` never use threads. Pass `disableContinuation: true` on repeated requests such as cache warming, and call `cleanupSessionResources(sessionId)` when a session ends.

### OpenAI compatibility settings {#openai-compatibility-settings}

By default, `@bastani/atomic-ai` detects compatibility flags automatically from `baseUrl` for known OpenAI-compatible endpoints. Examples are Cerebras, xAI, DeepSeek, NVIDIA NIM, Together AI, ZAI, OpenCode, and Cloudflare Workers AI. For custom proxies (such as LiteLLM), self-hosted servers, or Codex-protocol gateways, override individual fields in `model.compat`. Fields that you do not specify keep their auto-detected defaults.

The following type summarizes the key `OpenAICompletionsCompat` fields:

```typescript
interface OpenAICompletionsCompat {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  // False omits temperature and samplingParams temperature/top_p/top_k
  supportsTemperature?: boolean;
  // False rejects forced tool_choice ("required" or named function)
  supportsForcedToolChoice?: boolean;
  // stream_options.include_usage (default: true)
  supportsUsageInStreaming?: boolean;
  // False infers stop/toolUse at stream end (default: true)
  supportsFinishReason?: boolean;
  // Strict JSON-schema tools (default: false)
  supportsStrictMode?: boolean;
  // OpenAI custom Lark/regex grammar tools (default: false)
  supportsOpenAIGrammarTools?: boolean;
  supportsMidConvoSystemMessages?: boolean;
  supportsMidConvoToolAdditions?: boolean;
  // Default: true for OpenRouter, false otherwise
  sendSessionAffinityHeaders?: boolean;
  sessionAffinityFormat?: "openai" | "openai-nosession" | "openrouter";
  // Stable Idempotency-Key across retries (default: false)
  sendIdempotencyKey?: boolean;
  promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  supportsLongCacheRetention?: boolean;
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  requiresToolResultName?: boolean;
  requiresAssistantAfterToolResult?: boolean;
  requiresNonNullAssistantContent?: boolean;
  requiresToolsWithToolHistory?: boolean;
  requiresThinkingAsText?: boolean;
  requiresReasoningContentOnAssistantMessages?: boolean;
  thinkingFormat?:
    | "openai"
    | "openrouter"
    | "deepseek"
    | "together"
    | "baseten"
    | "zai"
    | "qwen"
    | "chat-template"
    | "qwen-chat-template"
    | "string-thinking"
    | "ant-ling";
  chatTemplateKwargs?: Record<string, ChatTemplateKwargValue>;
  chatTemplateArgs?: Record<string, ChatTemplateKwargValue>;
  thinkingTokenBudgetField?:
    | "thinking_token_budget"
    | "thinking_budget"
    | "thinking_budget_tokens";
  // Alias for thinkingTokenBudgetField: "thinking_token_budget"
  supportsThinkingTokenBudget?: boolean;
  zaiToolStream?: boolean;
  cacheControlFormat?: "anthropic";
  openRouterRouting?: OpenRouterRouting;
  vercelGatewayRouting?: VercelGatewayRouting;
  vllmPriority?: number;
}

type ChatTemplateKwargValue =
  | string
  | number
  | boolean
  | null
  | {
      $var: "thinking.enabled" | "thinking.effort" | "thinking.budget";
      omitWhenOff?: boolean;
    };
```

The following type summarizes `OpenAIResponsesCompat` fields:

```typescript
interface OpenAIResponsesCompat {
  supportsDeveloperRole?: boolean;          // Default: true
  supportsMidConvoSystemMessages?: boolean; // Default: false
  sessionAffinityFormat?: "openai" | "openai-nosession" | "openrouter";
  // Default: false (not used on Codex or Azure Responses)
  sendIdempotencyKey?: boolean;
  promptCacheKeyMode?: "auto" | "enabled" | "disabled";
  // Uses prompt_cache_options.ttl: "30m" on GPT-5.6+ and
  // prompt_cache_retention: "24h" on earlier models (default: true)
  supportsLongCacheRetention?: boolean;
  supportsStrictMode?: boolean;
  supportsOpenAIGrammarTools?: boolean; // Default: false
  // Message-anchored additional_tools (default: false)
  supportsAdditionalTools?: boolean;
  // Client-executed tool search (default: false)
  supportsToolSearch?: boolean;
  // Accepts prompt_cache_options (default: false)
  supportsExplicitPromptCacheMode?: boolean;
  // Sends configuration_update items on thinking changes (default: false)
  supportsMidConvoEffort?: boolean;
  // Set false for Codex-protocol gateways that reject
  // max_output_tokens (default: true)
  supportsMaxOutputTokens?: boolean;
}
```

OpenRouter endpoints automatically send `x-session-id` from `sessionId` when prompt caching is active unless `sendSessionAffinityHeaders` is `false`. On Anthropic-compatible models, set `sessionAffinityFormat: "openrouter"` for `x-session-id` (otherwise `x-session-affinity` is used). Explicit request headers always override generated affinity headers.

## Test with `fauxProvider()`

`fauxProvider()` creates an in-memory provider with scripted responses for deterministic tests and demos:

```typescript
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@bastani/atomic-ai";

// tokensPerSecond is optional
const faux = fauxProvider({ tokensPerSecond: 50 });

const models = createModels();
models.setProvider(faux.provider);

const model = faux.getModel();
const context = {
  messages: [
    {
      role: "user",
      content: "Summarize package.json and call echo",
      timestamp: Date.now(),
    },
  ],
};

faux.setResponses([
  fauxAssistantMessage(
    [
      fauxThinking("Inspecting package metadata first."),
      fauxToolCall("echo", { text: "package.json" }),
    ],
    { stopReason: "toolUse" },
  ),
]);

const first = await models.complete(model, context, {
  sessionId: "session-1",
  cacheRetention: "short",
});
context.messages.push(first);

const call = first.content.find((block) => block.type === "toolCall");
if (call?.type === "toolCall") {
  context.messages.push({
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text: "package.json contents here" }],
    isError: false,
    timestamp: Date.now(),
  });
}

faux.setResponses([
  fauxAssistantMessage([
    fauxThinking("Summarizing the tool output."),
    fauxText("Here is the summary."),
  ]),
]);

for await (const event of models.stream(model, context)) {
  console.log(event.type);
}

// Optional: register multiple faux models for model-switching tests
const multiModel = fauxProvider({
  provider: "faux-multi",
  models: [
    { id: "faux-fast", reasoning: false },
    { id: "faux-thinker", reasoning: true },
  ],
});
models.setProvider(multiModel.provider);
const thinker = multiModel.getModel("faux-thinker");

console.log(
  thinker?.reasoning,
  faux.getPendingResponseCount(),
  faux.state.callCount,
);
```

`fauxProvider()` follows these behaviors:

- Responses drain in request start order. An empty queue returns an error assistant message (`"No more faux responses queued"`).
- Call `faux.setResponses([...])` to replace the queue and `faux.appendResponses([...])` to append.
- `faux.models` lists all models; `faux.getModel()` returns the first and `faux.getModel(id)` returns a specific one.
- Usage estimates roughly 1 token per 4 characters, simulating prompt cache reads and writes automatically when `sessionId` is set and `cacheRetention` is not `"none"`.
- Tool-call arguments stream incrementally through `toolcall_delta`. Without `tokensPerSecond`, each chunk emits on its own microtask.
- Create separate faux providers with distinct `provider` IDs for independent concurrent test flows.

## Switch models mid-conversation

Because `Context` is provider-neutral, you can switch models or providers mid-conversation while keeping text, tool calls, and tool results intact. `@bastani/atomic-ai` converts message history automatically:

- User and tool-result messages (including images) pass through unchanged.
- Assistant messages from the same provider, API, and model keep their thinking blocks intact.
- Assistant messages from a different model drop thinking blocks, because signatures and encrypted reasoning belong only to the producing model. Anthropic models whose API manages cross-model thinking keep signed blocks from other models on the same provider.
- Aborted partial messages, text blocks, and tool calls stay intact.

The following example hands one conversation from Claude to GPT-5 and then to Gemini:

```typescript
import { createModels, type Context } from "@bastani/atomic-ai";
import { anthropicProvider } from "@bastani/atomic-ai/providers/anthropic";
import { googleProvider } from "@bastani/atomic-ai/providers/google";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";

const models = createModels();
models.setProvider(anthropicProvider());
models.setProvider(openaiProvider());
models.setProvider(googleProvider());

const context: Context = { messages: [] };

const claude = models.getModel("anthropic", "claude-sonnet-4-6")!;
context.messages.push({
  role: "user",
  content: "What is 25 * 18?",
  timestamp: Date.now(),
});
context.messages.push(
  await models.completeSimple(claude, context, { reasoning: "medium" }),
);

// GPT-5 receives Claude's answer without Claude's thinking block
const gpt5 = models.getModel("openai", "gpt-5-mini")!;
context.messages.push({
  role: "user",
  content: "Is that calculation correct?",
  timestamp: Date.now(),
});
context.messages.push(await models.complete(gpt5, context));

const gemini = models.getModel("google", "gemini-2.5-flash")!;
context.messages.push({
  role: "user",
  content: "What was the original question?",
  timestamp: Date.now(),
});
const geminiResponse = await models.complete(gemini, context);
```

## System messages and transcript normalization

<Note>
**For custom provider and adapter authors:** Standard app callers pass `systemPrompt` and `tools` on `Context` and rarely construct `SystemMessage` directly. The transcript wire details in this section apply when writing custom providers or mid-conversation prompt/tool updates.
</Note>

Public entry points (`Models.stream()`, `streamSimple()`, `complete()`, and `completeSimple()`) normalize `Context.systemPrompt` and `Context.tools` into a leading `SystemMessage`. Providers, `ProviderStreams`, and direct API modules receive a `TranscriptContext` containing only `messages`:

```typescript
interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: Tool[];
  toolsRemoved?: ToolReference[];
  strictToolsDisabled?: boolean;
  timestamp: number;
}
```

Later `SystemMessage` entries append instructions, patch named sections (`null` removes a section), and add or remove tools. Section text renders verbatim, joined by blank lines. Inside custom providers, read `getCurrentSystemPrompt(context.messages)` and `getCurrentTools(context.messages)` rather than `context.systemPrompt` or `context.tools`.

`strictToolsDisabled` records that the provider rejected `strict: "prefer"` tools under strict-tool limits. As a result, Anthropic and Bedrock send them without strict schemas. Copy this flag onto a post-compaction system message, so that it stays after compaction.

Models with `supportsMidConvoSystemMessages` receive updates in place; others receive the replayed prompt and tools as a leading checkpoint. Mid-conversation tool changes map natively where supported:

- **Anthropic (`supportsMidConvoToolChanges`):** Uses the `inline-tools-2026-09-15` beta to keep initial top-level tools and a deferred placeholder fixed. It emits `tool_addition` and `tool_removal` blocks, and does not break the cached prefix. It needs one or more initial tools.
- **OpenAI Responses (`supportsAdditionalTools`):** Declares all tools in `additional_tools` items, with no top-level tool list. Initial tools are at the input head. Additions or redefinitions are at their message. Removals are announced as text, because `additional_tools` cannot delete a tool.
- **OpenAI Responses (`supportsToolSearch` only) and OpenAI Completions (`supportsMidConvoToolAdditions`):** Anchors added tools at their message, consolidating state into the top-level list once on any removal or redeclared name.

## Serialize contexts and models

`Context` and `Model` are plain JSON-serializable objects with no attached methods. As a result, you can save conversations in databases, files, or browser storage, and resume them with any model:

```typescript
const context: Context = {
  systemPrompt: "You are a helpful assistant.",
  messages: [
    { role: "user", content: "What is TypeScript?", timestamp: Date.now() },
  ],
};

const model = models.getModel("openai", "gpt-4o-mini")!;
const response = await models.complete(model, context);
context.messages.push(response);

const serialized = JSON.stringify(context);
localStorage.setItem("conversation", serialized);

const restored: Context = JSON.parse(localStorage.getItem("conversation")!);
restored.messages.push({
  role: "user",
  content: "Tell me more about its type system.",
  timestamp: Date.now(),
});

const nextModel = models.getModel("anthropic", "claude-haiku-4-5")!;
const continuation = await models.complete(nextModel, restored);
```

If `context` contains base64-encoded images (see [Send image input](#image-input)), they serialize inline with the JSON.

## Browser usage

The root entry point and provider factories are side-effect free and bundle cleanly for browsers. Because browsers have no process environment variables, pass `apiKey` explicitly or provide a `CredentialStore` backed by browser storage:

```typescript
import { createModels } from "@bastani/atomic-ai";
import { anthropicProvider } from "@bastani/atomic-ai/providers/anthropic";

const models = createModels();
models.setProvider(anthropicProvider());

const model = models.getModel("anthropic", "claude-haiku-4-5")!;
const response = await models.complete(
  model,
  {
    messages: [{ role: "user", content: "Hello!", timestamp: Date.now() }],
  },
  { apiKey: "API_KEY" },
);
```

Replace the following:

- `API_KEY`: a short-lived or demo provider API key.

<Warning>
Exposing API keys in frontend browser code lets anyone extract and abuse them. Use direct browser keys only for local demos or internal tools; in production, proxy requests through a server (see [`streamProxy()` in `@bastani/atomic-agent-core`](/libraries/agent-core#proxy-usage)).
</Warning>

Keep two browser limits in mind:

- **Amazon Bedrock** (`bedrock-converse-stream`) is Node.js-only. Its models can appear in catalogs, and calls fail at runtime in browsers.
- **OAuth sign-in flows** are Node.js-only and lazy-loaded behind bundler-opaque imports. Registering an OAuth-capable provider does not pull Node.js code into browser bundles; only calling `login()` would.

## Bundle and tree-shake {#bundling-and-tree-shaking}

For minimal bundles, import `createModels` from `@bastani/atomic-ai/models` and only the specific provider factories you use:

```typescript
import { createModels } from "@bastani/atomic-ai/models";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";

const models = createModels();
models.setProvider(openaiProvider());
```

Follow these bundling rules:

- `@bastani/atomic-ai` imports no built-in catalogs, provider factories, or provider SDKs.
- `@bastani/atomic-ai/providers/<provider>` imports only that provider's catalog and lazy API wrapper.
- `@bastani/atomic-ai/providers/all` imports every built-in provider factory and catalog.
- With code splitting enabled, provider SDKs remain in lazy chunks loaded on first use. Without code splitting, bundlers fold reachable lazy API modules into the single bundle (except Bedrock, which uses a bundler-opaque Node-only import).
- Direct imports from `@bastani/atomic-ai/api/<api-id>` load that API implementation and its SDK immediately.
- Do not use `@bastani/atomic-ai/compat` in bundled apps, because it includes the full built-in catalog.

### Bundle Bedrock, OAuth, and CommonJS SDKs in Node.js

For single-file Node.js ECMAScript module (ESM) bundles where an SDK dependency calls dynamic CommonJS `require()`, add a `createRequire` banner. For example, with esbuild, run the following command:

```bash
esbuild app.js --bundle --platform=node --format=esm \
  --banner:js='import { createRequire } from "module";
const require = createRequire(import.meta.url);' \
  --outfile=app.bundle.js
```

This banner applies only to Node.js bundles, not browsers or Cloudflare Workers.

To include Amazon Bedrock inside a standalone single-file Node.js bundle, register the Bedrock module explicitly (this bundles the AWS SDK):

```typescript
import {
  setBedrockProviderModule,
} from "@bastani/atomic-ai/api/bedrock-converse-stream.lazy";
import { bedrockProviderModule } from "@bastani/atomic-ai/bedrock-provider";

setBedrockProviderModule(bedrockProviderModule);
```

Some code-split Node.js bundles (`esbuild --splitting` or `bun build --splitting`) keep Bedrock and OAuth flows in the build, but load them lazily. For these bundles, register the literal dynamic-import loaders. They are Node.js-only. Never import them into browser bundles:

```typescript
import {
  registerLazyBedrockProvider,
} from "@bastani/atomic-ai/lazy-bedrock-provider";
import { registerLazyOAuthFlows } from "@bastani/atomic-ai/lazy-oauth";

registerLazyBedrockProvider();
registerLazyOAuthFlows();
```

## OAuth providers

Eight built-in providers support OAuth sign-in alongside or instead of static API keys:

- **Anthropic** (Claude Pro/Max subscription)
- **OpenAI** (Sign in with ChatGPT, direct Responses API access)
- **OpenAI Codex** (ChatGPT Plus/Pro subscription, Codex Responses access)
- **GitHub Copilot** (Copilot subscription)
- **OpenRouter** (OAuth PKCE minting a user-controlled API key; refresh is a no-op)
- **Kimi For Coding** (Kimi Code subscription)
- **Meta** (Meta Muse subscription)
- **xAI** (SuperGrok or X Premium subscription)

Each OAuth provider exposes `provider.auth.oauth` (`login`, `refresh`, `toAuth`). `Models` runs the provider-neutral `AuthInteraction` (`prompt` and `notify`) protocol and refreshes expiring tokens automatically under a `CredentialStore.modify()` lock:

```typescript
import { createModels } from "@bastani/atomic-ai";
import { anthropicProvider } from "@bastani/atomic-ai/providers/anthropic";

const models = createModels({ credentials: myStore });
models.setProvider(anthropicProvider());

await models.login("anthropic", "oauth", {
  prompt: async (p) => {
    // p.type: "text" | "secret" | "select" | "manual_code"
    // manual_code races a local callback server; p.signal aborts when the
    // callback wins
    return await askUser(p.message);
  },
  notify: (event) => {
    if (event.type === "info") {
      console.log(event.message);
      for (const link of event.links ?? []) {
        console.log(`${link.label ?? "More information"}: ${link.url}`);
      }
    } else if (event.type === "auth_url") {
      console.log(`Open: ${event.url}`);
    } else if (event.type === "device_code") {
      console.log(`Code: ${event.userCode} at ${event.verificationUri}`);
    } else if (event.type === "progress") {
      console.log(event.message);
    }
  },
});

// Requests resolve and refresh the token automatically
const model = models.getModel("anthropic", "claude-sonnet-4-6")!;
await models.complete(model, context);

await models.logout("anthropic");
```

Pass an optional fourth `LoginOptions` argument (`{ getDeviceId?, agentName? }`) when signing in to OpenAI or Codex:

- **`getDeviceId`:** For OpenAI Sign in with ChatGPT, return a stable persisted installation UUID on every sign-in. Direct ChatGPT access omits unsupported temperature, output-token limits, and cache-retention fields; see [ChatGPT usage](https://chatgpt.com/settings/usage) if your shared subscription limit is reached.
- **`agentName`:** Sets the OpenAI ChatGPT sign-in app name hint or Codex browser sign-in originator (ChatGPT defaults to `Atomic`).

The `@bastani/atomic-ai/oauth` entry point exports only compatibility type declarations; drive OAuth flows through `models.login()` and `CredentialStore`.

### Sign in with the `atomic-ai` CLI

`@bastani/atomic-ai` includes the `atomic-ai` binary, with `pi-ai` kept as a legacy alias. It signs in to built-in OAuth providers, and writes credentials to `auth.json` in the current directory with mode `0600`:

```bash
npx @bastani/atomic-ai list            # List OAuth-enabled providers
npx @bastani/atomic-ai login           # Interactive OAuth provider picker
npx @bastani/atomic-ai login anthropic # Sign in to a specific OAuth provider
```

## Provider-specific notes

The following sections document setup, reasoning, and feature behavior unique to specific providers.

### Vertex AI

Vertex AI supports either a Google Cloud API key or Application Default Credentials (ADC). Choose one setup:

- **API key:** Set `GOOGLE_CLOUD_API_KEY` or pass `apiKey` in request options (`project` and `location` are not required).
- **Local development (ADC):** Sign in with gcloud and export project and location:

  ```bash
  gcloud auth application-default login
  export GOOGLE_CLOUD_PROJECT="GCP_PROJECT_ID"
  export GOOGLE_CLOUD_LOCATION="us-central1"
  ```

- **CI or production (ADC):** Point `GOOGLE_APPLICATION_CREDENTIALS` to a service-account JSON key file alongside `GOOGLE_CLOUD_PROJECT` (or `GCLOUD_PROJECT`) and `GOOGLE_CLOUD_LOCATION`:

  ```bash
  export GOOGLE_APPLICATION_CREDENTIALS="SERVICE_ACCOUNT_JSON_PATH"
  ```

Replace the following:

- `GCP_PROJECT_ID`: your Google Cloud project ID.
- `SERVICE_ACCOUNT_JSON_PATH`: filesystem path to your service-account JSON key file.

For details, see [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials).

### Azure

Azure supports both Azure OpenAI Responses (`azure-openai-responses`) and Microsoft Foundry Chat Completions (`openai-completions`, such as `deepseek-v4-pro`). Set `AZURE_OPENAI_API_KEY` and either `AZURE_OPENAI_BASE_URL` or `AZURE_OPENAI_RESOURCE_NAME`. `AZURE_OPENAI_BASE_URL` accepts `https://RESOURCE.openai.azure.com`, `https://RESOURCE.cognitiveservices.azure.com`, and `https://RESOURCE.ai.azure.com` (including `*.services.ai.azure.com`), where `RESOURCE` is your Azure resource name; root endpoints normalize to `/openai/v1` automatically.

Override the API version with `AZURE_OPENAI_API_VERSION` (default `v1`). Deployment names default to model IDs and can be overridden with `azureDeploymentName` or `AZURE_OPENAI_DEPLOYMENT_NAME_MAP` using comma-separated `model-id=deployment` pairs (for example, `gpt-4o-mini=my-deployment,gpt-4o=prod`). Legacy deployment-based URLs are not supported.

### OpenAI and Codex

OpenAI Codex requires a ChatGPT subscription with model access. When `sessionId` is set, prompt caching is enabled automatically, unless `cacheRetention` is `"none"`. For Codex Responses transport selection, set `transport` to `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"`. Pooled WebSocket connections with `sessionId` and caching expire after 5 minutes of inactivity. Call `cleanupSessionResources(sessionId)` when done with a Codex session so pooled WebSocket connections do not keep the Node.js process alive.

The following table shows reasoning levels for GPT-6.1, GPT-6.2, and GPT-6.3 models across `openai`, `azure`, and `openai-codex`. GPT-6.3 Astra is not on `azure`:

| Model | Supported levels | `off` | `minimal` |
| --- | --- | --- | --- |
| GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol | `low`, `medium`, `high`, `xhigh`, `max` | Not supported | Not supported |
| GPT-6.1 Sol | `low`, `medium`, `high`, `xhigh`, `max` | Not supported | `openai-codex` UI alias sending `low` (not supported on `openai` or `azure`) |
| GPT-6.1 Terra | `off`, `low`, `medium`, `high`, `xhigh`, `max` | Sends reasoning effort `none` | `openai-codex` UI alias sending `low` (not supported on `openai` or `azure`) |

### GitHub Copilot

If GitHub Copilot returns `"The requested model is not supported"`, enable the model in VS Code:

1. Open **Copilot Chat** in VS Code.
2. Click the model selector.
3. Select the model marked with a warning icon.
4. Click **Enable**. The model becomes available to your GitHub Copilot requests.

### Fireworks {#fireworks-deferred-tools}

Fireworks serves most catalog models on `anthropic-messages` (`https://api.fireworks.ai/inference`) and serves `glm-` and `kimi-k3` models on `openai-completions` (`https://api.fireworks.ai/inference/v1`). Fireworks `anthropic-messages` models enable `sendSessionAffinityHeaders` (for `x-session-affinity` prompt-cache routing) and `allowEmptySignature`, and disable `supportsEagerToolInputStreaming`, `supportsCacheControlOnTools`, and `supportsLongCacheRetention`. You can append `SystemMessage` entries with `toolsAdded` or `toolsRemoved` during a conversation. Then Fireworks `anthropic-messages` models fold the active tools into standard top-level `tools` schemas. The discovery tool name does not change this.

## Migrate from the legacy global API {#migrating-from-the-old-global-api}

Older releases exposed global functions (`stream()`, `complete()`, `getModel()`, `getModels()`, `getProviders()`, `registerApiProvider()`, `getEnvApiKey()`, and `registerImagesApiProvider()`). That API remains available as a strict superset on `@bastani/atomic-ai/compat` so you can update imports first and migrate incrementally:

```typescript
// Legacy root import
import { complete, getModel } from "@bastani/atomic-ai";

// Drop-in compat import (pi-ai's names; new code uses createModels() + providers)
import { complete, getModel } from "@bastani/atomic-ai/compat";
```

The following table maps legacy global calls to the `Models` API:

| Legacy compat API | Replacement |
| --- | --- |
| `getModel("openai", "gpt-4o-mini")` | `models.getModel("openai", "gpt-4o-mini")` or `getBuiltinModel()` from `@bastani/atomic-ai/providers/all` |
| `getModels("anthropic")`, `getProviders()` | `models.getModels("anthropic")`, `models.getProviders()`, or `getBuiltin*()` |
| `stream(model, ctx, opts)` | `models.stream(model, ctx, opts)` (with automatic provider auth resolution) |
| `registerApiProvider({ api, stream, streamSimple })` | `createProvider({ id, auth, models, api })` + `models.setProvider()` |
| `getEnvApiKey("openai")` | `await models.getAuth(model.provider)` |
| `streamAnthropic(model, ctx, opts)` | `stream` from `@bastani/atomic-ai/api/anthropic-messages`, or a provider in `Models` |
| `registerFauxProvider()` | `fauxProvider()` + `models.setProvider()` |
| `getImageModel("openrouter", id)`, `generateImages(model, ctx, { apiKey })` | `models.getModelOfType("image", "openrouter", id)` + `models.generateImages(model, ctx)` |

Image models live on regular providers (`createProvider({ models, images })`), typed as `ImageModel` and `ImageApi` with `type: "image"`. Use `builtinModels()`, `models.getModelOfType("image", ...)`, and `createProvider({ models, images })` instead of the removed `ImagesModels` and `ImagesProvider` helpers (`createImagesModels()`, `createImagesProvider()`, `openrouterImagesProvider()`, `builtinImagesModels()`).

## Troubleshoot `@bastani/atomic-ai` {#troubleshooting}

The following table covers common runtime, auth, and bundling issues:

| Symptom | Cause | How to fix |
| --- | --- | --- |
| `Provider is not configured: openai-images` even though ChatGPT OAuth is signed in | `openai-images` and `openai-decisions` borrow API keys only, skipping ChatGPT OAuth credentials. | Set `OPENAI_API_KEY` or save an API-key credential on `openai-api` or `openai`. |
| `Dynamic require of "child_process" is not supported` in a single-file Node.js ESM bundle | An upstream provider SDK uses dynamic CommonJS `require()`. | Add the `createRequire` banner shown in [Bundle Bedrock, OAuth, and CommonJS SDKs in Node.js](#bundle-bedrock-oauth-and-commonjs-sdks-in-nodejs). |
| Node.js process stays alive after a Codex WebSocket session ends | A pooled Codex WebSocket connection stays open for up to 5 minutes of inactivity. | Call `cleanupSessionResources(sessionId)` when the session finishes. |
| Custom OpenRouter proxy drops images in `classify()` | The proxy URL does not contain `openrouter.ai`, so auto-detection sends TypeSafe `assets` instead of OpenRouter image parts. | Set `compat.imageInput: "state-image-urls"` and `compat.sendImageOptInHeader: false` on the custom classifier model. |
| Direct `@bastani/atomic-ai/api/*` call throws synchronously | Direct API modules bypass `Models` auth resolution and context normalization. | Pass `apiKey` explicitly and wrap `context` with `normalizeContext()`, or call through a `Models` collection. |
| `"The requested model is not supported"` on GitHub Copilot | The model is not enabled in your GitHub Copilot account settings. | Enable the model from the VS Code Copilot Chat model selector. |

## Next steps

- Build a full tool-executing agent loop with [`@bastani/atomic-agent-core`](/libraries/agent-core).
- Add tracing and metrics to LLM calls with [`@bastani/atomic-telemetry`](/libraries/telemetry).
- Browse all standalone packages in [Standalone libraries](/libraries).
