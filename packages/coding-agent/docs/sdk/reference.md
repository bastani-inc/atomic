---
title: "SDK API reference"
sidebarTitle: "SDK API"
description: "Complete API reference for Atomic SDK session options, model scoping, session stores, resource loaders, run modes, task supervision, and exports."
---

This reference is for developers who embed Atomic with the `@bastani/atomic` package. It lists the options of `createAgentSession` and `createAgentSessionRuntime`, the session, storage and task-supervision APIs, their errors, and the package's exports. To build extensions, see the [Extension API reference](/extensions/api-reference). To drive Atomic from another process, see [Drive Atomic over RPC](/rpc).

## Subscription usage

Use `getSubscriptionUsage()` in a script or app to see how much of the allowances of your accounts you used, without a chat. It covers Claude, OpenAI Codex, Sign in with ChatGPT (`openai`), GitHub Copilot, Kimi For Coding, Z.AI, Z.AI Coding CN, xAI, and OpenRouter. It returns the exact same report as `atomic usage --json` and the `get_usage` RPC command, including pay-per-token API-key accounts.

```typescript
import { getSubscriptionUsage } from "@bastani/atomic";

const { accounts } = await getSubscriptionUsage({ accounts: ["openai", "github-copilot"] });
for (const account of accounts) {
  if (account.status === "ready" && account.limitReached) {
    const link = account.limitReached.actionUrl ? ` — ${account.limitReached.actionLabel}: ${account.limitReached.actionUrl}` : "";
    console.log(`${account.name}: usage limit reached${link}`);
    continue;
  }
  if (account.status !== "ready") {
    console.log(`${account.name}: ${account.message}`);
    continue;
  }
  for (const window of account.windows) {
    console.log(`${account.name}: ${window.label}, ${window.usedPercent}% used`);
  }
}
```

Example output: `GitHub Copilot: Premium requests, 60% used` or `OpenAI: usage limit reached — Manage usage: https://chatgpt.com/settings/usage`.

Omit `accounts` to check all configured accounts. Pass `maxAgeMs: 0` to bypass the 60-second cache and check again, or pass `signal` to cancel. To use the accounts and provider aliases from an existing SDK session, pass `modelRuntime: session.modelRuntime`.

Each account's `availability` is `"available"` or `"unavailable"`. An available account can have usage `windows`, a remembered `limitReached` state (with `SubscriptionUsageLimitReached` exported from `@bastani/atomic`), or be a configured pay-per-token API key. The separate `status` tells you how the check went: `"ready"`, `"unavailable"`, or `"failed"`. A provider that takes too long returns `reason: "timeout"` and a readable `message`, while other accounts still return their figures.

If the call throws `Could not read subscription accounts.`, Atomic could not make the report at all. A cancelled call throws the reason from the supplied `signal` instead.

See [Check subscription usage](/guides/subscription-usage#json-rpc-and-sdk-report-fields) for the full report contract and provider support table.

## Options reference

### Directories

```typescript
const { session } = await createAgentSession({
  // Working directory for DefaultResourceLoader discovery
  cwd: process.cwd(), // default

  // Global config directory
  agentDir: "~/.atomic/agent", // default (expands ~)
});
```

Atomic reads primary `.atomic` locations first and legacy `.pi` locations for compatibility when multiple config directories are supported. Passing an explicit `agentDir` makes that directory the user override.

`cwd` is used by `DefaultResourceLoader` for:
- Project extensions (`.atomic/extensions/`, then legacy `.pi/extensions/`)
- Project skills:
  - `.atomic/skills/`, then legacy `.pi/skills/`
  - `.agents/skills/` in `cwd` and ancestor directories (up to git repo root, or filesystem root when not in a repo)
- Project prompts (`.atomic/prompts/`, then legacy `.pi/prompts/`)
- Context files (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` walking up from cwd)
- Session directory naming

`agentDir` is used by `DefaultResourceLoader` for:
- Global extensions (`extensions/`)
- Global skills:
  - `skills/` under `agentDir` (for example `~/.atomic/agent/skills/`; legacy `~/.pi/agent/skills/` is also considered by default)
  - `~/.agents/skills/`
- Global prompts (`prompts/`)
- Global context files (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` under `agentDir`)
- Settings (`settings.json`)
- Custom models (`models.json`)
- Credentials (`auth.json`)
- Opt-in JSONL sessions (`sessions/`, when JSONL storage is selected; default sessions live in SQLite at `~/.atomic/workflows/journal.sqlite`)
- The TypeScript extension transpile cache (`cache/transpile/`). It has one directory for each Atomic version. Atomic removes the directory of a version after no Atomic process used it for a week.

`agentDir` is per session, not per process. Each session caches its transpiled extensions under its own `agentDir`. Without the option, a session reads `ATOMIC_CODING_AGENT_DIR` when created. Sessions in one process can use different agent directories. Extension loads never create `agentDir`; if it does not exist, loads skip the cache.

When you pass a custom `ResourceLoader`, `cwd` and `agentDir` no longer control resource discovery. They still control session naming and tool path resolution.

### Workspace

```typescript
import { createAgentSession, workspace } from "@bastani/atomic";

const { session, workspace: binding } = await createAgentSession({
  workspace: workspace({ repo: "/srv/src/api", branch: "feat/ticket-123", sandbox: "read-only" }),
  cwd: "packages/server", // optional; resolved inside the worktree
});
```

`workspace` accepts a `workspace({ ... })` value or an already resolved `BoundWorkspace`. The session's `cwd` becomes the bound worktree, an explicit `cwd` must stay inside it, and a read-only workspace removes and refuses `write`, `edit`, and `todo`. `result.workspace` and `session.workspace` hold the resolved binding.

- **`WorkspaceOptions`:**
  - `repo`: a local repo root path, `file://` URL, SCP `git@host:owner/repo`, or `host/owner/repo`.
  - `base`: the starting ref/branch for new branches.
  - `branch`.
  - `worktree`: `"auto"` or an absolute path.
  - `sandbox`: `"read-write"` (default) or `"read-only"`.
  - Optional `label`.
- **Workspace helpers:** `resolveWorkspace(spec, options?)`, `bindSessionWorkspace(workspace, sessionManager, signal?)`, `restoreWorkspace(binding, { recreateMissingBranch?, recordedHeads?, signal? })`, `acquireWorkspaceWriterLease(binding, options?)`, `workspaceChangeSet(binding, options?)` (returns `{ repo, baseCommit, branch, headCommit, diffStat }`), and `publishPullRequest(changeSet, options?)` (requires an authenticated `gh` CLI against a GitHub `origin` remote; idempotently returns `{ url, draft, created }`).
- **Workspace errors:** All extend `WorkspaceError` (`isWorkspaceError`, `findWorkspaceError`, `isRetryableWorkspaceError`, `serializeWorkspaceError`, `rehydrateWorkspaceError`): `WorkspaceConfigError`, `WorkspaceBindingError`, `WorkspaceRestoreError`, `WorkspacePublicationError`, `WorkspaceTimeoutError`, and `WorkspaceSandboxError`. For worktree snapshot errors (`SnapshotError`), see [Worktree snapshots reference](/worktree-snapshots/reference#errors).

See [Workspaces](/sdk#workspaces).

### Model

```typescript
import { createAgentSession, ModelRuntime } from "@bastani/atomic";

const modelRuntime = await ModelRuntime.create();

// Find any model by provider/id, including built-in and custom models from models.json
const opus = modelRuntime.getModel("anthropic", "claude-opus-4-5");
if (!opus) throw new Error("Model not found");

// Get only models whose providers have configured authentication
const available = await modelRuntime.getAvailable();

const { session } = await createAgentSession({
  model: opus,
  thinkingLevel: "medium", // off, minimal, low, medium, high, xhigh, max (when supported by the model)

  // Models for cycling (Ctrl+P in interactive mode)
  scopedModels: [
    { model: opus, thinkingLevel: "high" },
  ],

  // Ordered fallback chain (explicit array freezes the chain; omit to track settings.fallbackModels dynamically)
  fallbackModels: ["openai/gpt-5:medium"],

  modelRuntime,
});
```

Additional model, prompt, and child-session options on `CreateAgentSessionOptions`:

- `fallbackModels?: string[]`: ordered `provider/model[:thinkingLevel]` fallback chain. Passing an explicit array freezes the chain for the session; omitting it tracks `settings.fallbackModels` dynamically (including after project trust resolves).
- `isFallbackModelAllowed?: (model, effort) => boolean`: hard eligibility filter evaluated before switching to a fallback candidate (intersected with `scopedModels` for child sessions).
- `systemPromptTransform?: (prompt: string) => string`: transforms the assembled base system prompt at session construction.
- `initialContextTransform?: (messages: AgentMessage[]) => AgentMessage[]`: filters inherited session messages before they enter the session (and acts as the session's context projection transform).
- `sessionStartEvent?: SessionStartEvent`: start metadata (`{ type: "session_start", reason, previousSessionId? }`) delivered to extension `session_start` hooks.
- `parentUsageSink?: (usage: Usage) => void`: receives token usage for every model call made by this session and its children (used to emit `child_session_usage` on a parent session).
- `resourceAdmissionDelegated?: boolean`: marks this session's `resourceAdmission.acquire("session", ...)` call as a delegated child so the host grants immediately or throws instead of deadlocking behind the parent's permit.
- `releaseWhenIdle?: { afterMs: number }`: releases the session after `afterMs` of idle time (`0` to `2,147,483,647`). Passing `releaseWhenIdle` together with `sessionManager: SessionManager.inMemory()` rejects immediately with `AgentRehydrateError` (`code: "not-reopenable"`) before constructing the session.

`ModelRegistry` keeps synchronous reads for extension compatibility, while catalog refresh is asynchronous. Extensions should await `modelRegistry.refresh()` before synchronous `getAll()`, `find()`, or `getAvailable()` reads when a provider may update its catalog. New SDK integrations use `ModelRuntime`; `await modelRuntime.refresh()` reports `aborted` and per-provider `errors`, and failed providers retain their last-known models.

If no model is provided:
1. Tries to restore from session (if continuing)
2. Uses default from settings
3. Falls back to first available model

> See [examples/sdk/02-custom-model.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/02-custom-model.ts)

#### Resolve `model: "auto"` {#resolving-model-auto}

`resolveAutoModel({ settings, availableModels, sessionModel?, sessionThinkingLevel?, thinkingLevel? })` returns the `{ model, thinkingLevel }` that subagents run for `model: "auto"`, or `undefined` when there is none. It makes no model request. It picks the configured default model (`settings.defaultProvider` and `settings.defaultModel`) when it is in `availableModels`, at `thinkingLevel`, else that model's `modelThinkingLevels` entry, else `defaultThinkingLevel`, else `medium`. Without one it returns `sessionModel` at `thinkingLevel`, else `sessionThinkingLevel`. The level is clamped to what the model supports.

```typescript
import { resolveAutoModel, SettingsManager } from "@bastani/atomic";

const auto = resolveAutoModel({
  settings: SettingsManager.create(process.cwd()).getSettings(),
  availableModels: await modelRuntime.getAvailable(),
});
if (auto) {
  const { session } = await createAgentSession({ model: auto.model, thinkingLevel: auto.thinkingLevel, modelRuntime });
}
```

#### Resolve scoped models {#resolving-scoped-models}

`resolveModelScopeFromModels(patterns, models)` and `resolveModelScopeWithDiagnostics(patterns, modelRuntime)` expand `--models` / `enabledModels` pattern arrays into `{ scopedModels, diagnostics }`. Each pattern resolves in three stages:

1. Exact literal reference without a thinking suffix (matches `provider/id` or `id`).
2. If the pattern contains `*`, `?`, or `[`, it does these steps:
   1. It removes a valid trailing `:<thinking>` suffix.
   2. It tries an exact literal match first. As a result, bracketed model IDs such as `model[1m]` stay literal.
   3. It runs case-insensitive `minimatch` against `provider/id` and `id`.
3. Fuzzy substring matching with lenient `:<thinking>` suffix parsing.

Matches are deduplicated in order (first match wins). `diagnostics` lists warnings with `code: "no-match" | "invalid-thinking-level"`.

```typescript
import { resolveModelScopeWithDiagnostics } from "@bastani/atomic";

const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(
  ["anthropic/*sonnet*:high", "openai/o3"],
  modelRuntime,
);
```

#### Model catalog persistence and refresh

`ModelRuntime.create()` restores cached catalogs from local persistence and does not download the models.dev catalog unless you opt in. Pass `catalogBaseUrl` (or set `ATOMIC_MODEL_CATALOG_URL`) to read `<url>/api.json` from your own models.dev mirror instead of `https://models.dev`.

- `allowModelNetwork` (tri-state):
  - **Omitted (`undefined`):** skips create-time network refresh, but still allows a first-prompt GitHub Copilot lookup when no cached Copilot catalog or fallback model exists.
  - **`false`:** disables **both** create-time network refresh and first-prompt GitHub Copilot lookup.
  - **`true`:** enables create-time network refresh (bounded by `modelRefreshTimeoutMs`).
- `modelRefreshTimeoutMs` (default `15_000`): bounds how long the create-time refresh may run before aborting.
- `refreshOnCreate: false`: skips the initial catalog and availability refresh entirely; built-in models remain available.

`createAgentSession()` does not fetch an account model list at startup. Cache restore can find no GitHub Copilot catalog, and the first prompt can have no usable model or fallback. Then the session can find the exact saved Copilot model, unless `allowModelNetwork: false` was given to `ModelRuntime.create()`. A supplied `model`, a working preset or fallback, and a cached catalog need no lookup. Only that session uses the result; `models-store.json`, credentials, and model listings do not change.

The `modelFallbackMessage` returned by `createAgentSession()` describes startup. If the account confirms the model is absent, the first prompt's error says so; a refused, offline, or cancelled lookup keeps the usual error. Pass `signal` to `createAgentSession()` to cancel the lookup, or pass `allowModelNetwork: false` to `ModelRuntime.create()` to disable it. Custom asynchronous-only credential stores still use normal local selection; model discovery never blocks waiting on asynchronous credential reads.

```typescript
const refreshedRuntime = await ModelRuntime.create({
  allowModelNetwork: true,
  modelRefreshTimeoutMs: 15_000,
});
```

Remote catalogs persist locally so later runtimes can restore them without a network request:

- The default file is `models-store.json` next to `models.json`. With the default `modelsPath`, that file is `~/.atomic/agent/models-store.json`.
- Set `modelsStorePath` to choose another location, or inject `modelsStore` to control persistence entirely. A runtime created with `modelsPath: null` keeps its store in memory.
- Network refreshes are throttled to once per provider every four hours unless forced. Call `await modelRuntime.refresh({ allowNetwork: true, force: true, signal })` to force an immediate refresh.
- Setting `ATOMIC_OFFLINE` (legacy alias `PI_OFFLINE`) disables model network access, and a `refresh()` call that omits `allowNetwork` follows that same runtime network policy.

A running session exposes the runtime it uses as `session.modelRuntime`, so you can add a provider to a live session without creating a new runtime. For example, `session.modelRuntime.registerProvider("acme", { ... })` makes the provider's models available to that session's model selection and compaction.

`registerProvider()`, `registerNativeProvider()`, and `unregisterProvider()` return immediately and refresh the catalog from cache in the background while checking provider credentials. `await modelRuntime.whenRegistrationRefreshesSettled()` resolves when no registration refresh is running, including refreshes started while you wait.

### API keys and OAuth

`ModelRuntime` is the asynchronous SDK engine for provider composition, credentials, model catalogs, and requests. `ModelRegistry` remains a thin compatibility facade for extensions; `await modelRegistry.complete(model, context, options)` routes a request through its runtime with the resolved provider and auth. New SDK integrations should pass `modelRuntime` to `createAgentSession` and use `modelRuntime.complete()` directly when they issue standalone requests.

Credential resolution combines runtime API-key overrides, stored `auth.json` credentials, environment variables, and the active `models.json` provider configuration. OAuth acquisition is provider-owned and runs through `ModelRuntime.login()`.

```typescript
import { AuthStorage, ModelRuntime } from "@bastani/atomic";

const authStorage = AuthStorage.create();
const modelRuntime = await ModelRuntime.create({ credentials: authStorage });

const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

// Runtime API key override (not persisted to disk). Setting the key updates
// auth state; refresh the provider explicitly when its catalog must be current.
const providerId = "anthropic";
const authController = new AbortController();
await modelRuntime.setRuntimeApiKey(providerId, "sk-my-temp-key", { signal: authController.signal });
await modelRuntime.refresh({ providers: [providerId], signal: authController.signal });

// Custom credential and model configuration locations
const customRuntime = await ModelRuntime.create({
  authPath: "/my/app/auth.json",
  modelsPath: "/my/app/models.json",
});

const customSession = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime: customRuntime,
});

// Disable models.json while retaining built-in providers
const builtinsOnly = await ModelRuntime.create({ modelsPath: null });
```

> See the complete [`ModelRuntime` credential and model configuration example](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/09-api-keys-and-oauth.ts).

### Structured decisions

Use `generateStructuredOutput()` for one schema-validated decision without starting an agent session. Pass optional exact `model` and `fallbackModels` IDs, `currentModel`, `modelRegistry`, `instructions`, `state`, and `schema`. If you omit `model`, these rules apply:

- With `settings`, it starts on the configured classifier `decisionModel`. If it is unset, it raises `DecisionModelUnavailableError`.
- Without `settings`, it starts on `currentModel`.

`currentModel` is also the final fallback.

When you give `settings` **and** omit `model`, `generateStructuredOutput()` resolves the configured classifier `decisionModel`. It wraps resolution, output, and provider failures into `DecisionError` subclasses. Input validation errors still throw plain `Error`.

An explicit `model` makes Atomic ignore `settings`. As a result, failures that are not timeouts throw plain `Error`. Timeouts always throw `DecisionTimeoutError`.

Atomic resolves each ID through `modelRegistry`. Chat models use chat inference. Registered classifiers use the generic `classify` operation when the schema is a finite Choice. If not, Atomic skips them. See [Make structured decisions](/sdk/structured-decisions).

Use `decide()` to ask the configured classifier `decisionModel` typed Choice, yes/no, and Score questions about `state`. When `decisionModel` is unset and no per-call `model` is given, it raises `DecisionModelUnavailableError` with `reason: "not-configured"`. It returns typed answers, with probabilities when a classifier answered, and always rejects with a `DecisionError` (or `signal.reason` on caller abort). The `structured_output` tool uses the same decision model unless the calling model supplies an explicit `model`. See [Make typed decisions with `decide()`](/sdk/structured-decisions#decide).

### System prompt

Use a `ResourceLoader` to override the system prompt:

```typescript
import { createAgentSession, DefaultResourceLoader } from "@bastani/atomic";

const loader = new DefaultResourceLoader({
  systemPromptOverride: () => "You are a helpful assistant.",
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/03-custom-prompt.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/03-custom-prompt.ts)

### Tools

Specify which tools to expose by name:

- Built-in tool names enabled by default: `read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, `powershell` (on native Windows when PowerShell is available), and `codemode` when its extension is loaded.
- `find` discovers filesystem paths by glob; `search` searches file contents with regex patterns across files, directories, globs, and internal URLs.
- `builtins` selects shipped packages independently of tools: keys are `subagents`, `mcp`, `web-access`, and `intercom`. Omitted, `{}`, and omitted keys enable packages. A `false` value removes that package's extensions and resources, including on reload; `true` enables it.
- The `subagents` builtin ships all 22 bundled subagent skills: `agent-browser`, `agent-desktop`, `bro`, `create-spec`, `feedback`, `herdr`, `how`, `impeccable`, `liteparse`, `no-comments`, `qlty`, `research-codebase`, `rex`, `show-me`, `skill-creator`, `subagent`, `tdd`, `teach`, `technical-documentation`, `tmux`, `why`, and [`workflow`](/orchestration). If you want these skills without the delegation tool, keep `subagents` enabled and pass `excludedTools: ["subagent"]`. If you disable the package, install independent copies of the skills you need in your [skills directory](/skills#locations).
- `tools` accepts an allowlist of coding, extension, and custom tool names or `*` patterns. Pattern matching is **case-sensitive** and treats only `*` as a wildcard (matching any characters); `?`, `[]`, and `{}` are matched literally. `tools: []` exposes no tools, including Intercom. A list containing only `+name`/`-name` entries modifies resolved defaults (for example `tools: ["+codemode", "-write"]`). Modifiers require exact names (no `*`), cannot mix with plain entries, and apply across reloads. Invalid lists throw.
- **MCP retention with allowlists:** When `tools` is a non-empty allowlist with no `mcp__*` entry, MCP tools remain registered for `codemode` and `tool_search`. Adding any `mcp__*` entry switches MCP tools to explicit allowlisting too.
- `excludedTools` removes matching names (using the same case-sensitive `*`-only matching) from the registry and active selection. Exclusions win over `tools`; unknown names are ignored.
- `noTools: "all"` exposes no tools, even with a nonempty `tools` list. It does not remove package resources or authorize services.
- `noTools: "builtin"` suppresses the built-in selection, including `codemode`, when `tools` is omitted. Other extension and custom tools keep their default activation unless excluded. An explicit `tools` list wins over this mode.
- Configured `defaultTools` narrows only the initial built-in coding selection when `tools` and `noTools` are omitted (it never disables extension or custom tools). Plain names replace defaults; modifier-only lists such as `["-bash", "+ls"]` modify defaults, and project modifier-only lists layer over global settings. See [defaultTools](/settings#tools).

A fork inherits every enabled parent tool. A fresh subagent can narrow that selection. Neither mode can restore a disabled package or excluded tool, even during model fallback. See [child configuration](/sdk#subagent-children) for model, auth, host callback, and working-directory inheritance.

```typescript
import { createAgentSession } from "@bastani/atomic";

// Read-only tools; Intercom is not selected.
const { session } = await createAgentSession({
  tools: ["read", "search", "find", "ls"],
});

// Pick specific tools.
const { session } = await createAgentSession({
  tools: ["read", "bash", "search"],
});

// Keep defaults but remove HITL prompts
const { session } = await createAgentSession({
  excludedTools: ["ask_user_question"],
});

// Allowlist first, then subtract exclusions
const { session } = await createAgentSession({
  tools: ["read", "bash", "ask_user_question"],
  excludedTools: ["ask_user_question"], // active tools: read, bash
});
```

#### Check tool status {#checking-tool-status}

`session.getToolStatus()` explains the tools of a session:

- Where the selection came from.
- All registered tools, with their exposure, owner, and active state.
- Why inactive tools are off, and how to enable them.
- Excluded names, and missing names with typo suggestions.

`formatToolStatus()` renders the report as plain text.

```typescript
import { createAgentSession, formatToolStatus } from "@bastani/atomic";

const { session } = await createAgentSession({ tools: ["+codemode"] });
console.log(formatToolStatus(session.getToolStatus()));
```

```text
Tool selection: Atomic's default tool set with +codemode
  read, bash, kill, edit, write, find, search, ask_user_question, todo, codemode

Active (16)
  read                direct      built-in
  bash                direct      built-in
  kill                direct      built-in
  edit                direct      built-in
  write               direct      built-in
  find                direct      built-in
  search              direct      built-in
  ask_user_question   model-only  built-in
  todo                direct      built-in
  subagent            model-only  bundled package "subagents"
  web_search          direct      bundled package "web-access"
  code_search         direct      bundled package "web-access"
  fetch_content       direct      bundled package "web-access"
  get_search_content  direct      bundled package "web-access"
  intercom            model-only  bundled package "intercom"
  codemode            model-only  built-in extension "codemode"

Inactive (2)
  ls                  direct      built-in
    not selected; add "+ls" to defaultTools or --tools to enable it
  tool_search         model-only  built-in extension "tool-search"
    opt-in; add "+tool_search" to defaultTools or --tools to enable it
```

Each entry in `tools` has `name`, `active`, `exposure`, `source`, `sourcePath`, `summary`, and, for inactive tools, `inactiveReason`. `missing` and `excluded` list `{ name, reason }` entries; a `missing` name usually means a typo or a failed extension load. Pass `{ heading, dim, warning }` functions as the second argument to `formatToolStatus()` for terminal colors. Interactive mode shows the same report with `/tools`, and RPC clients request it with [`get_tools`](/rpc/protocol#get_tools).

The report's `git` field reports which Git Atomic runs: `{ source: "system" | "provisioned", version, path, update? }`, or `{ source: "unavailable", error }` with a serialized [Git error](#git-errors). A provisioned install of an older pinned release carries `update: { pinnedTag, installedTag?, reason? }`. `reason` appears if a replacement attempt failed in this process; failed replacements are not retried until the next process start. Reading status never downloads Git. For standalone Git resolution and `fd`/`ripgrep` download errors, see [Managed tools and Git](#managed-tools-and-git).

#### Bash tool behavior

When `bash` is enabled, commands run through the configured shell with the Atomic process permissions. Use `tools`, `excludedTools`, or `noTools` to decide whether a session exposes `bash`. Atomic has no command-level allow/deny filter for `bash`. When you need command allowlisting or isolation, use an OS or container sandbox, or a custom tool or extension.

Completed `bash` calls return `structuredContent` shaped as `{ output, truncated, full_output_path?, exit_code, wall_time_seconds }`, including nonzero exits. Programmatic callers get a maximum of 1 MiB of captured output, and an omission marker when it is truncated. Larger outputs keep their head and tail, and include `full_output_path`. This cap limits captured output rather than serialized JSON size. Model-facing text keeps normal truncation limits, and running or background observations keep their task lifecycle format.

#### Wait for existing shell tasks {#waiting-for-existing-shell-tasks}

Both Bash and PowerShell factories accept `{ action: "wait", id: taskId, budgetMs: 1000 }` with a trusted `taskOwner` binding without executing a command. Narrow `BashToolInput` and `PowerShellToolInput` by `action` before reading `command`.

- `budgetMs` is optional, finite, and non-negative. Omitting it uses the owner's command wait policy; `0` polls immediately.
- Results store `WaitOutcome` in `details.observation`, available exit status in `details.exitCode`, and retained output in text content. Failure and cancellation metadata stay in the settled observation.
- Yielded waits move through limited retained-output pages for the same owned task, also if the tool is made again. Split UTF-8 characters continue on the next page. Settled waits return all retained output subject to labelled gaps and truncation.
- Aborting a wait releases only its observation. A binding from `AgentTaskHost.ownerBinding` also releases waits when owner messages arrive.

Do not mix wait arguments with launch fields. Unknown IDs, foreign IDs, and unbound waits reject before execution hooks. Custom `operations.exec` does not supply task ownership. See [Background tasks](/background-tasks) for examples and lifetime rules.

#### PowerShell tool behavior

`createPowerShellTool()` and `createPowerShellToolDefinition()` provide the same tool interactive sessions use. On native Windows, default local operations prefer `pwsh.exe`, fall back to `powershell.exe`, and throw if neither is available. `createLocalPowerShellOperations()` and `getPowerShellConfig()` are exported for custom integrations. Factories expose the execution-time `ATOMIC_*` and legacy `PI_*` session snapshot by default; set `exposeSessionEnvironment: false` to opt out.

PowerShell tools and local operations accept a trusted `taskOwner` binding and the same `wait` observation policy as `bash`. Owned native Windows runs auto-yield after the owner's command budget (normally 10000 ms); explicit per-call budgets override it, while execution timeout stays separate. Without a supported owner, explicit background requests reject and foreground execution waits for completion.

On native Windows, a `bash` or `powershell` tool call without a `taskOwner` binding runs in its own job object. As a result, a timeout or abort terminates child processes, also after the shell exits.

Some processes break away (`CREATE_BREAKAWAY_FROM_JOB`), such as commands that Git Bash started. They are terminated on timeout or abort only while they are still under the running shell. Detached children that a finished command left continue to run.

```typescript
import { createPowerShellTool } from "@bastani/atomic";

const powershell = createPowerShellTool("C:\\path\\to\\project");
```

#### Tools with custom cwd

When you pass a custom `cwd`, `createAgentSession()` builds selected built-in tools for that cwd.

```typescript
import { createAgentSession, SessionManager } from "@bastani/atomic";

const cwd = "/path/to/project";

// Use default tools for custom cwd
const { session } = await createAgentSession({
  cwd,
  sessionManager: SessionManager.inMemory(cwd),
});

// Or pick specific tools for custom cwd
const { session } = await createAgentSession({
  cwd,
  tools: ["read", "bash", "search"],
  sessionManager: SessionManager.inMemory(cwd),
});
```

> See [examples/sdk/05-tools.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/05-tools.ts)

### Custom tools

```typescript
import { Type } from "@bastani/atomic/typebox";
import { createAgentSession, defineTool } from "@bastani/atomic";

// Inline custom tool
const myTool = defineTool({
  name: "my_tool",
  label: "My Tool",
  description: "Does something useful",
  parameters: Type.Object({
    input: Type.String({ description: "Input value" }),
  }),
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `Result: ${params.input}` }],
    details: {},
  }),
});

// Pass custom tools directly
const { session } = await createAgentSession({
  customTools: [myTool],
});
```

Use `defineTool()` for standalone definitions and arrays like `customTools: [myTool]`. Inline `atomic.registerTool({ ... })` infers parameter types automatically.

Custom tools passed in `customTools` combine with extension-registered tools. When you pass a plain-name `tools` allowlist, include each custom or extension tool you want active (for example `tools: ["read", "bash", "my_tool"]`). Modifier-only lists keep default activation and can enable inactive tools with `+name`. `excludedTools` removes any matching tool from the active set.

`ToolDefinition.constrainedSampling` survives `defineTool()`, `customTools`, tool wrappers, inspection, and interactive terminal execution:

- `{ type: "json_schema", strict: "prefer" | "require" }`: `prefer` may fall back; `require` fails if the active model cannot enforce strict JSON Schema.
- `{ type: "grammar", variants: { openai_lark?: string, openai_regex?: string } }`: requires one required string parameter and capable model metadata.
- `false`: disables constrained sampling.

Inspection preserves optional-property identity (`undefined` stays present when explicitly set). See `ConstrainedSamplingConfig`, [Constrained sampling](/extensions/authoring#constrained-sampling), and `ModelInfo.compat` in [RPC](/rpc/protocol#get_available_models).

Factory-created `createBashTool()` instances receive the same execution-time `ATOMIC_SESSION_*` and `PI_SESSION_*` snapshot as the built-in `bash` tool unless you pass `exposeSessionEnvironment: false`. `MessageRenderOptions.outputPad` is forwarded to all custom message renderers.

Normal sessions expose `kill({ id: taskId })` for owned `bash` and `powershell` background tasks, and for `history://` reads or searches that continued in the background (`history-N` task IDs). Include `kill` in any explicit `tools` allowlist if the agent should be able to stop tasks. `createKillTool` and `createKillToolDefinition` accept these options:

- `KillToolOptions.taskOwner`: the same trusted binding that shell launches use. Without `taskOwner`, a shell task is rejected.
- `KillToolOptions.historyTasks`: the history task registry of the session. Without `historyTasks`, a history task is rejected.

A subagent's task ID is rejected with a pointer to `subagent({ action: "quit", id })`. Result details carry the supervisor's `CancelReceipt` for shell tasks. See [Stopping tasks and `CancelReceipt`](/background-tasks/reference#stop-a-shell-task-from-a-tool-call).

#### Render state of built-in tool definitions {#render-state-of-built-in-tool-definitions}

`createBashToolDefinition()`, `createPowerShellToolDefinition()`, and `createEditToolDefinition()` return a `ToolDefinition` whose render state type is `unknown`: the built-in renderers keep no state you can read in `context.state`. You can wrap one of these definitions with your own `renderCall` or `renderResult` that keeps state between renders of one call. Then declare the type of that state, and give it as the third type argument of `ToolDefinition`:

```typescript
import { type BashToolDetails, createBashToolDefinition, type ToolDefinition } from "@bastani/atomic";
import { Text } from "@bastani/atomic-tui";

// The state your own renderers keep for one call.
interface BashRenderState {
  startedAt?: number;
}

const builtin = createBashToolDefinition(process.cwd());

export const bash: ToolDefinition<typeof builtin.parameters, BashToolDetails | undefined, BashRenderState> = {
  ...builtin,
  renderCall(_args, theme, context) {
    context.state.startedAt ??= Date.now();
    return new Text(theme.fg("toolTitle", "bash"), 0, 0);
  },
};
```

For PowerShell use `PowerShellToolDetails`, and for edit use `EditToolDetails`. For an extension that replaces a built-in tool, see [Keep render state in an override](/extensions/authoring#render-state-in-an-override).

#### Detachable tool calls

A tool whose work does not need the session after it starts (such as a CI run, deployment, or external job) can set `detachable: true`. A run again with the same call ID and arguments after a restart must be safe. The reason is that a host can dispatch it again if the previous process stopped.

```typescript
const waitForCi = defineTool({
  name: "wait_for_ci",
  label: "Wait for CI",
  description: "Waits for the CI run of the change",
  parameters: Type.Object({ run: Type.String() }),
  detachable: true,
  execute: (_toolCallId, params, signal) => ci.waitFor(params.run, signal),
});
```

`detachable` can also be a predicate on the call's arguments. Only calls returning `true` may detach. Shell tools allow a `wait` without a budget to detach. Intercom allows `ask` and blocking `supervisor` requests (`need_decision` and `interview_request`) to detach. For the conditions, see [Released subagents](/intercom/reference#released-subagents).

A detachable call follows its message's `concurrency` ordering before starting. If a tool must save a durable handoff first, set `detachmentRequiresReady: true`: check `toolCallNeedsDetachmentHandoff(signal)` while running, then call `markToolCallReadyForDetachment(signal)` after it is saved. The call detaches only after both that signal and the host's delay (or returns inline if it finishes sooner).

Without a detachment policy, detachable calls run inline. A host using persistent storage enables detachment with `session.setToolDetachment({ afterMs })`, where `afterMs` is any finite number from `0` to `MAX_TOOL_DETACHMENT_AFTER_MS` (`2,147,483,647`):

- **Inline versus detached:** Calls finishing within `afterMs` complete inline. Calls that still run detach. The other results of the turn save, and the detached call stays pending. `prompt()` resolves, so that the host can release or dispose of the session.
- **Interrupts:** After a turn is interrupted, inline calls no longer detach (even if marked ready in the same tick). They keep their result if they stop within `ATOMIC_TOOL_ABORT_GRACE_MS` (default 10 s); otherwise they record `Operation aborted` and later outcomes are discarded. Queued calls fail immediately with `Operation aborted`. Calls that detached before the interrupt are unaffected and remain available from `takeDetachedToolCalls()`.
- **`session.takeDetachedToolCalls()`:** Returns each detached call once as a `DetachedToolCall` (`toolCallId`, `toolName`, non-rejecting `result` promise, `abort(reason)`). Calls whose turn the transcript has moved past are cancelled, dropped, and logged as `stale-detached-call`. Thrown errors become `isError` results; errors with a string `code` populate `details.error` through `toJSON()` (or a fallback object with `serialization: "fallback"` if `toJSON()` throws). Unrecordable payloads record a call error instead, while session-store failures still reject resume.
- **`session.resumeDetachedTurn(results, onRecorded?)`:** On a reopened session, records each result after its call. After the results are recorded, it calls the optional `onRecorded(toolCallIds)`. When all detachable calls of that turn have a result, it continues the turn without a new user message.

  You can supply results across multiple calls; until the last arrives, `hasPendingDetachedTurn()` stays `true`. Atomic ignores duplicate, already-answered, or stale results. Stale results log `stale-detached-call`. Results for calls that do not exist throw `unknown-tool-call`. Calling with no new results continues a turn whose calls already have results.
- **`session.isWaitingOnDetachedResults()`:** Reports whether the transcript still awaits a detached result. While it waits under a detachment policy, nothing starts a new turn in the idle session. This includes subagent notices, steering, follow-ups, and post-compaction continuations. Atomic saves held custom messages, and replays them after `resumeDetachedTurn()` continues the turn. Do not call `prompt()` while waiting on results.
- **`session.hasPendingDetachedTurn()` and `session.redispatchDetachedToolCalls()`:** `hasPendingDetachedTurn()` reports whether a reopened transcript ends on a detached turn; continue it with `redispatchDetachedToolCalls()` and `resumeDetachedTurn()` instead of prompting again. `redispatchDetachedToolCalls()` restarts unanswered detachable calls with their original IDs and arguments and emits `tool_execution_start` before returning.

`tool_result` hooks, image resizing, and output persistence apply to results given to `resumeDetachedTurn()`. In blob-capable stores such as SQLite, PostgreSQL, and memory, Atomic stores the output as `tool-output://<sha256>`. In other stores, it stores the output on disk. See [Persisted tool output](/tools#persisted-tool-output).

Detached calls run outside the session's async context and hold no reference to the session:

- `onUpdate` progress updates are dropped after detachment (and from the start on redispatched calls).
- `ctx` exposes only `cwd`; other properties throw `ToolDetachmentError` with code `context-detached`. Read needed `ctx` values before awaiting, or pass them in tool arguments. (Redispatched calls have full `ctx` only until their first `await`; queued calls get it when they start if the session is still open.)
- Detached calls report no host diagnostics.

`ask_user_question` always runs inline. A shell `wait` whose task is gone after a restart returns an error result whose `details.error` is a serialized `TaskToolError` (see [Owner-bound task supervisor](#owner-bound-task-supervisor)).

While waiting on a detached call, background completion notices are saved and held until `resumeDetachedTurn()` continues the turn. `compact()` rejects while waiting, and automatic compaction waits until right before the continuation request.

`ToolDetachmentError` reports refused detachment operations without mutating state. Check it with `isToolDetachmentError(error)` or `findToolDetachmentError(error)`, and branch on `code`:

| Class | `code` | When | Fields | What to do |
|---|---|---|---|---|
| `ToolDetachmentError` | `invalid-policy` | `setToolDetachment()` received an `afterMs` outside `0` to `MAX_TOOL_DETACHMENT_AFTER_MS` | `sessionId`, `field`, `value` | Pass a valid `afterMs` or `undefined` to keep calls inline |
| `ToolDetachmentError` | `unknown-tool-call` | `resumeDetachedTurn()` received a result for a call not in the transcript | `sessionId`, `toolCallId` | Return only results from `takeDetachedToolCalls()` or `redispatchDetachedToolCalls()` for this session |
| `ToolDetachmentError` | `session-busy` | `resumeDetachedTurn()` ran while the session was running or recording earlier results (`retryable: true`) | `sessionId` | Wait for the active call or run to settle, then retry |
| `ToolDetachmentError` | `session-closed` | `resumeDetachedTurn()` ran on a closing or disposed session | `sessionId` | Reopen the session from its store and pass the results there |
| `ToolDetachmentError` | `context-detached` | A detached call accessed a `ctx` member other than `cwd` | `sessionId`, `toolCallId` | Read required `ctx` values before detachment or pass them in arguments |

Each error carries `hint` and JSON-safe `fields`; only `session-busy` is `retryable`. `JSON.stringify(error)` serializes `name`, `code`, `message`, `hint`, `retryable`, `fields`, and a bounded `cause` chain, and `deserializeToolDetachmentError(serialized)` restores a `ToolDetachmentError` that guards recognize.

#### Structured output final results

`structured_output` is not registered by default. Register `createStructuredOutputTool()` when you need a schema-validated decision inferred by a selected model:

```typescript
import { Type } from "@bastani/atomic/typebox";
import { createAgentSession, createStructuredOutputTool } from "@bastani/atomic";

const DecisionSchema = Type.Object({
  category: Type.Union([Type.Literal("question"), Type.Literal("statement")]),
}, { additionalProperties: false });

const structuredOutput = createStructuredOutputTool({ schema: DecisionSchema });

const { session } = await createAgentSession({
  customTools: [structuredOutput],
  tools: ["structured_output"],
});
```

The calling model invokes `structured_output` with:

- `instructions`: the judgment to make.
- `state`: a nonempty named object with the task and relevant context (never secrets).
- `model`: optional exact `provider/model` ID of a chat model or registered classifier (defaults to the session's configured classifier `decisionModel`).
- `fallbackModels`: optional ordered exact IDs tried after the primary.

The tool infers the answer through the session's model registry rather than capturing caller arguments directly. On success, it returns pretty-printed JSON, sets `details` to the validated value, and sets `terminate: true`.

Classifiers run only for finite Choice schemas. For other schemas, Atomic skips them. Classifier failures and chat provider errors move through the fallback chain. Plain text without a result gets a maximum of three repairs before Atomic moves to the next candidate. Cancellation stops the call immediately.

Each call shares one wall-clock deadline covering repairs, retries, and fallbacks. It defaults to the session's [`httpIdleTimeoutMs`](/settings#http) setting; pass `timeoutMs` (a positive integer in milliseconds) to `createStructuredOutputTool()` to override it. See [Structured decisions](/sdk/structured-decisions#cancellation-and-failures).

To register under a custom name or capture the validated value in memory or to a private file (`0600`), pass `name`, `capture`, or `output`:

```typescript
import { createStructuredOutputCapture, createStructuredOutputTool } from "@bastani/atomic";

const capture = createStructuredOutputCapture<{ category: "question" | "statement" }>();
const finalDecision = createStructuredOutputTool({
  name: "final_decision",
  schema: DecisionSchema,
  capture, // sets capture.value and capture.called = true on success
  output: { outputPath: "/tmp/decision.json" }, // writes JSON with mode 0600
});

await createAgentSession({
  customTools: [finalDecision],
  tools: ["final_decision"],
});
```

> See [examples/sdk/05-tools.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/05-tools.ts)

### Extensions

`DefaultResourceLoader` discovers extensions from `~/.atomic/agent/extensions/` and `.atomic/extensions/` first, then legacy `~/.pi/agent/extensions/` and `.pi/extensions/`, plus `settings.json` extension sources.

```typescript
import { createAgentSession, DefaultResourceLoader } from "@bastani/atomic";

const loader = new DefaultResourceLoader({
  additionalExtensionPaths: ["/path/to/my-extension.ts"],
  extensionFactories: [
    (atomic) => {
      atomic.on("agent_start", () => {
        console.log("[Inline Extension] Agent starting");
      });
    },
  ],
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

`createAgentSession()` preserves resources from a supplied loader and adds Atomic's shipped builtin extensions once without mutating your loader's arrays or options.

- **Synthetic builtin factories:** Named `extensionFactories` descriptors may set `builtin: true` to expose a `builtin:<name>` resource and `replaceable: true` to yield if another extension registers the same tool, command, or flag. Pass `additionalExtensionPaths: ["builtin:codemode"]` for explicit loading even with `noBuiltinExtensions: true`. See [built-in extension resources](/extensions#built-in-extension-resources).
- **Inline built-in extensions:** `DefaultResourceLoader` includes `codemode`, `tool-search`, and `llama.cpp` as `builtin:<name>` paths. `codemode` is active by default (opt out with `tools: ["-codemode"]`), while `tool_search` is opt-in. To disable an inline builtin, use `disabledBuiltinExtensions: ["codemode"]` or `extensions: ["-builtin:codemode"]`. To disable all optional builtins, use `noBuiltinExtensions: true`. `noExtensions: true` keeps them.
- **Bindings and startup (`ExtensionBindings`):** Pass `extensionBindings` to `createAgentSession()` to install host callbacks before `session_start` runs:
  - `humanInput`: implements the five dialog methods (`confirm`, `select`, `input`, `editor`, `questionnaire`) for headless hosts.
  - `uiContext`: full `ExtensionUIContext` for custom UI hosts; `onStatus` receives `setStatus` updates when `uiContext` is omitted.
  - `mode`: `"interactive" | "print" | "json" | "rpc"` (sets `ctx.mode`).
  - `onDiagnostic`, `onError`, `shutdownHandler`, and `reportStartupErrors` (when `true`, forwards `session_start` and `resources_discover` errors to `onError` and keeps the session open instead of rolling back).
  - `onUIPrompt`: observes dialog start/end lifecycle events (`ui_prompt_start` / `ui_prompt_end`).
  - `commandContextActions`: supplies host actions (`waitForIdle`, `newSession`, `fork`, `navigateTree`, `switchSession`, `reload`) for extension commands.
  - `isPresentationOnly`: marks a display-only binding that cannot answer interactive prompts.
  Later `bindExtensions()` calls update bindings without replaying `session_start`.
- **Strict reloads:** `failOnExtensionErrors: true` requires transactional `prepareReload()` support (`DefaultResourceLoader` implements it). Custom loaders without `prepareReload()` work for ordinary reloads, while strict reload fails before calling their mutating `reload()`.
- **Bundled extension and tool factories:** `@bastani/atomic` also exports `createCodemodeExtension`, `createCodemodeTool`, `createCodemodeToolDefinition`, `createCodemodeDescription`, `createToolSearchExtension`, `createToolSearchToolDefinition`, `createMcpExtension`, and `McpOAuthCredentialStore` for hosts assembling custom extension sets directly.

#### Reload lifecycle and resource ownership {#reload-lifecycle-and-resource-ownership}

- **Transactional versus ordinary reload:** When `/reload` (or `session.reload()`) runs transactionally, Atomic loads and initializes the next extension generation before retiring the previous one. If the reload fails, the previous generation stays active; in an ordinary (non-transactional) reload, failure leaves extensions unloaded. Both clean up newly acquired resources and report cleanup failures through an `AggregateError` tagged with `code: "ShutdownFailed"`.
- **Background tasks across reload:** `session.reload()` reloads settings and extensions, not processes. It keeps the session's task owner, so the reloaded generation's `ctx.getAgentTaskHost()` reaches the tasks started before the reload:
  - Background shells keep running. The `bash`, `powershell`, and `kill` tools take the task IDs they had before the reload, and completion notices arrive after the reload.
  - Commands whose start was requested before the reload continue. Everything else is stopped before it starts:
    - A launch while the reload runs, including a subagent's shell, is refused with an error whose `code` is `SessionReloading`. Launch again after `session.reload()` resolves.
    - A launch that was still waiting for its process permit from your `resourceAdmission` when the reload began fails with `SessionReloading` and starts nothing.
    - A shell command still queued for a slot settles as `{ kind: "cancelled", cause: "owner-close", reload: true }`.
  - Each running subagent is quit through the extension that launched it, the way `subagent({ action: "quit", id })` quits it. It settles with `cause: "quit"` and `reload: true` and stays resumable. A subagent that no extension quits is cancelled with `cause: "owner-close"` and `reload: true`.
  - Background `history-N` tasks are cancelled.
  - An extension can get a task owner from `ctx.getAgentTaskHost()` before the reload. That owner, and the owner in its `ownerBinding`, refuse all later uses. The error is the same stale-context error as for the rest of the old context of that extension. Get the owner again from the reloaded generation's context.
- **Publishing state safely on reload:** Acquire shared resources in `session_start` (or register `session_shutdown` immediately if acquired earlier).

  A reload can roll back. To prevent leaks of partial state, wrap side effects with `publishExtensionContextEffect(ctx, effect)`. Examples are a "ready" event, or the registration of global handles. The effect runs only if the reload is successful. It runs in the `"start"` phase after the old generation retires, or in the `"commit"` phase synchronously immediately before the swap.

  Register synchronous teardown for when a generation retires with `registerExtensionContextRetirementEffect(ctx, dispose)`. Never cache `ctx.ui` across reloads.

```typescript
import { publishExtensionContextEffect, type ExtensionFactory } from "@bastani/atomic";

const extension: ExtensionFactory = (atomic) => {
  atomic.on("session_start", (_event, ctx) =>
    publishExtensionContextEffect(ctx, () => {
      atomic.events.emit("example:session-ready", { sessionId: ctx.sessionManager.getSessionId() });
    }),
  );
};
```

Extensions can register tools, subscribe to events, add commands, and more. See [Extensions](/extensions) for the full API.

**Event Bus:** Extensions can communicate through `atomic.events`. Pass a shared `eventBus` to `DefaultResourceLoader` if you need to emit or listen from outside:

```typescript
import { createEventBus, DefaultResourceLoader } from "@bastani/atomic";

const eventBus = createEventBus();
const loader = new DefaultResourceLoader({
  eventBus,
});
await loader.reload();

eventBus.on("my-extension:status", (data) => console.log(data));
```

> See [examples/sdk/06-extensions.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/06-extensions.ts) and [Extensions](/extensions)

### Skills

```typescript
import {
  createAgentSession,
  DefaultResourceLoader,
  type Skill,
} from "@bastani/atomic";

const customSkill: Skill = {
  name: "my-skill",
  description: "Custom instructions",
  filePath: "/path/to/SKILL.md",
  baseDir: "/path/to",
  source: "custom",
};

const loader = new DefaultResourceLoader({
  skillsOverride: (current) => ({
    skills: [...current.skills, customSkill],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/04-skills.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/04-skills.ts)

### Context files

```typescript
import { createAgentSession, DefaultResourceLoader } from "@bastani/atomic";

const loader = new DefaultResourceLoader({
  agentsFilesOverride: (current) => ({
    agentsFiles: [
      ...current.agentsFiles,
      { path: "/virtual/AGENTS.md", content: "# Guidelines\n\n- Be concise" },
    ],
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/07-context-files.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/07-context-files.ts)

### Slash commands

```typescript
import {
  createAgentSession,
  DefaultResourceLoader,
  type PromptTemplate,
} from "@bastani/atomic";

const customCommand: PromptTemplate = {
  name: "deploy",
  description: "Deploy the application",
  source: "(custom)",
  content: "# Deploy\n\n1. Build\n2. Test\n3. Deploy",
};

const loader = new DefaultResourceLoader({
  promptsOverride: (current) => ({
    prompts: [...current.prompts, customCommand],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

> See [examples/sdk/08-prompt-templates.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/08-prompt-templates.ts)

### Session management

Sessions use a tree structure with `id`/`parentId` linking, enabling in-place branching. For full recipes across all four storage backends, `createAgentSessionRuntime()` store wiring, ownership rules, `@bastani/atomic/storage/testing` conformance testing, and error handling, see [Configure session storage](/sdk/storage). For `StorageError` subclasses, see [Storage errors](/storage#storage-errors).

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  resolveSessionStore,
  SessionManager,
} from "@bastani/atomic";

// In-memory (no persistence)
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
});

// New persistent session in a caller-managed store (close the store in finally)
const store = await resolveSessionStore(process.cwd());
try {
  const { session: persisted } = await createAgentSession({
    sessionManager: await SessionManager.create(store, process.cwd()),
  });
  await persisted.dispose();

  // Open an existing session by exact ID from a store
  const { session: reopened } = await createAgentSession({
    sessionManager: await SessionManager.open(store, savedSessionId),
  });
  await reopened.dispose();

  // Continue the most recent session in a store
  const { session: continued, modelFallbackMessage } = await createAgentSession({
    sessionManager: await SessionManager.continueRecent(store, process.cwd()),
  });
  if (modelFallbackMessage) {
    console.log("Note:", modelFallbackMessage);
  }
  await continued.dispose();

  // List sessions in an explicit store
  const storeProjectSessions = await SessionManager.list(process.cwd(), store);
  const storeAllSessions = await SessionManager.listAll(store);
} finally {
  await store.close();
}

// Open a specific JSONL file directly
const fileManager = await SessionManager.open("/path/to/session.jsonl");
try {
  const { session: opened } = await createAgentSession({ sessionManager: fileManager });
  await opened.dispose();
} finally {
  await fileManager.getSessionStore().close();
}

// List sessions in the active resolved store (passing a string to listAll() scans that path as a JSONL directory)
const currentProjectSessions = await SessionManager.list(process.cwd());
const allSessions = await SessionManager.listAll();

// Session replacement API for /new, /resume, /fork, /clone, and import flows.
const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent, services: incoming }) => {
  const services = incoming ?? (await createAgentSessionServices({ cwd }));
  return {
    ...(await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
    })),
    services,
    diagnostics: services.diagnostics,
  };
};

const runtimeStore = await resolveSessionStore(process.cwd());
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: await SessionManager.create(runtimeStore, process.cwd()),
});

// Replace the active session with a fresh one
await runtime.newSession();

// Replace the active session with another saved session
await runtime.switchSession("session-id");

// Replace the active session with a fork from a specific user entry
await runtime.fork("entry-id");

// Clone the active path through a specific entry
await runtime.fork("entry-id", { position: "at" });
```

**Store-closing ownership.** Calling `SessionManager.create(cwd)`, `SessionManager.continueRecent(cwd)`, or `SessionManager.open("/path/to/session.jsonl")` opens a `SessionStore` internally. If you give a caller-created `sessionManager` to `createAgentSession({ sessionManager })` or `createAgentSessionRuntime()`, store ownership does not go to `dispose()`. For this reason, after you dispose of the session or runtime, call `sessionManager.getSessionStore().close()`, or close the explicit `store` that you gave, in `finally`. When you omit `sessionManager` and pass a selection object such as `sessionStore: { kind: "sqlite", path }` to `createAgentSession()`, `session.dispose()` closes the store it opened automatically.

**`SessionManager.listAll()` arguments.** Call `SessionManager.listAll()` with no path to list across the active configured store (SQLite by default), or pass a `SessionStore` (`SessionManager.listAll(store)`). Passing a string path such as `process.cwd()` scans that directory as JSONL files instead of querying SQLite or a configured database.

`runtime.switchSession(id, options?)` and `runtime.rehydrate(id, options?)` resume at the current context window, so `getEntries()` and `getTree()` return only the loaded context window.

To visit older entries without loading them into memory, iterate `for await (const page of sessionManager.readHistory({ fromSeq, toSeq, signal }))`:

- `page.items` contains entries and oversized references; read oversized bytes with `sessionManager.readHistoryChunks(reference)`.
- `fromSeq` and `toSeq` are inclusive and optional. Iteration stops at the last stored sequence when it began.
- Pages arrive in recording order across branches by default; pass `branchLeafSeq` to restrict reads to one branch's ancestry.
- A custom task transcript source implementing only `getEntries()` exposes only its supplied rows; implement `readHistory` and `getEarlierCursor` to support paging into older or off-branch history.

```typescript
// Read older entries a page at a time; the manager keeps none of them.
const prompts: string[] = [];
for await (const page of sessionManager.readHistory()) {
  for (const item of page.items) {
    if ("entry" in item && item.entry.type === "message" && item.entry.message.role === "user") {
      prompts.push(JSON.stringify(item.entry.message.content));
    }
  }
}
// One older entry by id:
const entry = await sessionManager.readEntry("entry-id");
```

`sessionManager.loadFullHistory()` loads all stored entries across all branches into memory. `{ history: "full" }` on `SessionManager.open()`, `openSessionById()`, `continueRecent()`, `switchSession()`, and `rehydrate()` does the same. As a result, `getEntries()` and `getTree()` cover the full session. Use them only when you need all entries loaded in memory at the same time.

#### Session stores and claims

Construct or open concrete `SessionStore` implementations directly when you manage store lifetimes yourself (see [SDK storage guide](/sdk/storage) and [Storage errors](/storage#storage-errors)):

- **`SqlSessionStore.open(database, { prefix?, cwdMatcher? })`:** Opens a SQL-backed session store on a caller-owned `SqliteDatabase` or storage adapter handle. Close the store, then close the database handle.
- **`JsonlSessionStore.open(directory, { exactDirectory?, scanExisting?, lockFs?, createDirectory? })`:** Opens a JSONL session directory store (creates `directory` unless `createDirectory: false`). `exactDirectory` defaults to `false`, which keeps each project's sessions in a `--<encoded-cwd>--<cwd-hash>` subdirectory of `directory` (see [File location](/session-format#file-location)). By contrast, `sessionStore: { kind: "jsonl", dir }` opens `JsonlSessionStore.open(dir, { exactDirectory: true })` and writes `.jsonl` files directly in `dir`. Pass `{ exactDirectory: true }` when opening the same flat layout directly.
- **`new MemorySessionStore(cwdMatcher?, historyFiles?)`:** Creates a caller-owned in-memory store that preserves history in RAM across `session.release()` and `runtime.rehydrate()`. To enable disk spilling of released history under `<agentDir>/released-history/`, open the memory store with `resolveSessionStore(cwd, { agentDir, sessionStore: { kind: "memory" } })`.

To coordinate single-writer session ownership across processes, use session claims. Atomic stores them at `<agentDir>/session-claims/<sessionId>.json`, and refreshes them on a 15-second heartbeat. Remote hosts have a 60-second staleness window. Atomic gets control of dead claims automatically:

- **`await prepareSessionClaim(sessionId, { agentDir })`:** Awaits any in-flight asynchronous claim release in this process and prepares stale-claim takeover locking. Always await `prepareSessionClaim()` before `claimSession()` when re-claiming a session right after closing or releasing it.
- **`claimSession(sessionId, { agentDir })`:** Synchronously gets the claim, and returns a `release()` function. It throws `SessionAlreadyOpenError` if a different live process holds the session, or if a prior release in this process is still pending.
- **`attachSessionClaim(sessionId)`:** Transfers an active claim to the opened session's lifetime marker, returning a `() => Promise<void>` disposer (after attaching, the earlier `release()` callback becomes a no-op).

#### Session services (`createAgentSessionServices` and `createAgentSessionFromServices`)

When managing multiple sessions that share a working directory (or inside `createAgentSessionRuntime()`), split directory-scoped service initialization from session creation:

- **`createAgentSessionServices(options)`:** Accepts `{ cwd, agentDir?, settingsManager?, modelRuntime?, extensionFlagValues?, resourceLoaderOptions?, resourceLoaderReloadOptions? }` and returns shared `AgentSessionServices` (`cwd`, `agentDir`, `modelRuntime`, `settingsManager`, `resourceLoader`, `diagnostics`).
- **`createAgentSessionFromServices(options)`:** Creates an `AgentSession` backed by those shared services without re-discovering extensions, skills, or models. Accepts `{ services, sessionManager, sessionStartEvent?, model?, thinkingLevel?, fallbackModels?, isFallbackModelAllowed?, scopedModels?, tools?, builtins?, excludedTools?, noTools?, customTools?, extensionBindings?, releaseWhenIdle?, intercom? }`. It does **not** accept `workspace`, `snapshots`, `storage`, `sessionStore`, `resourceAdmission`, `systemPromptTransform`, or `initialContextTransform` (bind storage with `sessionManager` and scope `resourceAdmission` with `withResourceAdmission()`).

`SessionManager.create()`, `open()`, `continueRecent()`, `forkFrom()`, and all mutations are asynchronous. `SessionManager.inMemory()` with no entries is synchronous; when supplying entries, await `SessionManager.inMemory(cwd, options, entries)` and keep the input array stable until it resolves. A resolved write is committed (there is no `flush()` method), and a failed write rejects with the store's typed error without publishing the entry. Reads remain synchronous.

**SessionManager tree API:**

```typescript
const sm = await SessionManager.open("/path/to/session.jsonl");

// Session listing (pass a SessionStore to listAll(store), or omit arguments for the active resolved store;
// passing a string scans that directory as JSONL files)
const currentProjectSessions = await SessionManager.list(process.cwd());
const allSessions = await SessionManager.listAll();

// Tree traversal
const entries = sm.getEntries();        // Entries in the current window, without the header
const tree = sm.getTree();              // Tree structure for the current window
const branch = sm.getBranch();          // Path from root to current leaf
const leaf = sm.getLeafEntry();         // Current leaf entry
const entry = sm.getEntry(id);          // Get entry by ID
const children = sm.getChildren(id);    // Direct children of entry

// Labels
const label = sm.getLabel(id);          // Get label for entry
await sm.appendLabelChange(id, "checkpoint"); // Set label

// Branching
await sm.branch(entryId);                     // Move leaf to earlier entry
await sm.branchWithSummary(id, "Summary...");  // Branch with context summary
await sm.createBranchedSession(leafId);       // Extract path to new file
```

> See [examples/sdk/11-sessions.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/11-sessions.ts) and [Session Format](/session-format)

#### Resume on another machine {#resuming-on-another-machine}

`runtime.switchSession()` prepares a session recorded on a different machine before it opens it. It describes `.atomic/blueprint.yaml` context in place. Disk-image worktree snapshots restore through `createAgentSession({ sessionManager, snapshots })`. See [Resume on any machine](/guides/resume-on-any-machine).

- **`runtime.rehydrate(sessionId)`:** Applies the same preparation when bringing a released session back from storage and bounds shared-storage lookup by `RESUME_CATALOG_TIMEOUT_MS` (15 seconds).
- **`createAgentSession({ sessionManager, snapshots })`:** Worktree snapshots are off by default on fresh installs and after upgrading from 0.10.x. When requested on with a valid `snapshots.storage` URL, `createAgentSession()` restores the session's disk-image snapshot on the same OS and returns `snapshotRestore` alongside `session`. In these cases, `createAgentSession()` still opens only the conversation of the session, with one plain notice, and writes no snapshot data:
  - Snapshots are off.
  - Storage is not configured, or Atomic cannot reach it.
  - The snapshot came from a different OS (`os-mismatch`).

  See [Worktree snapshots reference](/worktree-snapshots/reference).
- **Path mapping:** If your host moves checkouts, map the paths in your host. For example, use `relative` and `resolve` from `node:path`. The package root does not export path-mapping names. Atomic 0.12.0 removed `withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `mapRestoredPathAsync`, `currentWorktreeRootMappings`, `WorktreeRootMapping`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices` from the root.
- **`prepareSessionResume(sessionManager, options)`:** Prepares a `SessionManager` you opened yourself, describing repository blueprints in place and returning `{ status: "ready", sessionManager, notices, blueprintNotices, blueprintContext }`. Retrieve runtime resume notices once through `runtime.takeResumeNotices()`.
- **Shared-storage timeout:** `switchSession()` and `rehydrate()` bound catalog lookup by `RESUME_CATALOG_TIMEOUT_MS` (15 seconds).

Resume errors extend `ResumeError` (`isResumeError`, `findResumeError`, `isResumeFailure`), carry `code`, `hint`, and JSON-safe `fields`, and cross processes with `serializeResumeError` and `rehydrateResumeError`. The following table lists every `ResumeError` subclass:

| Class | Code | When | Fields | Guard |
|---|---|---|---|---|
| `ResumeNotFoundError` | `not-found` | Session ID matches nothing in selected storage (`reason`: `local-storage-not-joined` or `shared-miss`). | `subject`, `id`, `reason`, `storage` | `isResumeNotFoundError` |
| `ResumePreconditionError` | `preconditions-unmet` | Unmet preconditions detected before opening (`problems[]` with codes `adapter-not-installed`, `credential-missing`, `credential-unreadable`, `git-unavailable`). | `entryPoint` (`cli`, `switch-session`, `create-agent-session`, or `rehydrate`), `problems[]` (`{ code, subject, why, fix, checkout? }`) | `isResumePreconditionError` |
| `ResumeCatalogUnavailableError` | `catalog-unavailable` | Storage unreachable during lookup (`retryable: true`). | `subject` (`session` or `run`), `id`, `storage`, `phase` | `isResumeCatalogUnavailableError`, `isRetryableResumeError` |
| `ResumeCatalogTimeoutError` | `catalog-timeout` | Storage lookup exceeded 15 seconds (`retryable: true`). | `subject` (`session` or `run`), `id`, `storage`, `phase`, `timeoutMs`, `elapsedMs` | `isResumeCatalogTimeoutError`, `isRetryableResumeError` |

Explicit standalone snapshot operations report or throw `SnapshotError` (see [Worktree snapshot errors](/worktree-snapshots/reference#errors)). Blueprint failures never reject resume (see [Blueprint errors](#blueprint-errors)), and canceling through `AbortSignal` rejects with the signal's reason.

#### Missing session directory

`runtime.switchSession()` and `runtime.importFromJsonl()` check the session's recorded working directory across both JSONL and database storage. They reject with `MissingSessionCwdError` when that directory does not exist on this machine and no worktree snapshot restored one, leaving storage unchanged.

| Class | `code` | When | Fields | What to do |
|---|---|---|---|---|
| `MissingSessionCwdError` | `session-cwd-missing` | The session's working directory does not exist (`retryable: false`). | `sessionCwd`, `fallbackCwd`, `sessionFile` (JSONL only), `hint` | Retry with `{ cwdOverride }` (`switchSession`) or `importFromJsonl(path, cwdOverride)`, or fork there with `sessionManager.forkTo(cwd, store)`. |

Use `isMissingSessionCwdError(error)`, `serializeMissingSessionCwdError(error)`, `isSerializedMissingSessionCwdError(value)`, and `rehydrateMissingSessionCwdError(serialized)` across process boundaries. `RpcClient` rehydrates this error for `switch_session` and `import_session`. Interactive mode prompts to continue in the current directory, fork there, or cancel (see [Sessions](/sessions#resuming-and-deleting-sessions)).

#### Blueprint errors

Blueprint errors never reject a resume; `runBlueprintBuild` and `setUpResumedBlueprints` return them in the build outcome as warnings. All extend `BlueprintError` (`isBlueprintError`, `findBlueprintError`, `serializeBlueprintError`, `rehydrateBlueprintError`) and are not retryable.

| Class | Code | When | Fields | Guard |
|---|---|---|---|---|
| `BlueprintInvalidError` | `blueprint-invalid` | A blueprint file breaks the schema or a rule (`reason` names the rule; `rule` carries the validation rule text, such as `'uses' steps are not supported in maintenance sections`). | `blueprint`, `scope`, `reason`, `rule`, `subject` | `isBlueprintInvalidError` |
| `BlueprintStepFailedError` | `blueprint-step-failed` | A step exited nonzero, stopped on a signal, or failed to start; remaining steps in that blueprint did not run. | `blueprint`, `scope`, `section`, `index`, `step`, `exitStatus`, `signal`, `logPath` | `isBlueprintStepFailedError` |
| `BlueprintStepTimedOutError` | `blueprint-step-timed-out` | A step exceeded its 3-hour limit and was stopped. | step fields, `logPath`, `timeoutMs`, `elapsedMs`, `phase` | `isBlueprintStepTimedOutError` |
| `BlueprintUsesUnsupportedError` | `blueprint-uses-unsupported` | A `uses` step names an unsupported action (`docker-action`, `unknown-action-type`, `action-not-found`, `action-fetch-failed`, `action-metadata-invalid`, `node-unavailable`, `required-input-missing`, `unsupported-expression`). | step fields, `uses`, `reason`, `detail`, `logPath` | `isBlueprintUsesUnsupportedError` |
| `BlueprintBuildFailedError` | `blueprint-build-failed` | A blueprint file or build ledger could not be read or written. | `phase`, `detail` | `isBlueprintBuildFailedError` |

### Settings management

```typescript
import { createAgentSession, SettingsManager, SessionManager } from "@bastani/atomic";

// Default: loads from files (global + project merged)
const { session } = await createAgentSession({
  settingsManager: SettingsManager.create(),
});

// With overrides: never saved, and kept for the run (through setting writes, reload() and trust changes) until a setter changes the same setting
const settingsManager = SettingsManager.create();
settingsManager.applyOverrides({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 5 },
});
const { session } = await createAgentSession({ settingsManager });

// In-memory (no file I/O, for testing)
const { session } = await createAgentSession({
  settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
  sessionManager: SessionManager.inMemory(),
});

// Custom directories
const { session } = await createAgentSession({
  settingsManager: SettingsManager.create("/custom/cwd", "/custom/agent"),
});
```

**Static factories:**
- `SettingsManager.create(cwd?, agentDir?)`: load from files.
- `SettingsManager.inMemory(settings?)`: no file I/O.

**Project-specific settings:**

Settings load from Atomic-first locations and merge:
1. Global: `~/.atomic/agent/settings.json`, then legacy `~/.pi/agent/settings.json`
2. Project: `<cwd>/.atomic/settings.json`, then legacy `<cwd>/.pi/settings.json`

Project overrides global. Nested objects merge keys. Setters modify global settings by default.

**Persistence and error handling semantics:**

- Settings getters/setters are synchronous for in-memory state.
- Setters enqueue persistence writes asynchronously.
- Call `await settingsManager.flush()` when you need a durability boundary (for example, before process exit or before asserting file contents in tests).
- `SettingsManager` does not print settings I/O errors. Use `settingsManager.drainErrors()` and report them in your app layer.

> See [examples/sdk/10-settings.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/sdk/10-settings.ts)

## ResourceLoader

Use `DefaultResourceLoader` to discover extensions, skills, prompts, themes, and context files.

```typescript
import {
  DefaultResourceLoader,
  getAgentDir,
} from "@bastani/atomic";

const loader = new DefaultResourceLoader({
  cwd,
  agentDir: getAgentDir(),
  additionalSkillPaths: ["/path/to/extra-skills"],
  noSkills: false,
});
await loader.reload();

const extensions = loader.getExtensions();
const skills = loader.getSkills();
const prompts = loader.getPrompts();
const themes = loader.getThemes();
const contextFiles = loader.getAgentsFiles().agentsFiles;
```

Key `DefaultResourceLoader` discovery options:

- `additionalSkillPaths`: extra directories or `SKILL.md` paths loaded in addition to default user, project, and package skill discovery.
- `noSkills`: set `true` to disable automatic skill discovery (paths in `additionalSkillPaths` still load).
- `additionalExtensionPaths`, `noExtensions`, `extensionFactories`: control extension loading and inline factories (including inline built-ins). `noExtensions: true` loads no extension from settings, packages, or extensions folders while keeping Atomic's built-in extensions (like `--no-extensions`). Pass `additionalExtensionPaths: ["builtin:NAME"]` to re-enable one inline built-in from `extensionFactories` or one bundled package listed in `builtinPackagePaths` (`builtin:subagents` adds no package by itself).
- `noBuiltinExtensions`, `disabledBuiltinExtensions`: control optional built-in extensions (like `--no-builtin-extensions`). `noBuiltinExtensions: true` omits inline `codemode`, `tool-search`, and `llama.cpp`. It also omits bundled subagents, MCP, and web-access packages in `builtinPackagePaths`.

  Intercom stays mandatory under both options. Inherited child loaders keep `noExtensions` and `noBuiltinExtensions`. `createAgentSession({ resourceLoader })` adds shipped packages to all supplied loaders. For this reason, to disable bundled packages on an SDK session, give `noBuiltinExtensions: true` to the loader, and `builtins: { subagents: false, mcp: false, "web-access": false }` to `createAgentSession`.
- `additionalPromptTemplatePaths`, `noPromptTemplates`, `additionalThemePaths`, `noThemes`, `noContextFiles`: add or disable prompt templates, themes, and `AGENTS.md` context files.
- `reportUnreadableContextFiles`: by default a reload warns once about each context or system prompt file it finds but cannot read. Set `false` when you show `loader.getContextDiagnostics()` yourself, or embed `InteractiveMode`, which lists them after each reload. A loader built from another's inheritance snapshot follows it, and `createAgentSession` takes the same option for the loader it creates when you pass none.

Package MCP servers discovered by `DefaultResourceLoader` connect through the bundled MCP client extension and register their tools as `mcp__<server>__<tool>` (defaulting to `codemode` exposure). Extensions can also register MCP servers dynamically with `atomic.registerMcpServer(name, config)` and inspect the merged package and extension list with `atomic.getMcpServerContributions()` (or subscribe with `atomic.onMcpServerContributionsChanged(listener)`). Custom `ResourceLoader` implementations can provide `getMcpServerContributions()` returning `McpServerContribution[]`; return only contributions allowed by your loader's trust policy. Normal MCP configuration overrides still apply. See [MCP servers](/mcp-servers) for connection and tool invocation.

### Copy extension handlers in `extensionsOverride` {#copying-extension-handlers-in-extensionsoverride}

Your `extensionsOverride` callback can clone an extension object without a change to its `resources_discover` handler. Then copy the handler map directly. Do not wrap each handler in a new closure:

```typescript
const loader = new DefaultResourceLoader({
  cwd,
  agentDir: getAgentDir(),
  extensionsOverride: (base) => ({
    ...base,
    extensions: base.extensions.map((extension) => ({
      ...extension,
      handlers: new Map(extension.handlers),
    })),
  }),
});
```

Atomic deduplicates identical handler errors during startup by handler reference. Creating a fresh wrapper `(...args) => handler(...args)` on every load registers a new function identity each time and can display duplicate startup errors. Only create a new wrapper when your override changes behavior or forwards for a distinct installation; never cache handlers across reloads.

## Return value

`createAgentSession()` returns:

```typescript
interface CreateAgentSessionResult {
  // The session
  session: AgentSession;

  // Extensions result (for runner setup)
  extensionsResult: LoadExtensionsResult;

  // Warning if session model couldn't be restored
  modelFallbackMessage?: string;

  // Machine-readable fallback reason when startup fell back from a requested or saved model
  modelFallbackReason?: ModelFallbackReason;

  // The resolved binding when the session was created with `workspace`
  workspace?: BoundWorkspace;
}

interface LoadExtensionsResult {
  extensions: Extension[];
  errors: Array<{ path: string; error: string }>;
  runtime: ExtensionRuntime;
}
```

## AgentSession and AgentSessionRuntime

### Prompt options {#prompting-options}

`session.prompt(text, options?)` accepts:

- `expandPromptTemplates` (default `true`): expands file-based prompt templates, skill commands, and extension commands.
- `images`: optional `ImageContent[]` attachments.
- `streamingBehavior`: `"steer"` or `"followUp"` when sending while a turn is active; omitting it while streaming rejects with `AgentSessionBusyError`.
- `startTurnOnly`: when `true`, starts a turn only if the session is idle and queued messages are not paused. When a turn already runs, or queued input is paused, nothing is sent or queued. Atomic calls `preflightResult` with `(true, "handled")`, and `prompt()` resolves with `undefined`.
- `source`: `InputSource` metadata for `input` hooks.
- `preflightResult`: callback `(success, disposition?)` invoked after preflight accepts (`"handled"`, `"queued"`, or `"started"`) or rejects the prompt.

### Subagent client {#subagent-client}

`session.subagents` and `rpcClient.subagents` implement the same `SubagentClient` methods. Each method returns a promise. If the session disables the [`subagent` tool](#tools), calls reject. See [Launch a subagent](/sdk#launch-a-subagent) for an example.

| Method | Result |
| --- | --- |
| `list()` | Returns an array of agent summaries, including `name`, `description`, `executable`, and optional `defaultContext`. |
| `launch({ agent, task?, context?, model?, heartbeatMs?, group? })` | Returns one child with `agent`, `childId`, `taskId`, and `state` (`"admitted"` or `"queued"`). A refusal rejects the promise. |
| `status(id?)` | Returns an array of children with `childId`, `agent`, `state`, `resumable`, and optional `taskId`. Omit `id` for all children of this session. |
| `wait(id, budgetMs?)` | Returns the run's `taskId`, `action: "wait"`, `outcome`, and optional `result`. The default budget is 30,000 ms. Use `0` for an immediate check. |
| `pause(id)` | Stops the active turn, keeps queued messages, and returns the child. |
| `quit(id)` | Stops the child gracefully and returns the child. You can resume it later. |
| `resume(id, message?)` | Continues a resumable child with an optional instruction. Returns the child with the same `childId` and a new `taskId`. |

Child records include `childId`, `agent`, and `state`. They can also include `taskId`, `intercomTarget`, and `intercomGroup`. To share an Intercom group across launches, use the same name, such as `group: "docs-review"`. Each `group: true` launch creates a separate group.

Use `childId` for control. After a restart, read the current `taskId` from `status(childId)`. For `wait`, a `childId` selects the latest run and a `taskId` selects one specific run.

Check `outcome` before you use the result:

- `"running"` or `"stopped-waiting"`: The wait ended without a result. Neither outcome stops the child.
- `"settled"`: Check `result.status` before you use `result.output`. For a failed or stopped run, inspect `result.reason`. If `currentTaskId` exists, `result` still describes the earlier run.

For the `SubagentRequest` and `SubagentResponse` types on the wire, see [RPC subagent command](/rpc/protocol#subagent).

### Session disposal and lifecycle

Always `await session.dispose()`. Disposal stops new admission immediately. It waits for active work, extension shutdown handlers, pending settings writes, pending notice-line saves, and lease release. It also waits a maximum of 5 seconds for in-flight extension transpile-cache writes that that session started.

After `dispose()` resolves, nothing the session started is still writing to its session store, so you can delete a caller-owned store directory right afterward. Extension transpile-cache writes get 5 seconds. A write that is still unfinished then is logged to debug output, and finishes in the background. As a result, a delete of `agentDir` immediately after `dispose()` can race it.

- Concurrent `dispose()` calls share one promise.
- Disposal failures reject with an `AggregateError` tagged with `code: "ShutdownFailed"` (not an exported class); inspect `error.errors` for individual component failures. A failed close still leaves the session closed.
- Settings persistence failures can reject disposal; repair storage and repeat the write before closing (`dispose()` does not drain `SettingsManager.drainErrors()`).
- Caller-supplied settings, storage, and model runtimes remain caller-owned. Do not add manual MCP or Intercom teardown.
- `AgentSessionRuntime` uses the same awaited close during session replacement and transfers bindings before the replacement starts. Reload invalidates stale input requests and subscriptions, so that late replies cannot authorize new work. It keeps the background shells of the session running. See [Background tasks across reload](#reload-lifecycle-and-resource-ownership).
- Duplicate `executeBash()` IDs act as correlation IDs: `abortBash(id)` cancels every active call with that ID.

For reload, replacement, and resource ownership patterns, see [Draining work on reload and shutdown](/sdk#finishing-admitted-work).

### Additional `AgentSession` methods

Beyond the core methods shown in [Driving a session](/sdk#driving-a-session), `AgentSession` exposes:

| Category | Methods and properties |
| --- | --- |
| **Messages & turns** | `sendUserMessage(content, options?)`, `sendCustomMessage(msg, options?)`, `sendCustomMessages(msgs, options?)`, `stopTurns(reason?)` (halts further model calls within the active turn without starting new tool calls), `interruptTurn()`, `pauseTurn()`, `resumeTurn()`, `turnPaused`, `entryReceipt(message)` |
| **Shell execution** | `executeBash(command, onChunk?, options?)`, `recordBashResult(command, result, options?)`, `abortBash(id?)`, `isBashRunning`, `hasPendingBashMessages` |
| **Tools & models** | `getActiveToolNames()`, `getCallableToolNames()`, `getAllTools()`, `getToolDefinition(name)`, `setActiveToolsByName(names)`, `setScopedModels(models)`, `cacheWarmingStatus`, `setCacheWarmingMode(mode)` |
| **Queue, retry & compaction** | `setSteeringMode(mode)`, `setFollowUpMode(mode)`, `setAutoCompactionEnabled(enabled)`, `setAutoRetryEnabled(enabled)`, `abortRetry()`, `abortBranchSummary()`, `abortSessionSummary()` |
| **Export, stats & metadata** | `getSessionStats()`, `getContextUsage()`, `getLastAssistantText()`, `getUserMessagesForForking()`, `setSessionName(name)`, `exportToJsonl(outputPath?, { includeShareContext?, snapshotContent?, toolOutputContent? })`, `exportToHtml(outputPath?, { themeName? })`, `reload(options?)`, `getPersistenceFailure()`, `getUnsavedInput()`, `discardUnsavedInput()` |

### `AgentSessionRuntime` options and methods

`createAgentSessionRuntime(createRuntime, options)` accepts `{ cwd, agentDir, sessionManager, sessionStartEvent?, interactive? }`. When `interactive` is omitted or `false` (default), a resume of a worktree snapshot starts the first turn while its blueprint build runs in the background. The exception is when `resume.waitForBlueprint` is set.

- **`newSession({ parentSession?, setup?, withSession? })`:** Creates and switches to a fresh session.
- **`switchSession(sessionId, { cwdOverride?, sessionDirectory?, withSession?, projectTrustContextFactory?, history? })`:** Opens a stored session (`history` defaults to `"tail"`; pass `"full"` to load every branch into memory).
- **`fork(entryId, { position?, withSession? })`:** Forks before `entryId` (`position: "before"`, default) or clones through `entryId` (`position: "at"`).
- **`importFromJsonl(inputPath, cwdOverride?)`:** Imports a JSONL export into the active store and switches to it.
- **`takeResumeNotices()` / `queueResumeNotices(notices)`:** Drains accumulated resume warnings (each returned once) or appends warnings prepared by another process.
- **Provider auth & lifecycle hooks:** `loginOAuthProvider()`, `loginApiKeyProvider()`, `logoutProvider()`, `setRebindSession(fn)`, `setBeforeSessionInvalidate(fn)`, `dispose({ fromSignal? })`.

## Managed tools and Git

### Resolve Git {#resolving-git}

Atomic runs Git 2.30.0 or newer (`GIT_MINIMUM_VERSION`) from `PATH`, and otherwise a portable Git downloaded into `<agentDir>/bin/git` (default `~/.atomic/agent/bin/git`; see [Git](/getting-started/installation#git)). Use the same resolver for your own Git commands:

```typescript
import { spawnSync } from "node:child_process";
import { resolveGit } from "@bastani/atomic";

const git = await resolveGit();
spawnSync(git.path, ["status", "--short"], { cwd: projectDir, env: git.env, encoding: "utf8" });
```

| Function | Returns |
|---|---|
| `resolveGit({ signal?, onStatus? })` | `Promise<ResolvedGit>`. May download and verify portable Git. `onStatus` receives `{ type: "info" \| "warning", message }` progress. Aborting `signal` rejects with `signal.reason`; concurrent callers share one download, which stops only when every caller aborts. |
| `resolveGitSync()` | `ResolvedGit` without downloading. Throws in order: `GitUnavailableError` (`unsupported-platform` or `offline`), else the last failed `resolveGit()` error in this process (`GitUnavailableError` or `GitProvisionTimeoutError`), else `GitUnavailableError` (`not-installed`). Check `isRetryableGitProvisionError()` to see whether `await resolveGit()` can help. |
| `getGitStatus()` | `GitToolStatus`, the value in the tools report. Never downloads. |

`ResolvedGit` provides `path` (absolute executable path), `source` (`"system"` or `"provisioned"`), `version`, and `env`. For provisioned Git, `env` copies `process.env`. It adds `GIT_EXEC_PATH`, `GIT_TEMPLATE_DIR`, `GIT_CONFIG_SYSTEM` (macOS and Linux), and `GIT_SSL_CAINFO` (Linux and Windows). It keeps a `GIT_CONFIG_SYSTEM` or `GIT_SSL_CAINFO` that is already set. `env` is computed per call so later changes to `process.env` apply.

For provisioned Git, the returned `path` and `env` stay valid across automatic updates. Keep them together for a running command, and resolve again when starting work with the latest release. Do not construct executable or helper paths from the cache directory yourself.

### Git errors {#git-errors}

Every Git resolution failure is a `GitProvisionError` carrying `code`, `hint`, `retryable`, and JSON-safe `fields`. Invalid SDK options fail before provisioning starts. Failed downloads, checksums, and verification never activate a partial install, and failed updates leave earlier resolved paths usable. Branch on `code` or the class, never on `message`.

| Class | `code` | When | Fields | What to do |
|---|---|---|---|---|
| `GitUnavailableError` | `unsupported-platform` | No portable build for this system: `reason` is `musl`, `glibc-too-old`, `architecture`, or `platform` | `platform`, `arch`, `reason`, `libc?`, `systemGit?` | Run `installCommand` (for example `apk add git` on Alpine) or install Git 2.30.0+ |
| `GitUnavailableError` | `offline` | `ATOMIC_OFFLINE` is set and no usable Git exists | `platform`, `arch`, `offlineVariable`, `systemGit?` | Unset the variable or install Git 2.30.0+ |
| `GitUnavailableError` | `not-installed` | `resolveGitSync()` found no usable Git and does not download | `platform`, `arch`, `installDir`, `systemGit?` | Call `await resolveGit()` first, or install Git 2.30.0+ |
| `GitUnavailableError` | `checksum-mismatch` | Download SHA-256 differs from the pinned value | `platform`, `arch`, `asset`, `url`, `expectedSha256`, `actualSha256` | Check for a proxy altering downloads, or install Git yourself. Not retryable |
| `GitUnavailableError` | `download-failed` | Download failed; `httpStatus` is absent for network errors | `platform`, `arch`, `asset`, `url`, `httpStatus?` | Check access to github.com and retry. `retryable` is true for network errors and HTTP 408, 425, 429, 500, 502, 503, 504 |
| `GitUnavailableError` | `install-failed` | Reading, staging, extracting, verifying, or promoting failed (`phase`: `stage`, `extract`, `verify`, `promote`) | `platform`, `arch`, `phase`, `asset`, `installDir`, `detail?` | Free disk space or fix permissions on `installDir`; for `verify`, check cache readability or install Git yourself |
| `GitProvisionTimeoutError` | `provision-timeout` | A step exceeded its limit (`phase`: `lock`, `download`, `extract`, `verify`) | `phase`, `timeoutMs`, `elapsedMs` | Retry; `retryable` is true |
| `GitProvisionConfigError` | `invalid-option` | A `resolveGit()` option had the wrong type; checked before any probe | `source` (`"sdk"`), `field`, `expected` | Fix the option |

When present, `systemGit` describes the unusable Git found on `PATH`: `{ path, problem: "below-minimum" | "probe-failed", version? }`. `GitUnavailableError` also exposes `platform`. All `GitUnavailableError` and `GitProvisionTimeoutError` instances set `installCommand` when Atomic recognizes the OS or distribution. Examples are Linux root commands, and the `git-core` PPA on Ubuntu earlier than 22.04. `hint` ends with `installCommand`, and rehydrated errors preserve the originating machine's command. Cleanup failures attach as `cleanupCause` without replacing the original error.

Guards match across realms and processes by `name` and `code`: `isGitProvisionError`, `isGitUnavailableError`, `isGitProvisionTimeoutError`, and `isGitProvisionConfigError`. `findGitProvisionError(error)` searches a cause chain to a bounded depth, and `isRetryableGitProvisionError(error)` checks whether any error in the chain is retryable. `JSON.stringify(error)` outputs `{ name, code, message, hint, retryable, fields, cause? }`, and `rehydrateGitProvisionError(payload)` restores the class and cause chain (unknown names become `GitProvisionError` keeping their `name` and `code`).

```typescript
import { isGitUnavailableError, resolveGit } from "@bastani/atomic";

try {
  await resolveGit();
} catch (error) {
  if (isGitUnavailableError(error) && error.code === "unsupported-platform") console.error(error.hint);
  else throw error;
}
```

### `fd` and `ripgrep` download errors {#fd-and-ripgrep-download-errors}

When `fd` or `ripgrep` is neither in `<agentDir>/bin` (default `~/.atomic/agent/bin`) nor on `PATH`, the `find` and `search` tools download the latest release from GitHub. If a request fails, the tool call rejects with a `ManagedToolError` naming the request, interactive startup shows the same warning, and nothing is installed. Offline mode, unsupported platforms, and unreadable archives still reject with plain errors.

| Class | `code` | When | Fields | What to do |
|---|---|---|---|---|
| `ManagedToolDownloadError` | `download-failed` | Release lookup (`phase: "resolve-version"`) or archive download (`phase: "download"`) failed, or the response was unusable (`cause` holds the underlying error) | `tool` (`"fd"` or `"rg"`), `phase`, `url`, `httpStatus?`, `detail?` | Check access to github.com and retry, or install the tool with your package manager. `retryable` is true for network errors and HTTP 408, 425, 429, 500, 502, 503, 504 |
| `ManagedToolTimeoutError` | `download-timeout` | Request exceeded its limit: 10 s for release lookup, 120 s for archive download | `tool`, `phase`, `url`, `timeoutMs`, `elapsedMs` | Retry; `retryable` is true |

`isManagedToolError`, `isManagedToolDownloadError`, and `isManagedToolTimeoutError` match across realms by `name` and `code`. `isRetryableManagedToolError(error)` inspects a cause chain to a bounded depth. Branch on `code` or the class, never on `message`.

## Run modes

The SDK exports run mode utilities for building custom interfaces on top of `createAgentSession()`:

### InteractiveMode

Full TUI interactive mode with editor, chat history, and all built-in commands:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  InteractiveMode,
  SessionManager,
} from "@bastani/atomic";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
    services,
    diagnostics: services.diagnostics,
  };
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: await SessionManager.create(process.cwd()),
});

const mode = new InteractiveMode(runtime, {
  modelFallbackMessage: undefined,
  initialMessage: "Hello",
  initialImages: [],
  initialMessages: [],
});

await mode.run();
```

While the TUI draws on the terminal of your process, `InteractiveMode` keeps other output off the screen. This includes the output of your program. While debug mode is on, these items go to the [debug log](/development#debugging):

- `console.*` calls.
- Writes through `process.stdout` and `process.stderr`, when they are the terminal and not a file or pipe.

`/debug` shows the most recent ones. Output reaches the terminal as usual before `run()` starts the TUI, while an external editor has the terminal, and after the mode stops. Show anything the user should see in the UI instead.

If you quit the host or call `session.dispose()` during the initial interactive extension bind, `await mode.init()` or `await mode.run()` returns normally. The disposed session does not enter the input loop. This also applies when an incoming event or a pending provider retry started the UI. Track your own shutdown request instead of checking for `code: "SessionClosed"` errors to detect it.

Replacing the session during the initial bind is not a quit: the interrupted startup still rejects. If you dispose only the session and then create a replacement with `await runtime.newSession()`, call `mode.run()` again to accept input for the replacement. Direct `session.bindExtensions()` and `mode.handleEvent(event)` calls still reject on close, with an `Error` tagged `code: "SessionClosed"`. As a result, custom handlers can catch startup failures, and report errors from their recovery work.

### runPrintMode

Single-shot mode: send prompts, output text or JSONL events, and return the exit code (`Promise<number>`, `0` on success or `1` on fatal error):

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  runPrintMode,
  SessionManager,
} from "@bastani/atomic";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
    services,
    diagnostics: services.diagnostics,
  };
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: await SessionManager.create(process.cwd()),
});

const exitCode = await runPrintMode(runtime, {
  mode: "text",
  initialMessage: "Hello",
  initialImages: [],
  messages: ["Follow up"],
});
```

### runRpcMode

JSON-RPC mode for subprocess integration:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  runRpcMode,
  SessionManager,
} from "@bastani/atomic";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
    services,
    diagnostics: services.diagnostics,
  };
};
const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: await SessionManager.create(process.cwd()),
});

await runRpcMode(runtime);
```

See [RPC documentation](/rpc) for the JSON protocol.

## Session and storage errors

SDK callers working with `SessionManager`, `SessionStore`, `AgentSessionRuntime`, `SettingsManager`, or `ModelRuntime.login()` can branch directly on exported error classes. For backend, adapter, lock, payload, spill, and team-profile errors, see [Storage errors](/storage#storage-errors) and the [SDK storage guide](/sdk/storage). These errors are `StorageError` and its subclasses, exported from `@bastani/atomic` and `@bastani/atomic/storage`.

| Class | When | Key fields |
|---|---|---|
| `SessionAlreadyOpenError` | Resuming a session claimed by another live process (CLI exit code `SESSION_ALREADY_OPEN_EXIT_CODE = 75`) | `sessionId`, `pid`, `host`, `exitCode` |
| `SessionOpenElsewhereError` | Attempting to delete a session that is open in another live process | `sessionId`, `pid`, `host` |
| `SessionConflictError` | Optimistic concurrency (`expectSeq`) mismatch after another process appended to the session | `sessionId`, `expectedSeq`, `actualSeq` |
| `SessionDeletedError` | Mutating a session that was deleted from its store | `sessionId` |
| `SessionNotFoundError` | Opening, reading, or appending a session ID that does not exist in the store | `sessionId` |
| `SessionExistsError` | Creating a session with an ID that already exists in the store | `sessionId` |
| `SessionFormatVersionError` | Opening a session written by an unsupported format version | `path`, `found`, `supported` |
| `SessionIdMismatchError` | Entry session ID disagrees with the target session | `requested`, `found` |
| `SessionInvalidTextError` | Session entry contains NUL or ill-formed Unicode text | `field`, `reason` |
| `SessionInvalidTimestampError` | Session entry contains an unparseable or out-of-range timestamp | `field`, `value`, `reason` |
| `SessionImportFileNotFoundError` | `AgentSessionRuntime.importFromJsonl()` target file does not exist | `filePath` |
| `SessionWorkUnsettledError` | Session close/shutdown hit its drain deadline while work remained active | `code`, `step`, `pending`, `waitedMs` |
| `JsonlStoragePoisonedError` | JSONL append and rollback both failed | `location`, `cause`, `rollbackCause` |
| `SettingsFileChangedError` | Concurrent modification of `settings.json` detected while saving | `path` |
| `StorageTransferError` / `StorageImportIncompleteError` | Session export/import validation failure or partial import failure | `path`, `reason` / `written`, `notWritten` |
| `OAuthLoginTransactionError` | Credential persistence failed after OAuth token acquisition | `cause` |

```typescript
import {
  claimSession,
  SessionAlreadyOpenError,
  SessionConflictError,
  SessionNotFoundError,
} from "@bastani/atomic";

try {
  const releaseClaim = claimSession(sessionId, { agentDir });
  // open sessionManager & createAgentSession(...)
} catch (error) {
  if (error instanceof SessionAlreadyOpenError) {
    console.error(`Open in pid ${error.pid} on ${error.host}`);
  } else if (error instanceof SessionConflictError) {
    console.error(`Concurrent write: expected seq ${error.expectedSeq}, found ${error.actualSeq}`);
  } else if (error instanceof SessionNotFoundError) {
    console.error(`Session ${error.sessionId} does not exist`);
  } else {
    throw error;
  }
}
```

## Compaction errors {#compaction-errors}

Compaction settings, session compaction calls, and direct `requestCompactorOutput()` calls throw subclasses of `CompactionError` (`CompactionConfigError`, `CompactionCancelledError`, `CompactionStateError`, and `CompactorFailure`). Branch on the class or `code`, not the message. Every `CompactionError` exposes `code`, `hint`, `retryable`, and `fields()`, and comes with cross-realm guards (`isCompactionError`, `isCompactionConfigError`, `isCompactionCancelledError`, `isCompactionStateError`, `isCompactorFailure`, `findCompactionError`, `isRetryableCompactionError`) plus `serializeCompactionError()`, `parseSerializedCompactionError()`, and `rehydrateCompactionError()`. The RPC client automatically rehydrates `compaction_error` responses (for example when `set_compaction_model` or `compact` rejects). See [Compaction errors](/compaction/reference#compaction-errors).

## Session start errors

A subagent that does not start in its start budget fails with a `SessionStartTimeoutError`. For the budget, and how to change it, see [Subagent start timeouts](/subagents#subagent-start-timeouts). The child's result carries it serialized as `startError`, and its `error` text is the error's `message`. Every error in this family extends `SessionStartError`. Branch on the class, a guard, or `code`, never on the message:

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `SessionStartTimeoutError` | `session-start-timeout` | A subagent did not open its session, load its resources, create its agent session (including any resource-admission wait) and dispatch its task within its start budget. `retryable` is `true`. | `subject` (the child), `phase` (`admission`, `setup`, `dispatch` or `event-loop`: what blocked it), `step` (`opening-session`, `loading-resources`, `creating-session`, `awaiting-admission` or `dispatching-task`), `timeoutMs`, `elapsedMs`, `stepElapsedMs`, `steps` (each step's `elapsedMs`, in order), `eventLoop` (`turns`, `meanTurnMs`, `maxTurnMs` sampled during the budget), `hint` | Act on `phase` as [Subagent start timeouts](/subagents#subagent-start-timeouts) describes, then launch the child again. |
| `SessionStartConfigError` | `invalid-session-start-timeout` | A start budget is not a whole number of milliseconds from 1 to 2147483647. The subagent runner throws it for an invalid `sessionStartTimeoutMs` option before it admits the child; an invalid `sessionStartTimeoutMs` in the subagent `config.json` is reported once and ignored. `retryable` is `false`. | `source` (`sdk`, `cli`, `env` or `settings`), `field`, `reason` (`not-a-positive-integer` or `exceeds-maximum`), `value` (the rejected value as JSON text, at most 64 characters), `hint` | Correct that field. |

Guards check the class first and then `name` and `code` (plus `phase` or `field`), so they also match an error from another realm. `isSessionStartError(value)`, `isSessionStartTimeoutError(value)` and `isSessionStartConfigError(value)` test one value. `findSessionStartError(error)` returns the first session start error in the `cause` chain of an error. It looks a maximum of eight levels deep. `isRetryableSessionStartError(error)` tells if that error is retryable.

`serializeSessionStartError(error)` returns JSON-safe `{ name, code, message, hint, retryable, fields, cause }`, with causes bounded at eight levels. `rehydrateSessionStartError(serialized)` returns the same class with the same fields. An unknown name, or fields that no longer fit its class, rehydrates into `SessionStartError` with the original `name`, `code`, `message` and `fields`. `parseSessionStartTimeoutMs(value, source, field)` validates a budget the same way the runner does: it returns `undefined` for `undefined`, the number for a valid budget, and throws `SessionStartConfigError` otherwise.

```typescript
import { isRetryableSessionStartError, rehydrateSessionStartError } from "@bastani/atomic";

const startError = result.startError && rehydrateSessionStartError(result.startError);
if (startError && isRetryableSessionStartError(startError)) {
  // Act on startError.phase, then launch the child again.
}
```

## Debug output

These helpers let extensions and SDK code follow [debug mode](/development#debugging):

- `isDebugEnabled(area?, env?)` returns whether debug mode is on. The same setting applies to every area. `env` defaults to `process.env`.
- `reportDebug(area, event, fields, env?)` records one event. In debug mode it appends a JSON line to the debug log, with credentials redacted and long text cut to 2,000 characters. `fields` holds strings, numbers, booleans, `null`, or lists of strings and numbers, never objects.
- `appendDebugRecord(path, record)` appends one redacted JSON line to another debug file, such as a trace file. Both `appendDebugRecord()` and `reportDebug()` write synchronously and report failures immediately.
- `appendDebugRecordAsync(path, record)` and `reportDebugAsync(area, event, fields, env?)` provide the same redaction and reporting without blocking the host. Await their promises to observe the completed write, or call `flushDebugLog()` to wait for all queued debug records.
- `DEBUG_AREA_VARIABLES` lists `decision`, `storage` and `engine`. All have value `undefined`: there are no separate environment switches for these areas.
- `getDebugLogFailure()` returns the first `DebugLogUnwritableError` of this process, if writing a debug log ever failed.
- `setDebugSetting(enabled)` turns debug mode on or off for this process and for child processes it starts afterwards. It does not save the `debug` setting.
- `onDebugSettingChange(listener)` calls `listener` with each change of that value and returns a function that unsubscribes.

### Debug errors

| Class | `code` | When | Fields | What to do |
|-------|--------|------|--------|------------|
| `DebugLogUnwritableError` | `debug-log-unwritable` | The debug log or a trace file cannot be created or appended to. It is not thrown: it is recorded once per process, shown as one warning, and returned by `getDebugLogFailure()`. | `path`, `hint`, `retryable: false`, `cause` | Make the directory writable, or turn debug mode off. |
| `DebugConfigError` | `invalid-setting` | `setDebugSetting()` or the RPC `set_debug` command received something other than `true` or `false`. It is thrown before anything changes. | `source` (`"sdk"` or `"rpc"`), `field` (`"enabled"`), `received` (the value's type, never the value), `hint`, `retryable: false` | Pass `true` or `false`. |

Both extend `DebugError`, whose `code` is a `DebugErrorCode` and whose `fields()` returns the fields that the preceding table lists. Branch on the class or `code`, not the message. `isDebugError`, `isDebugLogUnwritableError` and `isDebugConfigError` recognize them, including an error that crossed a process boundary as a plain object with the same `name` and `code`.

To send one between processes, `serializeDebugError(error)` changes it into a `SerializedDebugError`. This has `name`, `code`, `message`, `hint`, `retryable`, `fields`, and a cause chain of a maximum of eight errors. `rehydrateDebugError(serialized)` builds the same class again with the same fields. An unknown `name` becomes a `DebugError` that keeps its `name`, `code`, `fields` and `retryable`. The RPC client does this for you: when Atomic refuses `set_debug`, `setDebug()` rejects with the `DebugConfigError`.

## Nonblocking helpers

Use the asynchronous helpers in a host that must keep accepting input while it reads files, checks trust or resolves tools. Existing synchronous SDK forms remain available.

| Helpers | Purpose |
| --- | --- |
| `getProjectTrustOptionsAsync`, `hasProjectTrustInputsAsync`, `hasTrustRequiringProjectResourcesAsync`, `savedProjectTrustAsync` | Read project trust inputs without synchronous file access; `savedProjectTrustAsync()` returns a predicate whose trust result must be awaited |
| `buildSkillCatalogAsync`, `emptySkillCatalog` | Load a skill catalog asynchronously, or create an empty catalog without reading files |
| `latestSessionSnapshotAsync`, `workspaceSessionCwdAsync` | Read snapshot metadata and resolve workspace working directories asynchronously |
| `updateMcpServerConfigAsync` | Edit MCP server configuration asynchronously (synchronous form: `updateMcpServerConfig`); await edits before reading their result |
| `AuthStorage.createAsync`, `SettingsManager.createAsync` | Load credential or settings storage asynchronously |
| `ModelRuntime.getCompatibilityRequestConfigAsync`, `ModelRuntime.getCatalogInputsGenerationAsync` | Read provider request configuration or observe catalog input changes asynchronously |
| `selectProcessStorageAsync`, `processSharedStorageSelectionAsync`, `processStorageEnvironmentAsync` | Read process storage overrides (`ATOMIC_STORAGE`, `ATOMIC_SESSIONS_STORAGE`, `--storage`, `--storage-file`) asynchronously when building storage selections or child environments |
| `storageHomeDirAsync`, `workflowsStorageDirAsync`, `defaultSessionDatabasePathAsync`, `defaultSharedStoragePathAsync`, `storagePathBaseDirAsync` from `@bastani/atomic/storage` | Resolve storage homes and paths asynchronously while preserving custom agent-directory isolation |
| `readClaimFileAsync`, `claimFileAtomicallyAsync`, `sameDirectoryAsync`, `selectStorageAsync` from `@bastani/atomic/storage` | Read or publish ownership claims, compare directories or resolve a storage selection without blocking the host |
| `takeTakeoverMutexAsync` | Acquire a takeover mutex asynchronously; await the returned mutex's `release()` |
| `resolveInstalledGit`, `getGitStatusAsync`, `AgentSession.getToolStatusAsync` | Resolve installed Git or collect Git and session tool status asynchronously without provisioning a missing tool |
| `appendDebugRecordAsync`, `reportDebugAsync`, `flushDebugLog` | Append debug records off the host thread, or wait for queued records before inspecting their files |
| `containProcessTree`, `processTreeEnded`, `killProcessTree` | Contain a child tree on Windows, wait for a contained tree to end, or terminate an owned process group across platforms |

Await each operation before starting work that depends on its result:

- MCP edits of one file are queued. A synchronous MCP edit rejects while an asynchronous edit is pending; await the pending edit or use asynchronous helpers throughout.
- `emptySkillCatalog()` is synchronous because it performs no I/O, and `savedProjectTrust()` remains synchronous for existing callers.
- `@bastani/atomic-ai/compat` exports `getEnvApiKeyAsync()` alongside `getEnvApiKey()`.
- Use process-containment helpers only on child PIDs your integration owns. `containProcessTree()` returns `undefined` off Windows; release containment before closing on normal completion, or terminate before closing on cancellation.

## Private temp directories

`ensurePrivateTempDirAsync(...segments)` creates or reuses an account-private directory and returns its path. `assertPrivateDirectoryAsync(path)` verifies that `path` is a real directory owned by the current account that no other account can open, rejecting with `TempDirRefusedError` on security refusal. Filesystem errors such as `ENOENT` propagate unchanged, and relative paths resolve against the current working directory.

On Windows, the native module reads directory ownership and access lists directly, falling back to an asynchronous PowerShell check if unavailable. Prefer the asynchronous functions to wait for verification. Synchronous `ensurePrivateTempDir()` and `assertPrivateDirectory()` never wait. They accept directories already verified in this process. For other directories, they start background verification:

- `assertPrivateDirectory()` throws `TempDirRefusedError` with `its ownership is still being verified`.
- `ensurePrivateTempDir()` allocates a different private directory.

## Exports

`@bastani/atomic` exports the main SDK surface from the package root, plus dedicated subpath entry points:

| Entry point | Primary exports |
| --- | --- |
| `@bastani/atomic` | Session factories, `AgentSession`, `AgentSessionRuntime`, `ModelRuntime`, `SessionManager`, `SettingsManager`, `DefaultResourceLoader`, `workspace`, `decide`, `generateStructuredOutput`, `RpcClient`, `AgentTaskHost`, tool/extension factories, and typed error families |
| `@bastani/atomic/storage` | `openNodeSqliteDatabase`, `StorageProvider`, storage selections, path/claim helpers, and `StorageError` classes (also re-exported from root) |
| `@bastani/atomic/storage/testing` | `registerSqliteDatabaseConformance` conformance test suite for custom `SqliteDatabase` adapters |
| `@bastani/atomic/typebox` (`/*`) | Atomic's shared TypeBox instance so custom tool formats reach validation |
| `@bastani/atomic/rpc-entry` | Standalone Node.js entry script forcing `--mode rpc` for `RpcClient` subprocesses |

<AccordionGroup>
  <Accordion title="Sessions, runtime, models, and auth">
    ```typescript
    // Session factories, runtime, and output
    createAgentSession, createAgentSessionServices, createAgentSessionFromServices, createAgentSessionRuntime
    AgentSession, AgentSessionRuntime, CacheWarmer, CACHE_WARMING_MODES
    AgentSessionBusyError, isAgentSessionBusyError, NativeModuleUnavailableError
    createTranscript, type Transcript, type TranscriptOptions, type TranscriptPart
    type CreateAgentSessionOptions, type CreateAgentSessionResult

    // Releasing idle sessions and wake dispatcher
    AgentWakeDispatcher, agentWakeDispatcher, wakeKeyNamespace
    AgentRehydrateError, AgentReleaseConfigError
    isAgentRehydrateError, isAgentReleaseConfigError, isRetryableAgentRehydrateError
    isLocalOnlySessionStorage, serializeAgentRehydrateError, rehydrateAgentRehydrateError
    type ReleasedAgentSession, type ReleaseWhenIdleOptions, type AgentWake, type AgentWakeKind
    type AgentWakeHandler, type AgentWakeHandlerOptions, type AgentWakeSlot, type AgentWakeClock
    type AgentWakeTimer, type AgentWakeDispatcherOptions, type AgentWakeDispatcherStats, type AgentWakeFailureListener
    type AgentRehydrateErrorCode, type AgentRehydrateErrorFields, type AgentReleaseConfigSource
    type AgentSessionActivity, type SerializedAgentRehydrateError, type SerializedAgentErrorCause

    // Auth and models
    ModelRuntime, type CreateModelRuntimeOptions, type ModelRuntimeAuthOverrides, CredentialSynchronizationError
    AuthStorage, type AuthStorageBackend, FileAuthStorageBackend, InMemoryAuthStorageBackend, readStoredCredential
    ModelRegistry, NoUsableModelError, partitionByCredentials, createGatewayBindingFetch
    resolveAutoModel, resolveRestoredModelReference, resolveModelScopeFromModels, resolveModelScopeWithDiagnostics
    type ResolveModelScopeResult, type ModelScopeDiagnostic
    OAuthLoginTransactionError, OAuthRefreshRejectedError, isOAuthRefreshRejectedError
    GitHubCopilotError, GitHubCopilotAuthenticationError, GitHubCopilotContentFilterError
    GitHubCopilotEmptyResponseError, GitHubCopilotInvalidRequestError, GitHubCopilotModelUnavailableError
    GitHubCopilotPromptTooLargeError, GitHubCopilotQuotaExhaustedError, GitHubCopilotRateLimitError
    GitHubCopilotServiceUnavailableError, GitHubCopilotStreamEndedEarlyError, GitHubCopilotUnrecognizedResponseError
    LlamaServerError, LlamaServerRequestError, LlamaServerUnreachableError
    ```
  </Accordion>
  <Accordion title="Workspaces, Intercom, and event subscriptions">
    ```typescript
    // Workspaces
    workspace, bindSessionWorkspace, resolveWorkspace, restoreWorkspace
    workspaceChangeSet, publishPullRequest, acquireWorkspaceWriterLease, inheritWorkspace
    isWorkspace, isBoundWorkspace, assertWorkspace, workspaceSessionCwd, workspaceSessionCwdAsync
    WorkspaceError, WorkspaceConfigError, WorkspaceBindingError, WorkspaceRestoreError
    WorkspacePublicationError, WorkspaceSandboxError, WorkspaceTimeoutError
    isWorkspaceError, findWorkspaceError, isRetryableWorkspaceError, serializeWorkspaceError, rehydrateWorkspaceError
    isWorkspaceConfigError, isWorkspaceBindingError, isWorkspacePublicationError, isWorkspaceRestoreError
    isWorkspaceSandboxError, isWorkspaceTimeoutError

    // Worktree snapshots
    prepareSnapshotBase, initSnapshotWorktree
    saveSnapshot, restoreSnapshot, rollbackSnapshot, forkSnapshot
    listSnapshots, snapshotHead, snapshotStatus
    SnapshotError, isSnapshotError
    type PrepareSnapshotBaseResult, type SnapshotBaseSummary, type SnapshotBasePhase, type SnapshotBaseProgress

    // Intercom policies and errors
    IntercomPolicyError, MAX_INTERCOM_REACHABLE_GROUPS
    confinedIntercomChildGroup, readRuntimeIntercomGroup, RUNTIME_INTERCOM_GROUP_ENV
    type IntercomSessionOptions, type SessionIntercom
    IntercomBrokerError, IntercomBrokerProtocolError, IntercomBrokerStopTimeoutError
    IntercomBrokerSuccessorTimeoutError, IntercomBrokerUpgradeError
    isIntercomBrokerError, isIntercomBrokerProtocolError, isIntercomBrokerStopTimeoutError
    isIntercomBrokerSuccessorTimeoutError, isIntercomBrokerUpgradeError, isRetryableIntercomBrokerError
    serializeIntercomBrokerError, rehydrateIntercomBrokerError, type SerializedIntercomBrokerError
    IntercomRoutingError, IntercomRoutingChangedError, IntercomRoutingMismatchError
    IntercomRoutingTimeoutError, IntercomRoutingUnavailableError
    isIntercomRoutingError, isIntercomRoutingChangedError, isIntercomRoutingMismatchError
    isIntercomRoutingTimeoutError, isIntercomRoutingUnavailableError, isRetryableIntercomRoutingError
    ProjectGroupError, isProjectGroupError, type ProjectGroupErrorCode

    // Event subscriptions
    githubChecks, githubReviews, logTail, webhook, interval, publishEvent, openEventSubscription
    createWakeDispatcher, sharedWakeDispatcher
    type EventSource, type SubscriptionEvent, type Subscription, type SubscriptionStats
    type SessionEventChild, type SessionEventHandler, type SessionSubscribeOptions
    SubscriptionError, SubscriptionClosedError, SubscriptionConfigError, SubscriptionEventError
    EventSourceError, SubscriptionHandlerError, SubscriptionChildUnavailableError
    SubscriptionSetupError, SubscriptionSubscriberUnavailableError, SubscriptionRecordError, SubscriptionTimeoutError
    isSubscriptionError, isSubscriptionClosedError, isSubscriptionConfigError, isSubscriptionEventError
    isEventSourceError, isSubscriptionHandlerError, isSubscriptionChildUnavailableError
    isSubscriptionSetupError, isSubscriptionSubscriberUnavailableError, isSubscriptionRecordError, isSubscriptionTimeoutError
    isRetryableSubscriptionError, serializeSubscriptionError, deserializeSubscriptionError
    ```
  </Accordion>
  <Accordion title="Storage, session management, resume, and blueprints">
    ```typescript
    // Session management and claims
    SessionManager, SettingsManager, JsonlSessionStore, MemorySessionStore, SqlSessionStore, resolveSessionStore
    type SessionStorageOptions, claimSession, prepareSessionClaim, attachSessionClaim, SESSION_ALREADY_OPEN_EXIT_CODE
    SessionAlreadyOpenError, SessionConflictError, SessionDeletedError, SessionEntryError, SessionExistsError
    SessionFormatVersionError, SessionHistoryNotLoadedError, SessionIdError, SessionIdMismatchError
    SessionImportFileNotFoundError, SessionInvalidTextError, SessionInvalidTimestampError, SessionNotFoundError
    SessionOpenElsewhereError, SessionWorkUnsettledError, SettingsFileChangedError, JsonlStoragePoisonedError
    StorageTransferError, StorageImportIncompleteError
    MissingSessionCwdError, isMissingSessionCwdError, serializeMissingSessionCwdError
    rehydrateMissingSessionCwdError, isSerializedMissingSessionCwdError

    // Storage adapters, blobs, history, and StorageError family (also in @bastani/atomic/storage)
    openNodeSqliteDatabase, wrapNodeSqliteDatabase, sqliteFilePath, createSqliteDatabase
    getWriterQueueStats, getWriterQueueDegradation, DEFAULT_GROUP_COMMIT_HOLD_MS, type WriterQueueStats
    StorageProvider, type StorageSelection, type StorageOpenContext, type StorageAdapterModule
    type AdapterOptions, type SecretRef, type SessionStorageOption, type SessionStore
    loadStorageAdapter, resolveAdapterOptions, adapterOpenContext, storageSelectionKey
    secretFilePath, secretFilePathAsync, POSTGRES_ADAPTER_PACKAGE, LOCAL_SESSIONS_STORAGE, REDACTED_SECRET
    inMemorySecret, type InMemorySecretRef, getTeamProfile, isPostgresUrl
    selectStorage, selectStorageAsync, selectProcessStorage, selectProcessStorageAsync
    processSharedStorageSelection, processSharedStorageSelectionAsync, processStorageEnvironment, processStorageEnvironmentAsync
    configuredSecretRedactor, redactSecrets, switchToWriteAheadLog, validateStoragePrefix
    storageMigrationTable, assertStorageSchemaVersion, assertStoredSchemaVersion
    type SqliteDatabase, type SqliteDriver, type StorageDescriptor
    readSessionHistory, readSessionHistoryChunks, findInSessionHistory
    readSessionChildCatalog, readExpandedChildDetails, readSavedChildLaunch
    copySessionBlobs, assertSessionBlobStore, sessionBlobHashes, toolOutputUrl
    StorageError, StorageUnavailableError, StoreClosedError, StorageTransactionClosedError, StorageRollbackError
    StorageInvalidTextError, StorageSchemaVersionError, StoragePrefixError, StorageConfigError, StorageAdapterLoadError
    StorageOutcomeUnknownError, StoragePayloadTooLargeError, StorageWriteLockTimeoutError, StorageUnsupportedOperationError
    StorageWriterQueueDegradedError, StorageWriterQueueUnusableError, StorageTransientError, SessionBlobError, SessionSpillError
    TeamProfileError, TeamProfileTimeoutError, TeamProfileConfigError
    isStorageError, isStorageConfigError, isStorageWriteLockTimeoutError, isStorageUnsupportedOperationError
    isStorageWriterQueueDegradedError, isStorageWriterQueueUnusableError, isStorageTransientError
    isSessionBlobError, isSessionSpillError, isStorageResponseRefusal, findStorageWriteLockTimeoutError, isRetryableStorageError
    isTeamProfileError, isTeamProfileTimeoutError, isTeamProfileConfigError, isRetryableTeamProfileError
    serializeStorageError, rehydrateStorageError, serializeTeamError, rehydrateTeamError
    describeStorageError, describeStorageFailure

    // Resume and blueprint errors
    ResumeError, ResumeNotFoundError, ResumePreconditionError, ResumeCatalogUnavailableError, ResumeCatalogTimeoutError
    isResumeError, findResumeError, isRetryableResumeError, serializeResumeError, rehydrateResumeError
    BlueprintError, BlueprintInvalidError, BlueprintStepFailedError, BlueprintStepTimedOutError
    BlueprintUsesUnsupportedError, BlueprintBuildFailedError
    isBlueprintError, findBlueprintError, serializeBlueprintError, rehydrateBlueprintError
    ```
  </Accordion>
  <Accordion title="Structured decisions, compaction, and session start errors">
    ```typescript
    // Structured decisions and structured_output
    decide, generateStructuredOutput, STRUCTURED_OUTPUT_TOOL_NAME
    createStructuredOutputTool, createStructuredOutputCapture
    type DecisionRequest, type DecisionResult, type DecisionQuestion, type DecisionQuestions
    type DecisionChoiceQuestion, type DecisionBoolQuestion, type DecisionScoreQuestion
    type DecisionAnswers, type DecisionChoiceAnswer, type DecisionBoolAnswer, type DecisionScoreAnswer, type DecisionSource
    type StructuredOutputCapture, type StructuredOutputToolOptions, type StructuredOutputRequest, type StructuredOutputResult
    DecisionError, DecisionConfigError, DecisionRequestError, DecisionModelUnavailableError
    DecisionTimeoutError, DecisionOutputError, DecisionProviderError
    isDecisionError, isDecisionConfigError, isDecisionRequestError, isDecisionModelUnavailableError
    isDecisionTimeoutError, isDecisionOutputError, isDecisionProviderError
    findDecisionError, isRetryableDecisionError, serializeDecisionError, parseSerializedDecisionError, rehydrateDecisionError

    // Compaction and custom compactor models
    type CompactorModel, type CompactorApi
    type ProviderCompactorModelConfig, type ProviderChatModelConfig, type ProviderClassifierModelConfig, type ProviderImageModelConfig
    type CompactorRequest, type CompactorMessage, type CompactionModelSelection, type CompactionModelKind
    CompactionError, CompactionConfigError, CompactionCancelledError, CompactionStateError, CompactorFailure
    isCompactionError, isCompactionConfigError, isCompactionCancelledError, isCompactionStateError, isCompactorFailure
    findCompactionError, isRetryableCompactionError, serializeCompactionError, parseSerializedCompactionError, rehydrateCompactionError
    requestCompactorOutput, buildCompactorMessages, classifyCompactionModel, resolveCompactionModel
    estimateTextTokens, wrapLongLines, COMPACTOR_REQUEST_TIMEOUT_MS

    // Session start errors
    SessionStartError, SessionStartTimeoutError, SessionStartConfigError
    isSessionStartError, isSessionStartTimeoutError, isSessionStartConfigError
    findSessionStartError, isRetryableSessionStartError, serializeSessionStartError, rehydrateSessionStartError
    parseSessionStartTimeoutMs, MAX_SESSION_START_TIMEOUT_MS
    ```
  </Accordion>
  <Accordion title="Tools, extensions, task supervision, Git, and debug">
    ```typescript
    // Resource loading, extensions, and bundled factories
    DefaultResourceLoader, type ResourceLoader, createEventBus, defineTool
    updateMcpServerConfig, updateMcpServerConfigAsync, type McpServerConfig, type McpServerContribution
    createCodemodeExtension, createCodemodeTool, createCodemodeToolDefinition, createCodemodeDescription
    createToolSearchExtension, createToolSearchToolDefinition, createMcpExtension, McpOAuthCredentialStore
    CONFIG_DIR_NAME, getAgentDir, getPackageDir, getReadmePath, getDocsPath, getExamplesPath
    generateDiffString, generateUnifiedPatch, type EditDiffResult
    type ExtensionFactory, type ExtensionAPI, type ToolDefinition, type Skill, type PromptTemplate, type Tool

    // Tool factories and shell/file tool errors
    createCodingTools, createReadOnlyTools
    createReadTool, createBashTool, createPowerShellTool, createKillTool
    createEditTool, createWriteTool, createSearchTool, createFindTool, createLsTool
    ShellToolError, ShellTimeoutError, isShellToolError, isShellTimeoutError, rehydrateShellToolError
    EditToolError, EditInputError, EditMatchError, EditTargetError, WriteSelectorError, FileToolAbortedError
    isEditToolError, isEditInputError, isEditMatchError, isEditTargetError, isWriteSelectorError, isFileToolAbortedError
    serializeFileToolError, rehydrateEditToolError, rehydrateWriteSelectorError

    // Task supervision, held prompts, and detachable tool calls
    AgentTaskHost, type AgentTaskHostBinding, type AgentTaskRunnerFactory
    OwnerTaskStore, bindOwnerTaskStore, getOwnerTaskStore, getOwnerTaskSession
    scopedBackgroundTasks, sessionTasks, belongsToSession, ownerTaskViewSource, bindTaskResumer, type TaskViewSource
    heldPrompts, watchHeldPromptAttention, isHeldPromptInput, isPresentationHostInput, routeNamesPrompt
    type HeldPrompt, type HeldPrompts
    TaskCleanupError, TaskCleanupAdmissionTimeoutError, isTaskCleanupError, isTaskCleanupAdmissionTimeoutError
    isRetryableTaskError, rehydrateTaskCleanupError
    FINISHED_TASK_RETENTION, TaskEvictedError, isTaskEvictedError, findTaskEvictedError, rehydrateTaskEvictedError
    TaskToolError, isTaskToolError, rehydrateTaskToolError
    TaskMessageError, TaskMessageTimeoutError, isTaskMessageError, isTaskMessageTimeoutError
    findTaskMessageError, isRetryableTaskMessageError, rehydrateTaskMessageError
    ToolDetachmentError, isToolDetachmentError, findToolDetachmentError, deserializeToolDetachmentError
    MAX_TOOL_DETACHMENT_AFTER_MS, markToolCallReadyForDetachment, toolCallNeedsDetachmentHandoff

    // Git resolution, managed tools, private temp dirs, and debug output
    resolveGit, resolveGitSync, resolveInstalledGit, getGitStatus, getGitStatusAsync, GIT_MINIMUM_VERSION
    GitProvisionError, GitUnavailableError, GitProvisionTimeoutError, GitProvisionConfigError
    isGitProvisionError, isGitUnavailableError, isGitProvisionTimeoutError, isGitProvisionConfigError
    findGitProvisionError, isRetryableGitProvisionError, rehydrateGitProvisionError
    ManagedToolError, ManagedToolDownloadError, ManagedToolTimeoutError
    isManagedToolError, isManagedToolDownloadError, isManagedToolTimeoutError, isRetryableManagedToolError
    ensurePrivateTempDirAsync, assertPrivateDirectoryAsync, ensurePrivateTempDir, assertPrivateDirectory, TempDirRefusedError
    isDebugEnabled, reportDebug, reportDebugAsync, appendDebugRecord, appendDebugRecordAsync, flushDebugLog
    DEBUG_AREA_VARIABLES, getDebugLogFailure, setDebugSetting, onDebugSettingChange
    DebugError, DebugLogUnwritableError, DebugConfigError, isDebugError, isDebugLogUnwritableError, isDebugConfigError
    serializeDebugError, rehydrateDebugError
    ```
  </Accordion>
</AccordionGroup>

For extension types, see [Extensions](/extensions) for the full API.

## Owner-bound task supervisor

For trusted custom hosts, the package exports `AgentTaskHost` and its integration types rather than the raw native supervisor. Instantiate `new AgentTaskHost(binding)` with a host-owned `scope` (`{ kind: "session", sessionId }`) and a mandatory `authorizeLaunch` guard (call `host.updateBinding(binding)` to update callbacks without changing native identity). Never accept ownership or authorization from model input or reconstruct a lease from a task ID or saved history.

Supervisor operations return a discriminated `Result<T, E>` union (`{ ok: true; value: T } | { ok: false; error: E }`, where failures carry `{ code, message }`), and task waits yield a `WaitOutcome`:

- `{ kind: "settled"; taskId; result }`: the task finished before the wait budget elapsed.
- `{ kind: "yielded"; taskId; waitId; reason }`: the observation returned while the task kept running (`reason` is `"explicit"`, `"default-background"`, `"elapsed"`, `"intercom-coordination"`, or `"input-needed"`).

`host.startAgentTask(intent, operation, runnerFactory)` returns `Promise<Result<{ taskId, lease }, StartFailure>>` after setup. The factory receives the original `AbortSignal`, reference, and `reportActivity` context, and returns separate `result` and `cleanup` promises (report cleanup only after it is confirmed). Replaying the same operation reuses execution without calling another factory.

Use `observeAgentLaunch(taskId, policy?)`, `waitForTask`, `resolveTask`, `cancelTask`, `watchOwnerTasks`, and `close(cause)` on `AgentTaskHost`:

- `observeAgentLaunch()` returns after it is registered, yielding with reason `"explicit"` for `{ kind: "background" }` and `"default-background"` without a policy (subagents run in the background).
- `waitForTask(taskId, budgetMs?, onRegistered?, signal?)` waits up to `budgetMs` (or the owner's agent budget if omitted); aborting `signal` ends the wait immediately with `{ ok: false, error: { code: "ObserverCancelled", message } }`.
- Yielding or cancelling an observation does not stop execution. Cancellation and cleanup failures stay observable, and `host.close(cause)` stays pending until runners acknowledge cleanup.

### Finished task retention and eviction

An owner keeps its 256 most recently finished tasks (`FINISHED_TASK_RETENTION`), counting a task as finished when both its result settles and its cleanup is reaped:

- Queued, running, stopping, quarantined-cleanup, and failed-cleanup tasks are never evicted.
- Beyond 256 finished tasks, the oldest finished task is evicted, emitting `task-evicted` on `watchOwnerTasks` and omitting it from later snapshots.
- While open or closing, a finished task is evicted only after live owner subscriptions have drained it. Reading records with `host.taskRecords(ids?)` does not hold tasks back. Atomic sessions also hold each finished task until its completion notice is delivered.
- Holds count only while an owner has at most 1,024 finished tasks. Past that, the oldest finished task is evicted even while held, so notices that are never delivered cannot keep records and output files. Atomic still delivers such a notice, built from its saved result.
- Custom hosts can hold and release finished records with `retainTaskRecord(taskId)` and `releaseTaskRecord(taskId)` on `AgentTaskHost`. Hold from `onTaskSettled` if needed, because `retainTaskRecord` returns `{ ok: false, error: { code: "TaskEvicted", ... } }` after a task is evicted.
- When `host.close(cause)` runs, newly settled tasks stay available until `onTaskSettled` finishes for all of them. Then the close trims the closed owner to its 256 most recent finished tasks. Before it stops, it sends subscriptions the final retained set.
- Only the owner closed last keeps its finished tasks. When another owner in the same process closes, Atomic evicts the earlier closed owner's finished tasks and deletes their shell output files.
- A subscription takes a full snapshot only when events of its own owner fell out of the supervisor's bounded event journal. Other owners' activity does not make it read every record again.
- A settled wait registered before eviction still returns its outcome. Operation replay reuses a task only while it is retained; afterward the same operation starts a new task.

`resolveTask`, `waitForTask`, `cancelTask`, `retainTaskRecord`, and output reads for an evicted task fail with `TaskEvicted` (carrying the `TaskEvictedError` message). The `wait` and `kill` tools throw `TaskToolError` with code `TaskEvicted` and a `TaskEvictedError` `cause`.

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `TaskEvictedError` | `task_evicted` | A task ID or lease names an evicted finished task (`retryable: false`). | `taskId`, `retainedFinishedTasks`, `hint` | Use the result already reported in the conversation; subagent transcripts remain in their saved sessions. |
| `TaskToolError` | `UnknownTask`, `ScopeMismatch`, `TaskEvicted`, `OwnerClosed`, `EnvironmentClosing`, `ObserverCancelled`, `OutputUnavailable`, `CleanupFailed`, `StaleGeneration` | A shell `wait` or `kill` failed (unknown, foreign, or evicted ID; closed owner; shutdown; cancelled wait; unreadable output or unconfirmed stop; concurrent list change). Only `StaleGeneration` is `retryable`. | `fields.taskId`, `hint` (absent for `EnvironmentClosing`), `retryable`, `cause` (`TaskEvictedError` for `TaskEvicted`) | Follow `hint`: run `/tasks`, re-run the command for a closed owner, or retry `StaleGeneration`. |

Use `isTaskToolError(value)` and `rehydrateTaskToolError(value)` to inspect and restore serialized `TaskToolError` payloads (such as a detached shell wait's `details.error`). Use `isTaskEvictedError(value)`, `findTaskEvictedError(error)` (searches up to 8 cause links), and `rehydrateTaskEvictedError(value)` for `TaskEvictedError`. Both rehydrators return `undefined` when required fields are missing or invalid.

### Supervised command SDK

For shell integration, use the exported Bash and PowerShell factories with a trusted `taskOwner` binding. Execution timeout and observation budget are separate. The automatic command wait is normally 10,000 ms; `until-settled` waits for completion. A shell command that prints nothing holds its [shell command slot](/background-tasks#shell-command-slots) for as long as the automatic command wait, or for 10,000 ms under `until-settled`. A yielded command remains owned, and later waits can read retained output with explicit omission markers.

Without a supported owner, explicit background execution is refused. Native Windows legacy WSL `bash.exe` is not supported for owned commands; run Atomic inside WSL instead. See [Waiting for existing shell tasks](#waiting-for-existing-shell-tasks), [Background tasks](/background-tasks), and [Background tasks reference](/background-tasks/reference) for caller usage.

### Session-local task prompts

`heldPrompts()` returns the process-local `HeldPrompts` registry used by interactive task views. A `HeldPrompt` has `sessionId`, `promptId`, `kind`, `question`, `title`, and `createdAt`, plus the applicable `message`, `choices`, `placeholder`, `initial`, or questionnaire `params`. Timed dialogs also carry an absolute `expiresAt` timestamp in milliseconds. Held prompts do not persist across restarts.

- `current(sessionId)`: reads that session's first pending prompt (concurrent requests queue in arrival order).
- `subscribe(listener)`: calls `listener(sessionId)` when that session's queue changes and returns an unsubscribe function.
- `answer({ sessionId, promptId }, { value })`: returns `{ ok: true }` only for the current matching prompt and a valid `HeldPromptValue`. Valid values are booleans for confirmations, literal labels for selections, strings for text dialogs, and `QuestionnaireResult` for questionnaires. Refused answers return `{ ok: false, reason }` without settling the prompt.
- `cancel({ sessionId, promptId })`: cancels only the current matching prompt and never approves a confirmation.
- `isCurrent(route)` and `routeNamesPrompt(route, prompt)`: verify both identities before answering.
- `hold(prompt, signal, cancelValue)`: enqueues a prompt and awaits its validated answer, adding `createdAt`. Aborting `signal` removes the request even while queued; the adapter owns timeout cancellation.

`HeldPromptKind`, `HeldPromptAnswer`, `HeldPromptResult`, and `HeldPrompts` are exported types. Discard unsent form state when a prompt is no longer current.

- `watchHeldPromptAttention(sessionId, report, ownerSessionId?)`: reports the current prompt as task `input-needed` activity and returns a stop function. For nested tasks, pass the launching session's ID so its active watcher also reports the prompt. The answer route keeps the asking session's ID and prompt ID.
- `isHeldPromptInput(input)` and `isPresentationHostInput(input)`: distinguish Atomic's held-prompt adapter and presentation fallback adapter from explicit SDK `humanInput` adapters.

Only Atomic's interactive hosts with a task inspector hold child prompts automatically. Plain RPC and SDK `uiContext` hosts continue presenting dialogs directly; custom hosts needing session-local forms should supply `humanInput` and route by `HostInputOptions.sessionId`.

### Task transcript references {#task-transcript-references}

Task inspectors show references to the bound child conversation:

- Prompts, responses, and provider errors.
- Thinking blocks, and tool calls and results.
- Shell commands and output.
- Compaction boundaries and branch summaries.
- Displayed extension messages.

Model-only custom messages and non-rendered entries are excluded. Unbound or empty histories report `Transcript unavailable`, and saved history grants no authority to restart or control a task.

#### Steer and pause agent tasks {#steering-and-pausing-agent-tasks}

`TaskViewSource` exposes optional methods for sending messages to, clearing queues on, and pausing or resuming running agent tasks:

- **`TaskViewSource.sendTaskMessage(id, text, lane?)`:** Delivers typed text directly to an agent task's session on `lane` (`"steer"` default or `"followUp"`, `TaskMessageLane`). While busy, text waits in the task's queue and is delivered raw at that lane's boundary; idle tasks start a turn, and finished subagents resume. Resolves after the session accepts the text.
- **`TaskViewSource.clearTaskQueue(id)`:** Removes queued typed messages (`QueuedTaskMessages`: `{ steering, followUp }`) for the editor without removing messages from other agents.
- **`TaskViewSource.pauseTask(id)` and `resumeTask(id)`:** `pauseTask(id)` interrupts the active turn of the task, as `Esc` does in a subagent chat. It returns removed typed messages, and an optional `warning` if Atomic could not save the pause state. It holds remaining queued work until `resumeTask(id)` releases the queue before the next prompt.

Failures reject with `TaskMessageError` (or `TaskMessageTimeoutError`):

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `TaskMessageError` | `task-unavailable` | ID names no task held by the view (`retryable: false`). | `taskId`, `hint` | Run `/tasks` to list current tasks. |
| `TaskMessageError` | `messages-unsupported` | Task cannot receive typed messages (for example, a shell task; `retryable: false`). | `taskId`, `hint` | Send messages only to agent tasks that accept typed input. |
| `TaskMessageError` | `delivery-refused` | Task session did not accept the message (`retryable: true`). | `taskId`, `hint`, `target?`, `detail?` | Verify the agent is still available, then retry. |
| `TaskMessageTimeoutError` | `delivery-unconfirmed` | Session did not confirm within `timeoutMs` (`retryable: false`; message may still arrive). | `taskId`, `target`, `timeoutMs`, `elapsedMs`, `phase` (`delivery-acknowledgement`), `hint` | Check the transcript before resending. |
| `TaskMessageError` | `delivery-unconfirmed` | Channel threw or dropped without confirming (`retryable: false`; message may have arrived). | `taskId`, `target?`, `detail`, `hint`, `cause?` | Check the transcript before resending. |

Use `isTaskMessageError(value)`, `isTaskMessageTimeoutError(value)`, `findTaskMessageError(error)`, `isRetryableTaskMessageError(error)`, and `rehydrateTaskMessageError(value)` (restoring from `toJSON()`, or returning `undefined` for invalid payloads).
