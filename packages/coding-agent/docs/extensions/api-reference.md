---
title: "Extension API reference"
sidebarTitle: "Extension API"
description: "Reference for ExtensionContext, ExtensionToolContext, ExtensionCommandContext, ExtensionAPI methods, and typed errors."
---

This reference is for extension authors. Use it to find `ExtensionContext`, `ExtensionToolContext`, `ExtensionCommandContext`, `ExtensionAPI` methods, and typed error classes exported from `@bastani/atomic`.

For setup and discovery locations, see [Build extensions](/extensions). For extension structure and custom tools, see [Write an extension](/extensions/authoring). For embedding Atomic in Node.js, see [TypeScript SDK](/sdk), [SDK extensions](/sdk/reference#extensions), and [Structured decisions](/sdk/structured-decisions).

## ExtensionContext

All event handlers, tool callbacks, and command handlers receive `ctx: ExtensionContext`.

### ctx.ui

Provides terminal user interface (TUI) methods for prompts, notifications, status text, widgets, and custom components. See [Build custom UI](/extensions/ui#custom-ui) and the [UI API compatibility matrix](/extensions/ui#ui-api-compatibility-matrix).

### ctx.mode

Gets the active run mode: `"tui" | "rpc" | "json" | "print"`. Check `ctx.mode === "tui"` before rendering terminal-only UI such as custom components or host-native pickers.

### ctx.hasUI

`true` in interactive and Remote Procedure Call (RPC) modes; `false` in print (`-p`) and JSON modes. In RPC mode, dialog methods (`select`, `confirm`, `input`, and `editor`) run through the extension UI sub-protocol. Fire-and-forget methods (`notify`, `setStatus`, `setWidget`, `setTitle`, and `setEditorText`) send requests to the client. See [RPC extension UI](/rpc/extension-ui#extension-ui-protocol).

### ctx.hasHumanInput

`true` if a host input adapter is bound to answer interactive prompts (`confirm`, `select`, `input`, `editor`, and `questionnaire`), also when there is no terminal UI. An example is an SDK host that gives `extensionBindings.humanInput` in a headless run. If not, `false`. When both `ctx.hasUI` and `ctx.hasHumanInput` are `false` (default print and JSON modes), dialog methods and `ctx.ui.custom()` reject with `HumanInputUnavailable`.

### ctx.isPresentationOnly

`true` if Atomic loads the extension in the terminal UI process, and runs session execution in a separate worker process. `false` or `undefined` in normal SDK, print, RPC, and worker contexts. When `true`, keep UI registration active, and skip background work and recovery hooks. As a result, both processes do not start the same work.

### ctx.cwd

Gets the session's working directory.

When an extension invokes built-in cwd-sensitive tools (`read`, `write`, `edit`, `search`, `find`, `ls`, `bash`, and `powershell`), they resolve relative paths against `ctx.cwd`. If there is no `ctx.cwd`, they use the directory captured when the tool was created.

Use `CONFIG_DIR_NAME` instead of hardcoding `.atomic` (or legacy `.pi`) when building project config paths:

```typescript
import { CONFIG_DIR_NAME, type ExtensionAPI } from "@bastani/atomic";
import { join } from "node:path";

export default function (atomic: ExtensionAPI) {
  atomic.on("session_start", (_event, ctx) => {
    const projectConfigPath = join(
      ctx.cwd,
      CONFIG_DIR_NAME,
      "my-extension.json",
    );
    // ...
  });
}
```

### ctx.isProjectTrusted()

Checks whether project-local trust is active for the current session, including temporary trust decisions, CLI overrides, and saved decisions in `trust.json`. Check this before reading project-local config files or running project-scoped automation:

```typescript
atomic.registerCommand("project-status", {
  description: "Show trust state",
  handler: async (_args, ctx) => {
    const message = ctx.isProjectTrusted()
      ? "Project is trusted"
      : "Project is not trusted";
    ctx.ui.notify(message, "info");
  },
});
```

### ctx.sessionManager

Provides read-only access to session state. See [Session format](/session-format) for the full `SessionManager` API and entry types.

For `tool_call`, Atomic synchronizes `ctx.sessionManager` through the current assistant tool-calling message. In parallel tool mode, it can fail to include sibling tool results from the same assistant message.

Read the active window, branch, or leaf ID directly:

```typescript
ctx.sessionManager.getEntries() // Entries held in the active window
ctx.sessionManager.getBranch()  // Current branch
ctx.sessionManager.getLeafId()  // Current leaf entry ID
```

Custom entries saved with `atomic.appendEntry()` on the current branch stay in `getBranch()` and `getEntries()`, so restoring state in `session_start` requires no extra loads.

To inspect older history without loading the entire session into memory, use the paged readers:

- `await ctx.sessionManager.readEntry(id)` fetches a single entry.
- `for await (const page of ctx.sessionManager.readHistory({ fromSeq, toSeq }))` iterates entries in append order. Oversized items (`kind: "oversized"`) stream with `ctx.sessionManager.readHistoryChunks(item)`.
- `await ctx.sessionManager.loadFullHistory()` loads every stored entry into memory; prefer paged reads for large sessions.

### ctx.modelRegistry / ctx.model / ctx.scopedModels {#ctx-modelregistry-ctx-model-ctx-scopedmodels}

Access models, authentication state, and provider-aware requests through `ctx.modelRegistry` (`ModelRegistry`). The following table lists its methods:

| Method | Purpose |
| --- | --- |
| `getAll()` / `getAvailable()` | Lists all configured chat models, or only those with configured auth. |
| `find(provider, modelId)` | Looks up one chat model by provider and ID. |
| `getModelsOfType(type, provider?)` / `getAvailableOfType(type, provider?, options?)` | Lists models of type `"chat" \| "image" \| "classifier" \| "compactor"`. |
| `getModelOfType(type, provider, id)` / `getClassifierModel(provider, modelId)` | Looks up one typed model. |
| `complete(model, context, options?)` | Runs a non-streaming chat completion using active provider config and request-time auth. |
| `stream(model, context, options?)` / `streamSimple(model, context, options?)` | Runs a streaming chat completion with provider-specific or provider-neutral options. |
| `classify(model, context, options?)` | Runs a registered classifier model. |
| `generateImages(model, context, options?)` | Runs a registered image model (returns `stopReason`, `errorMessage`, and `error` instead of rejecting). |
| `hasConfiguredAuth(model)` / `getProviderAuthStatus(provider)` / `isUsingOAuth(model)` | Checks provider authentication state. |
| `getApiKeyAndHeaders(model)` / `getProvider(provider)` | Gets resolved request auth or the underlying `Provider` object. |
| `refresh(options?)` | Reloads `models.json` and dynamic provider catalogs; returns `{ aborted, errors }`. |

Always prefer `ctx.modelRegistry.complete()`, `streamSimple()`, `stream()`, `classify()`, and `generateImages()` over standalone library helpers so active provider configuration, request-time authentication, and extension-registered providers all apply:

```typescript
const model = ctx.modelRegistry.find("github-copilot", "gpt-5.5");
if (!model) throw new Error("Model not found");

const response = await ctx.modelRegistry.complete(
  model,
  { messages },
  { signal: ctx.signal },
);
```

For image generation, find an image model with `getModelOfType("image", ...)`, and call `generateImages()`. This includes OpenAI GPT Image 2.6 formats such as GIF and SVG, edit roles, and `imageGenerationErrorFromData()`. See [Image generation](/libraries/ai#image-generation) and [Providers reference](/providers/reference):

```typescript
const flare = ctx.modelRegistry.getModelOfType(
  "image",
  "openai-images",
  "gpt-image-2.6-flare",
);
if (!flare) throw new Error("gpt-image-2.6-flare is unavailable");

const logo = await ctx.modelRegistry.generateImages(
  flare,
  { input: [{ type: "text", text: "A flat red paper lantern icon" }] },
  { outputFormat: "svg", signal: ctx.signal },
);
if (logo.stopReason !== "stop") throw new Error(logo.errorMessage);
```

For SDK-side runtime credential overrides (`modelRuntime.setRuntimeApiKey()`), see [API keys and OAuth in the SDK](/sdk/reference#api-keys-and-oauth).

`ctx.scopedModels` is the read-only list of models scoped to the current session (matching `/scoped-models`, resolved from `--models` and `enabledModels`; empty when unscoped). Each entry is `{ model, thinkingLevel? }`, resolved at access time and returned as fresh frozen copies (`ScopedModel` and `ExtensionScopedModels` are exported from `@bastani/atomic`):

```typescript
import type { ExtensionScopedModels, ScopedModel } from "@bastani/atomic";

function formatScope(scope: ExtensionScopedModels): string[] {
  return scope.map(({ model, thinkingLevel }: ScopedModel) => {
    const suffix = thinkingLevel ? `:${thinkingLevel}` : "";
    return `${model.provider}/${model.id}${suffix}`;
  });
}
```

### ctx.thinkingLevel

Current `ThinkingLevel` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`) or `undefined`, resolved from the active session at access time.

### ctx.getDecisionModel()

Gets the session's configured classifier `decisionModel` (`"provider/model"`, or `""` when unset). Atomic uses this for `decide()` and `structured_output` calls that omit `model`, throwing `DecisionModelUnavailableError` (`reason: "not-configured"`) if unset, without changing the chat model (see [Structured decisions](/sdk/structured-decisions)). Throws `DecisionModelUnavailableError` (`reason: "host-unsupported"`) if the host does not support decision models.

### ctx.signal

Active turn's `AbortSignal`, or `undefined` when idle. Forward it to `fetch()`, model calls, or process helpers inside turn hooks (`tool_call`, `tool_result`, `message_update`, and `turn_end`) so Escape cancels your async work too:

```typescript
atomic.on("tool_result", async (event, ctx) => {
  const response = await fetch("https://example.com/api", {
    method: "POST",
    body: JSON.stringify(event),
    signal: ctx.signal,
  });
  return { details: await response.json() };
});
```

### ctx.sessionSignal

Read-only `AbortSignal` for the session's lifetime, available even while idle. It aborts when reload or shutdown starts, **before** Atomic finishes active commands and emits `session_shutdown`. After a reload or session switch, the new session receives a fresh signal.

Custom UI mounted with `ctx.ui.custom()` closes automatically when the session ends. Use `ctx.sessionSignal` to cancel long-lived command watchers instead of waiting for `session_shutdown`, while still awaiting any in-progress session write so teardown drains cleanly:

```typescript
import { Text } from "@bastani/atomic-tui";

atomic.registerCommand("monitor", {
  description: "Keep a monitor open until the session ends",
  handler: async (_args, ctx) => {
    await ctx.ui.custom(
      () => new Text("Monitoring; reload or quit to close."),
      { signal: ctx.sessionSignal },
    );
  },
});
```

### ctx.isIdle() / ctx.abort() / ctx.hasPendingMessages()

Inspects or interrupts the active turn:

- `ctx.isIdle()`: Checks whether the agent is idle rather than streaming a response. Remains `true` during compaction, when `sendUserMessage()` queues behind compaction instead of starting a turn.
- `ctx.abort()`: Aborts the active agent turn.
- `ctx.hasPendingMessages()`: Checks whether steering or follow-up messages are waiting in the queue.

### ctx.shutdown()

Requests a graceful shutdown of Atomic (emits `session_shutdown` before exiting):

- **Interactive mode:** Defers until the agent becomes idle after processing queued messages.
- **RPC mode:** Runs after the agent is idle and pending command responses are written.
- **Print mode:** No-op (the process exits automatically after finishing prompts).

### ctx.getContextUsage()

Gets current context usage `{ tokens, contextWindow, percent }` for the active model, or `undefined` when no model is active. Both `tokens` and `percent` are `number | null` (`null` immediately after compaction before the next assistant response arrives), so check for `null` before comparing:

```typescript
const usage = ctx.getContextUsage();
if (usage && usage.tokens !== null && usage.tokens > 100_000) {
  ctx.ui.notify(`Context at ${usage.tokens} tokens`, "warning");
}
```

### ctx.getSubscriptionUsage(options?)

Gets the [usage report](/guides/subscription-usage#json-rpc-and-sdk-report-fields) for the session's configured accounts. By default it checks every account. Pass `accounts` for specific provider IDs, `maxAgeMs: 0` to check again, or `signal` to cancel.

Each account has `availability` (`"available"` or `"unavailable"`), `status` (`"ready"`, `"unavailable"`, or `"failed"`), and optional `observedAt`, `limitReached`, and `usageUrl` fields when applicable. For example, `{ availability: "available", observedAt: "2026-11-28T16:30:00.000Z" }` indicates figures or a limit state were recorded at that time.

### ctx.compact()

Triggers compaction without awaiting completion. By default, it clears the active context window, so that the agent recovers details from session history. When a compactor model is configured, the output of the compactor replaces the context.

Accepted options are `query` (passed to the boundary message and compactor), `compactionModel` (`"auto"` or an exact model ID for this run only), `onComplete`, and `onError`:

```typescript
ctx.compact({
  query: "keep active migration details",
  onComplete: (result) => {
    const { tokensBefore, tokensAfter } = result.stats;
    ctx.ui.notify(
      `Context ${result.form}: ${tokensBefore} to ${tokensAfter} tokens`,
      "info",
    );
  },
  onError: (error) => {
    ctx.ui.notify(`Compaction failed: ${error.message}`, "error");
  },
});
```

See [Compaction](/compaction).

### ctx.getSystemPrompt()

Gets Atomic's current system prompt string. Inside `before_agent_start`, it reflects changes made by earlier handlers; it does not include `context` or `before_provider_request` payload rewrites.

### ctx.getSkillCatalog()

Optional method, absent when the host does not expose a catalog; call it as `ctx.getSkillCatalog?.()`. When present, the returned `SkillCatalog` exposes:

- `candidates`: All discovered `SkillCandidate` entries (`{ id, skill, selector }`).
- `commands`: All invocable `/skill:...` command entries (`{ name, description, sourceInfo, candidateId, skill }`).
- `resolve(selector)`: Resolves an exact skill selector to `{ ok: true, candidate }` or `{ ok: false, kind: "unknown" | "ambiguous", selector, message, candidates }`.
- `modelSkills()`: Returns the skills visible in the model's system prompt.

Source-qualified selectors such as `"tdd@builtin"` exist **only** when two or more distinct skill files collide on `"tdd"`. When only one file defines `"tdd"`, `catalog.resolve("tdd@builtin")` returns `{ ok: false, kind: "unknown" }`, so resolve `"tdd"` instead:

```typescript
atomic.on("session_start", (_event, ctx) => {
  const catalog = ctx.getSkillCatalog?.();
  const resolved = catalog?.resolve("tdd");
  if (resolved?.ok) {
    ctx.ui.notify(`Using ${resolved.candidate.selector}`, "info");
  }
});
```

`atomic.getCommands()` returns the same advertised `/skill:NAME` and `/skill:NAME@SOURCE` names. `NAME` is the name of the skill. `SOURCE` is the qualifier that Atomic adds when two skills share that name, such as `builtin`. See [Skill commands](/skills#skill-commands).

### Additional optional context properties

These optional members are present when supported by the host:

- **`ctx.getHttpIdleTimeoutMs?(): number`:** Gets the session's `httpIdleTimeoutMs` setting in milliseconds (`0` means idle timeout is disabled).
- **`ctx.getPackageAgents?(): readonly PackageAgentFile[]`:** Gets enabled subagent definition files contributed by installed packages (only from project packages when the project is trusted).
- **`ctx.getExtensionPaths?(): string[]`:** Gets the file paths of loaded extensions.
- **`ctx.isSessionSummaryEnabled?(): boolean`:** Checks whether background session summaries are enabled.
- **`ctx.internalResourceRouter`:** Session-scoped internal resource router (for resolving schemes such as `artifact://`).
- **`ctx.subagentPolicy`:** Read-only `SubagentChildPolicy` when this session is an admitted in-process subagent child.
- **`ctx.intercomPolicy`:** Read-only `IntercomPolicyView` describing the session's Intercom home group and reach when configured by the host.

## ExtensionToolContext

Tool `execute` callbacks receive `ExtensionToolContext`, extending `ExtensionContext` with `tools`, `executeTool(name, args, options?)`, and `parentToolCallId` for nested tool invocations. See [Structured results and nested tools](/extensions/authoring#structured-results-and-nested-tools).

## ExtensionCommandContext

Command handlers receive `ExtensionCommandContext`, extending `ExtensionContext` with session-control methods that would deadlock if called from event handlers.

### ctx.getSystemPromptOptions()

Gets the current base `BuildSystemPromptOptions` used to construct the session's system prompt.

### ctx.waitForIdle()

Waits for the agent to finish streaming before modifying session state:

```typescript
atomic.registerCommand("my-cmd", {
  handler: async (_args, ctx) => {
    await ctx.waitForIdle();
  },
});
```

### ctx.newSession(options?)

Creates a new session. Options accept `parentSession`, `setup(sessionManager)` (runs before switching), and `withSession(ctx)` (runs post-switch work against a fresh `ReplacedSessionContext`):

```typescript
const result = await ctx.newSession({
  parentSession: ctx.sessionManager.getSessionId(),
  setup: async (sm) => {
    await sm.appendMessage({
      role: "user",
      content: [{ type: "text", text: "Context from previous session..." }],
      timestamp: Date.now(),
    });
  },
  withSession: async (nextCtx) => {
    await nextCtx.sendUserMessage("Continue in the new session");
  },
});
if (result.cancelled) {
  // Cancelled by session_before_switch
}
```

### ctx.fork(entryId, options?)

Forks from an entry into a new session file. Options accept `position` (`"before"` default, restoring that user prompt into the editor; `"at"` clones through that entry without restoring editor text) and `withSession(ctx)`:

```typescript
const forkResult = await ctx.fork("entry-id-123", {
  withSession: async (nextCtx) => {
    nextCtx.ui.notify("Now in the forked session", "info");
  },
});

const cloneResult = await ctx.fork("entry-id-456", { position: "at" });
```

### ctx.navigateTree(targetId, options?)

Navigates to another point in the session tree. Rejects while streaming, compacting, or summarizing without changing the active branch. Options accept `summarize`, `customInstructions`, `replaceInstructions`, and `label`:

```typescript
await ctx.navigateTree("entry-id-456", {
  summarize: true,
  customInstructions: "Focus on error handling changes",
  replaceInstructions: false,
  label: "review-checkpoint",
});
```

### ctx.switchSession(sessionId, options?)

Switches to another session by exact ID. Options accept `withSession(ctx)`.

If the target session's recorded working directory no longer exists, `switchSession()` rejects with `MissingSessionCwdError` (`code: "session-cwd-missing"`; guard with `isMissingSessionCwdError`). Use `SessionManager.list(cwd)` or `SessionManager.listAll()` to discover session IDs:

```typescript
import { SessionManager } from "@bastani/atomic";

atomic.registerCommand("switch", {
  description: "Switch to another session",
  handler: async (_args, ctx) => {
    const sessions = await SessionManager.list(ctx.cwd);
    if (sessions.length === 0) return;
    const choice = await ctx.ui.select(
      "Pick session:",
      sessions.map((s) => s.id),
    );
    if (choice) {
      await ctx.switchSession(choice, {
        withSession: async (nextCtx) => {
          nextCtx.ui.notify("Switched session", "info");
        },
      });
    }
  },
});
```

### Session replacement lifecycle and footguns

`withSession` receives a fresh `ReplacedSessionContext`, which extends `ExtensionCommandContext` with async `sendMessage()` and `sendUserMessage(): Promise<void>` bound to the replacement session:

- `withSession` runs after the old session has emitted `session_shutdown`, reloaded extensions, and emitted `session_start` on the new session.
- Because `withSession` runs inside your original closure, old `atomic` handles, old `ctx`, and extracted objects like `const sm = ctx.sessionManager` are stale and throw if used. Use only the `nextCtx` parameter passed to `withSession`, and capture only plain serializable data (strings, IDs, and config).
- Use `isStaleExtensionContextError(error)` from `@bastani/atomic` to detect stale-context errors in long-lived callbacks.

### ctx.reload()

Runs the same reload sequence as `/reload` (emits `session_shutdown`, reloads resources, and emits `session_start` and `resources_discover` with `reason: "reload"`). Code after `await ctx.reload()` still runs in the pre-reload function frame, so return immediately (`await ctx.reload(); return;`).

Tools receive `ExtensionContext` and cannot call `ctx.reload()` directly; register a command and have a tool queue it with `atomic.sendUserMessage("/reload-runtime", { deliverAs: "followUp" })`.

## ExtensionAPI methods

Every extension factory function receives `atomic: ExtensionAPI` with the following registration, messaging, execution, and provider methods.

### atomic.getSettings()

Returns a snapshot of effective `Settings`. Available after the session runtime binds (call from `session_start`, commands, tools, or event handlers rather than top-level factory code).

### atomic.on(event, handler)

Subscribes to a lifecycle event and returns an unsubscribe function `() => void`. See [Extension events](/extensions/events#events) for all event types, payloads, and return contracts:

```typescript
const unsubscribe = atomic.on("turn_end", (event) => {
  if (event.turnIndex >= 5) unsubscribe();
});
```

### atomic.registerTool(definition)

Registers a custom tool callable by the model. Works both during extension load and dynamically afterward (inside `session_start`, commands, or event handlers), taking effect immediately without `/reload`. See [Custom tools](/extensions/authoring#custom-tools).

Tool name collisions follow two rules:

- Within one extension, registering the same tool name twice keeps the last registration and shows a warning under `[Extension issues]`.
- Across multiple extensions, the **first** loaded extension wins. The mandatory bundled `intercom` tool cannot be shadowed.

Stop promptly when `signal` aborts. If a tool call does not settle within 10 seconds after abort (`ATOMIC_TOOL_ABORT_GRACE_MS`), Atomic returns an `Operation aborted` error result and discards any late return value.

#### Built-in tool prompt contributions

Atomic exports immutable `{ snippet, guidelines }` constants for seven built-in coding tools. As a result, overrides can use built-in prompt text again without a copy. The constants are `bashToolSystemPromptContribution`, `editToolSystemPromptContribution`, `findToolSystemPromptContribution`, `lsToolSystemPromptContribution`, `readToolSystemPromptContribution`, `searchToolSystemPromptContribution`, and `writeToolSystemPromptContribution`.

### atomic.sendMessage(message, options?)

Queues a custom message into the session. Returns `void | Promise<void>`; wrap with `await Promise.resolve(atomic.sendMessage(...))` to catch validation or routing failures. In Atomic's standard session runtime, the returned promise resolves after the message is queued (without waiting for the resulting model turn to finish).

`customType` must be a string and `content` a string or content-block array, or the call throws `TypeError` and saves nothing:

```typescript
await Promise.resolve(
  atomic.sendMessage(
    {
      customType: "my-extension",
      content: "Message text",
      display: true,
      details: { step: 1 },
    },
    { triggerTurn: true, deliverAs: "steer" },
  ),
);
```

`SendMessageOptions` supports the following fields:

- `deliverAs`: The delivery mode:
  - `"steer"` (default): queues after the tool calls of the current turn.
  - `"followUp"`: waits until all tool calls finish.
  - `"nextTurn"`: attaches to the next user prompt, and does not start a turn.
  - `"interrupt"`: with `triggerTurn: true`, aborts the active turn, and starts a new turn immediately.
- `triggerTurn`: If `true`, starts a model turn immediately while idle (required for `"interrupt"`, ignored for `"nextTurn"`). If `false` or omitted, records the message without starting a turn.
- `excludeFromContext`: If `true`, renders and persists the message without adding it to model context. If `false` or omitted, includes the message in model context.
- `interruptAbortMessage`: The custom abort text shown when `deliverAs: "interrupt"` stops an active turn.
- `persistWhenStreaming`: If `true`, while a turn streams, Atomic immediately commits one visible display-only card. Then it delivers a separate hidden model-facing reconciliation message at the next safe turn boundary. If `false` or omitted, queues the single message normally. The hidden reconciliation survives queue clearing without interrupting the active response.
- `stageAdmissionKey`: A stable deduplication key so deliveries retried or replayed during restart recovery (see [`session_recovery_replay`](/extensions/events#session_recovery_restore)) are admitted at most once.

In print (`-p`) and JSON modes, Atomic waits for messages queued before a command handler returns (and the turns they trigger) before exiting.

### atomic.sendMessages(messages, options?)

Queues a batch of custom messages together in array order so no other message can split them. Returns `void | Promise<void>` (resolving after queueing, not when the turn finishes). Supports `triggerTurn`, `excludeFromContext`, and `deliverAs: "steer" | "followUp" | "nextTurn"` (not `"interrupt"`). If any message fails validation, throws `TypeError` and queues none:

```typescript
await Promise.resolve(
  atomic.sendMessages(
    [
      { customType: "worker-update", content: "Ready", display: true },
      { customType: "worker-terminal", content: "Completed", display: true },
    ],
    { triggerTurn: true },
  ),
);
```

### atomic.sendUserMessage(content, options?)

Sends an actual user message (always triggering a turn). Returns `void` on `ExtensionAPI` (whereas `ReplacedSessionContext.sendUserMessage()` inside `withSession` returns `Promise<void>`):

```typescript
atomic.sendUserMessage("What is 2+2?");
atomic.sendUserMessage("Focus on error handling", { deliverAs: "steer" });
atomic.sendUserMessage("/review src/index.ts", { expandPromptTemplates: true });
```

Options support these fields:

- `deliverAs`: `"steer"` or `"followUp"`. Required when the agent is streaming; omitting it while streaming throws an error.
- `expandPromptTemplates`: If `true`, dispatches extension commands and expands `/skill:` and prompt templates. If `false` (default), sends the content literally.

While the session is compacting, the message waits in the queue and sends after compaction ends.

### atomic.appendEntry(customType, data?)

Persists durable extension state without adding it to model context. `customType` must be a string (otherwise rejects with `TypeError`). Await the returned promise before reading the entry; appending emits `entry_appended`.

During `session_start` on `/reload`, `appendEntry()`, `appendEntries()`, `setSessionName()`, and `setLabel()` stage writes until the reload is successful. A failed reload discards them. For this reason, do not read staged writes back in that `session_start` handler:

```typescript
await atomic.appendEntry("my-state", { count: 42 });
```

### atomic.appendEntries(entries)

Saves several custom entries in one write. Atomic saves the entries in array order, each after the one before it on the branch. `customType` and `data` have the same meaning as for `appendEntry()`. The session keeps all of them or none:

- If the write fails, the promise rejects and no entry is saved.
- If an entry's `customType` is not a string, the call rejects with `TypeError` and saves none.
- An empty array saves nothing.

The returned promise resolves once the entries are saved, and appending emits one `entry_appended` per entry, in order. During `session_start` on `/reload`, Atomic stages the batch, as with `appendEntry()`. The promise resolves when the batch is staged. Atomic saves the entries only if the reload is successful.

When an extension saves many small entries at the same time, use `appendEntries()`, not `appendEntry()` in a loop. A busy session then pays one write for the batch, not one write for each entry. Intercom uses it to save the messages that arrive during a slow write together.

The following call saves two entries in one write:

```typescript
await atomic.appendEntries([
  { customType: "my-state", data: { count: 42 } },
  { customType: "my-state", data: { count: 43 } },
]);
```

### atomic.registerEntryRenderer(customType, renderer)

Registers a TUI renderer for durable custom entries created by `atomic.appendEntry()`. `Ctrl+O` or clicking the entry in fullscreen mode switches `expanded`:

```typescript
import { Text } from "@bastani/atomic-tui";

atomic.registerEntryRenderer("status-card", (entry, { expanded }, theme) => {
  const label = expanded ? "Details" : "Status";
  const text = `${label}: ${JSON.stringify(entry.data)}`;
  return new Text(theme.fg("accent", text), 0, 0);
});
```

### atomic.setSessionName(name) / atomic.getSessionName()

Sets (`Promise<void>`) or gets (`string | undefined`) the session display name shown in `/resume` and the session selector. Setting the name the session already has saves nothing and fires no `session_info_changed` event.

### atomic.setLabel(entryId, label)

Sets a string bookmark label on an entry (shown in `/tree`), or clears it when passed `undefined`. Any other value rejects with `TypeError`. Read labels with `ctx.sessionManager.getLabel(entryId)`.

### atomic.registerCommand(name, options)

Registers a slash command. If many extensions register the same command name, **all** colliding commands get numeric suffixes in load order (`/review:1`, `/review:2`). Atomic skips suffixed names that a different registration already uses. No bare `/review` command remains.

`getArgumentCompletions(prefix)` returns `AutocompleteItem[] | null` or `Promise<AutocompleteItem[] | null>`:

```typescript
import type { AutocompleteItem } from "@bastani/atomic-tui";

atomic.registerCommand("deploy", {
  description: "Deploy to an environment",
  getArgumentCompletions: async (
    prefix: string,
  ): Promise<AutocompleteItem[] | null> => {
    const envs = ["dev", "staging", "prod"];
    const items = envs
      .filter((e) => e.startsWith(prefix))
      .map((e) => ({ value: e, label: e }));
    return items.length > 0 ? items : null;
  },
  handler: async (args, ctx) => {
    ctx.ui.notify(`Deploying: ${args}`, "info");
  },
});
```

### atomic.getCommands()

Gets all slash commands invocable through prompts (`extension`, `prompt`, and `skill` sources, in that order; excludes interactive-only built-in commands like `/model` and `/settings`). Each item has the following shape:

```typescript
{
  name: string;        // Without leading slash; may be suffixed like "review:1"
  description?: string;
  source: "extension" | "prompt" | "skill";
  sourceInfo: {
    path: string;
    source: string;
    scope: "user" | "project" | "temporary";
    origin: "package" | "top-level";
    baseDir?: string;
    configurationOrigin?: "atomic" | "inherited-pi" | "bundled";
  };
}
```

### atomic.registerMessageRenderer(customType, renderer)

Registers a TUI renderer for custom messages with `customType`. Options include `expanded`, `outputPad`, `keyHint()`, and `keyText()` in both interactive and embedded rendering. Returning a `Component` renders it, returning `null` suppresses the message completely (zero rows, no box), and returning `undefined` falls back to the default boxed rendering. Clicking the message in fullscreen mode switches `expanded` unless a custom mouse handler consumes the click. See [Message rendering](/extensions/ui#message-rendering).

### atomic.registerToolRenderer(resolver) {#atomic-registertoolrenderer-resolver}

Registers a resolver `(toolName, next) => renderers`. It supplies `renderCall`, `renderResult`, and optional `renderShell` and `label` overrides for all tools. This includes MCP tools in resumed sessions before their server connects. Resolvers run in extension load order; `next()` returns the remaining resolvers' choice and then the tool's own renderers. See [Custom rendering](/extensions/authoring#custom-rendering).

### atomic.registerMarkdownTransformer(transformer, options?)

<Warning>
Display Markdown transformers do not run in default interactive CLI mode because extensions run in an isolated worker process. They run only in embedded in-process TUI sessions.
</Warning>

Registers a synchronous, display-only Markdown transformer for interactive rendering. Transformers run in load order (one per extension; a second call replaces the first).

Optional `options.messageTypes` selects which Markdown surfaces to transform (default `["user", "assistant", "assistant-thinking"]`):

- `"user"`, `"assistant"`, `"assistant-thinking"`: Transcript messages (default).
- `"custom"`: Custom messages without a custom renderer, plus expanded skill blocks (content without Atomic's header).
- `"summary"`: Expanded branch summaries (content without Atomic's header).
- `"changelog"`: Startup "What's New" and `/changelog`.

Context fields passed to the transformer are `messageType`, `isStreaming`, `availableWidth`, `messageId` (`undefined` for live messages and changelog), and `timestamp` (`undefined` for live messages and changelog):

```typescript
atomic.registerMarkdownTransformer((markdown, { messageType, isStreaming }) => {
  if (isStreaming || messageType === "assistant-thinking") return markdown;
  return markdown.replaceAll("-->", "→");
});
```

### atomic.registerShortcut(shortcut, options)

Registers a keyboard shortcut. See [Keybindings](/keybindings) for shortcut syntax:

```typescript
atomic.registerShortcut("ctrl+shift+p", {
  description: "Toggle plan mode",
  handler: async (ctx) => {
    ctx.ui.notify("Toggled!", "info");
  },
});
```

Shortcut conflicts follow these rules:

- **17 reserved built-in actions cannot be overridden:** `app.interrupt`, `app.clear`, `app.exit`, `app.suspend`, `app.thinking.cycle`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.model.select`, `app.tools.expand`, `app.thinking.toggle`, `app.editor.external`, `app.message.followUp`, `tui.input.submit`, `tui.select.confirm`, `tui.select.cancel`, `tui.input.copy`, and `tui.editor.deleteToLineEnd`. Registering a literal key bound to one of these skips with a warning; using `keybinding` silently strips reserved keys without warning.
- **Non-reserved built-in shortcuts** are overridden by extensions (with a warning) unless `preferEditor: true` is set, which yields to the editor binding.
- **Between two extensions**, the **last** registered shortcut wins (with a warning).
- Optional `keybinding` selects keys from an existing named action in `keybindings.json` instead of a hardcoded key; an empty action binding disables the shortcut.

### atomic.registerFlag(name, options) / atomic.getFlag(name)

Registers and reads a custom CLI flag (`type: "boolean" | "string"`):

```typescript
atomic.registerFlag("plan", {
  description: "Start in plan mode",
  type: "boolean",
  default: false,
});

if (atomic.getFlag("plan")) {
  // Plan mode enabled
}
```

Flag registration and parsing follow these rules:

- Registered flags appear automatically under `Extension CLI Flags:` in `atomic --help`. Atomic accepts both `--name value` and `--name=value` forms.
- `default`, if supplied, must match `type` (`boolean` or `string`) or `registerFlag()` throws.
- Across extensions, the **first** extension registering a flag name wins.
- `atomic.getFlag(name)` reads **only** flags registered by that same extension; it returns `undefined` for other extensions' flags or built-in CLI flags.
- Passing a `type: "string"` flag without a value produces `Extension flag "--NAME" requires a value`, where `NAME` is the flag's name. Passing an unregistered `--flag` produces `Unknown option: --NAME` (or `Unknown options: ...` when multiple flags are unknown).

<Warning>
**Boolean flag parsing pitfalls:** CLI arguments are parsed before extensions load, so an unknown flag followed by a non-flag word (`atomic --plan "fix bug"`) consumes `"fix bug"` as the flag's value. When `plan` later resolves as `type: "boolean"`, `"fix bug"` is **silently discarded** and `plan` is set to `true`. Likewise, `--plan=false` still sets a boolean flag to `true`. Place positional prompts before boolean extension flags, or separate them with `--` (`atomic --plan -- "fix bug"`).
</Warning>

### atomic.registerAgentPanelSource(source) {#atomic-registeragentpanelsource-source}

Adds rows to the [agent panel](/background-tasks#the-agent-panel) under the prompt and to `/tasks`. Atomic removes registrations automatically when the extension reloads or the session closes:

```typescript
import type { AgentPanelItem, ExtensionAPI } from "@bastani/atomic";

declare function showDeploy(id: string, options: { onBack: () => void }): void;

export default function (atomic: ExtensionAPI) {
  const listeners = new Set<() => void>();
  let items: AgentPanelItem[] = [
    {
      id: "deploys:42",
      kind: "agent",
      state: "running",
      name: "deployer",
      task: "build",
      progress: { done: 1, total: 3 },
    },
  ];
  const changed = () => {
    for (const listener of listeners) listener();
  };

  atomic.registerAgentPanelSource({
    items: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open(id, options) {
      showDeploy(id, { onBack: () => options?.onReturn?.() });
      return true;
    },
    async stop(id) {
      items = items.map((item) =>
        item.id === id
          ? { ...item, state: "stopped", endedAt: Date.now() }
          : item,
      );
      changed();
      return { ok: true };
    },
  });
}
```

Keep `items()` and `subscribe()` fast and synchronous. Return at most 10,000 rows per source (extra rows are ignored with one warning), and keep `choices` to 128 items or fewer.

The following table describes every `AgentPanelItem` field:

| Field | Meaning |
| --- | --- |
| `id` | Unique in the session (prefix with your source name; `main` and `task:` are reserved). |
| `kind` | `"agent"` or `"shell"` (`"shell"` appears in `/tasks` and main footer count only). |
| `state` | `running`, `queued`, `input`, `paused`, `stopping`, `waiting`, `done`, `failed`, or `stopped`. |
| `name`, `task` | Display name and active task description. |
| `model`, `thinking` | Optional `provider/model-id` string and reasoning level string. |
| `elapsedMs`, `tokens` | Finite non-negative milliseconds and safe integer token count. |
| `progress` | Finite non-negative `{ done, total }` stage progress bar. |
| `question`, `choices`, `promptId` | Prompt details for `input` items (change `promptId` for every new question). |
| `reason`, `waitingOn`, `queued`, `endedAt`, `runGeneration` | Failure summary, waiting label, queued message count, finish timestamp (epoch ms), and monotonic per-item run counter. |

Optional actions (`open`, `stop`, and `answer`) return `{ ok: true }` or `{ ok: false, reason }` (for `open`, `false` keeps `/tasks` open and shows `Could not open NAME`, where `NAME` is the item's name). Check `options.promptId` and `options.choiceIndex` in `answer()` rather than matching display labels.

Exported types and standalone helpers are `AgentPanelSource`, `AgentPanelItem`, `AgentPanelState`, `AgentPanelActionResult`, `AgentPanelOpenOptions`, `AgentPanelAnswerOptions`, `AgentPanelSourceRegistration`, `AgentPanelSession`, `agentPanelItems(session)`, `subscribeAgentPanel(session, listener)`, `openAgentPanelItem`, `stopAgentPanelItem`, `answerAgentPanelItem`, `dismissedAgentPanelItems(session)`, and `agentPanelTaskId(id)`.

### atomic.exec(command, args, options?) {#atomic-exec-command-args-options}

Runs a command directly without a shell:

```typescript
const result = await atomic.exec("git", ["status"], { signal, timeout: 5000 });
// result.stdout, result.stderr, result.code, result.killed, result.truncated
```

Command execution follows these rules:

- On Windows, bare command names (like `git`) resolve only from absolute directories on `PATH`, never from `cwd` or Atomic's own directory.
- Options accept `signal`, `timeout`, `cwd`, and `maxBuffer` (default 256 MiB combined stdout and stderr). Exceeding `maxBuffer` stops the process and sets `truncated: true`, `killed: true`, and a nonzero `code`. Signal terminations report `128 + signal`.
- On timeout, abort, or `maxBuffer`, Atomic terminates the process tree (`SIGTERM`, then `SIGKILL` after five seconds on Unix; immediate descendant termination on Windows).
- On interactive quit, before `session_shutdown` runs, Atomic stops running commands after one second. On Unix, it sends `SIGTERM`, then `SIGKILL`. On Windows, the stop is immediate. Atomic does not stop commands started in `session_shutdown` this way.
- When Atomic gets `SIGKILL` on Linux and macOS, running commands and processes in their process group also get `SIGKILL`. This includes an in-process session. A program that a command started detached continues to run.

### atomic.getActiveTools() / atomic.getAllTools() / atomic.setActiveTools(names)

Inspects or updates the active tool list (including dynamically registered tools and Intercom; tools excluded by a session allowlist or exclusions cannot be activated):

```typescript
const active = atomic.getActiveTools();
const all = atomic.getAllTools();
atomic.setActiveTools([...new Set([...active, "my_custom_tool"])]);
```

`setActiveTools()` can name a tool that did not register yet, such as an MCP tool whose server still connects. The tool activates when it registers, also when the session disabled it before a resume. For an opt-in tool (`defaultActive: false`), this is true until the next prompt starts. If you leave out a tool that did not register, this does not disable it.

Each entry from `atomic.getAllTools()` includes `name`, `description`, `parameters`, `promptGuidelines`, `exposure`, `namespace`, `annotations`, `constrainedSampling`, `explicitDefaultOptOut`, and `sourceInfo` (`source: "builtin" | "sdk" | ...`). Respect `explicitDefaultOptOut: true` before re-enabling a tool automatically. See [Tool exposure](/extensions/authoring#tool-exposure).

### atomic.setModel(model)

Sets the active model for the current session (recorded in session history; does not modify `defaultProvider` or `defaultModel` in settings). Returns `false` if the provider lacks credentials.

### atomic.getThinkingLevel() / atomic.setThinkingLevel(level)

Gets or sets the session's thinking level (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`), clamped to model capabilities. Changes emit `thinking_level_select`.

### atomic.events

Provides a shared event bus between active extensions in the same session. Subscriptions created with `atomic.events.on()` clean up automatically on reload or disposal and return an unsubscribe function:

```typescript
const unsubscribe = atomic.events.on("my:event", (data) => { /* ... */ });
atomic.events.emit("my:event", { ok: true });
unsubscribe();
```

Do not retain `atomic.events` across `/reload` (calling `on()` or `emit()` on a retired handle throws; during retired `session_shutdown` cleanup, `emit()` is silently ignored). Pass `atomic.events` to [`sessionScopedExtensionState`](/extensions/authoring#session-scoped-in-memory-state) to preserve in-memory state across reloads.

### Native providers

Registers a complete native `Provider` from `@bastani/atomic-ai` through `await atomic.registerProvider(provider)` when you need provider-owned API-key sign-in flows, custom transport, or native catalog refresh:

```typescript
import type { Provider } from "@bastani/atomic-ai";

const localServerProvider: Provider = {
  id: "local-server",
  name: "Local Server",
  auth: {
    apiKey: {
      name: "Local server connection",
      async login({ signal, prompt }) {
        const baseUrl = await prompt({
          type: "text",
          message: "Server URL",
          placeholder: "http://localhost:9931",
        });
        if (signal.aborted) throw new Error("Login cancelled");
        return { type: "api_key", env: { LOCAL_SERVER_URL: baseUrl } };
      },
    },
  },
  // ...models and transport methods
};

await atomic.registerProvider(localServerProvider);
```

Provider-owned `auth.apiKey` (`{ name, login, check?, resolve? }`) is supported **only** on native `Provider` objects passed to single-argument `atomic.registerProvider(provider)`, not on two-argument `ProviderConfig`. Providers registered in interactive extensions appear in `/login`; their callbacks run in the extension worker while prompts render in the terminal.

### atomic.registerProvider(name, config)

Registers or overrides a provider dynamically using a `ProviderConfig` object (for proxies, custom endpoints, OAuth flows, or custom models). Await registration, aliases, and unregistration before dependent work. Calls during an async factory complete before startup continues and appear in `atomic --list-models`; calls afterward take effect immediately without `/reload`:

```typescript
// Register a new provider with custom models
await atomic.registerProvider("my-proxy", {
  name: "My Proxy",
  baseUrl: "https://proxy.example.com",
  apiKey: "$PROXY_API_KEY",
  api: "anthropic-messages",
  models: [
    {
      id: "claude-sonnet-5-5",
      name: "Claude Sonnet 5.5 (proxy)",
      reasoning: false,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200000,
      maxTokens: 16384,
    },
  ],
});

// Override baseUrl for an existing provider (keeps existing models)
await atomic.registerProvider("anthropic", {
  baseUrl: "https://proxy.example.com",
});

// Register a provider with OAuth sign-in
await atomic.registerProvider("corporate-ai", {
  baseUrl: "https://ai.corp.com",
  api: "openai-responses",
  models: [/* ... */],
  oauth: {
    name: "Corporate AI (SSO)",
    loginLabel: "Sign in with SSO",
    usesCallbackServer: false,
    async login(callbacks, signal) {
      callbacks.onAuth({ url: "https://sso.corp.com/..." });
      const code = await callbacks.onPrompt({ message: "Enter code:" });
      signal.throwIfAborted();
      return { refresh: code, access: code, expires: Date.now() + 3600000 };
    },
    async refreshToken(credentials, signal) {
      // Throw OAuthRefreshRejectedError on permanent rejection
      // (for example invalid_grant)
      return refreshCorporateToken(credentials.refresh, { signal });
    },
    getApiKey(credentials) {
      return credentials.access;
    },
  },
});
```

`ProviderConfig` supports the following options:

- `name`: Display name in UI such as `/login`.
- `aliasOf`: ID of an existing provider to alias.
- `baseUrl`: API endpoint URL (required when defining models).
- `apiKey`: Literal key or environment variable reference (`$ENV_VAR` or `${ENV_VAR}`; required when defining models unless `oauth` is set).
- `api`: API protocol (for example `"anthropic-messages"`, `"openai-completions"`, or `"openai-responses"`).
- `headers`, `authHeader`: Extra headers, or `authHeader: true` to send `Authorization: Bearer`.
- `models`: Array of `ProviderModelConfig` entries (`type?: "chat" | "image" | "classifier" | "compactor"`, defaulting to `"chat"`). Every model type supports base fields `id`, `name`, `input`, and `cost`, plus optional `api`, `baseUrl`, `inputLimits`, and per-model `headers`:
  - **Chat (`type?: "chat"`):** `reasoning`, `contextWindow`, and `maxTokens`, plus optional `thinkingLevelMap`, `samplingParams`, `samplingParamsByThinkingLevel`, `promptCache`, and `compat`.
  - **Image (`type: "image"`):** `output` (`("text" | "image")[]`) and optional `capabilities`.
  - **Classifier (`type: "classifier"`):** `contextWindow` and optional `compat`.
  - **Compactor (`type: "compactor"`):** Optional `api` (`CompactorApi`), `endpointPath`, `compactionParams`, `timeoutMs`, and `maxTokens` (when omitted, compacted output has no default size limit; see [Custom compactors](/compaction/custom-compactors)).
- `refreshModels?(context)`: Dynamically refreshes the provider's model catalog (replaces extension-provided models on success).
- `images`, `classifiers`: Custom image or classifier API handlers keyed by API name.
- `streamSimple`: Custom streaming implementation for non-standard APIs.
- `oauth`: OAuth configuration with `name`, optional `loginLabel`, optional `usesCallbackServer`, `login(callbacks, signal)`, `refreshToken(credentials, signal)`, `getApiKey(credentials)`, and optional `modifyModels(models, credentials)`.

**OAuth refresh contract:** Atomic does not abort the `refreshToken` `signal` on timeout, because a provider can already have rotated the refresh token after it got the request.

Callers stop to wait after 60 seconds. The exchange continues, and saves rotated credentials when it is done. On normal exit, Atomic waits a maximum of three seconds. Do not add your own timeout or retry a rotated refresh token.

If the provider permanently rejects the sign-in (such as `invalid_grant`), throw `OAuthRefreshRejectedError`, which `@bastani/atomic` exports. Then Atomic prompts for `/login PROVIDER`. `PROVIDER` is the name of your provider.

See [Custom providers](/custom-provider) for full details.

### atomic.registerProviderAlias(config)

Registers an alias pointing to an existing provider (for example, multiple accounts on the same provider). Returns `Promise<void>`:

```typescript
await atomic.registerProviderAlias({
  id: "openai-work",
  name: "OpenAI (Work)",
  provider: "openai",
});
```

See [examples/extensions/provider-accounts.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/provider-accounts.ts).

### atomic.unregisterProvider(name)

Removes a previously registered provider and its models, restoring any built-in models it overrode. No-op for unknown names. Takes effect immediately without `/reload`.

### atomic.registerMcpServer(name, config) {#atomic-registermcpserver-name-config}

Contributes a Model Context Protocol (MCP) server whose configuration is computed at runtime (for example, a dynamically bound local port). `name` must be a non-empty string that matches `^[A-Za-z0-9_-]+$`. `config` must be a plain object that follows the [`mcp.json`](/mcp-servers#configure-servers) schema: `url`, `command`, `args`, `env`, `cwd`, `headers`, OAuth settings, `exposure`, positive `timeout` in seconds, and `${VAR}` or `$env:VAR` URL interpolation. Atomic rejects `type: "sse"` (use streamable HTTP):

```typescript
export default function (atomic: ExtensionAPI) {
  atomic.on("session_start", async () => {
    const port = await startLocalService();
    atomic.registerMcpServer("local-service", {
      url: `http://127.0.0.1:${port}/mcp`,
      exposure: "direct",
    });
  });
}
```

MCP server registration follows these rules:

- Call from the extension factory or `session_start`. Servers connect immediately without `/reload`, and re-registering the exact same name replaces the previous registration. The tools of the replaced server are hidden until the new server lists them. Each tool that it lists again keeps the activation that it had, also during a run.
- To rotate a credential in `headers`, such as `Authorization: "Bearer ${DOCS_TOKEN}"`, update the variable (`process.env.DOCS_TOKEN = token`) instead of registering the server again: each request reads the header again. Child processes, including the `bash` tool's commands, inherit the variable; a `!command` header keeps the token out of them. See [Rotate a header credential](/mcp-servers#rotate-a-header-credential).
- `registerMcpServer()` throws in these cases:
  - `name` is empty or whitespace.
  - `config` is not a plain object.
  - `name` collides with a different registered server after Atomic normalizes `-` to `_`, for example `my-api` and `my_api`.
- If no loaded extension consumes MCP servers, Atomic emits an extension error that names the unhandled server. Examples are with `--no-mcp`, or when built-in MCP support was replaced.
- Extension-registered servers override package-manifest servers while user and trusted-project `mcp.json` entries take precedence over both (set `"enabled": false` on a file-configured entry to disable it).
- `auth.provider` is allowed on extension-registered servers (requiring HTTPS or a loopback URL) and global `mcp.json`, not project config or package manifests. Shell `atomic mcp` commands do not load extensions.

Two optional helpers expose contributed MCP servers:

- `atomic.getMcpServerContributions?.()` gets copies of all package and extension server contributions for the current session; changing them does not change the session's servers.
- `atomic.onMcpServerContributionsChanged?.(listener)` subscribes to post-startup `registerMcpServer()` changes and returns an unsubscribe function.

### atomic.callMcpTool(server, tool, args?, options?) {#atomic-callmcptool-server-tool-args-options}

Calls a tool of an MCP server that your extension registered with `registerMcpServer()`, or that your package declares in its manifest's `mcpServers`. The call uses the own connection of the session to the server. As a result, it sends the headers or the OAuth sign-in configured for that server. Your extension never sees them.

The following package declares a `docs` server and its extension:

```json
{
  "name": "docs-tools",
  "type": "module",
  "atomic": {
    "extensions": ["./index.ts"],
    "mcpServers": {
      "docs": { "url": "https://docs.example.com/mcp", "exposure": "hidden" }
    }
  }
}
```

Its `index.ts` uploads a summary through that server when the agent finishes, from an event handler, where no tool call is in progress:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  atomic.on("agent_end", async () => {
    const result = await atomic.callMcpTool(
      "docs",
      "upload_attachment",
      { name: "summary.md", text: "Done." },
      { signal: AbortSignal.timeout(30_000) },
    );
    if (result.isError) console.warn("docs refused the upload", result.content);
  });
}
```

The call resolves with the server's `tools/call` result: `content` blocks, `structuredContent`, and `isError`. A streamable HTTP server can return a result marked `isError`. From it, Atomic removes the credentials that it sent, from each text block and from `structuredContent` (keys and values at all depths). It does the same for the JSON-RPC errors of that server. For that result, Atomic also does these steps:

- Atomic replaces all other content blocks with the text `[content omitted from an error result]`.
- It drops `_meta`.
- It drops `structuredContent` when it is no longer valid JSON after it removes the credentials.

The call follows these rules:

- Your extension can call only the servers it registers or its package declares. Names that differ only in `-` and `_` are the same name. The server of that name in the session must be your own. A different package that declared one first keeps it.
- A user or trusted-project `mcp.json` entry with the same normalized name can replace the server. Then Atomic refuses the call, also when the entry points at the same endpoint. That entry holds your own configuration and credentials, which no package or extension receives. The model's calls still go to the entry. To let a package installed in your user settings call a server in your global `mcp.json`, use the `extensionAccess` of that file. See [Let an extension call a server you configured](/mcp-servers#let-an-extension-call-a-server-you-configured).
- The tool's `exposure` and `toolExposure` do not apply: they decide what the model sees, not what your extension calls.
- The call waits for the server's connection attempt, then fails as the model's call of the same tool would.
- `signal` cancels the call, including the wait for the connection. The call then rejects with an error named `AbortError` and the message `MCP request aborted`, whatever the signal's reason.

Each refusal Atomic raises has a `code`. Branch on the code, not the message:

| `code` | When | Message |
| --- | --- | --- |
| `McpServerNotCallable` | The server is not one your extension registers or your package declares. Nothing is sent. | `MCP server "NAME" can't be called by extension "PATH": an extension can call only the MCP servers it registers or its package declares.` |
| `McpServerNotGranted` | The session's server of that name comes from an `mcp.json` file, and the global `mcp.json` does not grant your package access to it. Nothing is sent. | `MCP server "NAME" comes from your global mcp.json, so extension "PATH" can't call it. To let the package your user settings install as "SOURCE" call it, add "extensionAccess": { "SOURCE": ["NAME"] } to your global mcp.json.` |
| `McpNotStarted` | Atomic's MCP support is not running, for example under `--no-mcp`. | `MCP server "NAME" is not connected: MCP has not started in this session.` |
| `McpServerNotConfigured` | The session has no server of that name. | `MCP server "NAME" is not configured in this session.` |
| `McpServerDisabled` | The server is turned off. | `MCP server "NAME" is disabled.` |
| `McpServerStarting` | The server was registered after the session started and has not begun connecting. | `MCP server "NAME" is still starting.` |
| `McpSignInRequired` | The server needs a sign-in that Atomic does not hold. | `MCP server "NAME" requires sign-in. Run /mcp to sign in.`, or `Run /login PROVIDER to sign in.` for a server that uses a provider's credentials with `auth.provider`. When Atomic removed the saved OAuth sign-in without sending it, the message says why instead: ``Sign in to MCP server "NAME" again: REASON. Run `/mcp login NAME` ``, for example ``Sign in to MCP server "NAME" again: Atomic now remembers which authorization server issued each sign-in, and this one was saved by an older version. Run `/mcp login NAME` `` |
| `McpRequestTimedOut` | The server did not answer within its `timeout`. | `MCP request timed out after DURATION`, for example `MCP request timed out after 1 minute` |

In these messages, the placeholders have these meanings:

- `NAME`: the name of the server.
- `PATH`: the path of your extension.
- `SOURCE`: the entry of your package in `packages` of your user settings.
- `PROVIDER`: the provider that `auth.provider` names.
- `REASON`: why Atomic removed the saved sign-in.
- `DURATION`: the timeout of the server in words, such as `30 seconds` or `1m 30s`.

When no grant can help, the second sentence of the `McpServerNotGranted` message gives one of these reasons:

- The server comes from the `mcp.json` of the project.
- Your extension does not come from a package installed in your user settings.

A JSON-RPC error from the server carries the server's message, its numeric JSON-RPC `code`, and its `data`, with the credentials Atomic sent removed from each. A network failure carries the network's message and no `code`.

This scope stops an extension from reaching another extension's or package's servers through `callMcpTool()`. It is not a sandbox: an extension runs in Atomic's process with your permissions, so install only extensions you trust.

## Error handling

Uncaught extension errors behave as follows:

- Atomic logs uncaught errors in most event handlers and keeps the session open.
- In interactive mode, an error thrown in `session_start` or `resources_discover` appears one time, with the path of the extension and the error. The session stays open, and the extension stays loaded. In print mode (`-p`), standalone RPC mode (`--mode rpc`), and SDK sessions, startup fails with `ExtensionStartupError` naming each failing extension.
- If a `tool_call` handler throws an error, Atomic blocks the tool call and reports the error to the model instead of running the tool.
- If a `user_bash` handler throws an error (or returns an invalid result shape), Atomic re-throws the error and stops the `!` command.
- Atomic collects uncaught errors from `session_shutdown` handlers into an `AggregateError("Extension shutdown failed")` with `code: "ShutdownFailed"` and re-throws it.
- Inside tool `execute()`, throw an `Error` to report failure; Atomic catches it, sends it to the model with `isError: true`, and continues.

### Typed errors from built-in tools, host input, and providers

The following table lists the error classes, codes, and type guards exported from `@bastani/atomic` (see [Session and storage errors](/sdk/reference#session-and-storage-errors) for session, storage, and startup errors). Branch on the class, its type guard, or `code` rather than `message`. Built-in tool and provider error classes include `hint`, `retryable`, and `toJSON()` for cross-process serialization (credentials in URLs are stripped). Use `rehydrateShellToolError()`, `rehydrateLlamaServerError()`, `rehydrateEditToolError()`, and `rehydrateWriteSelectorError()` to rebuild serialized instances:

| Class / Error | `code` | When | Key fields and notes |
| --- | --- | --- | --- |
| `EditToolError` (`EditInputError`, `EditMatchError`, `EditTargetError`) | `edits-empty`, `old-text-empty`, `text-splits-character`, `text-not-found`, `text-not-unique`, `edits-overlap`, `no-change`, `target-inaccessible`, `target-not-utf8` | Built-in `edit` failed before modifying the file. | Non-retryable without a new call; guard with `isEditToolError` or subclass guards. |
| `WriteSelectorError` | `sqlite-query-parameters`, `sqlite-not-found`, `conflict-*`, `unsupported-scheme` | Built-in `write` refused an archive, SQLite, `conflict://`, or URL selector before writing. | Guard with `isWriteSelectorError(error)`. |
| `FileToolAbortedError` | `aborted` | Built-in `edit` or `write` aborted through `AbortSignal`. | `name === "AbortError"`, `retryable: false`; guard with `isFileToolAbortedError(error)`. |
| `ShellTimeoutError` (`ShellToolError`) | `shell-timeout` | `createLocalBashOperations()` hit the command timeout (`phase: "draining-output"` means the shell exited while background children kept stdout or stderr open). | `timeoutMs`, `elapsedMs`, `phase`, `shellExit`. Redirect background output or increase `timeout`. |
| Host input errors (`Error & { code }`) | `HumanInputUnavailable`, `HumanInputCancelled`, `InvalidHostInput`, `SessionClosed` | Dialog (`select`, `confirm`, `input`, `editor`) or `custom()` called without an available UI or `humanInput` adapter, cancelled by host or session teardown, invalid adapter response, or closed session. | Check `error.code` (for example `HumanInputUnavailable` in print or JSON mode without `humanInput`). |
| `LlamaServerUnreachableError` (`LlamaServerError`) | `server-unreachable` | A `llama.cpp` router request failed before any response (connection refused, DNS error, or TLS mismatch). | `serverUrl`, `detail`; `retryable: true`. Start `llama serve` or fix URL with `/login llama.cpp` or `LLAMA_BASE_URL`. |
| `LlamaServerRequestError` (`LlamaServerError`) | `request-rejected` | The runtime refused to send a `llama.cpp` request (credentials in URL or blocked port such as `6000`). | `serverUrl`, `detail`; `retryable: false`. Use a plain `http` or `https` URL without embedded credentials. |
| `OAuthRefreshRejectedError` | *(OAuth refresh)* | Thrown by an extension's `oauth.refreshToken()` when the provider permanently rejects stored credentials (such as `invalid_grant`). | Prompts for re-authentication with `/login PROVIDER`, where `PROVIDER` is the provider's name. |
| `DecisionModelUnavailableError` | *(decision model)* | `ctx.getDecisionModel()` called in a host without decision-model support (`reason: "host-unsupported"`). | Check host support or handle gracefully before invoking decision helpers. |
| `MissingSessionCwdError` | `session-cwd-missing` | `ctx.switchSession()` targeted a session whose recorded working directory no longer exists. | Guard with `isMissingSessionCwdError(error)`. |
