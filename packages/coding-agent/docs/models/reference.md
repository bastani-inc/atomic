---
title: "Model runtime and overrides"
sidebarTitle: "Runtime & Overrides"
description: "Supported APIs, credential and header value resolution, model capabilities, overrides, derived fast variants, and API compatibility rules."
---

This reference tells how `models.json` and the model catalog of Atomic behave at runtime. It covers these subjects:

- Supported APIs.
- Secret and header value resolution.
- Built-in OpenAI model specifications.
- Overrides, and derived fast variants.
- API compatibility flags.

For task-based configuration examples, see [Configure custom models](/models).

<Columns cols={2}>
  <Card title="models.json field reference" href="/models-configuration">
    Complete schema-generated table of every provider, model, override, and compatibility field.
  </Card>
  <Card title="Build custom providers" href="/custom-provider">
    Register custom streaming, image, classifier, or compactor APIs and OAuth flows in an extension.
  </Card>
</Columns>

## Supported APIs

Set `api` at the provider level (default for chat and compactor models) or model level (override per model). The following table lists the four general-purpose chat APIs:

| API | Description |
| --- | --- |
| `openai-completions` | OpenAI Chat Completions (widest third-party compatibility). |
| `openai-responses` | OpenAI Responses API. |
| `anthropic-messages` | Anthropic Messages API. |
| `google-generative-ai` | Google Generative AI. |

Atomic also registers six provider-specific chat APIs (`mistral-conversations`, `azure-openai-responses`, `openai-codex-responses`, `bedrock-converse-stream`, `google-vertex`, and `pi-messages`). You can use them in `models.json` when you connect to a compatible gateway or proxy. For example, use `"api": "pi-messages"` for a gateway that speaks the native `pi-messages` protocol of Atomic. Use `"api": "mistral-conversations"` for a native Mistral endpoint.

Models with `"type": "compactor"` declare their own compactor `api` string (such as `"custom-compact"` or `"morph-compact"`). See [Custom compaction models](/compaction/custom-compactors).

## Provider configuration

Provider entries in `models.json` control endpoints, credentials, default headers, compatibility settings, and model definitions. See [Providers fields](/models-configuration#providers) for the full list of provider-level properties (`name`, `baseUrl`, `apiKey`, `api`, `headers`, `compat`, `authHeader`, `models`, and `modelOverrides`).

### Value resolution

`apiKey` and `headers` values accept three formats:

- **Shell command:** `"!<command>"` runs the command and uses trimmed stdout (10-second timeout, 1 MiB stdout limit; nonzero exit or empty stdout fails resolution). On Windows, Atomic runs commands through your configured shell (`shellPath` or Git Bash) first and falls back to the default shell if unavailable. The following examples read credentials from a password manager:

  ```json
  "apiKey": "!security find-generic-password -ws 'anthropic'"
  "apiKey": "!op read 'op://vault/item/credential'"
  ```

- **Environment variable:** `"$ENV_VAR"` or `"${ENV_VAR}"` interpolates the variable from the environment. Empty environment variables (`API_KEY=""`) count as unset. If any variable in a composite string (`"${PART_A}_${PART_B}"`) is unset or empty, the entire value fails to resolve. The following example references an environment variable:

  ```json
  "apiKey": "$PROVIDER_API_KEY"
  ```

- **Literal value:** Used directly when neither syntax matches. In non-command values, use `$$` for a literal `$` and `$!` for a literal `!`. The following example uses a literal string:

  ```json
  "apiKey": "API_KEY_LITERAL"
  ```

Replace the following:

- `PROVIDER_API_KEY`: the environment variable name holding your provider API key (keep the leading `$`).
- `API_KEY_LITERAL`: a literal API key string.

On startup, legacy bare uppercase names such as `PROVIDER_API_KEY` migrate to `$PROVIDER_API_KEY` only when that variable is set in the environment. If not, Atomic keeps them as literals. Use explicit `${ENV_VAR}` or `$ENV_VAR` syntax in custom configurations. When resolution fails, these rules apply:

- Atomic does not show `!command` text.
- Braced `${NAME}` references always report the unset variable name.
- Unbraced `$NAME` references report the name only when it looks like a POSIX-style environment variable name. As a result, literal secrets that contain `$` do not leak fragments.

<Note>
Keep two runtime rules in mind for `apiKey` resolution:

- **Uncached `!command` in `models.json` versus cached in `auth.json`:** Shell commands in `models.json` run uncached on every request. Wrap slow or rate-limited commands in a local caching script. By contrast, `auth.json` caches `!command` results (including failures) for the lifetime of the process. `/model` availability checks verify auth presence without running shell commands.
- **Built-in provider `apiKey` precedence:** Setting `apiKey` on a built-in provider in `models.json` takes precedence over that provider's built-in environment variable. If you set `"apiKey": "$UNSET_VAR"` and `UNSET_VAR` is unset or empty, resolution stops and returns no credential instead of falling back to the built-in environment variable. See [Credential resolution order](/providers/reference#resolution-order).
</Note>

### Custom headers

Attach static or dynamically resolved HTTP headers at the provider or model level, as shown in the following example:

```json
{
  "providers": {
    "custom-proxy": {
      "baseUrl": "https://PROXY_HOST/v1",
      "apiKey": "$PROXY_API_KEY",
      "api": "anthropic-messages",
      "headers": {
        "x-portkey-api-key": "$PORTKEY_API_KEY",
        "x-secret": "!op read 'op://vault/item/secret'"
      },
      "models": [
        { "id": "claude-sonnet-4-6" }
      ]
    }
  }
}
```

Replace the following:

- `PROXY_HOST`: the hostname of your proxy, for example `proxy.example.com`.
- `PROXY_API_KEY`: the environment variable name holding your proxy API key (keep the leading `$`).
- `PORTKEY_API_KEY`: the environment variable name holding your Portkey gateway API key (keep the leading `$`).

In `models.json`, every header value must be a string. A `null` header value suppresses a provider's default header only when returned by provider auth or a `before_provider_headers` extension hook.

## Model configuration

Model entries define context limits, supported modalities, pricing, thinking controls, and request parameters. For the complete schema table, see [Models fields](/models-configuration#models). It has these fields: `id`, `name`, `type`, `api`, `baseUrl`, `endpointPath`, `reasoning`, `thinkingLevelMap`, `input`, `inputLimits`, `cost`, `promptCache`, `contextWindow`, `maxTokens`, `timeoutMs`, `samplingParams`, `samplingParamsByThinkingLevel`, `compactionParams`, `headers`, and `compat`.

Key display and modality rules:

- `/model`, [`--list-models`](/reference/cli#model-options), the footer, fallback notices, and subagent labels show the raw `provider/id`, and then the active thinking level, such as `anthropic/claude-sonnet-4-6 high`. That is the exact value `--model provider/id:level` accepts. When the provider is clear, they show `id` in place of `provider/id`.
- `name` is used for `--model` and `enabledModels` fuzzy matching and secondary text in `/model`; it never replaces `id`.
- `input` declares the modalities Atomic sends: `["text"]`, `["text", "image"]`, or `["text", "image", "pdf"]`.
- `promptCache` accepts `{ "short": <seconds>, "long": <seconds> }` (positive numbers) declaring best-effort prompt-cache lifetimes for [cache warming](/settings#models-and-thinking); see [Set prompt cache lifetimes](/models#prompt-cache-lifetimes).

Anthropic documents that [all active Claude models support PDF input](https://platform.claude.com/docs/en/build-with-claude/pdf-support). Atomic advertises `"pdf"` only where it serializes document blocks: Anthropic Messages and Amazon Bedrock Converse. Claude mirrors on other providers stay at `["text", "image"]`. They change attached PDFs into a visible placeholder, and do not drop them silently. Bedrock Converse needs citations enabled for visual PDF processing and otherwise extracts text. Only `application/pdf` is accepted for `"pdf"`.

### OpenAI built-in models

The following tables compare context windows, pricing, thinking levels, and capabilities for Atomic's built-in GPT-6 models across first-party and cloud providers.

#### Context windows and pricing

Prices are in USD per million tokens as `input / cached input / cache write / output`:

| Model | Provider IDs | Context window | Standard (up to 272,000 input) | Standard (more than 272,000 input) | Fast | Ultrafast |
| --- | --- | --- | --- | --- | --- | --- |
| GPT-6.3 Astra | `openai/gpt-6.3-astra`, `openai-api/gpt-6.3-astra`, `openai-codex/gpt-6.3-astra` | 272,000 | $8 / $0.40 / $10 / $40 | $16 / $0.80 / $20 / $60 | `-fast` on `openai`, `openai-api`, `openai-codex`: $16 / $0.80 / $20 / $80 (over 272K: $32 / $1.60 / $40 / $120) | Not available |
| GPT-6.3 Astra (Bedrock) | `amazon-bedrock/openai.gpt-6.3-astra`, `amazon-bedrock/global.openai.gpt-6.3-astra`, `amazon-bedrock/us.openai.gpt-6.3-astra` | 272,000 | $0 until AWS publishes rates | $0 until AWS publishes rates | Not available | Not available |
| GPT-6.2 Astra | `openai/gpt-6.2-astra`, `openai-api/gpt-6.2-astra`, `openai-codex/gpt-6.2-astra`, `azure/gpt-6.2-astra`, `github-copilot/gpt-6.2-astra` | 272,000 on `openai`, `openai-api`, `openai-codex`; 1,050,000 on `azure`, `github-copilot` | $8 / $0.40 / $10 / $40 | $16 / $0.80 / $20 / $60 | `-fast` on `openai`, `openai-api`, `openai-codex`: $16 / $0.80 / $20 / $80 (over 272K: $32 / $1.60 / $40 / $120) | `-ultrafast` on `openai`, `openai-api`, `openai-codex`: $24 / $1.20 / $30 / $120 (over 272K: $48 / $2.40 / $60 / $180) |
| GPT-6.2 Sol | `openai/gpt-6.2-sol`, `openai-api/gpt-6.2-sol`, `openai-codex/gpt-6.2-sol`, `azure/gpt-6.2-sol`, `github-copilot/gpt-6.2-sol` | 500,000 on `openai-codex` and `openai` (ChatGPT sign-in); 272,000 on `openai` and `openai-api` (API key); 1,050,000 on `azure`, `github-copilot` | $2 / $0.10 / $2.50 / $10 | $4 / $0.20 / $5 / $15 (including Codex) | `-fast` on `openai`, `openai-api`, `openai-codex`: $4 / $0.20 / $5 / $20 (over 272K: $8 / $0.40 / $10 / $30) | `-ultrafast` on `openai`, `openai-api`, `openai-codex`: $6 / $0.30 / $7.50 / $30 (over 272K: $12 / $0.60 / $15 / $45) |
| GPT-6 Astra | `openai/gpt-6-astra`, `openai-api/gpt-6-astra`, `openai-codex/gpt-6-astra`, `github-copilot/gpt-6-astra` | 272,000 on `openai`, `openai-api`, `openai-codex`; 1,000,000 on `github-copilot` | $10 / $1 / $12.50 / $50 | $20 / $2 / $25 / $75 | `-fast` on `openai`, `openai-api`, `openai-codex`: $20 / $2 / $25 / $100 (over 272K: $40 / $4 / $50 / $150) | `-ultrafast` on `openai`, `openai-api`, `openai-codex`: $60 / $6 / $75 / $300 (over 272K: $120 / $12 / $150 / $450) |
| GPT-6 Astra (Bedrock) | `amazon-bedrock/openai.gpt-6-astra`, `amazon-bedrock/global.openai.gpt-6-astra`, `amazon-bedrock/us.openai.gpt-6-astra` | 1,050,000 | `global.`: $10 / $1 / $12.50 / $50; `openai.`, `us.`: $11 / $1.10 / $13.75 / $55 | `global.`: $20 / $2 / $25 / $75; `openai.`, `us.`: $22 / $2.20 / $27.50 / $82.50 | Not available | Not available |
| GPT-6.1 Sol | `openai/gpt-6.1-sol`, `openai-api/gpt-6.1-sol`, `openai-codex/gpt-6.1-sol`, `azure/gpt-6.1-sol`, `github-copilot/gpt-6.1-sol` | 500,000 on `openai-codex` and `openai` (ChatGPT sign-in); 272,000 on `openai` and `openai-api` (API key); 1,050,000 on `azure`, `github-copilot` | $2 / $0.10 / $2.50 / $10 | $4 / $0.20 / $5 / $15 with API key; none with ChatGPT sign-in | `-fast` on `openai`, `openai-api`, `openai-codex`: $4 / $0.20 / $5 / $20 (over 272K with API key: $8 / $0.40 / $10 / $30) | `-ultrafast` on `openai`, `openai-api`, `openai-codex`: $12 / $0.60 / $15 / $60 (over 272K with API key: $24 / $1.20 / $30 / $90) |
| GPT-6.1 Terra | `openai/gpt-6.1-terra`, `openai-api/gpt-6.1-terra`, `openai-codex/gpt-6.1-terra`, `azure/gpt-6.1-terra`, `github-copilot/gpt-6.1-terra` | 500,000 on `openai-codex`; 272,000 on `openai` and `openai-api`; 1,050,000 on `azure`, `github-copilot` | $1 / $0.05 / $1.25 / $5 | $2 / $0.10 / $2.50 / $7.50 (including Codex) | `-fast` on `openai` and `openai-api`: $2 / $0.10 / $2.50 / $10 (over 272K: $4 / $0.20 / $5 / $15) | Not available |

#### Thinking levels and capabilities {#reasoning-levels-and-capabilities}

The following table lists supported thinking levels and tool capabilities for each built-in model:

| Model | Reasoning levels | `off` | `minimal` | Tool search | Additional tools | Mid-conversation effort |
| --- | --- | --- | --- | --- | --- | --- |
| GPT-6.3 Astra | `low`, `medium`, `high`, `xhigh`, `max` | No | No | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex` | `openai` and `openai-api` with API key |
| GPT-6.3 Astra (Bedrock) | `low`, `medium`, `high`, `xhigh`, `max` | No | No | No | No | No |
| GPT-6.2 Astra | `low`, `medium`, `high`, `xhigh`, `max` | No | No | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex`, `github-copilot` | `openai` and `openai-api` with API key |
| GPT-6.2 Sol | `low`, `medium`, `high`, `xhigh`, `max` | No | No | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex`, `github-copilot` | `openai` and `openai-api` with API key |
| GPT-6 Astra | `low`, `medium`, `high`, `xhigh`, `max` | No | No | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex`, `github-copilot` | `openai` and `openai-api` with API key |
| GPT-6 Astra (Bedrock) | `low`, `medium`, `high`, `xhigh`, `max` | No | No | No | No | No |
| GPT-6.1 Sol | `low`, `medium`, `high`, `xhigh`, `max` | No | Codex UI alias sending `low`; no elsewhere | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex`, `github-copilot` | `openai` and `openai-api` with API key |
| GPT-6.1 Terra | `off`, `low`, `medium`, `high`, `xhigh`, `max` | Yes (sends `none`) | Codex UI alias sending `low`; no elsewhere | `openai`, `openai-api`, `openai-codex` | `openai`, `openai-api`, `openai-codex`, `github-copilot` | `openai` and `openai-api` with API key |

Additional rules apply across these rows:

- All entries accept text and image input and have a 128,000-token output limit.
- Over 272,000 aggregate input tokens, the long-context tier applies to the full request. OpenAI documents a 1,050,000-token API maximum for GPT-6 Astra, GPT-6.1 Terra, both GPT-6.2 models, and GPT-6.3 Astra. Increase `contextWindow` with `modelOverrides` only when you want the larger window and its pricing.
- With ChatGPT sign-in, GPT-6.1 Sol has no long-context surcharge on Standard, Fast, or Ultrafast. Provider aliases inherit the limits of their own sign-in method.
- `-fast` sends the base model ID with `service_tier: priority`, and `-ultrafast` sends `service_tier: "ultrafast"`. Do not pre-multiply catalog costs. Ultrafast is 6x Standard for GPT-6 Astra and GPT-6.1 Sol. See [OpenAI API pricing](https://developers.openai.com/api/docs/pricing?latest-pricing=ultrafast). GPT-6.2 Astra and GPT-6.2 Sol Ultrafast cost 3x Standard through February 28, 2027, and 6x Standard from March 1, 2027. GPT-6.3 Astra has no Ultrafast tier. See [Fast and Ultrafast tiers](/providers#fast-and-ultrafast-tiers) and [Fast models](/providers#fast-models).
- Codex's `minimal` UI alias and `ultra` orchestration preset are not separate API reasoning levels. GPT-6.3 Astra's `persistent` mode in Codex is not a thinking level in Atomic.
- Mid-conversation effort changes are covered in [Change GPT-6 thinking levels](#changing-gpt-6-thinking-levels).
- Amazon Bedrock also includes `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-sol`, and `gpt-6-luna`. They are direct `openai.*` IDs, and `global.openai.*` and `us.openai.*` inference profiles.
  - They have a 1,050,000 context window and 128,000 max output. They have no Fast or Ultrafast variant.
  - `global.` profiles use Standard rates. `openai.` and `us.` have a 10% regional premium.
  - Atomic sends each ID unchanged. It gives reasoning effort in `reasoning_effort` for `gpt-6-astra`, and in `reasoning.effort` for the other Bedrock GPT-6 models.
- Amazon Bedrock also includes `gpt-6.3-astra` as `openai.gpt-6.3-astra`, `global.openai.gpt-6.3-astra`, and `us.openai.gpt-6.3-astra`.
  - They use the 272,000 context window and the IDs that Codex lists. They accept text and image input.
  - AWS has not published their rates. Atomic shows their cost as $0 until a catalog row with rates replaces them.
- On GitHub Copilot, requests use Copilot's Responses endpoint and account policy governs access. Copilot fast models use their account-advertised IDs without derivation, and Codex Ultrafast does not apply.
- Atomic does not synthesize Azure OpenAI entries for GPT-6 Astra or GPT-6.3 Astra. Microsoft Foundry does not list GPT-6.3 Astra yet. OpenRouter publishes `openai/gpt-6.3-astra`. Vercel AI Gateway publishes `openai/gpt-6.3-astra` and `openai/gpt-6.3-astra-fast`. OpenRouter publishes `openai/gpt-6-astra` and `openai/gpt-6-astra-pro`; Vercel AI Gateway publishes `openai/gpt-6-astra` and `openai/gpt-6-astra-fast` as ordinary provider-owned IDs.
- On OpenAI Responses, these models use `prompt_cache_options.ttl: "30m"` for `cacheRetention: "long"` (earlier Responses models send `prompt_cache_retention: "24h"`). `none` sends explicit mode with no cache key; `short` omits cache options.

### Image input limits

Use `inputLimits.images.resize` to configure how incoming images are resized before entering conversation history (see [Input limits fields](/models-configuration#input-limits)):

```json
{
  "id": "vision-model",
  "input": ["text", "image"],
  "inputLimits": {
    "images": {
      "resize": {
        "maxWidth": 1568,
        "maxHeight": 1568,
        "maxBytes": 524288,
        "jpegQuality": 75
      }
    }
  }
}
```

`maxBytes` limits the base64-encoded payload size. Omitted resize fields default to 2000x2000 pixels, 4.5 MiB encoded, and JPEG quality 80. Built-in vision models carry this profile explicitly.

Atomic applies the active model's resize profile to `@file` attachments (after `before_agent_start` hooks finish), `read` output, and tool-returned images. Images are encoded one time before entering history, so switching models never rewrites past images or invalidates the prompt cache. Disable resizing globally with `images.autoResize`.

`inputLimits.maxRequestBytes`, `images.maxPerMessage`, and `images.maxPerRequest` record provider caps as metadata; Atomic does not rewrite or reject history based on them.

### Request sampling parameters {#sampling-parameters}

`samplingParams` merges arbitrary keys verbatim into every request body for OpenAI-compatible APIs (`openai-completions`, `openai-responses`, and `azure-openai-responses`) after Atomic's own fields, so its keys win:

```json
{
  "id": "deepseek-v4-flash",
  "samplingParams": {
    "temperature": 1.0,
    "top_p": 0.95,
    "top_k": 0,
    "min_p": 0
  }
}
```

Other APIs ignore `samplingParams`. Per-request keys override model defaults, and `modelOverrides` merges `samplingParams` per key. Malformed `samplingParams` fail `models.json` loading.

### Per-thinking-level sampling parameters {#sampling-by-thinking-level}

`samplingParamsByThinkingLevel` overlays sampling parameters per Atomic thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) on top of `samplingParams`:

```json
{
  "id": "qwen-thinking-model",
  "reasoning": true,
  "samplingParams": {
    "temperature": 1.0,
    "top_p": 0.95
  },
  "samplingParamsByThinkingLevel": {
    "off": {
      "temperature": 0.7,
      "top_p": 0.8
    },
    "high": {
      "top_k": 20
    }
  }
}
```

Atomic clamps unsupported thinking levels to the nearest supported level, then merges model `samplingParams`, the effective level's override, and request-level `samplingParams` in order. In `modelOverrides`, each level merges per key with the base model's entry for that level. On `openai-completions` models with `compat.supportsTemperature: false`, restricted keys (`temperature`, `top_p`, `top_k`) are still stripped from the final body.

For OpenAI-compatible servers that share reasoning and answer budgets (vLLM, Qwen/DashScope/SGLang, `llama.cpp`), set `compat.thinkingTokenBudgetField` (or its vLLM alias `compat.supportsThinkingTokenBudget: true`). Atomic sends the capped thinking budget and reserves at least 1,024 tokens for the answer.

The default budgets of Atomic are 1,024 (`minimal`), 2,048 (`low`), 8,192 (`medium`), and 16,384 (`high`). You can override them with `thinkingBudgets`. `xhigh` and `max` use the `high` budget. If no positive budget remains, Atomic does not send the field.

Avoid putting a fixed thinking-token cap in `samplingParams`, because it ignores `thinkingBudgets` and answer reservation.

### Request-wide cost tiers

Declare request-wide long-context pricing in `cost.tiers`. Both base `cost` and every tier require all four USD-per-million-token rates (`input`, `output`, `cacheRead`, `cacheWrite`); each tier also requires `inputTokensAbove`:

```json
{
  "id": "long-context-model",
  "cost": {
    "input": 1,
    "output": 2,
    "cacheRead": 0.25,
    "cacheWrite": 0.5,
    "tiers": [
      {
        "inputTokensAbove": 272000,
        "input": 2,
        "output": 3,
        "cacheRead": 0.5,
        "cacheWrite": 1
      }
    ]
  }
}
```

Atomic computes aggregate input as `input + cacheRead + cacheWrite`, selects tiers whose `inputTokensAbove` is strictly exceeded, and applies the highest matching tier to all four buckets. In the preceding example, 272,000 aggregate input tokens use base rates, and 272,001 use the tier rates.

In `modelOverrides`, scalar cost fields merge individually and preserve inherited tiers. Setting `cost.tiers` replaces the whole inherited array; pass `"tiers": []` to clear it:

```json
{
  "providers": {
    "openai": {
      "modelOverrides": {
        "gpt-6.2-sol": {
          "cost": {
            "input": 4,
            "tiers": []
          }
        }
      }
    }
  }
}
```

### Thinking level map

Use `thinkingLevelMap` to map Atomic thinking levels (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to provider values. Levels are selectable only when the active model supports them. In `modelOverrides`, `thinkingLevelMap` merges each key with the map of the base model. As a result, specify only the keys that you want to change, or to hide with `null`.

The following table describes each `thinkingLevelMap` value:

| Value | Description |
| --- | --- |
| omitted | Supported; uses the provider's default mapping (through `high`; `xhigh` and `max` are unsupported unless mapped). |
| string | Supported; sends this exact provider value. |
| `null` | Unsupported; hidden from UI and clamped away. |

The following configuration declares a model supporting only `off`, `high`, and `max`:

```json
{
  "id": "deepseek-v4-pro",
  "reasoning": true,
  "thinkingLevelMap": {
    "minimal": null,
    "low": null,
    "medium": null,
    "high": "high",
    "xhigh": null,
    "max": "max"
  }
}
```

The following configuration declares a model where thinking cannot be disabled:

```json
{
  "id": "always-thinking-model",
  "reasoning": true,
  "thinkingLevelMap": {
    "off": null
  }
}
```

Requesting `off` on a model with `"off": null` runs it at its lowest supported level rather than leaving effort to the provider's default. Sessions, `:off` subagents, and branch summaries select the lowest supported level in the map, so mark unsupported levels `null`.

SDK requests arriving without a reasoning level fall back automatically. These rules apply:

- OpenAI Responses, OpenAI Completions, and Mistral send the lowest mapped string value. If no value is mapped, they keep the provider default.
- `thinkingFormat: "openrouter"` sends the lowest supported level, also without an explicit string value.
- Budget-based Gemini models use the `thinkingBudgets` value of that level.

When this fallback occurs, Atomic records a `thinking_off_fallback` diagnostic entry on the assistant message.

Move older `compat.reasoningEffortMap` entries to model-level `thinkingLevelMap`.

Running `/thinking` opens the thinking-level selector, and `/thinking <level>` selects a level directly (case-insensitive, matching `:level` suffixes in `--model`, `enabledModels`, and `fallbackModels`). Choosing a level applies it immediately and saves it as the startup default in both `settings.modelThinkingLevels` (for the active model) and `settings.defaultThinkingLevel`. Open `/settings` → **Default thinking level per model** to review saved per-model levels.

### Context window

`contextWindow` sets the model's context size in tokens for budgeting, compaction thresholds, footer stats, session replay, and remote procedure call (RPC) or SDK state:

```json
{
  "id": "long-context-model",
  "reasoning": true,
  "contextWindow": 400000
}
```

Built-in models inherit `contextWindow` from Atomic's built-in model catalog, and discovered GitHub Copilot models read it from your account's `/models` list. Override one with `modelOverrides`:

```json
{
  "providers": {
    "github-copilot": {
      "modelOverrides": {
        "gpt-6.1-sol": {
          "contextWindow": 272000
        }
      }
    }
  }
}
```

Add a custom model ID under a built-in provider with `models`:

```json
{
  "providers": {
    "github-copilot": {
      "models": [
        {
          "id": "custom-copilot-model",
          "contextWindow": 400000
        }
      ]
    }
  }
}
```

## Override built-in providers {#overriding-built-in-providers}

Route a built-in provider through a proxy while preserving all built-in models and authentication:

```json
{
  "providers": {
    "anthropic": {
      "baseUrl": "https://PROXY_HOST/v1"
    }
  }
}
```

Replace the following:

- `PROXY_HOST`: the hostname of your proxy, for example `proxy.example.com`.

Include `models` to upsert custom entries alongside built-in models:

```json
{
  "providers": {
    "anthropic": {
      "baseUrl": "https://PROXY_HOST/v1",
      "apiKey": "$ANTHROPIC_API_KEY",
      "api": "anthropic-messages",
      "models": [
        { "id": "claude-custom-alias", "name": "Custom Claude" }
      ]
    }
  }
}
```

Replace the following:

- `PROXY_HOST`: the hostname of your proxy, for example `proxy.example.com`.

Merging follows two rules:

- Built-in models remain registered.
- Custom models upsert by `id`: matching IDs replace the built-in entry, and additional IDs are added alongside built-ins.

## Per-model overrides

Use `modelOverrides` to patch specific built-in, custom, or extension-registered chat and compactor models without replacing the provider's model list. See [Model overrides fields](/models-configuration#model-overrides) for all supported fields.

The following example overrides a single OpenRouter model's display name and routing preference:

```json
{
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "anthropic/claude-sonnet-4.6": {
          "name": "Claude Sonnet 4.6 (Bedrock Route)",
          "compat": {
            "openRouterRouting": {
              "only": ["amazon-bedrock"]
            }
          }
        }
      }
    }
  }
}
```

Overrides follow these rules:

- Atomic reads a single `models.json` from the active agent directory and never merges `.pi` and `.atomic` model files.
- Atomic retains parsed `modelOverrides` for models registered later by extensions through `atomic.registerProvider()`; unknown IDs are ignored otherwise.
- `modelOverrides` runs after `models` and extension registrations. As a result, it applies to built-in, extension-registered, and same-ID custom chat and compactor models. It also applies to derived `-fast` and `-ultrafast` variants. Image and classifier models are unaffected.
- Nested objects merge per key rather than wiping siblings: `compat` (including `openRouterRouting`, `vercelGatewayRouting`, `chatTemplateKwargs`, and `chatTemplateArgs`), `inputLimits` (including `images` and `images.resize`), `promptCache`, `thinkingLevelMap`, `samplingParams`, `samplingParamsByThinkingLevel` (per level), and `compactionParams` (on compactor models).
- `headers` shallow-merges (when both a custom `models` entry and `modelOverrides` set the same header key, the custom `models` entry's header wins). Provider-level headers stay separate and combine at request time.
- Scalar `cost` overrides preserve inherited `tiers`; providing `cost.tiers` replaces the entire array (`[]` clears it).

## Derived fast model variants

Some providers enable fast mode through a request parameter: OpenAI and xAI `service_tier`, and Anthropic `speed`. For these providers, Atomic derives `<model-id>-fast` variants, and eligible `<model-id>-ultrafast` variants. It does this after it composes built-in catalogs, `models.json` entries, extension models, and base `modelOverrides`. Any `modelOverrides` entry keyed on the derived `-fast` or `-ultrafast` ID then applies to that derived entry. GitHub Copilot publishes its own fast IDs without derivation. See [Fast models](/providers#fast-models) for eligibility.

Keep these rules in mind when customizing providers in `models.json`:

- **Custom entries in `models` never get derived fast or ultrafast variants**, even when replacing a built-in model ID. Use `modelOverrides` instead of `models` to customize a built-in model while keeping its derived sibling.
- **Exact IDs win.** A provider, `models.json`, or an extension can define the exact `<base-id>-fast` or `<base-id>-ultrafast` ID. Then Atomic keeps that entry, does not derive a duplicate, and shows a warning at startup. The `-fast` or `-ultrafast` suffix alone never adds fast routing.
- **`modelOverrides` works on derived IDs.** Overriding the base model flows down to its derived sibling; overriding the derived ID (such as `modelOverrides["gpt-6.2-sol-fast"]`) wins while keeping fast-route metadata intact.

Both derived `-fast` and `-ultrafast` variants inherit the base model's standard `cost` and its built-in `serviceTiers` pricing metadata. At request time, the adapter bills from the `serviceTiers` rates of the serving tier. When no tier table is defined, it applies the Fast multiplier. When a matching tier rate exists, it ignores `model.cost`.

Do not pre-multiply standard costs in `modelOverrides`. An override of `cost` on a derived `-ultrafast` variant, or on a `-fast` variant that has `serviceTiers`, does not change billed tier rates. The reason is that `modelOverrides` has no `serviceTiers` field. Other override fields (`name`, `contextWindow`, `thinkingLevelMap`, `headers`, `compat`) still apply to derived `-fast` and `-ultrafast` IDs.

## Anthropic messages compatibility

For all `compat` options, see [Anthropic Messages compatibility fields](/models-configuration#anthropic-messages). The options are `supportsEagerToolInputStreaming`, `supportsLongCacheRetention`, `sendSessionAffinityHeaders`, `supportsCacheControlOnTools`, `supportsTemperature`, `forceAdaptiveThinking`, `allowEmptySignature`, `supportsStrictTools`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages`, `supportsMidConvoToolChanges`, `supportsMessageThreads`, `allowedFallbackModels`, `enforcesPreservedThinkingBinding`, `delegatesThinkingModelBinding`, and `supportsForcedToolChoice`.

By default, Atomic sends per-tool `eager_input_streaming: true`. If a proxy rejects that field, set `supportsEagerToolInputStreaming: false` to omit it and send the legacy `fine-grained-tool-streaming-2025-05-14` beta header instead:

```json
{
  "providers": {
    "anthropic-proxy": {
      "baseUrl": "https://PROXY_HOST",
      "api": "anthropic-messages",
      "apiKey": "$ANTHROPIC_PROXY_KEY",
      "compat": {
        "supportsEagerToolInputStreaming": false,
        "supportsLongCacheRetention": true
      },
      "models": [
        {
          "id": "claude-opus-4-8",
          "reasoning": true,
          "input": ["text", "image"]
        }
      ]
    }
  }
}
```

Replace the following:

- `PROXY_HOST`: the hostname of your Anthropic proxy, for example `proxy.example.com`.
- `ANTHROPIC_PROXY_KEY`: the environment variable name holding your proxy API key (keep the leading `$`).

`supportsMidConvoEffort` and `enforcesPreservedThinkingBinding` compose independently. Enable `supportsMidConvoEffort` only for exact transports that accept effort-only system messages. It also tells Anthropic (`prefix_mismatch_behavior: "drop_block"`) to drop invalidated signed thinking blocks when effort changes during the conversation. Then Anthropic does not reject the request. Use `enforcesPreservedThinkingBinding` for transports that enforce preserved-thinking prefixes without supporting effort-only system messages.

`supportsForcedToolChoice` and `supportsTemperature` also apply on `bedrock-converse-stream` and `openai-completions` models because they describe model behavior across every mirror. On `openai-completions`, `supportsTemperature: false` strips `temperature`, `top_p`, and `top_k` after merging `samplingParams`.

### Server-side fallback configuration

Set `compat.allowedFallbackModels` (up to three targets, each with `provider`, `model`, and complete `cost` metadata) at the provider level, on a custom model, or in `modelOverrides`. A supplied array replaces inherited targets; set `[]` to disable them:

```json
{
  "providers": {
    "anthropic": {
      "modelOverrides": {
        "claude-fable-5-1": {
          "compat": { "allowedFallbackModels": [] }
        }
      }
    }
  }
}
```

Example target entry: `{ "provider": "anthropic", "model": "claude-opus-5", "cost": { "input": 5, "output": 25, "cacheRead": 0.5, "cacheWrite": 6.25 } }`. Verify current provider rates and permitted targets before configuring them.

### Forced tool use on Claude Fable 5.1

Claude Fable 5.1 rejects forced tool use (`tool_choice` `any` or a named tool) with `HTTP 400` on every platform. Use `tool_choice: {"type": "auto"}` with strict tool schemas or structured outputs instead.

Atomic's interactive agent loop sends only `auto` or `none`, so interactive sessions never hit this limit. Library callers can use `@bastani/atomic-ai` (`anthropic-messages`, `bedrock-converse-stream`, or `openai-completions`) against a model with `supportsForcedToolChoice: false`. Then they fail immediately, before they send the request. As a result, gateways such as OpenRouter cannot silently drop the forced choice.

Atomic never rewrites a forced tool choice to `auto` automatically; branch on `compat.supportsForcedToolChoice` if you want fallback behavior. `auto` and `none` are never altered.

On `openai-completions`, the four rejected forced forms are `"required"`, `{"type": "function", ...}`, `{"type": "custom", ...}`, and `{"type": "allowed_tools", "allowed_tools": {"mode": "required", ...}}`. `allowed_tools` with `"mode": "auto"` narrows candidate tools without forcing a call and passes through unchanged.

Scope notes: Claude Fable 5 and Claude Fable 5.2 are not restricted (only Fable 5.1 / Mythos 5.1 restrict forced tool use), whereas `supportsTemperature: false` applies across Fable generations. Unversioned aliases such as OpenRouter's `~anthropic/claude-fable-latest` are not guarded; pin a versioned ID if you need the guard.

### Preserved thinking and model switches

On first-party `anthropic` models, switching to Claude Fable 5.1 preserves earlier Claude reasoning blocks, and switching back drops unreadable blocks without billing for them. Text, tool calls, and tool results always remain intact. See [Anthropic's preserved-thinking guide](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking).

Changes to the system prompt, tools, or prefix can invalidate signed reasoning. Then Atomic tells Fable 5.1 to drop the affected thinking blocks, so that the turn does not fail. Atomic records an `anthropic_input_transformations` diagnostic entry on the assistant message, with a summary of the dropped blocks. [Compaction](/compaction) resets the signed reasoning chain; earlier thinking blocks do not cross a compaction boundary.

Server-side fallback might continue a declined Claude Fable 5 (`claude-fable-5`) response with Claude Opus 4.8 or Claude Opus 5. Both Fable 5.1 (`claude-fable-5-1`) and Fable 5.2 (`claude-fable-5-2`) fall back only to Claude Opus 5 (`claude-opus-5`) because Opus 4.8 does not accept per-message effort. When a server-side fallback answers a turn, the assistant message keeps a `fallback` metadata marker. It records the model that served the response, so that usage and cost tracking stay accurate. When SDK callers replay history, keep that marker unchanged.

These behaviors apply automatically only on first-party `anthropic` routes. Enable `compat.delegatesThinkingModelBinding` and `compat.enforcesPreservedThinkingBinding` on custom providers only when the target service supports them.

## OpenAI compatibility

Use provider-level or model-level `compat` overrides for partial OpenAI-compatible endpoints. See [OpenAI Completions compatibility fields](/models-configuration#openai-completions) and [OpenAI Responses compatibility fields](/models-configuration#openai-responses) for the complete field tables (including Atomic's `supportsGrammarTools` alias for `supportsOpenAIGrammarTools`).

The following example disables streaming usage and switches the max-tokens field for a local OpenAI-compatible endpoint:

```json
{
  "providers": {
    "local-llm": {
      "baseUrl": "http://localhost:8080/v1",
      "api": "openai-completions",
      "compat": {
        "supportsUsageInStreaming": false,
        "maxTokensField": "max_tokens"
      },
      "models": [
        { "id": "llama-3.3-70b" }
      ]
    }
  }
}
```

### Thinking formats and gateway routing

Choose the `compat.thinkingFormat` value your OpenAI-compatible endpoint expects (when omitted, Atomic auto-detects from the provider URL):

- `openai`: sends top-level `reasoning_effort`.
- `openrouter`: sends `reasoning: { effort }`.
- `deepseek`: sends `thinking: { type }` plus `reasoning_effort` when supported.
- `together`: sends `reasoning: { enabled }` plus `reasoning_effort` when `supportsReasoningEffort` is enabled.
- `baseten`: sends configurable `chat_template_args` with `chatTemplateArgs` plus `reasoning_effort` when supported.
- `zai`: sends `thinking: { type }`.
- `qwen`: sends top-level `enable_thinking`.
- `qwen-chat-template`: sends `chat_template_kwargs.enable_thinking` and `preserve_thinking` for local Qwen servers.
- `chat-template`: sends configurable `chat_template_kwargs` with `chatTemplateKwargs`.
- `string-thinking`: sends a top-level string `thinking` field.
- `ant-ling`: sends `reasoning: { effort }` only when the mapped effort is non-null.

Each entry in `chatTemplateKwargs` (`thinkingFormat: "chat-template"`) or `chatTemplateArgs` (`thinkingFormat: "baseten"`) accepts either a literal JSON primitive (`string`, `number`, `boolean`, or `null`) or a dynamic variable object:

```json
{
  "compat": {
    "thinkingFormat": "chat-template",
    "chatTemplateKwargs": {
      "thinking": { "$var": "thinking.enabled" },
      "reasoning_effort": { "$var": "thinking.effort", "omitWhenOff": true },
      "thinking_budget": { "$var": "thinking.budget", "omitWhenOff": true },
      "preserve_thinking": true
    }
  }
}
```

Set `"omitWhenOff": true` on a `$var` entry to omit that key completely when thinking is `off`.

`thinkingTokenBudgetField` is independent of `thinkingFormat`. Do not enable it on DashScope Qwen models that send `reasoning_effort`, because DashScope rejects both fields together. Set `cacheControlFormat: "anthropic"` for OpenAI-compatible proxies that accept Anthropic-style `cache_control` markers on text and tool definitions.

The following example configures OpenRouter provider routing. These rules apply:

- `max_price` accepts `prompt`, `completion`, `image`, `audio`, and `request` as numbers or strings.
- `preferred_min_throughput` and `preferred_max_latency` accept `p50`, `p75`, `p90`, and `p99` cutoffs. A single number is a shorthand for `p50`.

```json
{
  "providers": {
    "openrouter": {
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "$OPENROUTER_API_KEY",
      "api": "openai-completions",
      "models": [
        {
          "id": "anthropic/claude-sonnet-4.6",
          "name": "OpenRouter Claude Sonnet 4.6",
          "compat": {
            "openRouterRouting": {
              "allow_fallbacks": true,
              "require_parameters": false,
              "data_collection": "deny",
              "zdr": true,
              "enforce_distillable_text": false,
              "order": ["anthropic", "amazon-bedrock", "google-vertex"],
              "only": ["anthropic", "amazon-bedrock"],
              "ignore": ["gmicloud", "friendli"],
              "quantizations": ["fp16", "bf16"],
              "sort": {
                "by": "price",
                "partition": "model"
              },
              "max_price": {
                "prompt": 10,
                "completion": 20,
                "image": 1,
                "audio": 1,
                "request": 0.05
              },
              "preferred_min_throughput": {
                "p50": 100,
                "p75": 80,
                "p90": 50
              },
              "preferred_max_latency": {
                "p50": 1,
                "p75": 2,
                "p90": 3,
                "p99": 5
              }
            }
          }
        }
      ]
    }
  }
}
```

The following example restricts Vercel AI Gateway routing to specific upstream providers (export `AI_GATEWAY_API_KEY` before launching Atomic):

```json
{
  "providers": {
    "vercel-ai-gateway": {
      "baseUrl": "https://ai-gateway.vercel.sh/v1",
      "apiKey": "$AI_GATEWAY_API_KEY",
      "api": "openai-completions",
      "models": [
        {
          "id": "moonshotai/kimi-k2.7-code",
          "name": "Kimi K2.7 Code (Fireworks on Vercel)",
          "reasoning": true,
          "input": ["text", "image"],
          "cost": {
            "input": 0.95,
            "output": 4,
            "cacheRead": 0.19,
            "cacheWrite": 0
          },
          "contextWindow": 256000,
          "maxTokens": 32768,
          "compat": {
            "vercelGatewayRouting": {
              "only": ["fireworks", "novita"],
              "order": ["fireworks", "novita"]
            }
          }
        }
      ]
    }
  }
}
```

### Change GPT-6 thinking levels {#changing-gpt-6-thinking-levels}

With an API key on `openai` or `openai-api`, a change of thinking effort during a session on GPT-6 models sends a `configuration_update` input item. This keeps the prompt-cache prefix, also during tool use. ChatGPT sign-in and thinking `off` send request-level effort instead. Other prompt or tool edits can still invalidate the cache.

Enable `compat.supportsMidConvoEffort` on custom `openai-responses` endpoints only if they accept `configuration_update` items; set it to `false` if an endpoint rejects them.

## Constrained tool sampling

Tools can request `{ type: "json_schema", strict: "prefer" | "require" }` or `{ type: "grammar", variants: { openai_lark?: string, openai_regex?: string } }`. `prefer` falls back to standard tool calling when strict enforcement is unavailable; `require` fails the request. Grammar tools use OpenAI custom-tool syntax and fall back to ordinary functions when unsupported.

On the OpenAI Responses APIs, Atomic sends all function tools that it does not make strict with `strict: false`. These APIs are `openai-responses` (which the GPT models of GitHub Copilot use), `azure-openai-responses`, and `openai-codex-responses`. These backends treat a tool without the field as strict, and require all optional properties. Then the model must fill fields that it does not need.

The other APIs never make a tool strict without saying so. Chat Completions sends `strict: false` where `compat.supportsStrictMode` allows the field and leaves it out elsewhere, and Mistral always sends it. Anthropic and Bedrock Converse add `strict: true` only to strict tools and treat a missing field as not strict.

Gemini has no per-tool `strict` field and sets one function-calling mode for the whole request. A `toolChoice` of `"none"` or `"any"` selects `NONE` or `ANY`. In other cases, on Gemini 3 and later, Atomic selects `VALIDATED` when one or more tools are strict. That mode covers calls to all tools in the request. Only the strict tools get the strict schema; the other tools keep their own schema.

Strict mode lists every property as required, so Atomic sends an optional property as nullable (`{ anyOf: [schema, { type: "null" }] }`). The property's `description` stays on the property itself, where the model reads it, not inside the wrapped schema.

Atomic checks explicit model capability metadata rather than guessing from provider names. Capable OpenAI, Anthropic, Bedrock Converse, Mistral, and Gemini 3 (Google and Vertex) models support strict JSON-schema sampling. Earlier Gemini models fall back on `prefer`, and fail on `require`. OpenAI grammar tools require capable GPT-5 or later models on endpoints that preserve custom tools without gateway normalization.

## Catalog freshness and precedence

Atomic caches remote catalogs in `~/.atomic/agent/models-store.json`, keeps each provider's last usable snapshot on refresh failure, and prefers newer built-in data over stale remote caches. Final resolution layers built-in catalogs, fresh persisted or remote data, the active agent directory's single `models.json`, and extension provider registrations and overrides. Project `.atomic` and `.pi` model files and legacy agent-directory model files are never merged. For catalog URL and offline variables, see [Environment variables](/environment-variables); for programmatic catalog control, see [SDK](/sdk) and [Model catalog persistence and refresh](/sdk/reference#model-catalog-persistence-and-refresh).

Built-in Claude Opus 5 entries on Anthropic and Amazon Bedrock carry adaptive-thinking, prompt-caching, strict-tool, and `xhigh` metadata where advertised. Custom entries for similar models must declare matching `compat` capabilities explicitly rather than relying on the display name.
