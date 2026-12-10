---
title: "Configure custom models"
sidebarTitle: "Configure Custom Models"
description: "Add local or proxied chat and compactor models in models.json, configure prompt cache lifetimes, override built-in providers, and use image and classifier models."
---

Use this guide to do these tasks:

- Add custom providers, local inference servers (such as Ollama, LM Studio, or vLLM), HTTP proxies, or remote compactors in `~/.atomic/agent/models.json`.
- Call built-in classifiers and image models.

To keep `models.json` in a different directory, set `ATOMIC_CODING_AGENT_DIR` (or legacy `PI_CODING_AGENT_DIR`).

The following table directs you to the right page if you need a different task:

| Goal | Use this | Guide |
| --- | --- | --- |
| Pick a daily model, switch thinking levels, scope models, or set fallbacks | `/model`, `/thinking`, `/scoped-models`, or `settings.json` | [Choose a model](/models/choose-a-model) and [Settings reference](/settings#models-and-thinking) |
| Sign in with subscriptions, store API keys, or configure cloud providers | `/login`, `~/.atomic/agent/auth.json`, or environment variables | [Connect model providers](/providers) |
| Add custom chat or compactor models, proxy URLs, headers, or `modelOverrides` | `~/.atomic/agent/models.json` | This guide and [Model runtime and overrides](/models/reference) |
| Register custom streaming, image, classifier, or compactor APIs, OAuth flows, or dynamic discovery | Extension calling `atomic.registerProvider()` | [Build custom providers](/custom-provider) |

## Before you begin

- Install Atomic (see [Installation](/getting-started/installation)).
- Have your local server running (for example Ollama on `http://localhost:11434/v1`) or your proxy URL and API key ready.

<Note>
Keep three file rules in mind when editing `models.json`:

- **Single file, no merging.** Atomic reads only `models.json` from the active agent directory. It does not read project-scoped `.atomic/models.json`, fall back to `~/.pi/agent/models.json`, or merge `.pi` and `.atomic` model files.
- **Syntax and schema.** `models.json` supports `//` line comments, trailing commas, and leading UTF-8 byte order marks (BOMs); `/* */` block comments are not supported. Add `"$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/models.schema.json"` for editor validation and completion.
- **Reloading and validation errors.** After you save `models.json`, open `/model`, open `/scoped-models`, or run `/reload` to reload without restarting. If `models.json` contains a JSON or schema error, Atomic ignores the file, keeps built-in providers working, and shows an error banner in `/model`.
</Note>

For every schema field, see [`models.json` field reference](/models-configuration). For compatibility flags, value resolution, overrides, cost tiers, and derived fast variants, see [Model runtime and overrides](/models/reference).

## Add a local or OpenAI-compatible model

For local servers such as Ollama, LM Studio, or vLLM, only `id` is required per model. When needed, add explicit limits, modalities, pricing, and prompt cache lifetimes.

Add either the minimal or full configuration to `~/.atomic/agent/models.json`:

<Tabs>
  <Tab title="Minimal">
    ```json
    {
      "$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/models.schema.json",
      "providers": {
        "ollama": {
          "baseUrl": "http://localhost:11434/v1",
          "api": "openai-completions",
          "apiKey": "ollama",
          "models": [
            { "id": "llama3.1:8b" },
            { "id": "qwen2.5-coder:7b" }
          ]
        }
      }
    }
    ```
  </Tab>
  <Tab title="Full">
    ```json
    {
      "$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/models.schema.json",
      "providers": {
        "ollama": {
          "baseUrl": "http://localhost:11434/v1",
          "api": "openai-completions",
          "apiKey": "ollama",
          "models": [
            {
              "id": "llama3.1:8b",
              "name": "Llama 3.1 8B (Local)",
              "reasoning": false,
              "input": ["text"],
              "contextWindow": 128000,
              "maxTokens": 32000,
              "cost": {
                "input": 0,
                "output": 0,
                "cacheRead": 0,
                "cacheWrite": 0
              },
              "promptCache": { "short": 300, "long": 3600 }
            }
          ]
        }
      }
    }
    ```
  </Tab>
</Tabs>

Confirm that Atomic loaded your provider by opening `/model` (or running `atomic --list-models`) and selecting `ollama/llama3.1:8b`.

Keep these validation rules in mind:

- **`apiKey` is optional in the schema:** You can omit `apiKey` and save a key later with `/login PROVIDER`, where `PROVIDER` is the provider's name in `models.json`. But Atomic lists the models of a provider as available only when a credential is present. For this reason, local servers such as Ollama use a placeholder, such as `"apiKey": "ollama"`.
- **Every provider entry must be non-empty:** Include at least one of `baseUrl`, `headers`, `compat`, non-empty `models` or `modelOverrides`, `apiKey`, or `authHeader`. An empty `{}` object, or an entry containing only `"models": []` or `"modelOverrides": {}`, fails validation.
- **Required fields for custom `models`:** A custom provider that defines `models` needs these fields:
  - `baseUrl`. You do not need it when you override a built-in provider that already has one.
  - An `api`, at the provider or the model level.

### OpenAI-compatible server compatibility

Some OpenAI-compatible servers (such as Ollama, vLLM, or SGLang) reject the `developer` role or `reasoning_effort`. Set `compat` flags at the provider level (applies to every model under that provider) or the model level (overrides provider defaults):

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false
      },
      "models": [
        {
          "id": "gpt-oss:20b",
          "reasoning": true
        }
      ]
    }
  }
}
```

### Request tracing and duplicate charges

Atomic sends tracing headers and optional idempotency keys with the following behavior:

- **[`X-Client-Request-Id`](https://developers.openai.com/api/reference/overview#supplying-your-own-request-id-with-x-client-request-id):** Lets OpenAI find a request, also if the connection stopped before it returned an `x-request-id`. By default, Atomic sends a new universally unique identifier (UUID) for each Chat Completions or Responses attempt to `api.openai.com`. This includes retries. This does not change the session ID or prompt-cache key. Tracing IDs, including the `cf-aig-event-id` of Cloudflare, **do not prevent duplicate execution or billing**.
- **Z.ai and Zhipu Coding CN:** Get a new request ID on each attempt, including retries. The ID helps the provider find a request that timed out. It does not prevent duplicate work or charges.
- **`Idempotency-Key`:** Signals a supporting endpoint not to run the same operation twice. Atomic keeps the same key across retries of one request and generates another key for the next request. This option is off by default. Enable it only for `openai-completions` or `openai-responses` models whose endpoint explicitly documents support. Whether a duplicate is billed, and whether a retry can retrieve the original answer, depends on the endpoint.

For example, [OP Inference supports idempotency keys for Chat Completions](https://docs.opinference.com/docs/routing/idempotency). Add the following provider to `~/.atomic/agent/models.json`, export `OP_API_KEY` in the shell where you launch Atomic, and select `/model op-inference/openai/gpt-oss-120b`:

```json
{
  "providers": {
    "op-inference": {
      "baseUrl": "https://api.opinference.com/v1",
      "api": "openai-completions",
      "apiKey": "$OP_API_KEY",
      "models": [
        {
          "id": "openai/gpt-oss-120b",
          "compat": { "sendIdempotencyKey": true }
        }
      ]
    }
  }
}
```

OP Inference returns `409 idempotency_conflict` for a duplicate chat completion instead of replaying the answer. Atomic stops retrying that request when it receives this error. It also stops when the error body of a `409` arrives too late for Atomic to read. The reason is that a retry with the same key would most likely get the same conflict. When Atomic reads the body of a `409` and the body names a different error, Atomic retries as usual.

If you configured a fallback model, Atomic can still try the fallback as a separate request. This request can cause a separate charge. Do not set a static `Idempotency-Key` in `headers`. Unrelated requests must never share a key.

### Set prompt cache lifetimes {#prompt-cache-lifetimes}

When configuring a custom model or overriding a built-in model, declare `promptCache` with positive lifetimes in seconds for `short` and `long` cache-retention tiers:

```json
{
  "providers": {
    "acme-gateway": {
      "baseUrl": "https://GATEWAY_HOST/v1",
      "api": "anthropic-messages",
      "apiKey": "$GATEWAY_API_KEY",
      "models": [
        {
          "id": "claude-sonnet-4-6",
          "promptCache": {
            "short": 300,
            "long": 3600
          }
        }
      ]
    }
  }
}
```

Replace the following:

- `GATEWAY_HOST`: the hostname of your gateway, for example `gateway.example.com`.
- `GATEWAY_API_KEY`: the environment variable name holding your gateway API key (keep the leading `$`).

Atomic's [cache warming](/settings#models-and-thinking) runs only for retention tiers with a declared lifetime. If your endpoint does not advertise a predictable prompt-cache time to live (TTL), omit that tier or omit `promptCache` altogether.

## Proxy a built-in provider

To route a built-in provider through an HTTP proxy while keeping its built-in models, authentication, and derived `-fast` variants, set only `baseUrl`:

```json
{
  "providers": {
    "anthropic": { "baseUrl": "https://PROXY_HOST/v1" }
  }
}
```

Replace the following:

- `PROXY_HOST`: the hostname of your HTTP proxy, for example `proxy.example.com`.

## Add a Google AI Studio model

To add Google AI Studio models such as Gemma 4, configure `google-generative-ai` with a `baseUrl` and your Gemini API key:

```json
{
  "providers": {
    "google-studio": {
      "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
      "api": "google-generative-ai",
      "apiKey": "$GEMINI_API_KEY",
      "models": [
        {
          "id": "gemma-4-31b-it",
          "name": "Gemma 4 31B",
          "input": ["text", "image"],
          "contextWindow": 262144,
          "reasoning": true
        }
      ]
    }
  }
}
```

Export `GEMINI_API_KEY`, start Atomic from that shell, then open `/model` and select `google-studio/gemma-4-31b-it` to confirm that it appears.

## Catalog refresh and startup defaults

`/model` and `/scoped-models` display cached authenticated catalogs immediately while refreshing network-backed catalogs in the background for up to 15 seconds. Closing either picker cancels the refresh. From the shell, use [`--model`, `--models`, `--list-models`](/reference/cli#model-options) and `atomic update --models` to inspect or refresh catalogs.

Catalog refreshes and startup defaults follow these rules:

- **Direct `/model PROVIDER/MODEL`:** `PROVIDER` and `MODEL` are the provider's name and the model's `id`. Without an active model scope (`enabledModels` or `--models`), `/model PROVIDER/MODEL` checks cached models first and waits for a network refresh only on a miss. With a scope active, it searches only scoped models without triggering a refresh.
- **Failed or slow refreshes:** If a refresh times out or fails, Atomic keeps showing cached models; you do not need to reset `auth.json` or `~/.atomic`. Sign-in and sign-out changes stay in effect even if an earlier background refresh finishes afterward.
- **Unsupported `defaultProvider` or `defaultModel`:** Saved defaults resolve after built-in, `models.json`, and extension providers finish loading. If Atomic still does not support the saved provider, these results occur:
  - Interactive mode shows a warning, and keeps model selection open.
  - Print and JSON modes write the error to stderr, and exit with a nonzero code. JSON stdout stays valid JSON Lines (JSONL).
  - Remote procedure call (RPC) mode rejects `prompt` until you select a valid model.

For the full startup priority order and daily model switching, see [Choose a model](/models/choose-a-model#how-atomic-picks-your-startup-model). For programmatic catalog persistence in SDK hosts, see [Model catalog persistence and refresh](/sdk/reference#model-catalog-persistence-and-refresh).

## Add a remote compaction model {#remote-compaction-models}

To add a custom remote compaction endpoint, set `"type": "compactor"` on a model entry (or override built-in `morph/morph-compactor` parameters under `modelOverrides`). Custom compactor models never appear in `/model`; they appear automatically under `/settings` → **Compaction model**:

```json
{
  "providers": {
    "acme-compactor": {
      "baseUrl": "https://COMPACTOR_HOST/v1",
      "apiKey": "$COMPACTOR_API_KEY",
      "headers": {
        "X-Team": "platform"
      },
      "models": [
        {
          "id": "compact-v2",
          "name": "Internal Compactor v2",
          "type": "compactor",
          "api": "custom-compact",
          "endpointPath": "/compress",
          "compactionParams": {
            "target_ratio": 0.4,
            "preserve_recent": 2
          },
          "timeoutMs": 180000
        }
      ]
    }
  }
}
```

Replace the following:

- `COMPACTOR_HOST`: the hostname of your compaction service, for example `compact.example.com`.
- `COMPACTOR_API_KEY`: the environment variable name holding your compaction service API key (keep the leading `$`).

Each custom compactor needs `"api"` at the provider or the model level. The built-in Morph defines `"api": "morph-compact"`. Atomic sends `{ messages, query, model }`, and all keys in `compactionParams`. If you do not give `compactionParams`, the remote API uses its own defaults.

Compactor output has no built-in size limit. To reject output that is longer than a target token count, set `maxTokens` on the compactor model. Or give the compression parameter of the endpoint in `compactionParams`. See [Configure Morph or add a custom compactor](/compaction/custom-compactors#configure-morph-or-add-a-custom-compactor) and [Compaction reference](/compaction/reference#compactor-request-contract).

## Use classifier models {#use-classifier-models}

Classifier models answer typed questions (`choice`, `bool`, `score`) about structured JSON state. They do not make chat replies, and they do not appear in `/model`. You can use classifiers in these ways:

- Choose a classifier with [`decisionModel`](/settings#decisionmodel) for the structured-decision tool of Atomic (`structured_output`), and for SDK or extension decisions (`decide()`). By default, `decisionModel` is unset. See [Structured decisions](/sdk/structured-decisions).
- Call classifiers directly from [codemode](/codemode#classify) with `models.getAvailableOfType("classifier")` and `models.classify()`.

Atomic includes the following built-in classifiers:

- **Gemini Decisions:** `google-decisions/gemini-decision-1` answers yes/no, choice, and score questions about text and images. It uses your saved `/login google` API key, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`. See [Gemini Decisions](/providers#gemini-decisions) for supported inputs and limits.
- **OpenAI Decisions:** `openai-decisions/gpt-6-luna` uses OpenAI's [Decisions API](https://developers.openai.com/api/docs/guides/decisions). It has no `/login` entry. It uses the first OpenAI API key that it finds, in this order: `openai-api`, the `openai` API key, then `OPENAI_API_KEY`. It does not use ChatGPT sign-in.

  It accepts a maximum of 128 images and 922K tokens. Requests of more than approximately 600K tokens can get a gateway `504` timeout, and Atomic does not retry them. `openai/gpt-6-luna` always selects the chat model.
- **TypeSafe Jev (direct):** `typesafe/jev-latest` and `typesafe/jev-1.14.0` (up to 262K tokens with PNG or JPEG images; see [TypeSafe Jev](/providers#typesafe-jev)).
- **Cloudflare Workers AI:** Cloudflare Clef (`@cf/cloudflare/clef`, `@cf/cloudflare/clef-flash`, `@cf/cloudflare/clef-omni`, up to four PNG, JPEG, or WebP images) and TypeSafe Jev (`typesafe/jev`, `typesafe/jev-1.14.0`, PNG or JPEG images).
- **OpenRouter:** TypeSafe Jev (`~typesafe/jev-latest`, `typesafe/jev-1.13`, `typesafe/jev-1.14`), Cloudflare Clef, and third-party classifiers. Examples of third-party classifiers are Liquid D1 (`~liquid/d1-latest`), Perplexity Decider (`~perplexity/pplx-decider-latest`), Baseten (`baseten/bison-1`), Microsoft Decision (`microsoft/microsoft-decision-1.1`), Morph Reflex (`morph/reflex`), and Respan.
- **Vercel AI Gateway and OpenCode Zen:** Text-only TypeSafe Jev, and more Vercel AI Gateway classifiers. These include Baseten Bison and Mammoth, Liquid D1.2, Microsoft Decision 1 and 1.1, Perplexity Decider, Google Gemini Decision 1, and OpenAI GPT-6 Luna Decisions.
- **GitHub Copilot:** `github-copilot/microsoft-decision-1`, `github-copilot/microsoft-decision-1.1` (text only, 32,768-token context), and `github-copilot/gpt-6-luna-decisions` (text and images), authenticated with Copilot OAuth or `COPILOT_GITHUB_TOKEN`.
- **Local llama.cpp:** Native decision models and a next-token-probability fallback for chat models; see [Local classification](/llama-cpp#classification).

Open `/settings` → **Decision model** or run `models.getAvailableOfType("classifier")` in codemode to see every classifier available for your authenticated providers.

Built-in classifiers do not retry when the provider reports that your account is out of quota. Temporary throttles can still retry if the provider's requested wait fits within the [retry limit](/settings#retries-outside-chat). If you call `models.classify()` directly, failure results include `retryAfterMs` when the provider supplied a delay, even if it exceeded the limit. SDK callers can set the limit with `maxRetryDelayMs` (60,000 ms by default, `0` to disable it). If your quota is exhausted, wait for it to reset, replenish it, or choose a different provider.

Cloudflare Workers AI, OpenRouter, GitHub Copilot, and Vercel AI Gateway classifiers also use the **System One** classifier protocol of TypeSafe (`/v1/systemone`). It accepts different image request layouts for different hosts. `compat.imageInput` (`"assets"`, `"images"`, or `"state-image-urls"`) controls the layout. Built-in entries configure this automatically, and an override of `baseUrl` keeps it.

For a custom proxy to a different classifier service, set `imageInput` and `sendImageOptInHeader` in the provider-level `compat`. For example, a proxy in front of OpenRouter needs `"imageInput": "state-image-urls"` and `"sendImageOptInHeader": false`. If not, OpenRouter silently drops images. See [System One compatibility](/models-configuration#typesafe-system-one).

## Use image models {#use-image-models}

Image models generate and edit images instead of chatting and never appear in `/model`. Call them from [codemode](/codemode#generate-images) with `models.getAvailableOfType("image")` and `models.generateImages()`, or from an extension with `ctx.modelRegistry.generateImages()`.

Atomic includes three built-in image providers:

- **OpenAI Images (`openai-images`):**
  - **Models:** `gpt-image-1`, `gpt-image-1-mini`, `gpt-image-1.5`, `gpt-image-2`, `gpt-image-2.5-flare`, `gpt-image-2.5-sunburst`, `gpt-image-2.6-flare`, and `gpt-image-2.6-sunburst`.
  - **Authentication:** No separate `/login` entry; reuses the first OpenAI API key found (`openai-api`, `openai` API key, then `OPENAI_API_KEY`), skipping ChatGPT sign-in. If you only signed in with ChatGPT, save a key with `/login openai-api` or set `OPENAI_API_KEY`.
  - **Editing and options:** Give text and image blocks in `input`. The first untagged image is the base image. Extra untagged images are references. You can use the optional `role: "markup"` (on GPT Image 2.5 and later) or `role: "mask"`, but not both. These options are supported:
    - `size`, `quality`, `n`, `moderation`.
    - `background`. `"transparent"` needs `"png"` or `"webp"`.
    - `outputFormat`: `"png"`, `"jpeg"`, `"webp"`, and `"svg"` and `"gif"` on GPT Image 2.6.
    - `outputCompression`: `0`–`100` for JPEG and WebP.
    - `complexity`: `"low"`, `"medium"`, or `"high"` on GPT Image 2.6.
    - `safetyIdentifier`: a maximum of 128 characters.
  - **SVG and animated GIF (GPT Image 2.6):** `outputFormat: "svg"` needs `n: 1`, or no `n`. If your account needs `svg.model`, keep `svg` unset. Then Atomic automatically retries with `gpt-6.1-sol`. To use a specific authoring model, give `svg: { model, reasoning }`. `outputFormat: "gif"` accepts `frameCount` (`2`–`16`, default `9`) and `frameDurationMs` (`20`–`2000`, default `200`, rounded to 10 ms).
- **Gemini Images (`google-images`):** Generate and edit images with Google's Nano Banana models through the Gemini API.
  - **Authentication:** No separate `/login` entry. Atomic uses your Gemini API key in this order: the key that you saved with `/login google`, `GEMINI_API_KEY`, then `GOOGLE_API_KEY`.
  - **Editing:** Give text and image blocks in `input`, in order. The model edits the first image and uses the other images as references. Google documents a maximum of 14 images. Image roles (`markup` and `mask`) are not supported.
  - **Output:** Each request returns one image, and sometimes text. If a request returns no image, Atomic reports an error.
  - **Options:** The options and limits differ by model. See [Gemini image options](#gemini-image-options).
  - **Refused options:** Atomic refuses an option before it sends the request if the model does not accept it. It also refuses `quality`, `moderation`, `outputCompression`, `frameCount`, `frameDurationMs`, `svg`, and `safetyIdentifier`.
  - **Privacy and errors:** Atomic asks Google not to store the requests. A blocked prompt or image returns a moderation error, and Atomic does not retry it.
- **OpenRouter (`openrouter`):**
  - Reuses your OpenRouter credential (`/login openrouter` or `OPENROUTER_API_KEY`).
  - Exposes multi-vendor image models through OpenRouter's image generation API—such as `google/gemini-2.5-flash-image`, `google/gemini-3-pro-image`, `black-forest-labs/flux.2-pro`, `black-forest-labs/flux-3-image`, `openai/gpt-image-2.6-flare`, and `recraft/recraft-v4-pro-vector`. OpenRouter image models ignore OpenAI-specific `ImagesOptions`.
  - If OpenRouter reports that the account has no more quota, Atomic returns the error, and does not retry. Wait for the quota to reset, add more quota, or use a different provider.
  - Atomic can still retry temporary throttles if these two conditions are true:
    - An SDK caller sets `maxRetries` to more than its default of `0`.
    - The requested wait is not more than `maxRetryDelayMs` (60,000 ms by default).

The following [codemode](/codemode#generate-images) script generates an SVG icon with OpenAI Images:

```javascript
// @options: {"timeout_ms": 180000}
const painter = await models.getModelOfType(
  "image",
  "openai-images",
  "gpt-image-2.6-flare",
);
const result = await models.generateImages(
  painter,
  {
    input: [
      {
        type: "text",
        text: "A minimalist geometric compass icon, flat vector",
      },
    ],
  },
  { outputFormat: "svg" },
);
if (result.stopReason !== "stop") return result.error ?? result.errorMessage;
return {
  svgModel: result.svgModel,
  mimeTypes: result.output.map((block) => block.mimeType),
};
```

To register a custom image provider or API, see [Build custom providers](/custom-provider).

### Gemini image options {#gemini-image-options}

All `google-images` models accept these options:

- `size`: `"auto"`, or a size from [Google's size table](https://ai.google.dev/gemini-api/docs/image-generation#aspect-ratios-and-image-size), for example `"1024x1024"`, `"1344x756"` (16:9), or `"2048x2048"` (2K). The size chooses the aspect ratio and the resolution. The model chooses the exact pixels.
- `outputFormat`: `"png"` or `"jpeg"`.
- `n`: `1`, or omit it.

The following table shows the other options and limits of each model:

| Model | Resolutions | 1:4, 4:1, 1:8, and 8:1 sizes | `background` | `complexity` | `outputFormat: "svg"` |
| --- | --- | --- | --- | --- | --- |
| `gemini-nano-banana-3` | 1K, 2K, 4K, 8K | Yes | Yes | `"low"`, `"medium"`, `"high"` | Yes |
| `gemini-nano-banana-2.1` | 1K, 2K, 4K | Yes | No | `"low"`, `"medium"`, `"high"` | No |
| `gemini-3.1-flash-image` | 1K, 2K, 4K | Yes | No | `"low"`, `"high"` | No |
| `gemini-3.1-flash-lite-image` | 1K, 2K, 4K | No | No | `"low"`, `"high"` | No |
| `gemini-3-pro-image` | 1K, 2K, 4K | No | No | No | No |
| `gemini-2.5-flash-image` | 1K | No | No | No | No |

- `background` is `"transparent"`, `"opaque"`, or `"auto"`. `"transparent"` needs `outputFormat: "png"`, or no `outputFormat`.
- `complexity` sets how long the model thinks before it draws.
- `outputFormat: "svg"` returns a layered SVG and a PNG preview. If no SVG comes back, the request fails.

Atomic refuses an option that a model does not accept before it sends the request. The error is `invalid-option`, and `error.fields.field` names the option.

## Fallbacks and credentials {#fallbacks-and-credentials}

A model chain starts with a pinned model followed by `fallbackModels` in a session or subagent; `model: "auto"` starts with your configured default model. Atomic evaluates candidates in the chain with these rules:

- Candidates whose providers lack credentials are skipped before any request (recorded in session history and subagent run details). `auto` never selects an unauthenticated default model.
- A provider that rejects credentials (`HTTP 401` or an invalid, expired, revoked, or restricted key or token) is skipped for the rest of that chain. A model-scoped `HTTP 403` skips only that model.
- A chain with no usable candidate fails immediately and names each skipped model and provider. A single pinned model with no fallbacks is never replaced.

For full fallback, model-scope, and subagent selection rules, see [`fallbackModels`](/settings#fallbackmodels), [`enabledModels`](/settings#enabledmodels), [CLI model options](/reference/cli#model-options), and [Automatic model selection](/subagents/reference#automatic-model-selection).

## Troubleshoot custom models {#troubleshooting}

Use these checks when a custom provider or model does not behave as expected:

- **`/model` shows a `models.json` error banner:** Correct the JSON syntax or schema error in `~/.atomic/agent/models.json`. Then open `/model`, or run `/reload`. Remember that `/* */` block comments and empty `{}` provider entries fail validation.
- **Custom local models do not appear in `/model`:** Make sure of these items:
  - The provider has an `apiKey` or a saved `/login` credential. For local servers without a key, use a placeholder such as `"ollama"`.
  - You edited `~/.atomic/agent/models.json`, not a project-local `.atomic/models.json`.
- **A local OpenAI-compatible server returns `HTTP 400`:** Set `"supportsDeveloperRole": false` and `"supportsReasoningEffort": false` under `compat`, then run `/reload`.
- **Image generation fails with ChatGPT sign-in:** `openai-images` and `openai-decisions` skip ChatGPT sign-in and require an OpenAI API key. Save one with `/login openai-api` or export `OPENAI_API_KEY`.
- **Gemini image models are missing from `models.getAvailableOfType("image")`:** `google-images` needs a Gemini API key. Save one with `/login google`, or export `GEMINI_API_KEY`.

## Next steps

<Columns cols={2}>
  <Card title="Model runtime and overrides" href="/models/reference">
    Supported APIs, secret and header resolution, overrides, cost tiers, fast variants, and API compatibility rules.
  </Card>
  <Card title="models.json field reference" href="/models-configuration">
    Complete schema table for every provider, model, override, and compatibility field.
  </Card>
</Columns>
