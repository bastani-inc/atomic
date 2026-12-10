---
title: "Choose a model"
sidebarTitle: "Choose a Model"
description: "Pick how to connect models, switch models and thinking levels during a session, scope and fall back across models, and troubleshoot model selection."
---

Use this guide if you use Atomic every day. It tells you how to do these tasks:

- Select a connection method.
- Change models and thinking levels during a session.
- Make your active model rotation smaller.
- Configure automatic fallbacks.

To sign in or save API keys for the first time, see [Connect model providers](/providers). To configure Ollama, LM Studio, vLLM, or custom proxies in `models.json`, see [Configure custom models](/models).

## Before you begin

- Install Atomic. See [Installation](/getting-started/installation).
- Authenticate a minimum of one cloud provider with `/login` or an environment variable, or start a local inference server. See [Connect model providers](/providers).

## Pick how to connect

Atomic includes built-in model catalogs for cloud subscriptions, API-key providers, and local inference servers. The following table shows the guide to start with for each frequent goal:

| Goal | Method | Start here |
| --- | --- | --- |
| Use a Claude, ChatGPT/Codex, GitHub Copilot, Kimi Code, Meta, OpenRouter, or xAI account that you already have | Subscription or account sign-in (`/login`) | [Connect model providers](/providers#subscriptions) |
| Pay per token with an API key or cloud account (Anthropic, OpenAI, Google, Azure, Bedrock, Vertex, OpenRouter, Cloudflare, and others) | API key saved with `/login`, `~/.atomic/agent/auth.json`, or an environment variable | [API keys](/providers#api-keys) |
| Run local GGUF models with graphics processing unit (GPU) offloading, load and unload when necessary, and local classification | Local `llama.cpp` router (`/login llama.cpp`, `/llama`) | [Run local models with llama.cpp](/llama-cpp) |
| Connect Ollama, LM Studio, vLLM, or an OpenAI-, Anthropic-, or Google-compatible proxy | `~/.atomic/agent/models.json` | [Configure custom models](/models) |
| Build a custom streaming protocol, OAuth flow, or dynamic model discovery | Custom provider extension (`atomic.registerProvider()`) | [Build custom providers](/custom-provider) |

## Switch models and thinking levels

After you authenticate a minimum of one provider, you can change the model and the reasoning effort in an interactive session or from the shell. When you change the model or the thinking level in interactive mode, Atomic automatically saves it as your startup default in `~/.atomic/agent/settings.json`.

### Interactive commands and shortcuts

The following table shows the commands and keyboard shortcuts that change the model and the reasoning effort during an interactive session:

| Action | Command or shortcut | Behavior |
| --- | --- | --- |
| Open the model picker | `/model` or `Ctrl+L` | Opens a list of available models that you can search. On a reasoning model, press `←` or `→` to select its thinking level before you confirm. To change between scoped models and all models, press `Tab`. |
| Change directly | `/model PROVIDER/MODEL` | On an exact `PROVIDER/MODEL` or bare `MODEL` match without a `:LEVEL` suffix, changes the model immediately. The match is not case-sensitive. On a partial match, opens the picker with that filter. |
| Cycle models | `Ctrl+P` or `Shift+Ctrl+P` | Goes to the next or the previous available model. On Windows and Windows Subsystem for Linux (WSL), `Alt+P` goes to the previous model. When `enabledModels` is active, uses only scoped models. |
| Set thinking level | `/thinking [LEVEL]` or `Shift+Tab` | Changes the reasoning effort: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Atomic limits it to the levels that the active model supports. |
| Collapse or expand thinking | `Ctrl+T` | Shows or hides the thinking blocks in the transcript that you see. |

Atomic saves your active model in `defaultProvider` and `defaultModel`. It saves your reasoning level in `modelThinkingLevels["PROVIDER/MODEL"]` and in `defaultThinkingLevel`. To see the saved levels for each model, open `/settings` → **Default thinking level per model**. To make sure that a change is active, look at the model name and the thinking level in the session footer.

You can select a model explicitly with `/model`, the model picker, `Ctrl+P` model cycling, or the remote procedure call (RPC) `set_model`. Then Atomic clears a stored rate-limit cooldown or exhausted-quota block for the provider of that model. As a result, the next request goes to the provider again.

### Fast and Ultrafast models

Fast and Ultrafast inference are model IDs that end in `-fast` or `-ultrafast`. They are not a separate setting. You can use them in all locations where you name a model, such as `/model`, `--model`, `enabledModels`, `fallbackModels`, and subagents:

```bash
atomic --model anthropic/claude-opus-5-fast:high
atomic --model openai-codex/gpt-6.2-sol-fast:medium
atomic --model openai/gpt-6.2-astra-ultrafast:high
atomic --model xai/grok-4.7-fast
```

Atomic makes `-fast` and `-ultrafast` variants for the applicable built-in models on `openai`, `openai-api`, `openai-codex`, `anthropic`, `anthropic-api`, and `xai`. GitHub Copilot publishes its own fast model IDs for your account. For the applicable models and the prices, see [Fast models](/providers#fast-models) and [Fast and Ultrafast tiers](/providers#fast-and-ultrafast-tiers).

### Override for a single run from the shell

To see the available models, or to start one session on a specific provider, model, and thinking level, run one of these commands. Your saved defaults do not change:

```bash
atomic --list-models
atomic --model anthropic/claude-opus-5:high
atomic --provider openai-codex --model gpt-6.2-sol:medium
```

For all model flags and the fuzzy matching rules, see [CLI model options](/reference/cli#model-options).

## Scope models and set fallbacks

Use a model scope to make your daily model rotation smaller. Use a fallback chain to continue your work when a provider has limits or an outage.

### Limit active models with `/scoped-models` and `enabledModels`

If you have credentials for many providers, make your active rotation smaller. Then `Ctrl+P`, `/model`, and subagents use only the models that you approve.

To select models and change their order, run `/scoped-models` in interactive mode. Atomic saves each change immediately to the global `~/.atomic/agent/settings.json` as explicit `provider/id` entries. To use glob patterns, `:thinking` levels for each entry, or lists for a project, edit `enabledModels` in `settings.json`. For one run, use `--models`:

```json
{
  "enabledModels": [
    "anthropic/claude-opus-5:high",
    "openai-codex/gpt-6.2-sol*",
    "xai/grok-4.7"
  ]
}
```

To make sure that your scope is active, open `/model`. By default, it shows only your matched models. To see all authenticated models, press `Tab`.

When a scope is active, Atomic uses these rules:

- **Startup model:** If your saved default is in the scope, a session starts on it. If not, the session starts on the first matched scoped model.
- **`Ctrl+P` and `/model`:** Cycling uses only scoped models, in order. `/model` opens with a filter for scoped models. To see all models, press `Tab`.
- **Subagents:** Child subagents get the active scope, and they refuse all models outside it. Fast and Ultrafast variants have their own IDs (`-fast`, `-ultrafast`). If you want subagents to use them, end a pattern with `*`, such as `"openai-codex/gpt-6.2-sol*"`, or list those IDs explicitly.

<Tip>
When you save changes in `/scoped-models`, Atomic writes explicit `provider/id` strings to the global `settings.json`. These strings replace globs and `:thinking` suffixes that you wrote manually. To keep globs or thinking suffixes for each model, edit `settings.json` directly. See [`enabledModels`](/settings#enabledmodels).
</Tip>

### Recover from limits and outages with `fallbackModels`

A model can stop because of rate limits, an exhausted quota, content filters, authentication errors, refused Transport Layer Security (TLS) certificates, or outages. To keep main-chat turns running when this occurs, add an ordered fallback chain to `settings.json`:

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

Fallback chains obey these rules:

- **The main chat does not use `enabledModels` for fallbacks:** You can keep a backup model outside the scope in `fallbackModels`. Fallbacks of child subagents stay in the `enabledModels` scope of the session.
- **Overrides for one run:** To replace the chain for one run, use `--fallback-models`. To disable fallbacks, use `--no-fallback`. With `--model` on the CLI, Atomic uses only the named model, unless you also use `--fallback-models`.
- **Skipped candidates:** Before a request, Atomic skips providers that have no configured credentials. If a provider refuses the credentials during a turn, Atomic skips it for the remainder of that chain.

A different provider has different billing and data-handling terms. For this reason, put only approved providers in `fallbackModels`. See [`fallbackModels`](/settings#fallbackmodels).

## Use specialized models

In addition to chat models, Atomic supports three kinds of specialized models. Specialized models never show in `/model`, and they never run as your chat model.

The following table shows each kind of model and where you configure it:

| Model kind | Configured with | Built-in options | Reference |
| --- | --- | --- | --- |
| **Chat** | `/model`, `defaultModel`, `enabledModels`, `fallbackModels` | All built-in, `models.json`, `llama.cpp`, and extension chat providers | [Connect model providers](/providers) |
| **Classifier** | `decisionModel` (`/settings` → **Decision model**) or codemode | `google-decisions/gemini-decision-1`, `openai-decisions/gpt-6-luna`, `typesafe/jev-latest`, Cloudflare Clef and Jev, GitHub Copilot, OpenRouter, Vercel AI Gateway, OpenCode Zen, and local `llama.cpp` | [Use classifier models](/models#use-classifier-models) |
| **Compactor** | `compactionModel` (`/settings` → **Compaction model**) | `"auto"` (built-in memory compaction) or `morph/morph-compactor`, plus custom compactors in `models.json` | [Custom compaction models](/compaction/custom-compactors) |
| **Image** | Codemode (`models.generateImages()`) or extensions (`ctx.modelRegistry.generateImages()`) | `openai-images` (GPT Image 1 through GPT Image 2.6, including SVG and GIF), `google-images` (Google's Nano Banana models), and `openrouter` image models | [Use image models](/models#use-image-models) |

Know these defaults and credential rules:

- **Decision models (`decisionModel`):** Unset by default. Until you select a registered classifier in `/settings` → **Decision model**, a decision causes an error. Examples are `typesafe/jev-latest`, `openai-decisions/gpt-6-luna`, `github-copilot/gpt-6-luna-decisions`, or a local `llama.cpp/MODEL_ID` model. Changes in `/settings`, the SDK, or RPC apply immediately, without `/reload`. See [`decisionModel`](/settings#decisionmodel) and [Structured decisions](/sdk/structured-decisions).
- **Compaction models (`compactionModel`):** By default, Atomic uses [memory compaction](/compaction/memory-compaction) (`"auto"`). It clears the window, and the agent gets the exact details from session history when it needs them. To send context to a remote compactor, such as `morph/morph-compactor` or your own endpoint, select it in `/settings` → **Compaction model**. See [Custom compaction models](/compaction/custom-compactors).
- **Image models (`openai-images`, `google-images`, and `openrouter`):** Built-in `openai-images` models use your OpenAI API key: `openai-api`, an `openai` API key, or `OPENAI_API_KEY`. They do not use a ChatGPT sign-in. `google-images` models use your Gemini API key: the `google` key from `/login google`, `GEMINI_API_KEY`, or `GOOGLE_API_KEY`. `openrouter` image models use your OpenRouter credential. See [Use image models](/models#use-image-models) and [Codemode image generation](/codemode#generate-images).

## How Atomic picks your startup model

When Atomic starts, it selects the initial chat model in this order:

<Steps>
  <Step title="CLI flags">
    An explicit `--model` flag, with an optional `--provider` flag, has priority for that run.
  </Step>
  <Step title="Resumed session model">
    When you run `--continue`, `--resume`, or `/resume`, Atomic restores the model that the session used last. The model must still be available and authenticated.
  </Step>
  <Step title="Saved defaults and model scope">
    For a new session, Atomic uses `defaultProvider` and `defaultModel` from `settings.json`. The model must be authenticated and in the active `enabledModels` or `--models` scope. If your saved default is outside an active scope, Atomic starts on the first matched scoped model.
  </Step>
  <Step title="Automatic preferred-provider selection">
    A saved default can be unavailable, for example on the first run, or when the saved model has no credentials. Then Atomic uses its built-in preferred provider order. It selects the preferred default model of the first authenticated provider.

    - If none of those preferred IDs are available, Atomic selects the first available authenticated model.
    - Atomic does not select a built-in GitHub Copilot model if no earlier list is saved and the last read of your list failed. See [Troubleshooting](#troubleshooting).
  </Step>
</Steps>

<Note>
**Unsupported saved `defaultProvider`:** `defaultProvider` can name a provider that is removed or not registered, also after the extensions load. Then Atomic does not change to a different provider silently:

- Interactive mode shows a warning, and you must select a model.
- Print and JSON modes write an error to stderr, and exit with a nonzero code.
- RPC refuses `prompt` until you select an available model.
</Note>

### Startup provider selection order

When many providers are authenticated and no saved default applies, Atomic examines the providers in the priority order of the following table. For each provider, it tries the preferred default model first:

| Priority group | Providers checked in order (preferred default model) |
| --- | --- |
| Primary cloud and subscriptions | `amazon-bedrock` (`us.anthropic.claude-opus-5-5`), `anthropic` (`claude-opus-5-5`), `anthropic-api` (`claude-opus-5-5`), `openai` (`gpt-6.2-sol`), `openai-api` (`gpt-6.2-sol`), `azure` (`gpt-6.2-sol`), `openai-codex` (`gpt-6.2-sol`) |
| Major API and gateway providers | `nvidia` (`nvidia/nemotron-3.5-super-vl-120b-a12b`), `deepseek` (`deepseek-v4-pro`), `google` (`gemini-4-argon`), `google-vertex` (`gemini-4-argon`), `github-copilot` (`gpt-6.1-sol`), `openrouter` (`moonshotai/kimi-k2.7-code`), `vercel-ai-gateway` (`zai/glm-5.3`), `xai` (`grok-4.7`) |
| Additional built-in providers | `groq`, `cerebras`, `ant-ling`, `zai`, `zai-coding-cn`, `mistral`, `minimax`, `minimax-cn`, `moonshotai`, `moonshotai-cn`, `huggingface`, `fireworks`, `together`, `baseten`, `opencode`, `opencode-go`, `kimi-coding`, `meta`, `cloudflare-workers-ai`, `cloudflare-ai-gateway`, `qwen-token-plan*`, `xiaomi*` |

`/model` and `/scoped-models` show cached catalogs immediately. In the background, they refresh the catalogs that come from the network, for a maximum of 15 seconds. To refresh the cached catalogs from the shell before you start a session, run `atomic update --models`.

## Troubleshoot model selection {#troubleshooting}

Use these checks when a model is missing or blocked, or when it does not respond:

- **A model does not show in `/model`:**
  - To make sure that its provider has credentials, run `atomic auth check --provider PROVIDER_ID`, for example with `anthropic`. See [Verify credentials before a session](/providers#verify-readiness-before-a-session).
  - Make sure that `enabledModels` does not filter the picker. To show all authenticated models, press `Tab` in `/model`.
  - Classifiers, image models, and compactors never show in `/model`.
  - On GitHub Copilot or OpenRouter, after an online refresh is successful, `/model` hides the models that your account or API key cannot use. After a plan change, run `atomic update --models` or `/login`.
  - On `llama.cpp` that started with `--no-models-autoload`, load the model in `/llama` before you open `/model`.
- **A provider continues to use fallbacks after a long rate limit is already reset:** Select the model explicitly with `/model` or `Ctrl+P`. This clears its stored cooldown, and the next request goes to the provider again.
- **A turn stops with "Atomic couldn't save the model list of your GitHub Copilot account":** Atomic got the list of models that your GitHub Copilot account offers, but it could not save the list on your machine. Also, no list from an earlier read is saved. Atomic does not run a built-in model that your account possibly does not have. For this reason, it offers none of the built-in models of the provider until it saves the list. The message names the file or folder and the operating system error:
  1. For `EPERM` or `EACCES`, give the access that the message names to the account that runs Atomic. One option is permission to read attributes on a folder above the state folder of Atomic. On Windows, this is the **Read attributes** permission. The other option is write access to the folder that holds the file. You can also set `ATOMIC_CODING_AGENT_DIR` to a folder that the account can read and write. For a different error, such as `ENOSPC`, correct that error on the named path.
  2. Send your message again. Atomic reads the list again on each message until a read is successful. You do not have to restart.
- **A turn stops with "Atomic couldn't read your GitHub Copilot model list":**
  - The model list of Copilot did not answer, for example with `HTTP 503` or no network. No list from an earlier read is saved, and the session has no selected model. Atomic keeps the built-in models available. It does not automatically select a model that your account possibly does not offer.
  - After Copilot answers, send your message again. Atomic tries to get the list again on each message. After the list loads, Atomic starts on the model that a new session selects.
  - To continue immediately, select a model manually with `/model`. If Copilot refuses it, select a different model.
- **A turn stops with "The GitHub Copilot model list Atomic just read doesn't offer…":** The session used a model that your account does not offer. Usually, this is a built-in default that Atomic selected before it could read your list. The list now loads, and that model is not in it. As a result, Atomic stops the turn, and it does not send a request that Copilot refuses. Select one of the models that the message names with `/model`. Then send your message again.
- To continue your work while a list is missing, select a model of a different provider with `/model`.
- **Authentication works in one terminal window only:** Environment variables (`export ANTHROPIC_API_KEY=...`) apply only to that shell. To save credentials in `~/.atomic/agent/auth.json` for all sessions, run `/login` or `atomic auth login PROVIDER_ID`.
- **The browser callback fails over SSH or on a remote host:** Paste the final redirect URL or the authorization code into the `/login` prompt. For a device-code or copy-code flow, run `atomic auth login PROVIDER_ID --no-browser`.
- **An OpenAI-compatible or local endpoint refuses requests:** Servers such as Ollama, vLLM, and SGLang frequently refuse the `developer` role or `reasoning_effort`. Add `compat` flags, such as `"supportsDeveloperRole": false` and `"supportsReasoningEffort": false`, in `~/.atomic/agent/models.json`. Then open `/model` or run `/reload`. See [OpenAI compatibility](/models/reference#openai-compatibility).
- **A `-fast` or `-ultrafast` model is missing or blocked for a subagent:**
  - Only applicable built-in models on `openai`, `openai-api`, `openai-codex`, `anthropic`, `anthropic-api`, and `xai` get fast variants. `github-copilot` also has the fast IDs that it offers to your account.
  - Custom entries in `models` in `models.json` never get fast variants. Use `modelOverrides` for them.
  - If `enabledModels` is active, include the `-fast` or `-ultrafast` ID explicitly, for example `"openai-codex/gpt-6.2-sol*"`.

## Next steps

<Columns cols={2}>
  <Card title="Connect model providers" href="/providers">
    Sign in with subscriptions, save API keys, and configure cloud or specialized providers.
  </Card>
  <Card title="Run local models with llama.cpp" href="/llama-cpp">
    Find, download, load, and run local GGUF chat models and classifiers.
  </Card>
  <Card title="Configure custom models" href="/models">
    Add Ollama, LM Studio, vLLM, API proxies, image models, and remote compactors.
  </Card>
  <Card title="Models and thinking settings" href="/settings#models-and-thinking">
    The complete reference for `enabledModels`, `fallbackModels`, `decisionModel`, and `thinkingBudgets`.
  </Card>
</Columns>
