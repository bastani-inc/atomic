---
title: "Parse JSON event streams"
sidebarTitle: "JSON event stream"
description: "Run prompts with atomic --mode json and parse newline-delimited JSON session events in scripts and CI."
---

This guide is for developers running Atomic in shell scripts, CI pipelines, and batch jobs that need structured event output. With this page, you can do these tasks:

- Run one or more prompts with `atomic --mode json`.
- Parse the emitted newline-delimited JSON (NDJSON) events.
- Filter output with `jq`.
- Handle exit codes reliably.

If you only need plain text output, see [Non-interactive mode](/guides/non-interactive). You can need to send follow-up commands to a live process, or embed Atomic in Node.js. Then compare [RPC mode](/rpc) and the [TypeScript SDK](/sdk) on [Choose an integration mode](/programmatic).

## Before you begin

Before you run the commands on this page, confirm that you have:

- The Atomic CLI installed (see [Installation](/getting-started/installation)).
- At least one model provider configured and signed in (see [Authentication](/getting-started/authentication)).
- Optional: `jq` installed if you want to run the filtering examples.

## Run a JSON event stream

To run a prompt and emit every session event as one JSON object per line on stdout, run:

```bash
atomic --mode json "List the TypeScript files in src/"
```

To run multiple prompts in sequence within the same session, pass them as separate positional arguments:

```bash
atomic --mode json \
  "List the TypeScript files in src/" \
  "Summarize the entry points"
```

Confirm that stdout prints one JSON object per line ending with `{"type":"agent_settled","aborted":false}` and the command exits with status `0`.

## Pass input and isolate session storage

JSON mode supports the following input and isolation options:

- **Piped stdin and `@file` attachments:** Like [Print mode](/guides/non-interactive), JSON mode accepts piped stdin (`git diff | atomic --mode json "Review this diff"`) and `@file` or image arguments. Atomic prepends piped stdin ahead of positional prompt text.
- **Extension commands as prompts:** Positional prompts can invoke extension commands such as `"/mycommand"`. If a command queues turns through `atomic.sendMessage()`, JSON mode waits for those queued turns to settle before running the next prompt or exiting.
- **Per-process session storage isolation:** Pass `--storage <json>`, `--storage-file <path>`, or `--session-store <path>` (with optional `--session-prefix <prefix>`), or set `ATOMIC_STORAGE` or `ATOMIC_SESSIONS_STORAGE`, to isolate CI or script runs without editing saved settings. See [Selecting storage per process](/storage#selecting-storage-per-process).

<Note>
A saved default `provider/model` can name a provider that is not supported. Or a session storage override can fail with `StorageConfigError`. Then JSON mode writes the diagnostic to stderr, and exits with code `1`. Stdout can contain loading events, but not a model reply. Supported providers with an unknown model or missing credentials fall back through normal model selection.
</Note>

## Output format

Each line on stdout is one JSON object terminated by `\n`. [Loading events](/sessions#show-your-own-loading-indicator) (`session_load_*`) arrive before the session header, so match `type: "session"` instead of assuming the header is the first line.

With `--no-session`, the session header describes the in-memory session:

```json
{"type":"session","version":4,"id":"8f2a1c4e-9b3d-4e7a-a1b2-3c4d5e6f7a8b","createdAt":"2026-01-01T00:00:00.000Z","cwd":"/srv/payments-api"}
```

When resuming a session whose worktree blueprint build is running in another process, a `blueprint_build_waiting` event can also arrive before the session header.

Session events follow as the turn runs:

```json
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"assistant","content":[]}}
{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"Hello"}}
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]}}
{"type":"turn_end","message":{"role":"assistant","content":[{"type":"text","text":"Hello"}]},"toolResults":[]}
{"type":"agent_end","messages":[]}
{"type":"agent_settled","aborted":false}
```

Unlike RPC mode, JSON mode does not add `entryId` or `seq` fields to `message_end`.

### Wire format for `message_update`

On the wire, `message_update` omits cumulative message snapshots to keep streaming lines compact:

- Atomic strips the top-level `message` property (unlike the in-memory `AgentSessionEvent` delivered to SDK subscribers). Read the final message from `message_end`.
- Atomic strips `assistantMessageEvent.partial`.
- Atomic omits `parentToolCallId` on `message_update` lines. Each line carries only `type`, `usage`, `assistantMessageEvent`, and optional `endTurn`.
- When `assistantMessageEvent.type` is `"toolcall_start"`, Atomic injects `id` and `toolName` directly on `assistantMessageEvent`.
- Top-level `usage` carries the latest cumulative provider-reported token usage, which can stay zero until completion if the provider reports usage only at the end.
- Top-level `endTurn` appears only when the provider reported an explicit end-of-turn signal (`AssistantMessage.endTurn`, such as OpenAI Codex `end_turn`).

Atomic treats a non-assistant message on `message_update` as a protocol violation and throws an error instead of emitting fabricated usage.

## Event reference

Use these sections to find all event types that JSON mode emits.

### Session and agent events

The following table lists the session and agent events emitted on stdout:

| `type` | When emitted | Key JSON fields |
| --- | --- | --- |
| `session` | Once at startup (session header) | `version`, `id`, `createdAt`, `cwd` |
| `session_load_started` | Session loading starts | `loadId`, `target` |
| `session_load_progress` | Session loading reports progress | `loadId`, `target`, `message`, `historyEntries?` |
| `session_load_finished` | Session loading completes or cancels | `loadId`, `target`, `cancelled` |
| `session_load_failed` | Session loading fails | `loadId`, `target`, `message` |
| `agent_start` | An agent attempt begins | `turnStartedAt?`, `parentToolCallId?` |
| `agent_end` | One low-level agent loop finishes (retries or continuations might still follow) | `messages`, `retryPending?`, `parentToolCallId?` |
| `agent_settled` | No automatic retries, compaction continuations, or queued turns remain | `aborted` |
| `turn_start` | One assistant turn begins | `parentToolCallId?` |
| `turn_end` | One assistant turn finishes | `message`, `toolResults`, `parentToolCallId?` |
| `message_start` | A message begins streaming or is recorded | `message`, `parentToolCallId?` |
| `message_update` | Streaming text, thinking, or tool-call delta arrives | `usage`, `assistantMessageEvent`, `endTurn?` |
| `message_end` | A message completes (authoritative final message) | `message`, `parentToolCallId?` |
| `tool_execution_start` | A tool call begins | `toolCallId`, `toolName`, `args`, `parentToolCallId?` |
| `tool_execution_update` | A tool emits accumulated partial output | `toolCallId`, `toolName`, `args`, `partialResult`, `parentToolCallId?` |
| `tool_execution_end` | A tool call finishes | `toolCallId`, `toolName`, `result`, `isError`, `durationMs?`, `parentToolCallId?` |
| `queue_update` | Pending steering or follow-up queues change | `steering`, `followUp` |
| `entry_appended` | A durable session entry is appended | `entry` |
| `session_history_warning` | Stored session history contains damaged parent links | `code` (`"damaged_parent_links"`), `sessionId`, `warningMessage` |
| `session_history_repaired` | Stored session parent links were repaired on load | `repaired` |
| `session_released` | An idle session is released to session storage | `released` |
| `session_storage_reconnect` | An ordered PostgreSQL session save is waiting to reconnect (~10 s, then every 60 s) or recovered after a reported wait | `state` (`"waiting" \| "recovered"`), `elapsedMs`, `reconnecting` |
| `session_info_changed` | Session display name changes | `name` |
| `model_changed` | Active model changes | `model`, `previousModel`, `source` (`"set" \| "cycle" \| "restore" \| "fallback"`) |
| `thinking_level_changed` | Active thinking level changes | `level` |
| `compaction_start` | Manual or automatic compaction starts | `reason` (`"manual" \| "threshold" \| "overflow"`), `midTurn?` |
| `compaction_end` | Compaction completes, fails, or aborts | `reason`, `result`, `aborted`, `willRetry`, `unresolvedOverflow?`, `errorMessage?`, `midTurn?`, `manualTakeoverPending?` |
| `compaction_usage` | Compactor model returns token usage (emitted once per request, even if the run fails) | `reason`, `usage` |
| `child_session_usage` | A child session (such as a subagent) completes one model call | `usage` |
| `agent_continue_error` | Post-compaction continuation failed to start | `source` (`"post_compaction"`), `errorMessage` |
| `auto_retry_start` | Atomic schedules an automatic retry after a transient provider error | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `auto_retry_end` | Automatic retry loop completes or exhausts retries | `success`, `attempt`, `finalError?` |
| `model_fallback_start` | Atomic schedules an automatic fallback to another model | `from`, `to`, `fromThinkingLevel?`, `toThinkingLevel?`, `reason`, `attempt` |
| `model_fallback_end` | Model fallback loop succeeds or exhausts fallbacks | `success`, `from?`, `to?`, `finalError?` |
| `summarization_retry_scheduled` | Atomic schedules a branch-summary retry | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `summarization_retry_attempt_start` | Retried branch-summary or compaction request starts | `source` (`"branchSummary"`, or `"compaction"` with `reason`) |
| `summarization_retry_finished` | Branch-summary retry loop ends | None |
| `bash_execution_update` | Direct user bash stdout or stderr delta arrives | `id?`, `channel` (`"stdout" \| "stderr"`), `delta` |
| `task_cleanup_quarantined` | Background task cleanup failed and was quarantined | `taskId`, `resources` |
| `delivery_overdue` | A background task's completion notice has waited 60 s without reaching its session (once per notice) | `kind` (`"notice"`), `taskId`, `completionId`, `subagentSessionId?`, `agentName?`, `waitedMs` |
| `delivery_recovered` | A notice reported by `delivery_overdue` reached its session | Same fields as `delivery_overdue`; `waitedMs` is the total wait |
| `snapshot_saved` | A worktree snapshot was saved | `reason`, `report`, `notice?` |
| `snapshot_save_failed` | A worktree snapshot was not saved, conflicted or was skipped; the turn is unaffected. A turn-end failure is reported once per error code until a save succeeds | `reason`, `report`, `notice?` |
| `snapshot_restored` | The worktree snapshot restore that ran while the session opened, once per session | `report`, `notice?` |

Final assistant messages and tool results include optional `durationMs` timing. On `tool_execution_end`, `durationMs` measures how long `execute()` ran with a monotonic clock; Atomic omits it when the tool did not run.

### PostgreSQL session storage reconnection

When PostgreSQL stores your sessions and a connection drops or refuses writes, Atomic holds the session's ordered write queue until PostgreSQL reconnects. After 10 seconds (and every 60 seconds after that), Atomic emits `session_storage_reconnect` with `state: "waiting"`. After the write succeeds following a reported wait, Atomic emits `state: "recovered"`:

```json
{"type":"session_storage_reconnect","state":"waiting","elapsedMs":10012,"reconnecting":true}
{"type":"session_storage_reconnect","state":"recovered","elapsedMs":14380,"reconnecting":true}
```

In `--mode json`, Atomic also writes a human-readable `Warning:` or `Info:` line to stderr while keeping stdout strictly JSON Lines (JSONL).

### Delivery reports {#delivery-reports}

Atomic reports a background task's completion notice that is late. When a notice has waited 60 seconds without reaching the session it is for, Atomic emits `delivery_overdue` once for it.

A notice kept for a subagent that does not run waits for that subagent to run again. Atomic reports it only if it still waits 60 seconds after the subagent runs.

When the notice arrives, Atomic emits `delivery_recovered` with the total wait. A notice for one of your subagents carries `subagentSessionId`, and `agentName` while that subagent runs. A notice for the session itself carries neither:

```json
{"type":"delivery_overdue","kind":"notice","taskId":"task-3-1-17","completionId":"3d6c…","subagentSessionId":"019a6f2e-…","agentName":"worker-3","waitedMs":60012}
{"type":"delivery_recovered","kind":"notice","taskId":"task-3-1-17","completionId":"3d6c…","subagentSessionId":"019a6f2e-…","agentName":"worker-3","waitedMs":94210}
```

Use the pair to measure how long notices wait, or to show your own warning. Atomic still delivers the notice, once and in order, after either event.

### Blueprint build events

You can resume a session whose worktree blueprint build runs in the background. See [Start the first turn while the build runs](/guides/resume-on-any-machine#start-the-first-turn-while-the-build-runs). Then the CLI runner emits two events outside `AgentSessionEvent`:

```json
{"type":"blueprint_build_waiting","root":"/home/user/.atomic/agent/worktree-snapshots/worktrees/3f9c2a1b7d4e5f60718293a4-1","message":"Waiting for ..."}
{"type":"blueprint_build_finished","sessionId":"8f2a1c4e-9b3d-4e7a-a1b2-3c4d5e6f7a8b","roots":["/home/user/.atomic/agent/worktree-snapshots/worktrees/3f9c2a1b7d4e5f60718293a4-1"],"notices":[{"type":"warning","message":"Partial build: ..."}]}
```

`blueprint_build_waiting` can arrive before the session header when waiting on another process's build of the same worktree. `notices` is empty when the build completes cleanly (in `-p` text mode, those warnings go to stderr as `Warning: ...`).

### Compaction, retries, and turn completion

Keep the following lifecycle details in mind when parsing event streams:

- **Automatic compaction:** `compaction_end.result.form` is `"cleared"` when Atomic cleared the context window and `"compacted"` when a compactor model or extension replaced it. When `willRetry` is `true`, Atomic retries the interrupted turn automatically, for example after context overflow. If overflow recovery has no more options, `unresolvedOverflow: true` and `errorMessage` are set. Check `result` and `errorMessage` independently. Both can appear when a saved boundary was still larger than the input limit of the provider.
- **Branch summaries versus compaction:** Branch summaries use the retry policy and emit `summarization_retry_*` events. Compaction does not retry a failing compactor call; it clears context instead and emits no `compaction_usage` when clearing.
- **`agent_end` versus `agent_settled`:** `agent_end` finishes one low-level agent loop while automatic retries (`retryPending: true`), compaction recovery, or queued messages might still continue. Wait for `agent_settled` to track full turn-chain completion.

<Accordion title="TypeScript AgentSessionEvent union (SDK reference)">
In-memory SDK events follow `AgentSessionEvent` exported from `@bastani/atomic`. On the `--mode json` wire, `message_update` is rewritten to `{ type: "message_update", usage, assistantMessageEvent, endTurn? }` (stripping `message`, `assistantMessageEvent.partial`, and `parentToolCallId`):

```typescript
type AgentSessionEvent =
  | SessionLoadEvent
  | ((
      | Exclude<AgentEvent, { type: "agent_start" | "agent_end" }>
      | (Extract<AgentEvent, { type: "agent_start" }> & {
          turnStartedAt?: number;
        })
      | (Extract<AgentEvent, { type: "agent_end" }> & { retryPending?: true })
    ) & { parentToolCallId?: string })
  | { type: "agent_settled"; aborted: boolean }
  | { type: "session_released"; released: ReleasedAgentSession }
  | { type: "entry_appended"; entry: SessionEntry }
  | SessionHistoryWarning
  | {
      type: "session_history_repaired";
      repaired: readonly SessionParentRepair[];
    }
  | {
      type: "session_storage_reconnect";
      state: "waiting" | "recovered";
      elapsedMs: number;
      reconnecting: boolean;
    }
  | {
      type: "queue_update";
      steering: readonly string[];
      followUp: readonly string[];
    }
  | {
      type: "compaction_start";
      reason: "manual" | "threshold" | "overflow";
      midTurn?: boolean;
    }
  | { type: "session_info_changed"; name: string | undefined }
  | {
      type: "model_changed";
      model: Model<Api>;
      previousModel: Model<Api> | undefined;
      source: "set" | "cycle" | "restore" | "fallback";
    }
  | { type: "thinking_level_changed"; level: ThinkingLevel }
  | {
      type: "compaction_end";
      reason: "manual" | "threshold" | "overflow";
      result: VerbatimCompactionResult | undefined;
      aborted: boolean;
      willRetry: boolean;
      unresolvedOverflow?: boolean;
      errorMessage?: string;
      midTurn?: boolean;
      manualTakeoverPending?: boolean;
    }
  | {
      type: "compaction_usage";
      reason: "manual" | "threshold" | "overflow";
      usage: Usage;
    }
  | { type: "child_session_usage"; usage: Usage }
  | {
      type: "agent_continue_error";
      source: "post_compaction";
      errorMessage: string;
    }
  | {
      type: "auto_retry_start";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | {
      type: "auto_retry_end";
      success: boolean;
      attempt: number;
      finalError?: string;
    }
  | {
      type: "summarization_retry_scheduled";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      errorMessage: string;
    }
  | { type: "summarization_retry_attempt_start"; source: "branchSummary" }
  | {
      type: "summarization_retry_attempt_start";
      source: "compaction";
      reason: "manual" | "threshold" | "overflow";
    }
  | { type: "summarization_retry_finished" }
  | {
      type: "bash_execution_update";
      id?: string;
      channel: "stdout" | "stderr";
      delta: string;
    }
  | {
      type: "model_fallback_start";
      from: string;
      to: string;
      fromThinkingLevel?: ThinkingLevel;
      toThinkingLevel?: ThinkingLevel;
      reason: string;
      attempt: number;
    }
  | {
      type: "model_fallback_end";
      success: boolean;
      from?: string;
      to?: string;
      finalError?: string;
    }
  | ({ type: "delivery_overdue"; waitedMs: number } & DeliveryReportItem)
  | ({ type: "delivery_recovered"; waitedMs: number } & DeliveryReportItem)
  | {
      type: "task_cleanup_quarantined";
      taskId: TaskId;
      resources: readonly ResourceFailure[];
    }
  | { type: "snapshot_saved"; reason: SnapshotSaveReason; report: SnapshotSaveReport; notice?: string }
  | { type: "snapshot_save_failed"; reason: SnapshotSaveReason; report: SnapshotSaveReport; notice?: string }
  | { type: "snapshot_restored"; report: SnapshotRestoreReport; notice?: string };

interface DeliveryReportItem {
  kind: "notice"; // a background task's completion notice
  taskId: TaskId;
  completionId: string;
  subagentSessionId?: string; // absent when the notice is for this session
  agentName?: string; // that subagent's agent name, while it runs
}
```
</Accordion>

## Message types

Base messages come from `@bastani/atomic-ai`: `UserMessage`, `AssistantMessage`, and `ToolResultMessage`.

Atomic extends `AgentMessage` with three additional roles (see [RPC protocol types](/rpc/protocol#types) and [Session format](/session-format) for full JSON shapes):

- `BashExecutionMessage` (`role: "bashExecution"`)
- `CustomMessage` (`role: "custom"`)
- `BranchSummaryMessage` (`role: "branchSummary"`)

## Exit codes and signals

The following table lists the exit codes JSON mode returns:

| Exit code | Meaning |
| --- | --- |
| `0` | All prompts finished without fatal errors. Unlike `-p` text mode, an assistant response ending with `stopReason: "length"`, a lost queued extension-command answer, or an error in a non-command extension hook (written to stderr) still exits `0`. |
| `1` | Unsupported configured provider, invalid session storage selection (`StorageConfigError`), extension command error, session save (`message_end`) failure or writer conflict, final assistant `stopReason` of `"error"` or `"aborted"`, or an uncaught error. |
| `75` | Target `--session` is already open in another live Atomic process. |
| `129` | Stopped by `SIGHUP` (skipped on Windows and when inherited as `SIG_IGN`, such as under `nohup`). |
| `130` | Stopped by `SIGINT`. |
| `143` | Stopped by `SIGTERM`. |

A second termination signal forces immediate exit. JSON mode waits for in-progress background worktree blueprint builds to settle before exiting.

## Filter events with `jq`

To print the final assistant text after the run finishes, pipe stdout into `jq`:

```bash
atomic --mode json "List the packages in this repo" 2>/dev/null \
  | jq -r '
    select(.type == "message_end" and .message.role == "assistant")
    | .message.content[]
    | select(.type == "text")
    | .text
  '
```

The command prints each text block from the completed assistant message, for example:

```text
The repository contains packages/coding-agent, packages/ai, and packages/tui.
```

To stream text deltas as they arrive, pass `--unbuffered` to `jq`:

```bash
atomic --mode json "Explain this error" 2>/dev/null \
  | jq -r --unbuffered '
    select(
      .type == "message_update"
      and .assistantMessageEvent.type == "text_delta"
    )
    | .assistantMessageEvent.delta
  '
```

Confirm that text appears incrementally as the model streams tokens instead of waiting for process exit.

## Troubleshoot JSON mode {#troubleshooting}

Use the following table to resolve common JSON stream issues:

| Symptom | Cause | Fix |
| --- | --- | --- |
| First line on stdout is not `type: "session"` | Loading events (`session_load_*`) or `blueprint_build_waiting` can precede the session header. | Filter by `.type == "session"` instead of reading line 1 positionally. |
| `jq` prints nothing until the command exits | `jq` buffers output by default when stdout is not an interactive terminal (TTY) or when chained in a pipeline. | Pass `--unbuffered` to `jq` when streaming `message_update` deltas. |
| Command stops with exit code `75` | The session passed to `--session` is open in another live Atomic process. | Wait for the other process to finish, or omit `--session` / pass `--no-session` for isolated runs. |
| Parser exits early during a retry or compaction | `agent_end` fires after one low-level attempt, even when `retryPending` is `true` or compaction recovery follows. | Wait for `agent_settled` before treating the prompt chain as finished. |
| Command exits `1` with no assistant reply | The configured provider is unsupported or a session storage override failed with `StorageConfigError`. | Inspect stderr instead of suppressing it with `2>/dev/null`, and fix the provider or session storage flag. |

## Next steps

<Columns cols={2}>
  <Card title="Drive Atomic over RPC" href="/rpc">
    Send follow-up prompts, cancel turns, and handle extension dialogs over a long-lived process.
  </Card>
  <Card title="Use the TypeScript SDK" href="/sdk">
    Embed Atomic directly in Node.js with typed in-memory `AgentSessionEvent` subscriptions.
  </Card>
  <Card title="Non-interactive mode" href="/guides/non-interactive">
    Capture plain-text responses with `atomic -p` in shell scripts.
  </Card>
  <Card title="Choose an integration mode" href="/programmatic">
    Compare Print mode, JSON event streams, RPC mode, and the TypeScript SDK.
  </Card>
</Columns>
