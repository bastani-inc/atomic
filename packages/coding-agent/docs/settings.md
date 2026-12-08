---
title: "Settings"
sidebarTitle: "Settings"
description: "Reference for every option in global and project settings.json files, including model scoping, fallbacks, retries, tools, and storage."
---

This reference is for anyone who configures Atomic with `settings.json`. It lists every key with its type, default, and effect.

Atomic reads JSON settings from two scopes, with trusted project settings overriding global settings:

| Location | Scope |
| --- | --- |
| `~/.atomic/agent/settings.json` | Global (all projects; legacy `~/.pi/agent/settings.json` is a fallback) |
| `.atomic/settings.json` | Project override (requires project trust; legacy `.pi/settings.json` is a fallback) |

Edit these files directly or run `/settings` to change common options interactively. For a starter file and project-override walkthrough, see [Configure Atomic](/guides/configuration). For programmatic access through `SettingsManager` and `createAgentSession()`, see [SDK](/sdk) and [Settings management](/sdk/reference#settings-management).

## How settings load and save

Atomic loads, validates, and saves `settings.json` using these rules:

- **Strict JSON and syntax errors.** `settings.json` must be valid JSON (no `//` comments or trailing commas; leading UTF-8 BOMs are stripped). If a file has a JSON syntax error, Atomic warns, uses defaults for that scope, and stops writing to that scope so your file is never overwritten.
- **Durations.** Numeric timeouts, delays, and intervals must be finite and non-negative. Atomic names invalid settings when it loads the file. Retry fields with invalid values fall back to the next settings scope or the default; invalid transport timeouts still stop requests that use them. Options that accept a duration such as `30s` or `"disabled"` keep accepting it.
- **Automatic startup defaults.** Interactive model or thinking switches (`/model`, `/thinking`, or cycling shortcuts) save `defaultProvider`, `defaultModel`, `defaultThinkingLevel`, and `modelThinkingLevels`. `/scoped-models` saves `enabledModels`. SDK calls, session restores, and automatic fallbacks don't overwrite saved defaults unless you request it.
- **Editor schema and safe merges.** Add `"$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/settings.schema.json"` for editor completion and validation. Atomic preserves `$schema`, unknown keys (such as extension settings like `subagents.agentOverrides`), symlinks, and concurrent external edits. Saving writes only changed fields to `.atomic` (and only changed keys inside object settings such as `modelThinkingLevels`).
- **Scope merging and legacy `.pi` files.** Within one scope, `.atomic` overrides `.pi` per file, so legacy `queueMode` in `.atomic` beats `steeringMode` in `.pi`, and setting an array to `[]` in `.atomic` clears the `.pi` array in that scope. Across global and project scopes, `packages`, `extensions`, `skills`, `prompts`, and `themes` combine rather than replace; setting `"packages": []` in `.atomic/settings.json` clears only a legacy `.pi/settings.json` in that project, not global `~/.atomic/agent/settings.json`. Non-resource arrays (`enabledModels`, `fallbackModels`, `npmCommand`, `resume.cache`) replace the global array. Legacy `skills` objects (`{ "enableSkillCommands": ..., "customDirectories": [...] }`) migrate automatically on load.

<Note>
**Validation and invalid values.** Load-time type checks validate **top-level keys and top-level list entries** (plus deprecated `skills` object fields), ignoring wrong-typed values with a one-time warning without rewriting your file. Wrong-typed fields nested inside object settings (such as `retry.maxRetries`, `compaction.enabled`, `terminal.showImages`, or `search.contextBefore`) don't emit a load-time warning and either fall back to defaults or pass through the setting reader—use `$schema` in your editor to catch nested mistakes.

A few settings fail strictly instead of falling back:

- **Startup or `/reload`:** invalid `httpIdleTimeoutMs`, or an invalid active `storage` or `sessions.storage` selection.
- **First model request:** invalid `websocketConnectTimeoutMs` or `streamDeadlineMs`.
- **When the feature runs:** an invalid `snapshots` block; a negative or non-integer `compaction.reserveTokens`; an unset or invalid `decisionModel` (wrong type, whitespace-padded string, unregistered ID, bare ID without `provider/`, or a non-classifier model—`/settings` shows unavailable IDs without failing); or a non-string `compactionModel`.

For programmatic error classes, see [SDK reference](/sdk/reference).
</Note>

## Project trust

Project settings in `.atomic/settings.json` (and legacy `.pi/settings.json`) load only when the project is trusted:

- Interactive sessions prompt once before trusting a project with trust-gated files and save decisions in `~/.atomic/agent/trust.json` (manage them with `/trust`).
- Non-interactive modes (`-p`, `--mode json`, `--mode rpc`) never prompt; they follow global `defaultProjectTrust` (`"ask"` and `"never"` ignore project settings; `"always"` trusts them). Override for one run with `--approve`/`-a` or `--no-approve`/`-na`.
- Eligible interactive starts open the [early editor](/usage#startup-typing) immediately while non-trust-gated resources load; trust-gated resources always wait for authorization.

See [Project trust](/security#project-trust) for the full list of trust-gated inputs and saved-decision behavior.

## Models and thinking

See [Choose a model](/models/choose-a-model) for everyday model selection, [Model providers](/providers) for credentials, and [Configure custom models](/models) for custom endpoints and overrides.

The following settings choose the startup model and thinking level, and how thinking appears:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `defaultProvider` | string | unset | Startup provider, saved automatically on interactive model switch |
| `defaultModel` | string | unset | Startup model ID, saved automatically on interactive model switch |
| `enabledModels` | string[] | unset | Model patterns that restrict the startup model, `Ctrl+P` cycling, `/model`, and subagent models. Fast and Ultrafast versions have their own model IDs, so patterns must match them too. See [Model scope (`enabledModels`)](#enabledmodels) |
| `fallbackModels` | string[] | unset | Ordered main-chat fallback chain (`provider/model` with optional `:effort` suffix). See [`fallbackModels`](#fallbackmodels) |
| `decisionModel` | string | `""` | Classifier model for `decide()` and `structured_output` calls that don't name a model: `""` (unset, raises an error on first use) or an exact case-sensitive registered classifier `provider/model` ID. See [`decisionModel`](#decisionmodel) |
| `defaultThinkingLevel` | string | unset | Startup thinking level (`"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`), clamped to model support |
| `modelThinkingLevels` | object | unset | Per-model startup thinking levels keyed by `"provider/modelId"` |
| `hideThinkingBlock` | boolean | `false` | Hide thinking blocks in the terminal UI; doesn't hide visible progress updates |
| `anthropicThinkingDisplay` | `"updates"` or `"summarized"` | `"updates"` on supported direct Claude models | See [Claude progress updates and reasoning summaries](#claude-progress-updates-and-reasoning-summaries) |
| `thinkingBudgets` | object | unset | Token budget for each thinking level, keyed `minimal`, `low`, `medium`, and `high` (numbers of tokens); a level you leave out keeps the provider's default. Anthropic, Google, and Bedrock models use these budgets natively; OpenAI-compatible servers use them when `compat.thinkingTokenBudgetField` or `supportsThinkingTokenBudget` is set. See [thinkingBudgets](#thinkingbudgets) |
| `showCacheMissNotices` | boolean | `false` | Show notices for significant prompt-cache misses, billed compaction or branch summaries, and provider recovery diagnostics (such as dropped Anthropic thinking blocks), including on resume |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Keep eligible prompt caches warm during runs (`"streaming"`, up to 60 min after the starting request) or up to 30 min between runs (`"idle"`). `"off"` disables. Refreshes incur provider cost. Global setting only |

Keep these model selection and cache-warming rules in mind:

- **Cache warming threshold:** Runs only when the model declares `promptCache` (`short` TTL, `long` TTL, or both in seconds in [`models.json`](/models-configuration)) and the request uses a retention tier with a configured TTL. Atomic sends a refresh only when expected savings (`continuationProbability * missCost - warmCost`) are at least **$0.05** (`continuationProbability` is `1.0` while streaming and `0.15` while idle; `missCost` is the extra cost of a cache miss over a hit; `warmCost` is one cache read plus one output token).
- **Cache warming limits:** Disabled for Anthropic models without adaptive thinking (`compat.forceAdaptiveThinking: true`) whenever thinking is enabled (such as Claude 4.5 Haiku, Sonnet, and Opus), because a 1-token output cap changes Anthropic's thinking-budget cache key. Refreshes record in usage, never enter context, and can be intercepted by extensions through `cache_warming_decision`.
- **Fast and Ultrafast models.** Fast and Ultrafast tiers are selected using their canonical `<model-id>-fast` and `<model-id>-ultrafast` IDs anywhere models are configured (`/model`, `enabledModels`, `fallbackModels`, and subagents)—not through a separate setting. Reasoning suffixes work normally (for example `openai-codex/gpt-5.6-sol-fast:medium`), and standard, fast, and ultrafast IDs act as separate candidates. See [Fast models](/providers#fast-models).
- **Compaction model (`compactionModel`).** Configured under [Compaction](#compaction) (default `""`/`"auto"` for memory compaction, or a registered compactor ID such as `morph/morph-compactor`). See [Custom compaction models](/compaction/custom-compactors).
- **Unsupported saved default provider.** If `defaultProvider` and `defaultModel` name a provider still unsupported after extensions load, Atomic doesn't switch providers silently. Interactive mode warns, print and JSON modes warn on stderr and exit nonzero (stdout stays valid JSONL), and RPC rejects `prompt` until an explicit model switch succeeds. If the provider is supported but the model is unknown or unauthenticated, normal auto-selection applies.
- **Subagents (`model: "auto"`).** Subagents use `defaultProvider`/`defaultModel` when authenticated (at agent `thinking`, else `modelThinkingLevels`, else `defaultThinkingLevel`, else `medium`), falling back to the launching session's model. When `enabledModels` or `--models` is active, subagent model selection must stay inside that scope. Built-in agent overrides live under `subagents.agentOverrides`; see [Subagent reference](/subagents/reference#automatic-model-selection).

### Claude progress updates and reasoning summaries

On Anthropic's API, Atomic asks Claude Opus 5.5, Sonnet 5.5, Fable 5/5.1/5.2, and Mythos 5.1/5.2 for progress updates only (`display: "updates"`), because in summarized mode these models mix the model's progress updates into their reasoning summaries. The updates appear as assistant text before tool calls, even when `hideThinkingBlock` is on. No change to your settings is needed to see them. Print mode writes progress to stderr and leaves only the final answer on stdout.

Anthropic sends a short summary of each update, not the full note, and doesn't send reasoning summaries in this mode. To get reasoning summaries instead, add these settings to `~/.atomic/agent/settings.json`:

```json
{
  "anthropicThinkingDisplay": "summarized",
  "hideThinkingBlock": false
}
```

In `"summarized"` mode Anthropic still mixes progress and reasoning together, so Atomic shows both as thinking. To switch back to visible progress, remove `anthropicThinkingDisplay` or set it to `"updates"`. Other models and providers are unchanged. Atomic leaves earlier messages as saved because it can't tell which parts of an old summary were progress updates.

SDK callers can override the display per request with `anthropicThinkingDisplay` in `streamSimple` or with `thinkingDisplay` in Anthropic-specific stream options. Set `compat.thinkingDisplay` in your [model configuration](/models-configuration#anthropic-messages) to change the default for one model.

### Model scope (enabledModels) {#enabledmodels}

`enabledModels` (and the one-run CLI flag `--models`) restricts the active set of authenticated models for a session. Omit it or set `[]` to leave every authenticated model active.

The following example limits the scope to one Claude model, every GPT-6 model from OpenAI Codex, and one Qwen model:

```json
{
  "enabledModels": [
    "anthropic/claude-opus-5:high",
    "openai-codex/gpt-6*",
    "qwen/qwen3-coder:exacto"
  ]
}
```

#### How patterns match

Atomic resolves `enabledModels` and `--models` patterns against **authenticated, available models only** (including models registered by extensions after they finish loading). Each pattern is evaluated in three steps:

1. **Exact unmodified match first.** Checks for a case-insensitive exact match against `provider/id` or bare `id` before interpreting `:thinking` suffixes or glob characters. Literal catalog IDs containing colons or brackets (such as `qwen/qwen3-coder:exacto` or `provider/model[1m]`) match directly.
2. **Glob patterns (`*`, `?`, `[`).** If the pattern contains glob characters and did not match verbatim, Atomic strips any valid trailing `:thinking` suffix (`:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh`, or `:max`, case-insensitive), checks for an exact match on the base ID (so `provider/model[1m]:high` matches literally), and otherwise runs case-insensitive glob matching against both `provider/id` and bare `id`.
3. **Fuzzy substring match (non-globs).** If the pattern has no glob characters and did not match verbatim, Atomic checks for a trailing `:thinking` suffix (invalid suffixes warn and are dropped), then matches the remaining text as a case-insensitive substring against `model.id` or `model.name`. Among multiple matches, non-dated aliases beat dated `YYYYMMDD` IDs, and reverse-alphabetical order prefers newer versions.

Additional matching rules:

- **Provider-qualified versus bare IDs.** Use `provider/id` to pin a single provider. A bare ID or pattern matching multiple authenticated providers adds **every** matching provider to the scope.
- **Fast and Ultrafast IDs.** Fast and Ultrafast versions have distinct IDs ending in `-fast` or `-ultrafast`, and a `*` in the provider part doesn't match into the model ID. `"openai-*/gpt-6.2-sol"` matches standard models only; use `"openai-*/gpt-6.2-sol*"` or list each ID explicitly to include faster tiers. Patterns never add a version the provider doesn't offer.
- **Order, deduplication, and project overrides.** Results keep pattern order and deduplicate `(provider, id)` while preserving the first `:thinking` suffix. Setting `"enabledModels": []` in `.atomic/settings.json` clears a global scope for that project.

#### What `enabledModels` controls

When `enabledModels` or `--models` is active, Atomic applies the scope in these places:

- **New-session startup model.** Without `--model`, `--continue`, or `--resume`, Atomic starts on `defaultProvider`/`defaultModel` if it is in scope (applying the scope entry's `:thinking` suffix unless `--thinking` overrides it), or on the **first matched model** in `enabledModels` otherwise.
- **`Ctrl+P` cycling and `/model`.** `Ctrl+P` cycles only through scoped models in order. `/model` opens filtered to scoped models (`Tab` switches between scoped and all models; `←`/`→` adjusts thinking effort before selecting). Direct `/model <name>` searches only scoped models.
- **Subagent allowlist.** Child subagents inherit the active `enabledModels` / `--models` scope. Any subagent start model (`model: "auto"`, agent frontmatter, or per-call override) or child fallback outside scope is rejected. When a requested Fast or Ultrafast ID is out of scope while its base model is in scope, the error names the exact ID to add to `enabledModels`. If patterns match zero available models, subagent launches fail instead of widening to all models. Nonexistent catalog IDs report `no such model in the catalog.` instead of a scope error.
- **Main-chat fallbacks stay independent.** Main-chat `fallbackModels` is independent of `enabledModels`, so you can keep an out-of-scope emergency fallback for main chat while child subagent fallback chains remain bound by `enabledModels`.
- **Extensions and SDK.** Extensions read the resolved scope through [`ctx.scopedModels`](/extensions/api-reference#ctx-modelregistry-ctx-model-ctx-scopedmodels), and SDK hosts can resolve patterns with `resolveModelScopeFromModels()` ([Resolving scoped models](/sdk/reference#resolving-scoped-models)).

#### Side effects from `/model` and `/scoped-models`

Interactive model commands update `enabledModels` as follows:

- **Picking an out-of-scope model in `/model`:** Pressing `Tab` and picking a model outside scope adds it to the active session's scope. If global `settings.json` already has a non-empty `enabledModels` list, Atomic also appends `"provider/id"` to global `enabledModels` and saves it (project-only or `--models` scopes don't create a global list).
- **Editing in `/scoped-models`:** Every toggle, reorder, enable-all, or clear-all saves immediately to **global** `settings.json` as explicit `provider/id` entries, replacing hand-written globs and `:thinking` suffixes. Unmatched patterns remain visible as unavailable rows until unchecked.
- **Enabling or clearing all in `/scoped-models`:** Enabling every available model removes `enabledModels`. Clearing all saves `"enabledModels": []` and unscopes the active session.

#### Model-matching comparison

See [CLI model options](/reference/cli#model-options) for CLI flag precedence.

The following table compares how each setting and command matches a model name:

| Mechanism | Matching rules | Globs | Fuzzy | `:thinking` suffix | Ambiguous bare ID |
| --- | --- | --- | --- | --- | --- |
| `enabledModels` / `--models` | Exact, then glob, then fuzzy (authenticated models only) | Yes | Yes | Lenient (invalid warns and drops) | Adds all matching authenticated providers |
| `fallbackModels` / `--fallback-models` | Exact, then fuzzy (skips unauthenticated at runtime) | No | Yes | Strict (invalid fails match) | Prefers current or default provider; else skips |
| `--model` (CLI) | Exact, then fuzzy (all models; synthesizes unknown ID if provider known) | No | Yes | Strict (invalid kept literally) | Breaks tie by sole authenticated provider; else errors |
| `/model <name>` | Exact `provider/id` or bare `id` (scoped models when scoped; opens picker on miss) | No | No | No (use `←`/`→` or `/thinking`) | Opens picker instead of switching |
| `defaultProvider` + `defaultModel` | Exact ID lookup (`provider` normalized) | No | No | No (uses `modelThinkingLevels` / `defaultThinkingLevel`) | Not applicable (both required) |
| `decisionModel` | Exact case-sensitive `provider/model` (registered classifiers only) | No | No | No | Not applicable (`provider/model` required) |
| `compactionModel` | Exact case-sensitive `provider/model` (registered compactors only) | No | No | No | Not applicable (`provider/model` required) |

### fallbackModels

Ordered fallback chain for main-chat turns when the active model fails:

```json
{
  "defaultProvider": "openai-codex",
  "defaultModel": "gpt-5.6-sol",
  "defaultThinkingLevel": "high",
  "fallbackModels": [
    "anthropic/claude-opus-4-8:xhigh",
    "github-copilot/gpt-5.6-sol:high"
  ]
}
```

The fallback chain follows these rules:

- **Entry format and matching.** Use `provider/model` (preferred; bare IDs and fuzzy substrings also match, and exact unmodified IDs containing `/` or `:` such as `qwen/qwen3-coder:exacto` match first) with an optional case-insensitive `:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh`, or `:max` suffix (clamped to model support). Run `atomic --list-models` for IDs. Invalid `:thinking` suffixes or unmatched entries warn once after extensions load and are skipped. Ambiguous bare IDs prefer the current or default provider and skip if neither matches.
- **Thinking level without a suffix.** Uses `defaultThinkingLevel`, else the current session's thinking level, else `"medium"`, clamped to model support (`modelThinkingLevels` isn't consulted during fallback).
- **CLI precedence.** `--model` runs strictly as named and falls back only to `--fallback-models`, ignoring settings `fallbackModels`. `--no-fallback` disables fallback for one run, and `--fallback-models` replaces this list for one run. Press `Esc` during a retry wait or model switch to cancel. See [CLI model options](/reference/cli#model-options).
- **What retries versus falls back.** Atomic tries the next eligible entry in `fallbackModels` when:
  - **The account has run out of quota, credits, or spending allowance.** Retries don't refill a balance. This includes OpenAI Chat or compatible gateways reporting exhausted quota, Anthropic reporting too little credit (with an API key or in signed-in Fast mode), and OpenCode Zen, OpenCode Go, or Z.ai reporting an exhausted plan limit. Atomic skips models on that account for the rest of the turn, even under another provider name. Top up, wait for renewal, or add a fallback on a different account.
  - **The provider asks for a wait above your limit.** A rate limit (HTTP 429) or server error (HTTP 5xx) with a retry hint above `retry.provider.maxRetryDelayMs` skips same-model retries. Hints at or below the cap and transient errors without a hint keep the normal retry budget. See [Retry](#retry) to change the limit.
  - **A content filter declines the request.** This includes an OpenAI content refusal, an Anthropic refusal or sensitive-content stop, and a Gemini or Vertex AI safety block on the prompt or response. Atomic tries the next model by default; set `retry.fallbackOnContentFilter` to `false` to keep the retry on the same model instead. This doesn't disable the provider's filters.
  - **The model can't serve the request.** Authentication failures, missing models, incompatible requests, and refused TLS certificates skip same-model retries. A custom `pi-messages` gateway's HTTP 404 means the model is unavailable, and HTTP 400 means the request is incompatible unless the gateway provides a more specific error.
  - **Same-model retries run out.** Short rate limits, transient server or network errors, timeouts, empty completions, and provider-intercepted zero-output canned refusals retry first. An unrecognized error retries first only if you have configured `fallbackModels`. With `retry.enabled: false`, these failures advance without agent-level retries.
  - **The request is too large and compaction can't fix it.** Atomic tries compaction first, then falls back only if compaction is off, fails, or doesn't clear the context overflow. `Esc` cancellations and non-fallbackable task errors never advance the chain.
- **When several models use the same account:**
  - **Credential rejection (HTTP 401 or credential-rejecting HTTP 403):** Excludes the entire account for the rest of the turn.
  - **Long account-wide rate-limit wait:** Skips other models on that account while the wait exceeds `retry.provider.maxRetryDelayMs`, provided a later fallback uses another account. If an HTTP 429 doesn't name its model and every remaining fallback uses the same account, Atomic tries the next one once instead of ending the turn.
  - **Server-error retry wait:** Skips the whole account for the duration of the wait.
  - **Model-only cooldown or access restriction:** Doesn't disqualify other models on the account.
- **How Atomic matches accounts.** Two models share account limits if they use the same API endpoint (`baseUrl`) and the same API key or sign-in token, even when they have different provider names. A trailing slash on the URL doesn't make it a different endpoint. For Codex, Atomic matches the ChatGPT account itself, even after a token is renewed. For cloud sign-ins without a key, it uses the configured identity, such as an AWS profile or the Vertex project, location, and credential file (if set).
- **Choosing an independent backup.** No settings change is needed. For a backup that can serve the request when an account runs out of quota, use a separate account or a different provider, as in the preceding example. A new provider name alone isn't a backup account.
- **Missing credentials and incompatible requests.** Atomic skips providers that aren't signed in or configured with a key. If none of the models has credentials, it stops and lists the missing providers. An incompatible request excludes only the model that rejected it, including variants of that model with different reasoning levels.
- **Persistence, print output, and billing.** After a fallback runs, it stays active for later turns (keeping thinking-level changes) until you switch with `/model` or model cycling. In print mode (`-p`), fallback notices and the final `Model: ran on <fallback>, not the requested <model>.` line go to **stderr** so stdout stays clean. Because switching providers changes billing and data-handling terms, list only approved providers.

### decisionModel

By default, no classifier is set:

```json
{ "decisionModel": "" }
```

Selects the classifier model used for `decide()` and for `structured_output` calls that don't name their own `model`. It is unset (`""`) by default and raises an error the first time a decision runs without a configured classifier. It never changes your chat model or subagent execution model.

- **Choose a classifier.** Open `/settings` → **Decision model** to pick from your registered classifier models (such as `google-decisions/gemini-decision-1`, `openai-decisions/gpt-6-luna`, `github-copilot/microsoft-decision-1.1`, `github-copilot/gpt-6-luna-decisions`, `typesafe/jev-latest`, or a local `llama.cpp/<id>` classifier), or update it through the SDK (`session.setDecisionModel()`) or RPC (`set_decision_model`). Changes made through `/settings`, the SDK, or RPC take effect right away without `/reload`. If you edit `settings.json` directly on disk, run `/reload` to pick up the change.
- **Classifier-only validation.** `decisionModel` accepts `""` (unset) or an exact case-sensitive `provider/model` ID of a registered classifier. Chat models, image models, compactors, bare IDs without `provider/`, and unknown IDs are rejected by the SDK, RPC, and at decision time. In `/settings`, an unavailable saved ID stays visible so you can replace or clear it without crashing.
- **Credentials and scope.** Sign in to the classifier's provider (for example `/login typesafe` or `TYPESAFE_API_KEY`); classifiers don't appear in `/model`. When a trusted project defines `decisionModel`, changes without an explicit scope update the project setting; otherwise they save globally. After you select a classifier, temporary runtime failures during `decide()` can fall back to your active chat model unless `requireProbabilities: true` is set.

See [Structured decisions](/sdk/structured-decisions), [Classifier models](/models#use-classifier-models), [Local classification](/llama-cpp#classification), and [TypeSafe Jev](/providers#typesafe-jev).

### thinkingBudgets

Set a budget, in tokens, for any of the four levels:

```json
{
  "thinkingBudgets": {
    "minimal": 1024,
    "low": 4096,
    "medium": 10240,
    "high": 32768
  }
}
```

Changes apply to new sessions. Resumed sessions keep the budget last used on the same model and thinking level so the provider doesn't re-bill the cached conversation; switching models or thinking levels applies the new setting.

## Interface and display

The following settings change how interactive mode looks and behaves:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `theme` | string | Auto-detected (`"dark"` or `"light"`) | `"dark"`, `"light"`, `"system"` (terminal-derived palette), Catppuccin built-in, custom theme name, or `"lightTheme/darkTheme"` pair in interactive mode to follow terminal appearance. When unset, Atomic detects terminal dark/light mode (`OSC 11` or `COLORFGBG`) and falls back to `"dark"`. Malformed values with extra `/` or an empty side fall back to the detected default. See [Themes](/themes) |
| `fullscreenScrollbar` | string | `"auto"` | `"auto"` (show while scrolling), `"always"` (reserved right column), or `"hidden"`. Draggable in the main chat; also shown when viewing a subagent or shell output (not draggable) |
| `fullscreenExitOutput` | string | `"transcript"` | `"transcript"` prints the final transcript and resume hint on exit; `"resume-hint"` restores the previous screen and prints only the resume hint. Configurable in `/settings` |
| `fullscreenCopyOnSelect` | boolean | `true` | Auto-copy text selection on mouse release (`false` highlights only; `/copy` copies the last assistant message). Configurable in `/settings` |
| `fullscreenWheelScrollLines` | `"auto"` or number | `"auto"` | Lines per wheel tick in the main chat, viewed subagent transcripts, and shell output (`"auto"` or `1` to `100`). Configurable in `/settings` |
| `quietStartup` | boolean or `"header"` | `false` | `true` hides the startup header and all startup details; `"header"` keeps the startup header while suppressing loaded resource listings, legacy workflow notices, and the model scope line. `--verbose` overrides both |
| `defaultProjectTrust` | string | `"ask"` | Fallback project trust (`"ask"`, `"always"`, `"never"`). Global setting only |
| `collapseChangelog` | boolean | `false` | Show a one-line update notice instead of What's New highlights (`/changelog` shows full history) |
| `doubleEscapeAction` | string | `"tree"` | Double-Esc action on an empty idle editor: `"tree"`, `"fork"`, or `"none"` |
| `treeFilterMode` | string | `"default"` | Default `/tree` filter: `"default"`, `"no-tools"`, `"user-only"`, `"labeled-only"`, `"all"` |
| `editorPaddingX` | number | `0` | Horizontal input editor padding (`0` to `3`; clamped on save by `/settings` or SDK setters) |
| `outputPad` | number | `1` | Horizontal transcript padding (`0` or `1`) |
| `externalEditor` | string | unset | Command for `Ctrl+G` external editor (overrides `$VISUAL` and `$EDITOR`; defaults to Notepad on Windows, `nano` elsewhere) |
| `autocompleteMaxVisible` | number | `5` | Max visible autocomplete items (`3` to `20`; clamped on save by `/settings` or SDK setters) |
| `showHardwareCursor` | boolean | `false` | Use hardware terminal cursor instead of drawn cursor (still positioned for IME; falls back to `ATOMIC_HARDWARE_CURSOR=1` or legacy `PI_HARDWARE_CURSOR=1` when unset) |

Interactive mode runs fullscreen with stacked transient notices; closing an overlay clears text selection inside it. `Ctrl+G` checks `externalEditor`, `$VISUAL`, `$EDITOR`, then Notepad (Windows) or `nano` (POSIX) in main chat, embedded chat, and extension dialogs; saving empty clears text, while an editor error preserves the original text.

### Terminal and images

The following settings control inline images and other terminal features:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `terminal.showImages` | boolean | `true` | Render inline images when supported |
| `terminal.imageWidthCells` | number | `60` | Inline image width in terminal cells |
| `terminal.clearOnShrink` | boolean | `false` | Clear blank rows when content shrinks (fallback env: `ATOMIC_CLEAR_ON_SHRINK=1`) |
| `terminal.showTerminalProgress` | boolean | `false` | Show OSC 9;4 progress bar in terminal tab |
| `images.autoResize` | boolean | `true` | Resize images over 2000x2000 for `@file`, `read`, and tool results (runs after `tool_result` hooks; keeps original on error) |
| `images.blockImages` | boolean | `false` | Block all images from being sent to the model |
| `terminal.hyperlinks` | boolean or `"auto"` | `"auto"` | JSON-only override for OSC 8 hyperlink detection (env: `ATOMIC_HYPERLINKS=1\|0\|auto`) |
| `terminal.images` | `"kitty"`, `"iterm2"`, `"auto"`, or `false` | `"auto"` | JSON-only override for inline image protocol (env: `ATOMIC_IMAGE_PROTOCOL=kitty\|iterm2\|none\|auto`) |
| `terminal.trueColor` | boolean or `"auto"` | `"auto"` | JSON-only override for 24-bit color detection (env: `ATOMIC_TRUE_COLOR=1\|0\|auto`) |

Explicit JSON values for `terminal.hyperlinks`, `terminal.images`, and `terminal.trueColor` override their `ATOMIC_*` and legacy `PI_*` environment variables.

### Markdown

The following settings control how Markdown renders in the transcript:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `markdown.codeBlockIndent` | string | `"  "` | Indentation for code blocks |
| `markdown.mermaid` | string | `"streaming"` | Display-only Mermaid rendering: `"off"`, `"final"`, or `"streaming"` (invalid or oversized diagrams stay as code) |
| `markdown.latex` | boolean | `true` | Display-only Unicode math rendering (supports whitespace and matrix layouts; stored messages keep source Markdown) |

### Warnings

The following setting turns a warning on or off:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `warnings.anthropicExtraUsage` | boolean | `true` | Warn when Anthropic subscription auth might incur paid extra usage |

### Managed state keys

<Note>
Atomic writes these keys automatically in global `settings.json`. Leave them unchanged unless troubleshooting.
</Note>

The following table lists the keys Atomic manages:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `firstRunOnboardingStartedVersion` | string | unset | Version when first-run onboarding started |
| `onboardedVersion` | string | unset | Version when onboarding completed |
| `lastChangelogVersion` | string | unset | Most recent version whose changelog notice was displayed |
| `enableAnalytics` | boolean | `false` | Your analytics choice from first-run setup. When `enableInstallTelemetry` is unset, this choice also controls the version-adoption ping and provider attribution headers. Atomic sends no other analytics data. Global setting only |
| `trackingId` | string | unset | Locally generated analytics ID when `enableAnalytics` is enabled |
| `deviceId` | string | unset | Global install ID created when a provider sign-in needs one (project values ignored) |

## Message delivery

The following settings control how queued messages are delivered, which transport a provider uses, and how long Atomic waits on a provider connection:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `steeringMode` | string | `"all"` | How many queued steering messages the agent's next request takes: `"all"` takes every one queued by then, in the order sent; `"one-at-a-time"` takes the oldest and leaves the rest for the requests after it |
| `followUpMode` | string | `"one-at-a-time"` | Follow-up message delivery: `"one-at-a-time"` or `"all"` |
| `transport` | string | `"auto"` | Multi-transport provider preference: `"auto"`, `"websocket-cached"`, `"websocket"`, or `"sse"` (legacy boolean `websockets` migrates here) |
| `websocketConnectTimeoutMs` | number or string | `15000` | WebSocket handshake timeout (ms, duration string, or `"disabled"`/`0`) |
| `streamDeadlineMs` | number or string | `300000` | Longest gap without new content after a provider stream opens (ms, a duration such as `"5m"`, or `"disabled"`/`0`). Pings, empty updates, and metadata don't reset the timer |

How `transport` modes work on providers that support both WebSocket and SSE (such as OpenAI Codex):

- `"auto"` (default) and `"websocket-cached"`: use WebSocket with connection-scoped continuation (`previous_response_id`, 5-minute idle cache TTL, 55-minute max connection age), falling back to SSE for the rest of the session if WebSocket fails before streaming starts.
- `"websocket"`: use WebSocket without cached continuation (sends the full request body every turn), still falling back to SSE on pre-stream failures.
- `"sse"`: disable WebSocket and always stream over SSE (with zstd request-body compression on Codex).

For the global HTTP idle timeout, see [HTTP](#http) (`httpIdleTimeoutMs`).

## Compaction

The following settings control automatic compaction:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `compaction.enabled` | boolean | `true` | Enable automatic compaction |
| `compaction.reserveTokens` | number | `16384` | Non-negative safe integer; triggers auto-compaction when usage exceeds `contextWindow - reserveTokens` |
| `compactionModel` | string | `""` | `""` or `"auto"` uses [memory compaction](/compaction/memory-compaction); an exact case-sensitive registered compactor ID (such as `morph/morph-compactor`) sends context to that model. See [Custom compaction models](/compaction/custom-compactors) |

The following example uses memory compaction with the default reserve:

```json
{
  "compactionModel": "auto",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384
  }
}
```

Compaction settings follow these rules:

- Selecting **Compaction model** in `/settings` updates the project override if one exists, otherwise global (saving `""` for Automatic), and takes effect immediately without `/reload`.
- Leading or trailing whitespace in `settings.json` is trimmed on read; non-string values fail with an error instead of falling back. Saved non-compactor IDs (chat, classifier, or image) reset to `"auto"` on startup, while unknown string IDs stay in the file and fall back to memory compaction with a notice.
- Removed legacy compaction keys (`compression_ratio`, `preserve_recent`, `keepContextShare`, `query`, `planningTimeoutMs`, `modelOverrides`, `background`, `backgroundThresholdPercent`, `historyRecall`) are ignored silently. See [Compaction](/compaction) and [Compactor request contract](/compaction/reference#compactor-request-contract).

### Branch summary

The following settings control the summary Atomic offers when you switch branches in `/tree`:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `branchSummary.reserveTokens` | number | `16384` | Tokens reserved when selecting branch history for summary |
| `branchSummary.skipPrompt` | boolean | `false` | Skip the "Summarize branch?" prompt on `/tree` switches (defaults to no summary) |

### Session summary

The following setting controls one-line session summaries:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `sessionSummary.enabled` | boolean | `true` | Generate one-line summaries for saved sessions in `/resume` when idle (runs in interactive and RPC modes; skipped for `--no-session`, print mode `-p`, `--mode json`, and internal sessions) |

## Retry

The following settings control retries and request timeouts:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `retry.enabled` | boolean | `true` | Enable agent-level retry on transient errors |
| `retry.maxRetries` | number | `3` | Maximum agent-level retry attempts |
| `retry.baseDelayMs` | number | `2000` | Base exponential backoff delay (2s, 4s, 8s) |
| `retry.maxAgentDelayMs` | number | `60000` | Caps Atomic's own backoff, not a server-requested wait; `0` makes only that local backoff immediate. |
| `retry.fallbackOnContentFilter` | boolean | `true` | Advance to next `fallbackModels` entry on content-filter refusals (such as OpenAI HTTP 422 `cyber_policy`); `false` retries on the same model |
| `retry.provider.timeoutMs` | number | `httpIdleTimeoutMs` | Time limit in ms for request setup and for receiving HTTP response headers after sending. Defaults to `httpIdleTimeoutMs` (10 min). Disabling that setting disables Atomic's default request deadline. Passing `0` times out immediately |
| `retry.provider.maxRetries` | number | unset | Provider client retries. Most providers default to `0` so agent-level retry controls backoff; Amazon Bedrock keeps AWS SDK defaults when unset, and classifier APIs default to `2` |
| `retry.provider.maxRetryDelayMs` | number | `60000` (60 seconds) | Longest server-requested retry wait across providers, including Amazon Bedrock. A longer wait advances chat to the next fallback; `0` disables that limit and waits the full time the server requests. The legacy `retry.maxDelayMs` setting migrates here. |

<Warning>
Don't set `retry.provider.timeoutMs` to `0` to disable timeouts. It makes an HTTP request time out immediately; setup still uses the default limit. Leave `retry.provider.timeoutMs` unset and set `httpIdleTimeoutMs` to `0` or `"disabled"` instead. The OpenAI, Azure OpenAI, and Anthropic SDKs still enforce their own request timeout of at most about 24.8 days. If that timeout expires, Atomic treats it as an ordinary transient request failure.
</Warning>

Retries follow these rules for server hints, long waits, and TLS errors:

- **Server retry hints:** Chat applies `retry.provider.maxRetryDelayMs` to server hints across providers, including Amazon Bedrock provider retries. A hint above the cap (such as a 6-minute wait on HTTP 503 under the 60-second default) advances to the next eligible fallback immediately, or shows the error if none exists. When retrying, chat shows a countdown that `Esc` cancels; without a hint, Atomic uses its ordinary backoff.
- **Recognized hint headers and fields:** `Retry-After-Ms`, `Retry-After`, Bedrock's `X-Amz-Retry-After`, Cloudflare's `retry_after`, Google's `RetryInfo.retryDelay`, and Anthropic HTTP 429 rate-limit bucket reset times when no explicit delay is sent.
- **Classifier decisions in extensions:** [`decide()`](/sdk/structured-decisions#decide) uses `retry.provider.maxRetryDelayMs` for its classifier requests too. For example, `{ "retry": { "provider": { "maxRetryDelayMs": 5000 } } }` skips a retry if the provider requests more than five seconds. When fallback is allowed, the current chat model can answer instead; callers that require probabilities get the classifier error. The default cap remains 60 seconds.
- **Long waits:** An accepted retry can wait more than about 25 days. Interactive chat shows the time remaining, and print mode writes a notice for a wait of a day or more. Press `Esc` in chat or `Ctrl+C` in print mode to cancel. Elapsed waits might pause while the computer is asleep; a dated provider cooldown is checked again after wake. In-process retry waits aren't saved across restarts.
- **Refused TLS certificates:** Untrusted certificates (such as a self-signed certificate or corporate TLS proxy) are never retried. The error names the host, the error code (such as `SELF_SIGNED_CERT_IN_CHAIN`), and how to trust a private CA with [`NODE_EXTRA_CA_CERTS`](/environment-variables#tls-certificates). Connection resets during TLS handshakes still retry.
- **GitHub Copilot long cuts:** A stream cut after 5 minutes or more gets 1 retry; a second consecutive long cut switches to `fallbackModels` or fails with guidance. See [Streams cut after a long attempt](/providers#streams-cut-after-a-long-attempt).
- **SDK retry deadlines:** A running `retryDeadline` also ends a retry that is waiting on an extension request gate, a provider cooldown, or a local request budget. The expired retry isn't sent. See [Custom provider streaming](/custom-provider/streaming).

### When a provider stops responding

Each stage of a provider request enforces its own timeout:

- **Before sending:**
  - Press `Esc` to cancel setup or stop waiting on a request gate, cooldown, or local request budget.
  - Request setup (including fallback credential checks) uses `retry.provider.timeoutMs`. Waiting for permission to send (request gate, cooldown, or local budget) uses `httpIdleTimeoutMs` separately without consuming the HTTP timeout. A running SDK retry deadline can end that admission wait sooner. If either wait times out, Atomic doesn't send the request.
  - Atomic doesn't wait out a provider cooldown longer than `retry.provider.maxRetryDelayMs`: the rate-limited model fails immediately so fallbacks apply, while other models on the same account still run unless the wait came from a server error's retry advice (which fails every model on the account with HTTP 503 and the remaining wait).
- **Waiting for a response:** `retry.provider.timeoutMs` is the limit for each HTTP attempt to receive response headers, including Gemini, Vertex, Pi, and Bedrock. WebSocket handshakes use `websocketConnectTimeoutMs` instead. When Atomic inspects an HTTP error body for details, such as which model hit a rate limit, it waits at most 250 ms and no longer than the remaining request timeout. If the body stalls, Atomic uses the status and headers without waiting for the rest.
- **Waiting for an extension:** Payload and response hooks use `retry.provider.timeoutMs`. Each stream-event hook uses `streamDeadlineMs` (or the request timeout if the stream deadline is disabled). `Esc` stops waiting for a hook even if the extension itself doesn't finish. A hook timeout names the hook that stalled.
- **After the stream opens:** `streamDeadlineMs` limits how long Atomic waits for new content. Non-empty text, thinking, or tool-call updates, completed blocks, and events that end the response count as progress. Pings, empty updates, and metadata don't. Increase this setting if a model legitimately goes quiet for longer while thinking. This isn't a limit on the total length of a progressing response.

Request and stream timeouts are temporary failures, so normal retry and fallback settings apply. Esc cancels the attempt instead of retrying it.

For example, to allow up to two minutes for a server-requested retry wait and keep content refusals on the current model, add this to `settings.json`. Neither change is required for normal use:

```json
{
  "retry": {
    "fallbackOnContentFilter": false,
    "provider": { "maxRetryDelayMs": 120000 }
  }
}
```

Full retry settings example:

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 3,
    "baseDelayMs": 2000,
    "maxAgentDelayMs": 60000,
    "provider": {
      "timeoutMs": 600000,
      "maxRetries": 0,
      "maxRetryDelayMs": 60000
    }
  }
}
```

### Retries outside chat

Structured decisions (including classifier requests) and session or branch summaries stop retrying the current model if its account is out of quota or the server asks for a delay longer than `retry.provider.maxRetryDelayMs` (60,000 ms by default). They don't shorten the server's wait and resend early. A structured decision can still use an eligible fallback; summaries don't use the chat fallback chain.

For example, to allow a server-requested wait of at most 15 seconds, use this in `settings.json`:

```json
{
  "retry": { "provider": { "maxRetryDelayMs": 15000 } }
}
```

Setting `retry.provider.maxRetryDelayMs` to `0` allows the full server-requested wait, subject to any request deadline. `retry.maxAgentDelayMs` caps the delay Atomic chooses when there is no server hint; it doesn't shorten a server-requested wait. Neither setting lets Atomic retry an exhausted quota. [Remote compactors](/compaction/custom-compactors#automatic-fallback-to-memory-compaction) make one request and fall back to memory compaction on failure. [OpenRouter image generation](/models#use-image-models) also stops on quota exhaustion, even if the SDK caller has enabled retries.

## Tools

The following settings choose the tools a session starts with and how codemode declares them:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `defaultTools` | string[] | unset | Initial built-in tools: plain names replace defaults; `+name` and `-name` modify them |
| `codemode.mode` | `"on" \| "only"` | `"on"` | `"on"` keeps direct tools declared alongside codemode; `"only"` hides ordinary direct tools so the model uses scripts (model-only tools stay top-level) |
| `codemode.inlineBudget` | number | `3000` | Estimated token budget for inline codemode tool declarations (`0` lists namespaces only; omitted tools remain discoverable through `searchTools()`) |

Built-in tool names include `read`, `bash`, `powershell`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, `codemode`, `tool_search`, and `ls`.

To start with only some built-in tools, list them by name:

```json
{ "defaultTools": ["bash", "edit", "write"] }
```

To adjust the defaults instead, add or remove tools with `+` and `-`:

```json
{ "defaultTools": ["-bash", "+ls"] }
```

Tool selection follows these merging and CLI rules:

- **Merging and modifiers.** Modifier-only arrays start from standard defaults (project modifier-only arrays layer over global `defaultTools`). Plain names or `[]` replace the prior list (`[]` keeps extension and custom tools).
- **`codemode` and `tool_search`.** `codemode` is on by default (remove with `["-codemode"]`, or include explicitly in a replacement list); `tool_search` is opt-in (`["+tool_search"]`). See [codemode](/tools#codemode) and [tool search](/tools#tool_search).
- **CLI and `/reload`.** Plain `--tools` replaces the set as an allowlist; modifier-only `--tools` adjusts the resolved selection (including on `/reload`). `--no-tools` disables every tool even with an allowlist or modifiers. `--no-builtin-tools` suppresses coding defaults only when no allowlist is given. `--exclude-tools` filters the result. `/reload` adds newly enabled `defaultTools` without re-enabling tools disabled mid-session.

## Shell

The following settings control how Atomic runs shell commands, search, and package-manager commands:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `shellPath` | string | unset | Custom Bash path or bare executable name. A bare name such as `bash` is looked up in absolute `PATH` directories; a path supports leading `~` expansion (`~/...` or `~\...` on Windows) and fails if missing. Doesn't change PowerShell used on native Windows `!` and `!!` |
| `loadShellStartupFiles` | boolean | `true` | Give model `bash` and `powershell` tool calls and `!`/`!!` commands the aliases, functions, and `PATH` from your shell's startup files (`~/.bashrc`, `~/.zshrc`, or your PowerShell profile), read once per session on the first command. Set `false` to run commands without them. See [Use your shell aliases, functions, and PATH](/shell-aliases) |
| `shellEnvironmentPolicy` | object | unset | Which environment variables shell commands get, as Codex's `shell_environment_policy`: `inherit` (`"all"` by default, `"core"`, or `"none"`), `ignoreDefaultExcludes` (`true` by default; `false` drops names with `KEY`, `SECRET`, or `TOKEN`), `exclude` and `includeOnly` (name patterns with `*` and `?`, ignoring case), and `set` (variables to add). Atomic's own credentials never reach a command. See [Choose which variables shell commands get](/security#shell-environment) |
| `shellCommandPrefix` | string | unset | Shell code run before every model `bash` tool call and `!`/`!!` command, after your startup files load (for example `"source .venv/bin/activate"`). Leave unset on native Windows unless one side is disabled—`bash` runs Bash while `!`/`!!` runs PowerShell. See [Run shell code before every command](/shell-aliases#run-shell-code-before-every-command) |
| `search.contextBefore` | number | `1` | Context lines before each `search` match |
| `search.contextAfter` | number | `3` | Context lines after each `search` match |
| `npmCommand` | string[] | unset | Command argv for npm lookup, install, uninstall, and git-package dependency installs (runs plain `install` when set, for example `["mise", "exec", "node@20", "--", "npm"]`). `atomic update` reads `npmCommand` from global settings only |
| `selfUpdateCommand` | string[] | unset | Command argv for `atomic update` using `{packageName}`, `{version}`, and `{installSpec}` (`ATOMIC_SELF_UPDATE_COMMAND` overrides; global settings only; [Custom update command](/reference/cli#custom-update-command)) |

<Warning>
**Native Windows and `shellCommandPrefix`:** On native Windows, Atomic prepends `shellCommandPrefix` to **both** model `bash` tool calls (which run in Bash) and interactive `!`/`!!` commands (which run in PowerShell), while the model `powershell` tool ignores it. PowerShell syntax breaks every `bash` tool call, and Bash syntax breaks every `!`/`!!` command. Leave `shellCommandPrefix` unset on native Windows unless one side is disabled (inside WSL, both run in Bash).
</Warning>

On Windows, write JSON paths with forward slashes or escaped backslashes:

```json
{ "shellPath": "C:/Program Files/Git/bin/bash.exe" }
```

Or escape each backslash:

```json
{ "shellPath": "C:\\Program Files\\Git\\bin\\bash.exe" }
```

## Tasks

The following settings control background tasks and how many shell commands run at once:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `tasks.heartbeatMs` | number | `900000` | Task heartbeat interval in ms (`0` disables; minimum `60000`; invalid values fall back to default; per-call `heartbeatMs` overrides). See [Heartbeat sampling and batching](/background-tasks/reference#heartbeat-sampling-and-batching) |
| `tasks.heartbeatWakesIdleSession` | boolean | `true` | Wake an Esc-interrupted idle session immediately on heartbeat (`false` waits for your next message) |
| `tasks.maxShellCommands` | integer | four per CPU, at least 32 | Shell commands Atomic runs at once across its sessions and subagents (at least `1`). A command launched past the limit waits in a queue and starts by itself when one ends. Unset, the default also stays within one-eighth of the open-file limit and one-quarter of the process limit on Linux. When sessions that share one Atomic process set different values, the smallest applies. See [Shell command slots](/background-tasks#shell-command-slots) |
| `tasks.maxShellCommandsPerSession` | integer | half of `tasks.maxShellCommands` | Shell commands one session, or one subagent, runs at once (at least `1`, at most `tasks.maxShellCommands`), so commands that never end can't hold every slot |

For example, to send task heartbeats every 30 minutes:

```json
{ "tasks": { "heartbeatMs": 1800000 } }
```

## Sessions

The following settings choose where sessions are stored:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `sessions.storage` | object | Local SQLite | Session-only store: `{ "path": "...", "prefix"?: "..." }`, `{ "dir": "..." }` (JSONL; no `prefix`), `{ "memory": true }`, or `{ "adapter": "...", "options"?: {}, "secrets"?: {}, "prefix"?: "..." }` |
| `storage` | object | Local SQLite | Shared storage default (sessions when `sessions.storage` is unset; in global settings also selects Intercom broker storage, see [Running Intercom across machines](/intercom/operations#running-intercom-across-machines)). Same forms except `dir` |

For example, the following setting stores sessions in a SQLite file named `sessions.sqlite`, in tables whose names start with `work_`:

```json
{ "sessions": { "storage": { "path": "sessions.sqlite", "prefix": "work_" } } }
```

Session storage selection follows these defaults and precedence rules:

- **Default.** `~/.atomic/workflows/journal.sqlite` (`session_` tables; under `<agentDir>/workflows/` when `ATOMIC_CODING_AGENT_DIR` is set unless it adopted a parent store; see [Storage home](/storage#storage-home)). JSONL is opt-in with `dir`, `--session-dir`, or `ATOMIC_CODING_AGENT_SESSION_DIR`. Optional `prefix` namespaces SQLite and adapter tables inside a shared database (accepted by the schema on `{ "memory": true }` as well, though ignored by in-memory stores).
- **Precedence.** Highest to lowest: SDK `sessionStore`, SDK `storage` ([SDK storage](/sdk/storage)), `--no-session` / `--session-dir` / `--session-store`, `--storage` / `--storage-file`, `ATOMIC_SESSIONS_STORAGE` / `ATOMIC_CODING_AGENT_SESSION_DIR`, `ATOMIC_STORAGE`, `sessions.storage`, `storage`, and default SQLite. Project selections replace global objects whole rather than merging; an explicit `{}` on `sessions.storage` selects default SQLite rather than inheriting `storage`. Relative paths in settings, JSON flags, and JSON env vars resolve from [storage home](/storage#storage-home); `--session-dir`, `--session-store`, and `ATOMIC_CODING_AGENT_SESSION_DIR` resolve from `cwd`. See [Storage and team variables](/environment-variables#storage-and-team-variables).
- **Validation and errors.** Only the winning setting from `settings.json` is validated, whereas process-level selections (`--storage`, `--storage-file`, `ATOMIC_STORAGE`, and `ATOMIC_SESSIONS_STORAGE`) are validated unconditionally even when outranked. Naming the removed `@bastani/atomic-storage-libsql` adapter or setting any removed `ATOMIC_PROFILE=ci` team variable fails startup with `libsql-removed` (see [Moving off libSQL](/storage#moving-off-libsql)). Open failures never fall back to memory silently. See [Choosing a store](/sessions#choosing-a-store) and [Storage](/storage).

### Storage adapters

Install an adapter [Atomic package](/storage/custom-adapters#adapters-from-atomic-packages) (such as [`@bastani/atomic-storage-postgres`](/libraries/storage-postgres)), or pass its directory with `--extension` or SDK `additionalExtensionPaths` (which takes precedence over settings), and reference it in `storage` or `sessions.storage`:

```json
{
  "storage": {
    "adapter": "@bastani/atomic-storage-postgres",
    "options": { "url": "postgresql://atomic@db.example.com:5432/atomic" },
    "secrets": { "password": { "env": "ATOMIC_DB_PASSWORD" } },
    "prefix": "project_"
  }
}
```

Storage adapter settings follow these rules:

- An empty shared `storage: {}` uses `<storageHome>/storage.sqlite`.
- `secrets` accepts `{ "env": "VAR" }` or `{ "file": "token.txt" }` (relative paths resolve from [storage home](/storage#storage-home), falling back to parent if an existing file lives there; one trailing `\n` or `\r\n` is stripped).
- For PostgreSQL, set `connectTimeoutMs` (default `10000`), `statementTimeoutMs` (default `30000`), and PgBouncer endpoints under the adapter's `options`. These timeouts control individual requests, not how long a live session waits for PostgreSQL to come back. See [Wait settings and PgBouncer example](/storage/postgres#set-the-wait-times-and-pgbouncer-endpoints).

<Warning>
Storage adapter modules execute code with Atomic's permissions. Review any adapter configured in `.atomic/settings.json` before trusting a project. See [Selecting an adapter](/storage/custom-adapters#selecting-an-adapter).
</Warning>

## Snapshots

Session storage (SQLite or PostgreSQL) keeps conversations and small snapshot pointers. Snapshot storage (`snapshots.storage`) keeps prepared repository bases, chunked disk-image diffs, manifests, and chain heads. Snapshot data never goes into SQLite or PostgreSQL.

Snapshots are off by default on fresh installs and after upgrading from Atomic 0.10.x. In `settings.json`, worktree snapshots use `snapshots.on` (default `false`); a leftover 0.10.x `snapshots.enabled` key is ignored and never counts as requested, even after you set `snapshots.storage`. Snapshots are effectively on (`active: true`) only when requested on (with `snapshots.on: true`, CLI flags, `ATOMIC_SNAPSHOTS`, SDK, or RPC) and backed by valid `snapshots.storage` with resolvable credentials. If you request snapshots on without valid storage, Atomic writes no snapshot data anywhere, shows one plain notice naming the enabling surface and its fix, and continues the session normally.

`snapshots` must be an object; `null` counts as unset. Any other value, such as `"snapshots": true`, turns nothing on: `atomic snapshots status` and the session notice show an `invalid-setting` error that names the file, and `atomic snapshots on --storage URL` replaces the value with a valid block.

The following table lists every supported `snapshots.*` setting in `settings.json`:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `snapshots.on` | boolean | `false` | Request worktree snapshots on (`true`) or off (`false`) in `settings.json`. Snapshots run only when valid `snapshots.storage` is also configured. Managed by `atomic snapshots on` and `atomic snapshots off` (which also remove any leftover 0.10.x `snapshots.enabled` key). |
| `snapshots.storage` | string | None | Credential-free snapshot storage URL (`az://`, `abfss://`, `https://ACCOUNT.blob.core.windows.net/...`, `https://ACCOUNT.dfs.core.windows.net/...`, `s3://`, `gs://`, or `file://`). Database URLs and URLs carrying credentials are rejected. |
| `snapshots.baseStorage` | string | None | Optional separate credential-free storage URL for shared read-only prepared repository bases. |
| `snapshots.chain` | string | None | Optional snapshot chain identifier for worktrees shared across sessions. Inside an `AgentSession`, defaults to the worktree's own chain (its `chain.json`) when it has one, otherwise the session ID (RPC commands that name no chain take the worktree's own only when it was recorded with the storage in use); standalone saves reuse `IMAGE_DIR/WORKTREE_ID/chain.json` or mint a per-worktree `chain-HEX` ID. Avoid setting `snapshots.chain` globally so unrelated repositories don't share one chain. |
| `snapshots.imageSizeBytes` | integer | `21474836480` (20 GiB) | Virtual size in bytes for newly created sparse worktree and base disk images (minimum `16777216`, 16 MiB; prepared bases can be at most `1099511627776`, 1 TiB). Restore and fork don't check it, so a saved snapshot wakes on any machine. |
| `snapshots.maxDiffBytes` | integer | `4294967296` (4 GiB) | Maximum raw or stored snapshot diff size in bytes before `save` fails with `image-too-large` (minimum `1`). It also caps a generation's layers together: a save whose stack of layers would pass it writes one diff against the base instead, and a restore refuses a generation whose layers pass it. |
| `snapshots.chunkSizeBytes` | integer | `8388608` (8 MiB) | Fixed 4 KiB-aligned logical bucket size in bytes for chunking `.bdiff` range data across generations (a multiple of `4096`, from `4096` to `67108864`, 64 MiB). A layer on the last save whose writes are scattered thinly across the image (filling under an eighth of each bucket of this size it touches, on average) uses 64 MiB buckets instead. |
| `snapshots.compression` | `"zstd" \| "none"` | `"zstd"` | Per-chunk compression for diff chunks and compact base images (`"zstd"` level 1 or `"none"`). |
| `snapshots.keepGenerations` | integer | None (unlimited) | Optional maximum number of generations retained per chain (minimum `1`). When unset, every generation of a live chain is retained. A dropped generation's layer stays stored while a kept generation is made of it (see [How saves stack](/worktree-snapshots#how-saves-stack)). |
| `snapshots.baseCacheDir` | string | `~/.atomic/agent/snapshot-bases` | Local directory for verified read-only (`0444`) prepared base images and stat stamps. Place on the same reflink-capable filesystem as `snapshots.imageDir`. |
| `snapshots.imageDir` | string | `~/.atomic/agent/snapshot-images` | Local directory for active sparse worktree disk images, `mounts.json`, and local chain and restore markers. It and every folder above it must be on a local disk; a network share is refused (`state-folder-not-private`). So is a group-writable folder on the way that isn't sticky, such as one a shell with umask 002 (the Ubuntu default) created; run `chmod g-w` on the folder the message names. Atomic creates its own folders with mode `0700`. |
| `snapshots.mountHelper` | string | None | Optional Unix domain socket path (Linux and macOS) or Windows named pipe path for a privileged host mount helper speaking Atomic's JSON-line protocol. |
| `snapshots.mountHelperImageDir` | string | None | The mount helper's images folder. With a mount helper, a worktree image must be `FOLDER/IMAGE_ID.img`, and Atomic sends the helper only `IMAGE_ID`. |
| `snapshots.mountHelperSlotDir` | string | None | The mount helper's slots folder. With a mount helper, a worktree is mounted at `FOLDER/SLOT.root`, and Atomic sends the helper only `SLOT`. Atomic never creates, lists, or resolves links in a slot's folder: the helper owns it. |
| `snapshots.cacheDir` | string | `~/.atomic/agent/snapshot-cache` (cloud) | Local read-through cache directory for verified cloud snapshot objects (isolated per storage location, endpoint, and encryption key). |
| `snapshots.cacheMaxBytes` | integer | `536870912` (512 MiB) | Maximum size of the local read-through object cache in bytes (`0` disables disk caching). |
| `snapshots.azure` | object | None | Optional Azure settings: `endpoint` (custom Blob endpoint or Azurite) and `encryptionScope`. |
| `snapshots.s3` | object | None | Optional S3 settings: `endpoint` (MinIO, Cloudflare R2, Backblaze B2), `region`, `forcePathStyle`, and `kmsKeyId`. |
| `snapshots.gcs` | object | None | Optional Google Cloud Storage settings: `endpoint` (or `fake-gcs-server`) and `kmsKeyName`. |
| `snapshots.encryption` | object | `{ "mode": "sse" }` | Encryption settings: `mode` (`"sse"` default cloud server-side encryption, or `"aes-256-gcm"` opt-in client-side encryption for data chunks, manifests, and prepared base descriptors, refusing plaintext bases and failing with `invalid-setting` without saving if encryption can't be applied) and `keyFile` (a 32-byte key file; on Linux and macOS it must be a regular file you own with mode `0600`, not a link, or the save refuses with `invalid-setting`; Atomic checks the mode and owner, not ACLs; or set `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`). Inline `encryption.key` is forbidden in `settings.json`. |
| `snapshots.tuning` | object | Defaults | Optional storage transport tuning: `multipartThresholdBytes` (`8 MiB`), `multipartPartBytes` (`8 MiB`; S3 minimum `5 MiB`), `maxRetries` (`5`), `retryBaseDelayMs` (`200`), `retryMaxDelayMs` (`30000`), `requestTimeoutMs` (`60000`: total time a storage request can take before Atomic abandons and retries it), `idleTimeoutMs` (`30000`: idle stall limit without bytes sent or received before retrying as `unreachable`), `multipartConcurrency` (`16`), and `objectConcurrency` (`32`). |

Settings resolve from highest to lowest precedence across surfaces: **RPC** → **SDK** → **CLI flags** → **environment variables** → **trusted project `.atomic/settings.json`** → **global `~/.atomic/agent/settings.json`** → **default (`off`)**. On hosts running inside untrusted workspaces, set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so Atomic ignores both project and global `settings.json` files completely.

`atomic snapshots on`, `off`, and `storage` write `snapshots.*` in one of these files. When a higher layer, such as `ATOMIC_SNAPSHOTS=0` or the trusted project's settings over a global write, overrides what they save, they still save it, print `Saved …`, and name what applies here and how to use your setting. When `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves out the file they write, they change nothing and exit `1`.

Atomic rejects secrets and host credential paths placed inside `settings.json` (`credential`, `credentials`, `credentialFile`, `baseCredential`, `baseCredentialFile`, `sas`, `sasToken`, `sasUrl`, `accessKey`, `accessKeyId`, `secretAccessKey`, `sessionToken`, `token`, `accessToken`, `password`, `connectionString`, `accountKey`, `encryptionKey`, and `encryption.key`) with `credential-in-config`. Supply short-lived host credentials through `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE` (and `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`), CLI flags, SDK options, or RPC `set_snapshots`.

If your `settings.json` contains snapshot or resume settings removed in 0.11.0, Atomic doesn't crash; `atomic snapshots status` prints one plain notice per key naming what replaces it:

- **`snapshots.enabled`:** Atomic 0.10's switch is ignored and doesn't turn snapshots on, even if `snapshots.storage` is set. Run `atomic snapshots on --storage URL` (which writes `snapshots.on` and removes `snapshots.enabled`), or delete the key.
- **`snapshots.includeUntracked`, `snapshots.includeIgnored`:** Disk-image snapshots capture every file inside the mounted image, including untracked files and build artifacts.
- **`snapshots.maxFileBytes`, `snapshots.maxSnapshotBytes`:** Set `snapshots.imageSizeBytes` and `snapshots.maxDiffBytes`.
- **`snapshots.exclude`:** Disk-image snapshots capture the entire image. Keep credentials outside the mounted image and optionally enable `snapshots.encryption`.
- **`snapshots.baseFrom`:** Use `atomic snapshots base create`, `ensure`, or `seed` and `snapshots.baseCacheDir`.
- **`snapshots.fullEvery`:** With Atomic's own mount on Linux and macOS, a save usually adds a layer on the last save and starts a new diff against the base automatically (see [How saves stack](/worktree-snapshots#how-saves-stack)); pass `--full` on `atomic snapshots save` to store one `.bdiff` against the base.
- **`snapshots.pool` (`maxIdlePerRepository`):** Worktree images live under `snapshots.imageDir`.
- **`snapshots.autoCollect`, `snapshots.collectIntervalSeconds`:** Run `atomic snapshots cleanup` on an external schedule.
- **`snapshots.graceSeconds`:** Pass `--grace SECONDS` to `atomic snapshots cleanup`.
- **`snapshots.engine`:** Atomic picks how a save finds changed blocks for each file system; `atomic snapshots status` shows the one it uses.
- **`resume.setupCommand`:** Move setup commands into `.atomic/blueprint.yaml` under `maintenance`.

See [Save and restore worktree snapshots](/worktree-snapshots), [Store snapshots in the cloud](/worktree-snapshots/cloud-storage), and [Worktree snapshots reference](/worktree-snapshots/reference).

## Resume

The following table lists the supported `resume.*` settings in `settings.json`:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `resume.waitForBlueprint` | `"prompt" \| "tools"` | `"prompt"` (interactive) / `"tools"` (non-interactive) | Wait for restored worktree builds before opening (`"prompt"`), or open immediately while holding tool calls until the build finishes (`"tools"`). Falls back to `"tools"` whenever a `project_trust` hook can still decline trust. See [Start the first turn while the build runs](/guides/resume-on-any-machine#start-the-first-turn-while-the-build-runs) |
| `resume.cache` | array | unset | Extra package-store entries for [`atomic blueprint cache-key`](/guides/resume-on-any-machine#caches-for-runners): `{ "paths": [...], "kind"?: "store", "keyFiles"?: [...] }`. Paths must be absolute or `~` outside the repo. Globs, `!` exclusions, and credential paths are refused with a warning. Project list replaces global |

## HTTP

The following setting controls the HTTP idle timeout:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `httpIdleTimeoutMs` | number or string | `600000` | Global HTTP dispatcher idle timeout in ms, integer duration string (`"30s"`, `"5m"`, `"1h"`), or `"disabled"`/`0` |

Accepted duration forms for `httpIdleTimeoutMs`, `websocketConnectTimeoutMs`, and `streamDeadlineMs`:

- Non-negative finite number (floored to whole milliseconds; `0` disables).
- Numeric string (such as `"60000"`).
- Integer duration with unit `ms`, `s`, `m`, or `h`, case-insensitive (such as `"500ms"`, `"30s"`, `"5m"`, `"1h"`). Decimal durations (`"1.5m"`), negative values, blank strings, and other units (`"d"`) are rejected.
- `"disabled"` (case-insensitive), equivalent to `0`.

`httpIdleTimeoutMs` applies to `fetch`, provider admission waits and HTTP clients (including the default for `retry.provider.timeoutMs`), and the default total wall-clock budget for one [structured decision](/sdk/structured-decisions#cancellation-and-failures). `/settings` presets offer `30 sec` (`30000`), `1 min` (`60000`), `5 min` (`300000`), `10 min` (`600000`), `30 min` (`1800000`), and `Disabled` (`"disabled"` or `0`). The standalone binary checks this timeout on a coarse timer, ending a silent request up to about 8 seconds late (or up to about two minutes late for timeouts longer than four minutes).

## Network proxy

The following setting sets an HTTP proxy:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `httpProxy` | string | unset | HTTP proxy URL applied as `HTTP_PROXY` and `HTTPS_PROXY` when those environment variables are unset. Global setting only |

For example, to send requests through a local proxy on port 7890:

```json
{ "httpProxy": "http://127.0.0.1:7890" }
```

Existing `HTTP_PROXY` and `HTTPS_PROXY` environment variables take precedence over `httpProxy` in `settings.json`. For `NO_PROXY`, `ALL_PROXY`, OpenAI Codex WebSocket proxying, and differences between npm-installed `atomic` and the standalone binary, see [Proxy variables](/environment-variables#proxy-variables).

## Resources

Paths in `~/.atomic/agent/settings.json` resolve from `~/.atomic/agent`; paths in `.atomic/settings.json` resolve from `.atomic`. Supports absolute paths, `~`, globs, `!exclusions`, `+exact-include`, and `-exact-exclude`.

All five resource lists (`packages`, `extensions`, `skills`, `prompts`, and `themes`) combine global and project entries rather than replacing them.

The following settings list the resources to load:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `packages` | array | `[]` | npm, git, or local packages (string or object filter form) |
| `extensions` | string[] | `[]` | Local extension files or directories, and `-builtin:NAME` or `+builtin:NAME` entries that turn a [built-in extension resource](/extensions#built-in-extension-resources) off or on |
| `skills` | string[] | `[]` | Local skill files or directories (legacy `{ enableSkillCommands, customDirectories }` objects migrate automatically) |
| `prompts` | string[] | `[]` | Local prompt template paths or directories |
| `themes` | string[] | `[]` | Local theme files or directories |
| `enableSkillCommands` | boolean | `true` | Register skills as `/skill:<name>` commands |

For one run, `--no-extensions` loads none of these resources' extensions and keeps the built-in extensions, and `--no-builtin-extensions` does the reverse. A built-in extension resource that `extensions` turns on still stays out with `--no-builtin-extensions`. See [Resource options](/reference/cli#resource-options).

Legacy `workflows` settings don't run workflows. Atomic reads their paths only when you ask to [convert a workflow to a skill](/orchestration/migrating-workflows).

### packages

Load all resources with a string entry, or filter specific resources with an object entry (`"autoload": false` starts empty and applies only explicit patterns). Supported filter keys are `extensions`, `skills`, `prompts`, `themes`, `mcpServers`, and `agents`:

```json
{
  "packages": [
    "npm:@org/team-skills",
    {
      "source": "@org/my-extension",
      "autoload": false,
      "skills": ["brave-search", "transcribe"],
      "prompts": ["review.md"],
      "themes": [],
      "extensions": [],
      "mcpServers": ["linear"],
      "agents": ["reviewer"]
    }
  ]
}
```

See [Atomic packages](/packages).

## Integrations

Configure built-in integrations in these places:

- **Herdr:** Configure `herdr.enabled` (see [Herdr](#herdr)) to control terminal pane status reporting.
- **MCP servers:** Configured separately in `mcp.json` (global and project); see [MCP servers](/mcp-servers).
- **Subagents:** Configure built-in agent overrides under `subagents.agentOverrides` in `settings.json`; see [Subagent reference](/subagents/reference).
- **Intercom:** Multi-node routing uses global `storage`; see [Intercom operations](/intercom/operations).
- **Codemode:** Configure `codemode.mode` and `codemode.inlineBudget` under [Tools](#tools).

### Herdr

The following setting controls Herdr status reporting:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `herdr.enabled` | boolean | `true` | Enable the built-in Herdr status reporter in interactive terminal sessions running inside a Herdr pane (disabled for subagents and non-interactive modes). Run `/reload` or restart after changing; setting `false` releases the pane registration cleanly on `/reload` |

See [Herdr](/herdr) for state aggregation, reporter conflicts, and privacy.

## Telemetry and update checks

The following setting controls version-adoption telemetry:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `enableInstallTelemetry` | boolean | unset | Send the version-adoption ping on the first interactive launch (fresh settings, or after an upgrade with changelog entries), and send provider attribution headers. When unset, it follows `enableAnalytics`. It does not control update checks. Global setting only |

Atomic controls startup network requests through these mechanisms:

- **Telemetry consent:** Atomic sends the ping only if you share anonymous usage data in first-run setup (`"enableAnalytics": true`). Before you make that choice, Atomic sends no ping. To override the choice, set `"enableInstallTelemetry"` to `true` or `false` in the global `settings.json`. Atomic ignores both settings in a project `settings.json` and shows a warning. `ATOMIC_TELEMETRY=0` disables the ping, and `ATOMIC_TELEMETRY=1`/`true`/`yes` enables it (`ATOMIC_TELEMETRY` beats legacy `PI_TELEMETRY`).
- **Telemetry payload:** Sends one bodyless `GET https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption?version=<version>` with `User-Agent: atomic/<version> (<platform>; <runtime>; <arch>)` and no UUID, cookie, auth header, or user content. Atomic never sends `trackingId`.
- **Telemetry timing and storage:** Fires only in interactive mode on first launch with fresh settings or after upgrading to a release with changelog entries—never on every launch, development `0.0.0` builds, `npm install`, or `-p`/RPC. Failed pings never retry and back off silently on HTTP 429 or 5xx. Atomic stores only UTC date, version, and an aggregate count; Cloudflare processes transient connection metadata (IP, TLS) to serve the request.
- **Update checks:** Queries `https://registry.npmjs.org/@bastani/atomic/latest`. Disable independently with `ATOMIC_SKIP_VERSION_CHECK=1` (`PI_SKIP_VERSION_CHECK=1`).
- **Offline mode:** `--offline` or `ATOMIC_OFFLINE=1` (`1`, `true`, or `yes`, falling back to `PI_OFFLINE`; `0` or `false` keeps network checks enabled) disables all startup network requests (update checks, package update checks, version-adoption telemetry, and model catalog refreshes).

## Debug mode

The following setting turns on debug logging:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `debug` | boolean | `false` | Write verbose debug output to the debug log shown by `/debug` (**Debug mode** in `/settings`). Global setting only |

Use `--debug` or `ATOMIC_DEBUG=1` for a single run (shows a `debug` badge in the footer). Toggling in `/settings` applies immediately to new work; already-running workers and the Intercom broker apply it on next restart. See [Debugging](/development#debugging).

For a complete example config and project-override walkthrough, see [Configure Atomic](/guides/configuration#example) and [Project overrides](/guides/configuration#project-overrides).
