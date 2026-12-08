---
title: "Register a custom provider"
sidebarTitle: "Register a Provider"
description: "Register custom providers with static or discovered models, pick a streaming API, create multi-account aliases, and unregister providers."
---

Use this guide to register a custom provider from an Atomic extension. Do this when you need dynamic model discovery at startup, custom handlers or authentication, or many accounts for the same provider. For static configuration with no TypeScript code, use [`~/.atomic/agent/models.json`](/models) instead.

## Before you begin

- Create an extension file under `~/.atomic/agent/extensions/EXTENSION_NAME/` or `.atomic/extensions/`, or prepare an inline SDK `extensionFactories` entry (see [Author extensions](/extensions/authoring)).
- Always `await` provider registrations inside an `async` extension factory so Atomic discovers them before the session starts.

## Static and dynamic model registration {#register-new-provider}

To register a provider with a fixed model list, supply `baseUrl`, `apiKey`, `api`, and `models`:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default async function (atomic: ExtensionAPI) {
  await atomic.registerProvider("acme-llm", {
    name: "Acme LLM",
    baseUrl: "https://API_HOST/v1",
    // Supports $ENV_VAR, ${ENV_VAR}, !command, or literal values.
    apiKey: "$ACME_LLM_API_KEY",
    api: "openai-completions",
    models: [
      {
        id: "acme-llm-large",
        name: "Acme LLM Large",
        reasoning: true,
        input: ["text", "image"],
        cost: {
          input: 3.0, // USD per million tokens.
          output: 15.0,
          cacheRead: 0.3,
          cacheWrite: 3.75,
        },
        contextWindow: 200000,
        maxTokens: 16384,
      },
    ],
  });
}
```

Replace the following:

- `API_HOST`: the hostname of your provider API, for example `api.acme-llm.example.com`.
- `ACME_LLM_API_KEY`: the environment variable name holding your provider API key (keep the leading `$`, or omit `apiKey` to sign in with `/login acme-llm`).

For servers whose available models change at runtime, fetch the list inside the `async` extension factory so startup waits before building the model picker:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default async function (atomic: ExtensionAPI) {
  const response = await fetch("http://localhost:1234/v1/models");
  const payload = (await response.json()) as {
    data: Array<{
      id: string;
      name?: string;
      context_window?: number;
      max_tokens?: number;
    }>;
  };

  await atomic.registerProvider("local-openai", {
    baseUrl: "http://localhost:1234/v1",
    apiKey: "$LOCAL_OPENAI_API_KEY",
    api: "openai-completions",
    models: payload.data.map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.context_window ?? 128000,
      maxTokens: model.max_tokens ?? 4096,
    })),
  });
}
```

Replace the following:

- `LOCAL_OPENAI_API_KEY`: the environment variable name holding your local server key (keep the leading `$`, or replace `"$LOCAL_OPENAI_API_KEY"` with a literal placeholder string for keyless servers).

Confirm that registration succeeded by starting Atomic and opening `/model` to verify that your models appear.

Providing `models` replaces all existing chat, image, classifier, and compactor models for that provider. These rules apply to `type`:

- Without `type`, Atomic registers a chat model.
- Image and classifier models need `type: "image"` or `type: "classifier"`, and matching handlers in `images` or `classifiers`.
- Compactor models use `type: "compactor"` (`ProviderCompactorModelConfig`). See [Compactor request contract](/compaction/reference#compactor-request-contract).

See the [mixed-operation provider example](/custom-provider#mixed-operation-providers).

Registered providers appear in `/login` alongside built-in providers: `/login acme-llm` prompts for an API key, saves it in `auth.json`, and displays configured status (such as `✓ env: ACME_LLM_API_KEY`). After you configure credentials, `/model` lists the provider's models; selecting a model without credentials reports `No API key found for acme-llm` with a `/login` hint. See [Credential resolution order](/providers/reference#resolution-order).

### API types

The `api` field selects one of Atomic's built-in chat streaming protocols, listed in the following table:

| API | Use for |
| --- | --- |
| `openai-completions` | OpenAI Chat Completions API and most OpenAI-compatible servers. |
| `openai-responses` | OpenAI Responses API. |
| `azure-openai-responses` | Azure OpenAI Responses API. |
| `openai-codex-responses` | OpenAI Codex Responses API. |
| `anthropic-messages` | Anthropic Claude Messages API and compatibles. |
| `mistral-conversations` | Native Mistral Conversations and Chat streaming. |
| `google-generative-ai` | Google Generative AI (Gemini API). |
| `google-vertex` | Google Vertex AI API. |
| `bedrock-converse-stream` | Amazon Bedrock Converse API. |
| `pi-messages` | Custom gateways speaking Atomic's native `pi-messages` protocol. |

For a `pi-messages` gateway, return `HTTP 404` when the requested model is unavailable or `HTTP 400` when the request is incompatible. Chat uses those statuses to advance to the next [fallback model](/settings#fallbackmodels) without retrying the same request. For a temporary outage, return a server error such as `HTTP 503` instead.

Image (`images`) and classifier (`classifiers`) handlers use their own operation-specific `api` keys independent of the preceding table. Compactor models (`type: "compactor"`) declare a compactor `api` string at the model or provider level and follow the [Compactor request contract](/compaction/reference#compactor-request-contract).

Most OpenAI-compatible servers use `openai-completions`. Configure model-specific thinking controls with `thinkingLevelMap` and server quirks with `compat`:

```typescript
models: [
  {
    id: "custom-model",
    name: "Custom Model",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 16384,
    thinkingLevelMap: {
      // Map Atomic thinking levels; null hides unsupported levels.
      minimal: null,
      low: null,
      medium: null,
      high: "default",
      xhigh: null,
      max: "max",
    },
    compat: {
      supportsDeveloperRole: false,
      supportsReasoningEffort: true,
      maxTokensField: "max_tokens",
      requiresToolResultName: true,
      thinkingFormat: "qwen",
      cacheControlFormat: "anthropic",
    },
  },
]
```

See [Compatibility fields](/models-configuration#compatibility) for every `compat` option (`thinkingFormat`, `cacheControlFormat`, session affinity, and tool flags). For native Mistral endpoints, use `mistral-conversations`; if you route a Mistral-compatible endpoint through `openai-completions`, configure `compat` flags explicitly.

### Auth header

When an endpoint expects `Authorization: Bearer <apiKey>` derived from the resolved `apiKey`, set `authHeader: true`:

```typescript
await atomic.registerProvider("custom-api", {
  baseUrl: "https://API_HOST/v1",
  apiKey: "$CUSTOM_API_KEY",
  authHeader: true,
  api: "openai-completions",
  models: [
    {
      id: "custom-chat",
      name: "Custom Chat",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 4096,
    },
  ],
});
```

Replace the following:

- `API_HOST`: the hostname of your API endpoint, for example `api.example.com`.
- `CUSTOM_API_KEY`: the environment variable name holding your API key (keep the leading `$`).

`authHeader: true` can be set while no API key resolves. For example, `CUSTOM_API_KEY` is unset, and no key is saved in `auth.json`. Then requests fail with a missing API key error.

## Multiple accounts for one provider

Use `atomic.registerProviderAlias()` to reuse an existing provider's models, OAuth flows, and transport under separate sign-ins:

1. Register each alias inside your `async` extension factory so it is available at startup:

   ```typescript
   import type { ExtensionAPI } from "@bastani/atomic";

   export default async function (atomic: ExtensionAPI) {
     for (let account = 1; account <= 3; account++) {
       await atomic.registerProviderAlias({
         id: `openai-${account}`,
         name: `OpenAI account ${account}`,
         provider: "openai",
       });
     }
   }
   ```

2. Start Atomic, and run `/login openai-1`. Choose **Use a subscription** (for ChatGPT sign-in on the Responses API of OpenAI) or **Use an API key**.
3. Do step 2 again for each alias.
4. Open `/model` and select an `openai-1` model to confirm that requests authenticate with that alias's saved credential.

<Note>
Confirm the intended account in your browser during sign-in. An alias isolates stored credentials in `auth.json`—it does not select an account automatically or increase provider quota.
</Note>

Aliases follow these runtime rules:

- **Isolated credentials.** Each alias stores and refreshes its own credentials without borrowing the source's stored sign-in or ambient environment keys. Keeping the same alias ID preserves saved credentials.
- **Main-chat fallback.** Separate alias names do not make a shared key or Codex account independent. Aliases can use the same account at the same endpoint. Then Atomic skips them together after a rejected credential or exhausted quota. It also skips them after a rate-limit wait longer than the retry limit, while a fallback on a different account remains. Use a separate account with its own quota for a backup. See [`fallbackModels`](/settings#fallbackmodels).
- **Supported authentication types.** Aliases work with OAuth sign-ins and non-empty stored API keys. For ambient-only authentication (such as an AWS profile or environment-based service account), use the original provider or register a full custom provider instead.
- **Inherited configuration.** Aliases inherit the source's endpoint, shared headers, models, derived Fast variants, OAuth callbacks, and request handling. Do not hard-code account secrets in source headers; supply per-account credentials through `/login`. Saved messages and callbacks keep the alias ID.
- **Catalog updates.** Source catalog updates are shared across aliases while availability filters run per alias credential. Aliases do not run separate catalog discovery, except `github-copilot` aliases, which refresh their own account's model list independently.

`registerProviderAlias()` enforces the following validation rules:

- `id` and `provider` must be distinct, non-empty strings.
- `id` cannot match any built-in provider, `models.json` provider, or existing non-alias extension provider.
- `provider` must already be registered and must point directly to a source provider, never to another alias.
- `registerProviderAlias({ id, name, provider })` is shorthand for `registerProvider(id, { aliasOf: provider, name })`. Only `aliasOf` and optional `name` are allowed on an alias; configure endpoints, headers, and `models.json` overrides on the source provider instead.
- Calling `await atomic.unregisterProvider("openai-1")` removes the alias without deleting its saved credentials in `auth.json`.

## Unregister a provider {#unregister-provider}

Call `await atomic.unregisterProvider(name)` to remove a provider registered with `registerProvider()` or `registerProviderAlias()`:

```typescript
await atomic.registerProvider("acme-llm", {
  baseUrl: "https://API_HOST/v1",
  apiKey: "$ACME_LLM_API_KEY",
  api: "openai-completions",
  models: [
    {
      id: "acme-llm-large",
      name: "Acme LLM Large",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
      contextWindow: 200000,
      maxTokens: 16384,
    },
  ],
});

// Remove later without running /reload.
await atomic.unregisterProvider("acme-llm");
```

Replace the following:

- `API_HOST`: the hostname of your provider API, for example `api.acme-llm.example.com`.
- `ACME_LLM_API_KEY`: the environment variable name holding your provider API key (keep the leading `$`).

Unregistering removes the provider's dynamic models, API key fallback, OAuth registration, and custom stream handlers, restoring any built-in provider it overrode. Calls made after startup apply immediately, without `/reload`. If the active session uses a model from the removed provider, Atomic refreshes the active model immediately. Calling `unregisterProvider()` for an unknown provider is a safe no-op.

## Next steps

<Columns cols={2}>
  <Card title="Add OAuth login" href="/custom-provider/oauth">
    Integrate browser, device-code, or manual-code OAuth sign-in with `/login`.
  </Card>
  <Card title="Implement streaming" href="/custom-provider/streaming">
    Build a custom `streamSimple` handler for a non-standard streaming protocol.
  </Card>
</Columns>
