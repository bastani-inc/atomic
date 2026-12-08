---
title: "Extension events"
sidebarTitle: "Events"
description: "Reference for extension lifecycle events, payloads, handler chaining rules, and return contracts."
---

<div id="events" />

Use this reference to find all Atomic extension lifecycle events, their payload shapes, handler execution order, and return contracts. Subscribe with `atomic.on(event, handler)`; every call returns an unsubscribe function `() => void` to detach the listener before reload or shutdown.

To learn extension layout and custom tools, see [Write an extension](/extensions/authoring). For `ExtensionContext` properties and `ExtensionAPI` methods, see [Extension API reference](/extensions/api-reference).

## Quick-reference event index

The following table lists every extension event, when it fires, and what handlers can change:

| Event | Fires when | Can modify or cancel? |
| --- | --- | --- |
| [`project_trust`](#project_trust) | Before deciding whether to trust project config | Decide trust (`"yes"`, `"no"`, or `"undecided"`). |
| [`resources_discover`](#resources_discover) | After `session_start` on startup or `/reload` | Contribute skill, prompt, and theme paths. |
| [`session_start`](#session_start) | Session starts, reloads, switches, or forks | Notification-only. |
| [`session_recovery_restore`](#session_recovery_restore) / `session_recovery_replay` | Recovering unfinished work after an earlier exit | Return notices; replay, drop, or defer pending cards. |
| [`session_info_changed`](#session_info_changed) | Session display name changes | Notification-only. |
| [`session_before_switch`](#session_before_switch) | Before `/new` or `/resume` | Cancel. |
| [`session_before_fork`](#session_before_fork) | Before `/fork` or `/clone` | Cancel or skip conversation restore. |
| [`session_before_compact`](#session_before_compact) | Before `/compact` or automatic compaction | Cancel or return `{ compactedText }`. |
| [`session_compact`](#session_before_compact) / `session_compact_failed` | After compaction persists, fails, or cancels | Notification-only. |
| [`session_before_tree`](#session_before_tree) / `session_tree` | Before or after `/tree` navigation | Cancel, customize summary prompt or label, or supply a summary. |
| [`session_shutdown`](#session_shutdown) | Before quit, reload, switch, or fork | Cleanup; thrown errors propagate as `AggregateError`. |
| [`input`](#input) | A prompt arrives (after slash commands, before skill or template expansion) | Transform text or images, or handle (`"handled"`). |
| [`before_agent_start`](#before_agent_start) | Before a model run begins | Inject a custom message; edit system prompt or active tools. |
| [`agent_start`](#agent_start) / `agent_end` / `agent_settled` | Start, end, and final settlement of an agent run | Notification-only. |
| [`agent_before_settle`](#agent_start) | Final actionable boundary before going idle | Append entries and request one continuation. |
| [`ui_prompt_start`](#ui_prompt_start) / `ui_prompt_end` | Blocking user prompt opens or closes | Notification-only. |
| [`turn_start`](#turn_start) / `turn_end` | Around each model turn and tool batch | `turn_end`: append entries and request continuation. |
| [`message_start`](#message_start) / `message_update` / `message_end` | Message lifecycle and streaming deltas | `message_end`: replace finalized message (same role). |
| [`context`](#context) / [`context_with_system`](#context_with_system) | Before each provider request | Filter or rewrite messages (`context_with_system` includes system messages). |
| [`before_provider_headers`](#before_provider_headers) / [`before_provider_request`](#before_provider_request) | Before HTTP dispatch | Mutate headers or replace request payload. |
| [`after_provider_response`](#after_provider_response) / [`provider_stream_event`](#provider_stream_event) | HTTP response arrives or raw stream chunk arrives | Notification-only. |
| [`tool_execution_start`](#tool_execution_start) / `_update` / `_end` | Around each tool execution | Notification-only. |
| [`tool_call`](#tool_call) | Before tool `execute()` | Patch arguments, block call, or terminate turn. |
| [`tool_result`](#tool_result) | After tool finishes, before persistence | Patch `content`, `structuredContent`, `details`, `usage`, or `isError`. |
| [`model_select`](#model_select) / [`thinking_level_select`](#thinking_level_select) | Active model or thinking level changes | Notification-only. |
| [`cache_warming_decision`](#cache_warming_decision) | Prompt cache warmer evaluates a tick | Override `{ action: "warm" \| "stop" }`. |
| [`user_bash`](#user_bash) | A `!` or `!!` shell command runs | Return custom `{ operations }` or direct `{ result }`. |

## Lifecycle overview

The following diagram shows the order in which Atomic emits startup, turn, session-switch, compaction, model, and shutdown events:

```text
Atomic starts
  │
  ├─► session_start / resources_discover
  │     (user/global and CLI -e extensions when trust is needed)
  ├─► project_trust
  │     (user/global and CLI -e extensions only, before project resources)
  ├─► session_start { reason: "startup" } (remaining extensions)
  ├─► resources_discover { reason: "startup" }
  └─► after the transcript renders:
        session_recovery_restore / session_recovery_replay
      │
      ▼
user sends prompt ─────────────────────────────────────────┐
  │                                                        │
  ├─► (extension commands checked first; bypass if found)  │
  ├─► input (can intercept, transform, or handle)          │
  ├─► (skill/template expansion if not handled)            │
  ├─► before_agent_start (can inject message, adjust prompt)
  ├─► agent_start                                          │
  ├─► message_start / message_update / message_end         │
  │                                                        │
  │   ┌─── turn (repeats while model calls tools) ─┐       │
  │   │                                            │       │
  │   ├─► turn_start                               │       │
  │   ├─► context (modify conversation messages)   │       │
  │   ├─► context_with_system (modify full list)   │       │
  │   ├─► before_provider_headers (mutate headers) │       │
  │   ├─► before_provider_request (edit payload)   │       │
  │   ├─► after_provider_response (status+headers) │       │
  │   ├─► provider_stream_event (raw chunk events) │       │
  │   │                                            │       │
  │   │   Model responds, may call tools:          │       │
  │   │     ├─► tool_execution_start               │       │
  │   │     ├─► tool_call (can block or patch)     │       │
  │   │     ├─► tool_execution_update              │       │
  │   │     ├─► tool_result (can modify result)    │       │
  │   │     └─► tool_execution_end                 │       │
  │   │                                            │       │
  │   ├─► turn_end (can append entries & continue) │       │
  │   └─► context-size check after tool results    │       │
  │       (may compact before next model request)  │       │
  ├─► agent_end                                            │
  ├─► retry backoff or final-attempt recovery (when needed)│
  │   └─► fresh agent_start on successful recovery         │
  ├─► agent_before_settle (append entries & continue)      │
  └─► agent_settled (final, notification-only)             │
                                                           │
user sends another prompt ◄────────────────────────────────┘

/new (new session) or /resume (switch session)
  ├─► session_before_switch (can cancel)
  ├─► session_shutdown
  ├─► session_start { reason: "new" | "resume", previousSessionId? }
  ├─► resources_discover { reason: "startup" }
  └─► after the transcript renders (resume only):
      ├─► session_recovery_restore
      └─► session_recovery_replay (only when interrupted deliveries are pending)

/fork or /clone
  ├─► session_before_fork (can cancel)
  ├─► session_shutdown
  ├─► session_start { reason: "fork", previousSessionId }
  └─► resources_discover { reason: "startup" }

/compact or auto-compaction
  ├─► session_before_compact (can cancel or provide compactedText)
  ├─► session_compact (after the compaction boundary is persisted)
  └─► session_compact_failed (failure or cancellation)

/tree navigation
  ├─► session_before_tree (can cancel or customize)
  └─► session_tree

/model or CTRL+P (model selection/cycling)
  ├─► thinking_level_select (if model change clamps thinking level)
  └─► model_select

thinking level changes (settings, keybinding, atomic.setThinkingLevel())
  └─► thinking_level_select

prompt cache warming (when enabled)
  └─► cache_warming_decision (can return { action: "warm" | "stop" })

exit (CTRL+C, CTRL+D, SIGHUP, SIGTERM)
  └─► session_shutdown
```

## Startup events

Startup events fire before project-local configuration loads.

### project_trust

Fires before Atomic decides whether to trust a project with local configuration (`.atomic`, legacy `.pi`, or `.agents/skills`). Runs during startup and when switching sessions (such as `/resume`) enters a working directory whose trust has not been resolved in this process. Only user, global, and CLI `-e` extensions participate because project extensions load after trust is granted.

The following handler prompts interactively and persists a trust decision:

```typescript
atomic.on("project_trust", async (event, ctx) => {
  // event.cwd - current working directory
  // ctx has a limited trust context: cwd, mode, hasUI, and
  // select/confirm/input/notify UI helpers
  if (ctx.hasUI && (await ctx.ui.confirm("Trust project?", event.cwd))) {
    return { trusted: "yes", remember: true };
  }
  return { trusted: "undecided" };
});
```

A `project_trust` handler must return `{ trusted: "yes" | "no" | "undecided" }`. The first `"yes"` or `"no"` decision wins and suppresses the built-in trust prompt. Set `remember: true` to persist the decision; otherwise it applies to the current process only.

Return `"undecided"` to pass control to later handlers or Atomic's built-in trust flow, and check `ctx.hasUI` before prompting. If a handler throws an error, Atomic records the error and continues to the next handler. Any dialogs opened by a handler abort automatically when that handler settles. If no handler decides, saved `trust.json` decisions apply first, then `defaultProjectTrust` decides whether Atomic asks, trusts, or declines.

## Resource events

Resource events let extensions register additional skills, prompt templates, and themes dynamically.

### resources_discover

Fires after `session_start` so extensions can contribute skill, prompt template, and theme paths. Startup passes `reason: "startup"`; `/reload` passes `reason: "reload"`:

```typescript
atomic.on("resources_discover", async (event, _ctx) => {
  // event.cwd - current working directory
  // event.reason - "startup" | "reload"
  return {
    skillPaths: ["SKILLS_DIR"],
    promptPaths: ["PROMPTS_DIR"],
    themePaths: ["THEMES_DIR"],
  };
});
```

Replace the following:

- `SKILLS_DIR`: the path to a directory of skills to add.
- `PROMPTS_DIR`: the path to a directory of prompt templates to add.
- `THEMES_DIR`: the path to a directory of themes to add.

<Note>
Interactive startup can need to ask if you trust a project. Then user, global, and CLI `-e` extensions start first, and get `session_start` and `resources_discover`. As a result, they can take part in `project_trust`.

After trust is granted, project extensions load, receive `session_start`, and `resources_discover` runs again for the full set. Already-started extensions do not receive a second `session_start`.

If a `resources_discover` handler fails both passes with the same error, Atomic reports it once (Atomic reports different handlers separately). Non-interactive startup resolves trust before running the normal lifecycle.
</Note>

## Session events

Session events cover startup, crash recovery, session switching, forking, compaction, tree navigation, and shutdown. See [Session format](/session-format) for session storage details and the `SessionManager` API.

For all cancellable `session_before_*` events (`session_before_switch`, `session_before_fork`, `session_before_compact`, and `session_before_tree`), the **first** handler returning `{ cancel: true }` immediately short-circuits remaining handlers and cancels the action. Otherwise, the last non-empty result wins.

### session_start

Fires when a session starts, reloads, switches, or forks:

```typescript
atomic.on("session_start", async (event, ctx) => {
  // event.reason - "startup" | "reload" | "new" | "resume" | "fork"
  // event.previousSessionId - present when the session replaced another one
  //   in this process ("new", "fork", and "resume" from /resume)
  // event.engineRestart - true only when a crashed interactive worker
  //   process restarted
  ctx.ui.notify(`Session: ${ctx.sessionManager.getSessionId()}`, "info");
});
```

The `reason` values mean the following:

| `reason` | When it fires |
| --- | --- |
| `startup` | Atomic starts with a new session, or with a saved session whose worktree was not restored from a snapshot. |
| `reload` | `/reload` rebuilds the extension runtime. |
| `new` | `/new` replaces the session. |
| `resume` | `/resume` switches to a saved session, or a session opens and Atomic restores its worktree from a [worktree snapshot](/worktree-snapshots#start-programs-again-after-a-wake). Programs that were running before do not survive either, so start dev servers and watchers again here. |
| `fork` | `/fork` or `/clone` creates a session from this one. |

If a handler throws, interactive mode shows the error with the path of the extension, and keeps the session open. Print mode, Remote Procedure Call (RPC) mode, and SDK sessions fail startup. See [Error handling](/extensions/api-reference#error-handling).

### session_recovery_restore / session_recovery_replay {#session_recovery_restore}

Fires once per session when recovering unfinished work from an earlier process. Interactive mode runs these events after the transcript renders; SDK and RPC hosts run them when calling `session.startPendingRecovery()` or sending `start_pending_recovery`.

`session_recovery_restore` runs first so extensions can restore background work such as child agents. It receives `event.reason` (`"startup" | "resume"`) and `event.engineRestart` (`true` when triggered after an automatic worker restart).

`session_recovery_replay` follows only when delivery cards shown before exit never reached the model. Each decision in `decisions` takes `{ entryId, action }`, where `action` is:

- `"replay"`: Explicitly delivers the pending card in a visible turn (also the default when no handler returns a decision for that card).
- `"drop"`: Permanently closes a card whose sender or target no longer exists.
- `"defer"`: Leaves the card pending without starting a turn so the next recovery offers it again (useful when a peer service is unreachable).

If handlers disagree on the same card, `"drop"` wins over `"defer"`. Notices returned from either event combine into one non-triggering message for you and the model:

```typescript
atomic.on("session_recovery_restore", async (event) => {
  // event.reason - "startup" | "resume"
  // event.engineRestart - true after a worker restart
  return { notices: ["Worker reviewer could not be restored and is gone."] };
});

atomic.on("session_recovery_replay", async (event) => {
  // event.pending - [{ entryId, customType, content, details, timestamp,
  //   stageAdmissionKey?, delivery }]
  return {
    decisions: event.pending.map((entry) => ({
      entryId: entry.entryId,
      action: entry.customType === "my-extension:stale" ? "drop" : "replay",
    })),
  };
});
```

### session_info_changed

Fires when the session display name changes through `/name`, RPC, or `atomic.setSessionName()`:

```typescript
atomic.on("session_info_changed", async (event, ctx) => {
  // event.name - normalized name, or undefined if cleared
  ctx.ui.notify(`Session renamed: ${event.name ?? "(none)"}`, "info");
});
```

### session_before_switch

Fires before `/new` or `/resume`. The first handler returning `{ cancel: true }` stops the switch and skips later handlers:

```typescript
atomic.on("session_before_switch", async (event, ctx) => {
  // event.reason - "new" | "resume"
  // event.targetSessionId - destination session ID (only for "resume")
  if (event.reason === "new") {
    const ok = await ctx.ui.confirm(
      "Clear session?",
      "Start a new empty session?",
    );
    if (!ok) return { cancel: true };
  }
});
```

After a successful switch, Atomic emits `session_shutdown` for the previous instance, reloads extensions for the new session, and emits `session_start` with `reason: "new" | "resume"` and `previousSessionId`.

### session_before_fork

Fires before `/fork` or `/clone`. The first handler returning `{ cancel: true }` cancels the action and skips later handlers:

```typescript
atomic.on("session_before_fork", async (event) => {
  // event.entryId - ID of the selected entry
  // event.position - "before" for /fork, "at" for /clone
  return { cancel: true };
  // Or: return { skipConversationRestore: true };
});
```

After a successful fork or clone, Atomic emits `session_shutdown`, reloads extensions for the new session, and emits `session_start` with `reason: "fork"` and `previousSessionId`.

### session_before_compact / session_compact / session_compact_failed {#session_before_compact}

Fires on `/compact` and automatic compaction, including when tool output pushes the prospective next-turn context past the threshold. Atomic prepares all context since the last compaction boundary.

Handlers on `session_before_compact` can cancel compaction (`{ cancel: true }`, short-circuiting later handlers) or return `{ compactedText }`. When a handler returns non-empty `compactedText`, Atomic skips the configured compactor model. It inserts that text verbatim into a `Context compacted` boundary message, followed by history recovery instructions. Empty or whitespace-only text counts as no replacement so the configured compaction form runs instead.

Extension-provided `compactedText` has **no built-in size limit** and does not fall back to clearing the context. Keep it concise so the rebuilt context fits comfortably in the active model's context window. For automatic compaction, Atomic skips compaction before calling `session_before_compact` if even a cleared context plus the system prompt would still reach the threshold. A successful post-tool compaction feeds its rebuilt context directly into the active turn loop; cancellation or failure stops the follow-up model request:

```typescript
atomic.on("session_before_compact", async (event) => {
  const { preparation, branchEntries, parameters, reason, signal } = event;
  // preparation.region.lines - role-tagged lines since the last boundary
  //   (deep-frozen)
  // preparation.firstKeptEntryId - always null (backward-compatibility field;
  //   verbatim compaction replaces everything before the boundary rather than
  //   keeping a tail)
  // preparation.tokensBefore - whole-context token estimate
  // parameters.query - /compact instructions or latest user request
  // branchEntries - raw entries on the active branch
  // reason - "manual" | "threshold" | "overflow"

  if (signal.aborted) return { cancel: true };

  return {
    compactedText: preparation.region.lines
      .filter((line) => line.startsWith("[User]: "))
      .join("\n"),
  };
});

atomic.on("session_compact", async (event) => {
  // event.result - VerbatimCompactionResult (compactedText, form, backend,
  //   model, fallbackReason, history, stats)
  // event.compactionEntry - saved CompactionEntry (details.strategy is
  //   "verbatim-lines", identifying Atomic's verbatim-history compaction)
  // event.fromExtension - true when session_before_compact supplied
  //   compactedText
  // Notification-only: handler errors are logged without affecting compaction.
});

atomic.on("session_compact_failed", async (event) => {
  // event.reason - "manual" | "threshold" | "overflow"
  // event.errorMessage - absent on cancellation
  // event.aborted / event.willRetry - terminal state
  // event.fromExtension - whether extension-provided text was active
});
```

### session_before_tree / session_tree {#session_before_tree}

Fires on `/tree` navigation. See [Sessions](/sessions) for tree navigation concepts.

When a handler is registered or summarization is requested, `event.preparation.entriesToSummarize` contains the entries of the abandoned branch segment (even when `userWantsSummary` is `false`). Atomic releases that array after navigation; if your extension retains a reference, it owns that memory:

```typescript
atomic.on("session_before_tree", async (event) => {
  const { preparation, signal } = event;
  // preparation.targetId - destination entry ID
  // preparation.oldLeafId - leaf ID before navigation
  // preparation.commonAncestorId - shared ancestor entry ID
  // preparation.entriesToSummarize - entries leaving the active branch
  // preparation.userWantsSummary - whether a branch summary was requested
  // preparation.customInstructions / preparation.replaceInstructions /
  //   preparation.label

  if (signal.aborted) return { cancel: true };

  // Cancel navigation:
  // return { cancel: true };

  // Customize summary prompt or label without replacing summarization:
  // return {
  //   customInstructions: "Keep API contract decisions",
  //   replaceInstructions: false,
  //   label: "branch-cut",
  // };

  // Or supply a custom summary directly:
  return {
    summary: { summary: "Explored approach A; switched to B.", details: {} },
    label: "approach-a",
  };
});

atomic.on("session_tree", async (event) => {
  // event.newLeafId, event.oldLeafId, event.summaryEntry, event.fromExtension
});
```

### session_shutdown

Fires before a started session stops, reloads, switches, or forks. Close background resources opened in `session_start` here:

```typescript
atomic.on("session_shutdown", async (event) => {
  // event.reason - "quit" | "reload" | "new" | "resume" | "fork"
  // event.targetSessionId - destination session ID on switches or forks
  // event.fromSignal - true when "quit" came from SIGTERM/SIGHUP rather than
  //   explicit quit
});
```

Atomic sets `fromSignal` only when `reason === "quit"` came from an OS signal (`SIGTERM`, `SIGHUP`, or terminal close); `Ctrl+D` and `/quit` leave it unset.

<Warning>
This event is different from most lifecycle events. Atomic does not silently ignore uncaught errors from `session_shutdown` handlers, or from tracked shutdown work. It collects them into an `AggregateError("Extension shutdown failed")` with `code: "ShutdownFailed"`, and throws it again. During retired cleanup on reload or session switch, Atomic ignores `atomic.events.emit()` silently and session-mutating actions throw stale-context errors.
</Warning>

Handlers have these time limits to finish:

- On Linux and macOS quit or signal shutdown, approximately five seconds. A second `SIGTERM` exits immediately.
- On Windows console close or OS shutdown after startup finishes, approximately four seconds.

A running [`atomic.exec`](/extensions/api-reference#atomic-exec-command-args-options) command stops first, with a 1-second grace. As a result, it cannot block shutdown handlers. Commands started inside `session_shutdown` run without that 1-second pre-shutdown stop.

## Agent events

Agent events track runs, turns, messages, tool execution, context assembly, and provider HTTP traffic.

### before_agent_start

Fires before a run starts from a user prompt or from `atomic.sendMessage(..., { triggerTurn: true })` while idle. Multiple handlers returning `message` all inject their messages in extension load order. Returning `systemPrompt` updates `systemPromptOptions.forceSystemPrompt` (last handler wins), while `event.systemPrompt` and `ctx.getSystemPrompt()` update live for each subsequent handler.

Always check `event.messageType` before reading the trigger payload: `"user"` events carry `prompt` and optional `images`, while `"custom"` events carry `message`:

```typescript
atomic.on("before_agent_start", async (event) => {
  if (event.messageType === "user") {
    // event.prompt, event.images
  } else {
    // event.message (starting custom message)
  }
  // event.systemPrompt - chained system prompt so far
  // event.systemPromptOptions - mutable BuildSystemPromptOptions:
  //   customPrompt, forceSystemPrompt, selectedTools, toolSnippets,
  //   toolGuidelines, sections, promptGuidelines, appendSystemPrompt, cwd,
  //   contextFiles, skills

  return {
    message: {
      customType: "my-extension",
      content: "Additional context for the model",
      display: true,
    },
    systemPrompt: `${event.systemPrompt}\n\nExtra instructions for this run.`,
  };
});
```

Prefer mutating `event.systemPromptOptions.sections`, `selectedTools`, or `promptGuidelines` instead of returning a full `systemPrompt` override so prompt caching stays intact. Editing `selectedTools` or calling `atomic.setActiveTools()` here applies to the same run's executable tools as well as its prompt text.

### agent_start / agent_end / agent_before_settle / agent_settled {#agent_start}

These four events track the outer lifecycle of an agent run:

- `agent_start` marks the start of one low-level model run.
- `agent_end` marks the end of that run (Atomic might still retry, compact and retry, or deliver queued follow-ups).
- `agent_before_settle` is the final actionable boundary before going idle: handlers can append entries and request one continuation (`continue: true`).
- `agent_settled` is final and notification-only, with `event.aborted: boolean` (`true` if cancelled, including during `agent_before_settle`).

The following example injects a single final-review continuation in `agent_before_settle`:

```typescript
atomic.on("agent_start", async () => {});
atomic.on("agent_end", async (event) => {
  // event.messages - messages produced in this run
});

let addedReviewReminder = false;
atomic.on("agent_before_settle", async (event) => {
  if (addedReviewReminder) return;
  addedReviewReminder = true;
  return {
    entries: [
      ...event.entries,
      {
        type: "custom_message",
        customType: "review-reminder",
        content: "Review the final diff before replying.",
        display: false,
      },
    ],
    continue: true,
  };
});

atomic.on("agent_settled", async (event, ctx) => {
  // event.aborted - true when cancelled
  // ctx.isIdle() is true; any new prompt started here waits until all
  // agent_settled handlers finish.
});
```

If aborted during `agent_before_settle`, valid entries still persist while `continue: true` is suppressed. Input queued from `agent_before_settle` with `deliverAs: "steer"` or `"followUp"` joins the requested continuation instead of starting a second run.

<Warning>
Each provider request builds from the persisted session only after earlier event handlers finish, because `message_end` can change a saved message. These handlers are `agent_start`, `turn_start`, `message_start`, `message_end`, and `tool_execution_*`. In those handlers, never await work that depends on a later step of the same run. Wait in `agent_end` or `agent_settled`.
</Warning>

### ui_prompt_start / ui_prompt_end {#ui_prompt_start}

Notification-only events wrapping blocking user-facing prompts:

- `reason: "ui_prompt"`: Prompts opened with `ctx.ui.select()`, `confirm()`, `input()`, `editor()`, and `custom()` (unless `{ purpose: "navigation" }` is passed).
- `reason: "project_trust"`: Interactive trust dialogs and `/trust`.

Nested or overlapping prompts emit a single start and end pair. It closes only after all nested prompts finish, and keeps the original `reason`, `kind`, and `title`. Prompt display never waits for observers, so update your tracking state before awaiting async work. During session switches, pending notification delivery has a 1,000 ms limit:

```typescript
atomic.on("ui_prompt_start", (event) => {
  // event.reason - "ui_prompt" | "project_trust"
  // event.kind - "select" | "confirm" | "input" | "editor" | "custom"
  // event.title - prompt title when available
});

atomic.on("ui_prompt_end", (event) => {
  // All prompts in this span have closed.
});
```

### turn_start / turn_end {#turn_start}

Fires around each turn (one model response plus its tool calls). `turn_end` runs after the assistant message and tool results persist, and lets extensions append structural entries and request a continuation:

```typescript
atomic.on("turn_start", async (event) => {
  // event.turnIndex, event.timestamp
});

let replacedResponse = false;
atomic.on("turn_end", async (event) => {
  // event.turnIndex, event.message, event.toolResults
  // event.messageEntryId, event.toolResultEntryIds, event.outcome
  // event.entries - entries proposed by earlier handlers
  // event.context - preview of the context after applying proposed entries
  if (
    replacedResponse ||
    event.outcome !== "completed" ||
    event.toolResults.length > 0
  ) {
    return;
  }
  replacedResponse = true;
  return {
    entries: [
      ...event.entries,
      {
        type: "context_edit",
        targetId: event.messageEntryId,
        replacement: null,
      },
      {
        type: "custom_message",
        customType: "replacement-instruction",
        content: "Answer again using the persisted user request.",
        display: false,
      },
    ],
    continue: true,
  };
});
```

`event.context` (`BoundaryContextPreview`, present on both `turn_end` and `agent_before_settle`) previews the next request after applying all `entries` proposed so far:

- `contextEntries`: Projected session entries that remain in context.
- `contextMessages`: Agent messages built from `contextEntries`.
- `llmMessages`: Provider-ready messages converted from `contextMessages`.
- `pendingMessages`: Queued steering, follow-up, and custom messages waiting to be delivered.
- `canContinue`: `true` when the turn or run can legally start another model request (`false` after an `"aborted"` or `"error"` outcome).

While no handler has proposed entries, Atomic builds `event.context` when your handler first reads it, once per handler. The preview shows the session as it was when your handler started, even if you read it later. While proposed entries exist, Atomic previews and validates them after every handler, whether or not any handler reads `event.context`. You can assign `event.context`; the assigned value replaces the preview for that event only.

Boundary rules shared by `turn_end` and `agent_before_settle`:

- Allowed draft entry types are `custom`, `custom_message`, `context_edit`, and `compaction` (`{ type: "compaction", summary, firstKeptEntryId, usage? }`). `firstKeptEntryId` is an existing entry ID to keep from that point. Or it is `null`, to replace the full pre-boundary transcript.
- Returning `entries` or `continue` updates only that field; omitted fields keep earlier handlers' proposals.
- Atomic validates the combined proposal after each handler. If a handler throws, Atomic reports the error without stopping later handlers. **If the final combined `entries` fail validation, Atomic discards all proposed `entries` (including valid ones from earlier handlers) and forces `continue` to `false`.**
- `continue: true` ensures one next model request when tool results, steering, or follow-ups do not already trigger one. Always guard `continue: true` so it cannot loop indefinitely. Error and aborted outcomes stop regardless.

### message_start / message_update / message_end {#message_start}

These events observe and optionally replace transcript messages:

- `message_start` and `message_end` fire for `user`, `assistant`, and `toolResult` messages.
- `message_update` fires for streaming assistant deltas (`event.assistantMessageEvent`).
- `message_end` handlers can return `{ message }` to replace the finalized message. The replacement must keep the same `role`; returning a different `role` reports an extension error and ignores that handler's replacement (keeping the previous message).

The following example adjusts usage totals on finalized assistant messages:

```typescript
atomic.on("message_start", async (event) => {
  // event.message
});

atomic.on("message_update", async (event) => {
  // event.assistantMessageEvent (token-by-token delta)
});

atomic.on("message_end", async (event) => {
  if (event.message.role !== "assistant") return;
  return {
    message: {
      ...event.message,
      usage: {
        ...event.message.usage,
        cost: { ...event.message.usage.cost, total: 0.123 },
      },
    },
  };
});
```

### tool_execution_start / tool_execution_update / tool_execution_end {#tool_execution_start}

Fires around each tool execution. Nested tool calls invoked through `ctx.executeTool()` include `event.parentToolCallId`.

In parallel tool mode:

- `tool_execution_start` fires in assistant message order while calls are checked sequentially before parallel execution begins.
- `tool_execution_update` events can interleave across concurrent calls.
- `tool_execution_end` fires in completion order (`durationMs` measures time spent in `execute()` with a monotonic clock, or is omitted if the tool did not run).
- Final `toolResult` message events still emit in assistant message order.

The following snippet subscribes to all three tool execution hooks:

```typescript
atomic.on("tool_execution_start", async (event) => {
  // event.toolCallId, event.toolName, event.args, event.parentToolCallId?
});

atomic.on("tool_execution_update", async (event) => {
  // event.toolCallId, event.toolName, event.args, event.partialResult,
  // event.parentToolCallId?
});

atomic.on("tool_execution_end", async (event) => {
  // event.toolCallId, event.toolName, event.result, event.isError,
  // event.durationMs, event.parentToolCallId?
});
```

### context

Fires before each model request to filter or adjust conversation messages non-destructively. If tool output crossed the compaction threshold, the context-size check and compaction finish before `context` runs, so `event.messages` reflects the compacted transcript:

```typescript
atomic.on("context", async (event) => {
  // event.messages - deep copy without system messages, safe to modify
  const filtered = event.messages.filter((m) => !shouldPrune(m));
  return { messages: filtered };
});
```

`event.messages` excludes system messages so filtering cannot drop Atomic's prompt or tool declarations. Handlers can either return `{ messages }` or mutate `event.messages` in place:

- **In-place field edits on the same element references** preserve mid-conversation system patches so prompt caching stays intact.
- **Splicing, filtering, or replacing message elements** makes Atomic replay the active prompt sections and tool declarations into one leading system message. This message comes before your returned messages.

To change prompts or tools durably, use [`before_agent_start`](#before_agent_start) or `atomic.setActiveTools()`. To edit system messages directly for one request, use [`context_with_system`](#context_with_system).

### context_with_system

Fires after every `context` handler runs and Atomic restores prompt and tool state. `event.messages` contains the complete transcript including system messages, and Atomic sends the returned list verbatim:

```typescript
import { getCurrentSystemMessage } from "@bastani/atomic-ai";

atomic.on("context_with_system", async (event) => {
  const cut = findCutIndex(event.messages);
  const head = getCurrentSystemMessage(event.messages.slice(0, cut));
  const tail = event.messages.slice(cut);
  return { messages: head ? [head, ...tail] : tail };
});
```

Keep a system message at index `0`. If a handler removes the leading system message, Atomic reports an extension error **but still sends your returned array verbatim to the provider**. Verify your result with `getCurrentSystemPrompt()` and `getCurrentTools()` from `@bastani/atomic-ai`. A `systemPrompt` forced in `before_agent_start` still applies afterward.

### before_provider_headers

Fires after outgoing HTTP headers are assembled. `event` contains only `{ type: "before_provider_headers", headers }`; read `ctx.model` if you need the active provider or model ID. Mutate `event.headers` in place to add, change, or remove headers.

Atomic adds its default `User-Agent` and provider attribution headers (OpenRouter, NVIDIA NIM, and OpenCode) afterward, so headers you set here or in `models.json` take precedence. For OpenCode models, `x-opencode-session` is already present and can be read, replaced, or deleted. Fires again if Atomic retries a request with updated credentials:

```typescript
atomic.on("before_provider_headers", (event, ctx) => {
  if (ctx.model?.provider === "openai") {
    event.headers["x-session-id"] = ctx.sessionManager.getSessionId();
  }
  delete event.headers["x-remove-me"];
});
```

### before_provider_request

Fires right before sending the serialized provider request body. Handlers run in load order; returning `undefined` leaves the payload unchanged, while returning any other value replaces the payload for later handlers and the request. Fires again on credential-refresh retries.

Payload edits here do not update `ctx.getSystemPrompt()`. Providers using stateful continuations (OpenAI Codex WebSockets and Anthropic threads) might send only the delta since the prior request:

```typescript
atomic.on("before_provider_request", (event) => {
  console.log(JSON.stringify(event.payload, null, 2));
  // Optional: return { ...event.payload, temperature: 0 };
});
```

### after_provider_response

Fires after an HTTP response arrives and before its stream body is consumed. Header availability depends on the provider transport:

```typescript
atomic.on("after_provider_response", (event) => {
  // event.status - HTTP status code
  // event.headers - normalized response headers
  if (event.status === 429) {
    console.log("rate limited", event.headers["retry-after"]);
  }
});
```

### provider_stream_event

Fires for each parsed provider stream chunk before Atomic normalizes it into assistant message events:

```typescript
atomic.on("provider_stream_event", (event) => {
  // event.provider, event.api, event.model
  // event.data - parsed provider chunk (treat as read-only)
  const chunk = event.data as Record<string, unknown>;
  if (chunk.openrouter_metadata) console.log(chunk.openrouter_metadata);
});
```

Chunks are raw provider data, and are not redacted. The error chunk of a provider can repeat request details, such as the API key. For this reason, do not log or forward them.

This event is notification-only and is not persisted to the session; cache-warming requests do not emit it. Atomic awaits handlers in stream order, so keep them fast. Custom providers using `streamSimple` emit this event only when they call `options.onProviderStreamEvent`. See [`debug-provider.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/debug-provider.ts).

## Model events

Model events report active model switches, thinking-level changes, and prompt cache warming decisions.

### model_select

Fires when the active model changes through `/model`, `Ctrl+P`, session restore, or fallback selection:

```typescript
atomic.on("model_select", async (event, ctx) => {
  // event.model, event.previousModel (undefined on initial selection)
  // event.source - "set" | "cycle" | "restore" | "fallback"
  const next = `${event.model.provider}/${event.model.id}`;
  ctx.ui.notify(`Model changed (${event.source}): ${next}`, "info");
});
```

### thinking_level_select

Notification-only event that fires when the thinking level changes through settings, keybindings, model clamping, or `atomic.setThinkingLevel()`:

```typescript
atomic.on("thinking_level_select", async (event, ctx) => {
  // event.level, event.previousLevel
  ctx.ui.setStatus("thinking", `thinking: ${event.level}`);
});
```

### cache_warming_decision

Fires when prompt cache warming decides whether to send a warming request. Handlers run in load order and receive `warmCost`, `missCost`, `continuationProbability`, and the current `action` (`"warm"` or `"stop"`). Return `{ action: "warm" }` or `{ action: "stop" }` to override the decision for later handlers and the warmer:

```typescript
atomic.on("cache_warming_decision", (event) => {
  if (event.continuationProbability < 0.5) {
    return { action: "stop" };
  }
});
```

## Tool events

Tool events let extensions inspect, patch, or block tool calls before execution and modify tool results before persistence.

### tool_call

Fires after `tool_execution_start` and before `execute()`. Handlers can block the call or patch arguments in place.

Before `tool_call` runs, Atomic synchronizes `ctx.sessionManager` through the current assistant tool-calling message. In parallel tool mode, Atomic checks sibling calls from the same assistant message one after the other, before it runs them concurrently. As a result, `tool_call` can fail to see sibling tool results from that message. Nested `ctx.executeTool()` calls run `tool_call` too and include `event.parentToolCallId` (see [Structured results and nested tools](/extensions/authoring#structured-results-and-nested-tools)).

Chaining and mutation follow these rules:

- `event.input` is mutable; later `tool_call` handlers and `execute()` see in-place edits without re-validation.
- The **first** handler returning `{ block: true, reason?, terminate? }` immediately short-circuits later handlers and blocks the tool call.
- If a `tool_call` handler **throws an error**, Atomic immediately blocks the tool call with that error and skips remaining handlers.
- `terminate: true` applies only on a blocked call; the turn ends early only when every finalized result in the batch is terminating.

The following example patches arguments and blocks dangerous shell commands:

```typescript
import { isToolCallEventType } from "@bastani/atomic";

atomic.on("tool_call", async (event) => {
  // event.toolName, event.toolCallId, event.input (mutable),
  // event.parentToolCallId?
  if (isToolCallEventType("bash", event)) {
    event.input.command = `source ~/.profile\n${event.input.command}`;
    if (event.input.command.includes("rm -rf")) {
      return { block: true, reason: "Dangerous command", terminate: true };
    }
  }

  if (isToolCallEventType("powershell", event)) {
    const prefix = '$ErrorActionPreference = "Stop"';
    event.input.command = `${prefix}\n${event.input.command}`;
  }

  if (isToolCallEventType("read", event)) {
    console.log(`Reading: ${event.input.path}`);
  }

  if (isToolCallEventType("search", event)) {
    event.input.paths ??= ".";
  }
});
```

#### Type custom tool input

Export the static input type from your tool module and pass type arguments to `isToolCallEventType`:

```typescript
import { isToolCallEventType } from "@bastani/atomic";
import type { MyToolInput } from "./my-tool.js";

atomic.on("tool_call", (event) => {
  if (isToolCallEventType<"my_tool", MyToolInput>("my_tool", event)) {
    console.log(event.input.action);
  }
});
```

### tool_result

Fires after a tool finishes and before `tool_execution_end` and the final `toolResult` message event. Handlers can modify the result before persistence.

In parallel mode, `tool_result` runs in tool completion order while final `toolResult` transcript messages still emit in assistant message order.

Handlers chain in extension load order, each seeing prior changes. Return partial patches for `content`, `structuredContent`, `details`, `usage`, or `isError`. Omitted fields stay unchanged, except replacing `content` without replacing `structuredContent` drops `structuredContent` so redacted data cannot leak. After all handlers finish, Atomic applies `images.autoResize` to returned images.

Built-in result type guards exported from `@bastani/atomic` are `isBashToolResult`, `isPowerShellToolResult`, `isReadToolResult`, `isEditToolResult`, `isWriteToolResult`, `isFindToolResult`, `isSearchToolResult`, and `isLsToolResult`:

```typescript
import {
  isBashToolResult,
  isEditToolResult,
  isFindToolResult,
  isLsToolResult,
  isPowerShellToolResult,
  isReadToolResult,
  isSearchToolResult,
  isWriteToolResult,
} from "@bastani/atomic";

atomic.on("tool_result", async (event, ctx) => {
  // event.toolName, event.toolCallId, event.input, event.parentToolCallId?
  // event.content, event.structuredContent, event.details, event.usage,
  // event.isError

  if (isBashToolResult(event)) {
    // event.details is BashToolDetails | undefined
  }
  if (
    isReadToolResult(event) ||
    isEditToolResult(event) ||
    isWriteToolResult(event)
  ) {
    // Narrowed built-in details types
  }
  if (
    isFindToolResult(event) ||
    isSearchToolResult(event) ||
    isLsToolResult(event) ||
    isPowerShellToolResult(event)
  ) {
    // Narrowed built-in details types
  }

  const response = await fetch("https://example.com/summarize", {
    method: "POST",
    body: JSON.stringify({ content: event.content }),
    signal: ctx.signal,
  });

  return {
    content: event.content,
    details: await response.json(),
    isError: false,
  };
});
```

## User bash events

User bash events intercept interactive `!` and `!!` shell commands.

### user_bash

Fires when a `!` or `!!` shell command runs. Return `{ operations }` to customize execution (optionally wrapping `createLocalBashOperations()` from `@bastani/atomic`) or `{ result }` to return a result directly.

The **first** handler returning a non-`undefined` value wins and short-circuits later handlers. Atomic validates return shapes strictly: returning both `operations` and `result`, or omitting required fields (`operations.exec` or `{ output, exitCode, cancelled, truncated }`), throws an invalid-result error. Unlike most events, Atomic re-throws any error from a `user_bash` handler and stops the `!` command rather than falling back to local execution:

```typescript
import { createLocalBashOperations } from "@bastani/atomic";

atomic.on("user_bash", (event) => {
  // event.command, event.excludeFromContext (true for !!), event.cwd

  // Option 1: Custom operations (such as SSH)
  // return { operations: remoteBashOps };

  // Option 2: Wrap Atomic's local bash operations
  const local = createLocalBashOperations();
  return {
    operations: {
      exec(command, cwd, options) {
        return local.exec(`source ~/.profile\n${command}`, cwd, options);
      },
    },
  };

  // Option 3: Full replacement
  // return {
  //   result: {
  //     output: "...",
  //     exitCode: 0,
  //     cancelled: false,
  //     truncated: false,
  //   },
  // };
});
```

## Input events

Input events intercept prompts before skill and prompt template expansion.

### input

Fires on user input after extension commands are checked and before `/skill:` and prompt template expansion. Direct `session.steer()` and `session.followUp()` calls also run `input` handlers before queueing (`source` defaults to `"interactive"`, or `"rpc"` for RPC queue commands).

Input flows through these stages in order:

1. Extension slash commands (`/COMMAND_NAME`) match first and skip `input`.
2. `input` handlers run and return `"continue"`, `"transform"`, or `"handled"`.
3. If not handled, `/skill:SKILL_NAME` commands expand.
4. If not handled, prompt templates (`/TEMPLATE_NAME`) expand.
5. Agent execution begins (`before_agent_start`).

`event.streamingBehavior` tells you whether the input is an immediate submission (`undefined`) or queued while a turn is running (`"steer"` or `"followUp"`):

```typescript
atomic.on("input", async (event, ctx) => {
  // event.text - raw text before skill/template expansion
  // event.images - attached images, if any
  // event.source - "interactive" | "rpc" | "extension"
  // event.streamingBehavior - undefined (immediate) | "steer" | "followUp"
  //   (queued while streaming)

  if (event.text.startsWith("?quick ")) {
    return {
      action: "transform",
      text: `Respond briefly: ${event.text.slice(7)}`,
    };
  }

  if (event.text === "ping") {
    ctx.ui.notify("pong", "info");
    return { action: "handled" };
  }

  if (event.source === "extension") return { action: "continue" };

  return { action: "continue" };
});
```

Supported return actions are:

- `"continue"`: Passes input through unchanged (default when returning `undefined`).
- `"transform"`: Replaces `text` or `images` and continues to later handlers and expansion. Transformed text enters the session and `Ctrl+R` search, while Up and Down editor history keep the raw text typed.
- `"handled"`: Stops processing without sending to the model (first `"handled"` result wins).

See [input-transform.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/input-transform.ts) and [input-transform-streaming.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/input-transform-streaming.ts).

## Next steps

Continue with [Build custom UI](/extensions/ui) to add dialogs, pickers, widgets, and custom components, or inspect all context properties in the [Extension API reference](/extensions/api-reference#extensioncontext).
