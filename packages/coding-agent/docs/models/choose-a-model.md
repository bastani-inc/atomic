---
title: "Choose a model"
sidebarTitle: "Choose a Model"
description: "Pick how to connect models, switch models and thinking levels during a session, scope and fall back across models, and troubleshoot model selection."
---

Use this guide if you run Atomic day to day and want to choose a connection method, switch models and thinking levels during a session, narrow your active model rotation, or configure automatic fallbacks. To sign in or store API keys for the first time, see [Connect model providers](/providers). To configure Ollama, LM Studio, vLLM, or custom proxies in `models.json`, see [Configure custom models](/models).

## Before you begin

- Install Atomic (see [Installation](/getting-started/installation)).
- Authenticate at least one cloud provider with `/login` or an environment variable (see [Connect model providers](/providers)), or start a local inference server.

## Pick how to connect

Atomic includes built-in model catalogs for cloud subscriptions, API-key providers, and local inference servers. The following table matches common goals to the right starting guide:

| Goal | Method | Start here |
| --- | --- | --- |
| Use an existing Claude, ChatGPT/Codex, GitHub Copilot, Kimi Code, Meta, OpenRouter, or xAI account | Subscription or account sign-in (`/login`) | [Connect model providers](/providers#subscriptions) |
| Pay per token with an API key or cloud account (Anthropic, OpenAI, Google, Azure, Bedrock, Vertex, OpenRouter, Cloudflare, and others) | API key saved with `/login`, `~/.atomic/agent/auth.json`, or an environment variable | [API keys](/providers#api-keys) |
| Run local GGUF models with graphics processing unit (GPU) offloading, on-demand load and unload, and local classification | Local `llama.cpp` router (`/login llama.cpp`, `/llama`) | [Run local models with llama.cpp](/llama-cpp) |
| Connect Ollama, LM Studio, vLLM, or an OpenAI-, Anthropic-, or Google-compatible proxy | `~/.atomic/agent/models.json` | [Configure custom models](/models) |
| Build a custom streaming protocol, OAuth flow, or dynamic model discovery | Custom provider extension (`atomic.registerProvider()`) | [Build custom providers](/custom-provider) |

## Switch models and thinking levels

After you authenticate at least one provider, switch models and reasoning effort inside an interactive session or from the shell. Every interactive model or thinking change saves automatically as your startup default in `~/.atomic/agent/settings.json`.

### Interactive commands and shortcuts

The following table lists the commands and keyboard shortcuts for changing models and reasoning effort during an interactive session:

| Action | Command or shortcut | Behavior |
| --- | --- | --- |
| Open the model picker | `/model` or `Ctrl+L` | Opens a searchable list of available models. On a reasoning model, press `←` or `→` to pick its thinking level before confirming. Press `Tab` to switch between scoped models and all models. |
| Switch directly | `/model <provider/model>` | Switches right away on an exact case-insensitive `provider/id` or bare `id` match (without a `:level` suffix), or opens the picker pre-filtered on a partial match. |
| Cycle models | `Ctrl+P` / `Shift+Ctrl+P` | Cycles forward and backward through available models (`Alt+P` cycles backward on Windows and Windows Subsystem for Linux (WSL)). When `enabledModels` is active, cycles only scoped models. |
| Set thinking level | `/thinking [<level>]` or `Shift+Tab` | Changes reasoning effort (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), clamped to what the active model supports. |
| Collapse or expand thinking | `Ctrl+T` | Shows or hides thinking blocks in the viewed transcript. |

Atomic saves your active model under `defaultProvider` and `defaultModel`, and saves your reasoning level under both `modelThinkingLevels["<provider/model>"]` and `defaultThinkingLevel`. To inspect saved per-model levels, open `/settings` → **Default thinking level per model**. To confirm that a switch took effect, check the model name and thinking level shown in the session footer.

When you pick a model explicitly with `/model`, the model picker, `Ctrl+P` model cycling, or remote procedure call (RPC) `set_model`, Atomic clears any stored rate-limit cooldown or exhausted-quota block for that model's provider so the next request checks the provider again.

### Fast and Ultrafast models

Fast and Ultrafast inference are selectable model IDs ending in `-fast` or `-ultrafast`, not a separate setting. Pass them anywhere you name a model, including `/model`, `--model`, `enabledModels`, `fallbackModels`, and subagents:

```bash
atomic --model anthropic/claude-opus-5-fast:high
atomic --model openai-codex/gpt-6.2-sol-fast:medium
atomic --model openai/gpt-6.2-astra-ultrafast:high
atomic --model xai/grok-4.7-fast
```

Atomic derives `-fast` and `-ultrafast` variants for eligible built-in models on `openai`, `openai-api`, `openai-codex`, `anthropic`, `anthropic-api`, and `xai`. GitHub Copilot publishes its own account-advertised fast model IDs. For eligibility and pricing details, see [Fast models](/providers#fast-models) and [Fast and Ultrafast tiers](/providers#fast-and-ultrafast-tiers).

### Override for a single run from the shell

To inspect available models or start one session on a specific provider, model, and thinking level without changing your saved defaults, run one of the following commands:

```bash
atomic --list-models
atomic --model anthropic/claude-opus-5:high
atomic --provider openai-codex --model gpt-6.2-sol:medium
```

For all model flags and fuzzy matching rules, see [CLI model options](/reference/cli#model-options).

## Scope models and set fallbacks

Use a model scope to narrow your daily model rotation and a fallback chain to keep working through provider limits or outages.

### Limit active models with `/scoped-models` and `enabledModels`

If you have credentials for many providers, narrow your active rotation so `Ctrl+P`, `/model`, and subagents stay on the models you approve.

Run `/scoped-models` in interactive mode to select and reorder models; every change saves immediately to global `~/.atomic/agent/settings.json` as explicit `provider/id` entries. To use glob patterns, per-entry `:thinking` levels, or project-scoped lists, edit `enabledModels` in `settings.json` (or pass `--models` for a single run):

```json
{
  "enabledModels": [
    "anthropic/claude-opus-5:high",
    "openai-codex/gpt-6.2-sol*",
    "xai/grok-4.7"
  ]
}
```

Confirm that your scope is active by opening `/model` and checking that only your matched models appear by default (press `Tab` to view all authenticated models).

When a scope is active, Atomic applies the following rules:

- **Startup model:** A session starts on your saved default if it is in scope, or on the first matched scoped model otherwise.
- **`Ctrl+P` and `/model`:** Cycling walks only scoped models in order. `/model` opens filtered to scoped models (press `Tab` to view all models).
- **Subagents:** Child subagents inherit the active scope and reject any model outside it. Because Fast and Ultrafast variants have their own IDs (`-fast`, `-ultrafast`), end a pattern with `*` (such as `"openai-codex/gpt-6.2-sol*"`) or list those IDs explicitly if you want subagents to use them.

<Tip>
Saving changes in `/scoped-models` writes explicit `provider/id` strings to global `settings.json`, replacing hand-written globs and `:thinking` suffixes. To keep globs or per-model thinking suffixes, edit `settings.json` directly. See [`enabledModels`](/settings#enabledmodels).
</Tip>

### Recover from limits and outages with `fallbackModels`

To keep main-chat turns running when a model hits rate limits, exhausted quota, content filters, authentication errors, refused Transport Layer Security (TLS) certificates, or outages, add an ordered fallback chain to `settings.json`:

```json
{
  "defaultProvider": "openai-codex",
  "defaultModel": "gpt-6.2-sol",
  "defaultThinkingLevel": "high",
  "fallbackModels": [
    "anthropic/claude-opus-5:high",
    "github-copilot/gpt-6.1-sol:high"
  ]
}
```

Fallback chains follow these rules:

- **Main chat stays independent of `enabledModels`:** You can keep an out-of-scope backup model in `fallbackModels`. Child subagent fallbacks still stay within the session's `enabledModels` scope.
- **Per-run overrides:** Pass `--fallback-models` to replace the chain for one run, or `--no-fallback` to disable fallbacks. Passing `--model` on the CLI runs strictly as named unless you also pass `--fallback-models`.
- **Skipped candidates:** Atomic skips providers without configured credentials before any request, and skips a provider that rejects credentials mid-turn for the rest of that chain.

Because switching providers changes billing and data-handling terms, include only approved providers in `fallbackModels`. See [`fallbackModels`](/settings#fallbackmodels).

## Use specialized models

In addition to chat models, Atomic supports three specialized model kinds. Specialized models never appear in `/model` and never run as your chat model.

The following table summarizes each model kind and where you configure it:

| Model kind | Configured with | Built-in options | Reference |
| --- | --- | --- | --- |
| **Chat** | `/model`, `defaultModel`, `enabledModels`, `fallbackModels` | All built-in, `models.json`, `llama.cpp`, and extension chat providers | [Connect model providers](/providers) |
| **Classifier** | `decisionModel` (`/settings` → **Decision model**) or codemode | `google-decisions/gemini-decision-1`, `openai-decisions/gpt-6-luna`, `typesafe/jev-latest`, Cloudflare Clef and Jev, GitHub Copilot, OpenRouter, Vercel AI Gateway, OpenCode Zen, and local `llama.cpp` | [Use classifier models](/models#use-classifier-models) |
| **Compactor** | `compactionModel` (`/settings` → **Compaction model**) | `"auto"` (built-in memory compaction) or `morph/morph-compactor`, plus custom compactors in `models.json` | [Custom compaction models](/compaction/custom-compactors) |
| **Image** | Codemode (`models.generateImages()`) or extensions (`ctx.modelRegistry.generateImages()`) | `openai-images` (GPT Image 1 through GPT Image 2.6, including SVG and GIF) and `openrouter` image models | [Use image models](/models#use-image-models) |

Keep these defaults and credential rules in mind:

- **Decision models (`decisionModel`):** Unset by default. Atomic raises an error the first time a decision runs until you pick a registered classifier such as `typesafe/jev-latest`, `openai-decisions/gpt-6-luna`, `github-copilot/gpt-6-luna-decisions`, or a local `llama.cpp/<model-id>` model in `/settings` → **Decision model**. Changes in `/settings`, the SDK, or RPC take effect right away without `/reload`. See [`decisionModel`](/settings#decisionmodel) and [Structured decisions](/sdk/structured-decisions).
- **Compaction models (`compactionModel`):** By default Atomic uses [memory compaction](/compaction/memory-compaction) (`"auto"`), which clears the window and lets the agent recover verbatim details from session history. To send context to a remote compactor such as `morph/morph-compactor` or your own endpoint, select it under `/settings` → **Compaction model**. See [Custom compaction models](/compaction/custom-compactors).
- **Image models (`openai-images` and `openrouter`):** Built-in `openai-images` models reuse your OpenAI API key (`openai-api`, `openai` API key, or `OPENAI_API_KEY`, skipping ChatGPT sign-in), while `openrouter` image models reuse your OpenRouter credential. See [Use image models](/models#use-image-models) and [Codemode image generation](/codemode#generate-images).

## How Atomic picks your startup model

When Atomic starts, it resolves the initial chat model in this order:

<Steps>
  <Step title="CLI flags">
    An explicit `--model` flag (with an optional `--provider` flag) wins for that run.
  </Step>
  <Step title="Resumed session model">
    When you run `--continue`, `--resume`, or `/resume`, Atomic restores the model last used in that session if it is still available and authenticated.
  </Step>
  <Step title="Saved defaults and model scope">
    For a fresh session, Atomic uses `defaultProvider` and `defaultModel` from `settings.json` when authenticated and inside any active `enabledModels` or `--models` scope. If your saved default is outside an active scope, Atomic starts on the first matched scoped model instead.
  </Step>
  <Step title="Automatic preferred-provider selection">
    When no saved default applies (for example on first run, or when the saved model lacks credentials), Atomic walks its built-in preferred provider order and picks the first authenticated provider's preferred default model. If none of those preferred IDs are available, it picks the first available authenticated model. It doesn't pick a built-in GitHub Copilot model while its last attempt to get your account's model list failed and no earlier list is saved; see [Troubleshooting](#troubleshooting).
  </Step>
</Steps>

<Note>
**Unsupported saved `defaultProvider`:** If `defaultProvider` names a removed or unregistered provider even after extensions load, Atomic doesn't switch providers silently. Interactive mode warns and leaves model selection open, print and JSON modes write an error to stderr and exit nonzero, and RPC rejects `prompt` until you select an available model.
</Note>

### Startup provider selection order

When multiple providers are authenticated and no saved default applies, Atomic checks providers in the priority order shown in the following table and picks each provider's preferred default model first:

| Priority group | Providers checked in order (preferred default model) |
| --- | --- |
| Primary cloud and subscriptions | `amazon-bedrock` (`us.anthropic.claude-opus-5-5`), `anthropic` (`claude-opus-5-5`), `anthropic-api` (`claude-opus-5-5`), `openai` (`gpt-6.2-sol`), `openai-api` (`gpt-6.2-sol`), `azure` (`gpt-6.2-sol`), `openai-codex` (`gpt-6.2-sol`) |
| Major API and gateway providers | `nvidia` (`nvidia/nemotron-3.5-super-vl-120b-a12b`), `deepseek` (`deepseek-v4-pro`), `google` (`gemini-4-argon`), `google-vertex` (`gemini-4-argon`), `github-copilot` (`gpt-6.1-sol`), `openrouter` (`moonshotai/kimi-k2.7-code`), `vercel-ai-gateway` (`zai/glm-5.3`), `xai` (`grok-4.7`) |
| Additional built-in providers | `groq`, `cerebras`, `ant-ling`, `zai`, `zai-coding-cn`, `mistral`, `minimax`, `minimax-cn`, `moonshotai`, `moonshotai-cn`, `huggingface`, `fireworks`, `together`, `baseten`, `opencode`, `opencode-go`, `kimi-coding`, `meta`, `cloudflare-workers-ai`, `cloudflare-ai-gateway`, `qwen-token-plan*`, `xiaomi*` |

`/model` and `/scoped-models` display cached catalogs immediately while refreshing network-backed catalogs in the background for up to 15 seconds. To refresh cached catalogs from the shell before starting a session, run `atomic update --models`.

## Troubleshooting

Use the following checks when a model is missing, blocked, or fails to respond:

- **A model doesn't appear in `/model`:**
  - Confirm that credentials are configured for its provider by running `atomic auth check --provider <provider>` (for example `anthropic`; see [Verify credentials before a session](/providers#verify-readiness-before-a-session)).
  - Check whether `enabledModels` is filtering the picker. Press `Tab` inside `/model` to show all authenticated models.
  - Remember that classifiers, image models, and compactors never appear in `/model`.
  - On GitHub Copilot or OpenRouter, `/model` hides models your account or API key can't access after an online refresh succeeds. Run `atomic update --models` or `/login` after plan changes.
  - On `llama.cpp` started with `--no-models-autoload`, load the model in `/llama` before opening `/model`.
- **A provider keeps falling back after a long rate limit has already reset:** Pick the model explicitly with `/model` or `Ctrl+P` to clear its stored cooldown and send the next request to the provider again.
- **A turn stops with "Atomic couldn't save the model list of your GitHub Copilot account":** Atomic fetched which models your GitHub Copilot account offers but couldn't save the list on your machine, and no list from an earlier read is saved. Rather than run a built-in model your account may not have, Atomic offers none of the provider's built-in models until it saves the list. The message names the file or folder and the operating system error:
  1. For `EPERM` or `EACCES`, give the account that runs Atomic the access the message names: Read attributes on a folder above Atomic's state folder (on Windows, the **Read attributes** permission), or write access to the folder that holds the file. Alternatively, set `ATOMIC_CODING_AGENT_DIR` to a folder that account can read and write. For another error, such as `ENOSPC`, fix that error on the named path.
  2. Send your message again. Atomic reads the list again on every message until a read succeeds, so nothing needs a restart.
- **A turn stops with "Atomic couldn't read your GitHub Copilot model list":** Copilot's model list didn't answer (such as `HTTP 503` or no network), no list from an earlier read is saved, and the session has no chosen model. Atomic keeps the built-in models available but doesn't pick one for you, because your account may not offer it. Send your message again once Copilot answers: Atomic reads the list again on your next message, and when the read succeeds the turn starts on the model a new session would start on. To continue now, choose a model with `/model`. If Copilot then refuses the model you chose, the error says the unread list is the likely cause: choose another model.
- **A turn stops with "The GitHub Copilot model list Atomic just read doesn't offer…":** The session was on a model your account doesn't offer, typically a built-in default Atomic picked before it could read your list. The list now reads, and it doesn't include that model, so Atomic stops the turn instead of sending it to Copilot, which would refuse it. Choose one of the models the message names with `/model`, then send your message again.
- To keep working while either list is missing, choose a model of another provider with `/model`.
- **Authentication works in one terminal window only:** Environment variables (`export ANTHROPIC_API_KEY=...`) apply only to that shell. Run `/login` or `atomic auth login <provider>` to save credentials in `~/.atomic/agent/auth.json` for every session.
- **Browser callback fails over SSH or on a remote host:** Paste the final redirect URL or authorization code into the `/login` prompt, or run `atomic auth login <provider> --no-browser` for a device-code or copy-code flow.
- **An OpenAI-compatible or local endpoint rejects requests:** Servers such as Ollama, vLLM, and SGLang often reject the `developer` role or `reasoning_effort`. Add `compat` flags (such as `"supportsDeveloperRole": false` and `"supportsReasoningEffort": false`) in `~/.atomic/agent/models.json`, then open `/model` or run `/reload`. See [OpenAI compatibility](/models/reference#openai-compatibility).
- **A `-fast` or `-ultrafast` model is missing or blocked for a subagent:** Only eligible built-in models on `openai`, `openai-api`, `openai-codex`, `anthropic`, `anthropic-api`, and `xai` receive derived fast variants (plus account-advertised fast IDs on `github-copilot`). Custom entries under `models` in `models.json` never receive derived fast variants—use `modelOverrides` instead. If `enabledModels` is active, include the `-fast` or `-ultrafast` ID explicitly (for example `"openai-codex/gpt-6.2-sol*"`).

## Next steps

<Columns cols={2}>
  <Card title="Connect model providers" href="/providers">
    Sign in with subscriptions, store API keys, and configure cloud or specialized providers.
  </Card>
  <Card title="Run local models with llama.cpp" href="/llama-cpp">
    Discover, download, load, and run local GGUF chat models and classifiers.
  </Card>
  <Card title="Configure custom models" href="/models">
    Add Ollama, LM Studio, vLLM, API proxies, image models, and remote compactors.
  </Card>
  <Card title="Models and thinking settings" href="/settings#models-and-thinking">
    Complete reference for `enabledModels`, `fallbackModels`, `decisionModel`, and `thinkingBudgets`.
  </Card>
</Columns>
