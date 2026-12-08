---
title: "Session file format"
sidebarTitle: "Session format"
description: "Format-4 JSONL session schema, message and entry types, context rebuilding rules, and the SessionManager API."
---

This reference describes format-4 JSON Lines (JSONL) files used by explicit JSONL stores and session exports. Use it when you read or write session files yourself, open a `JsonlSessionStore`, or call `SessionManager` from the SDK. Sessions default to local SQLite; see [Session storage](/sessions#session-storage), [Storage](/storage), and [SDK session storage](/sdk/storage) to choose or open a store.

In JSONL, each line is a JSON object with a `type` field. Session entries form a tree through `id` and `parentId`.

## File location

JSONL stores use one of two directory layouts depending on `exactDirectory`:

```text
# Flat layout (exactDirectory: true)
<dir>/<timestamp>_<sha256-of-id>.jsonl

# Nested per-project layout (exactDirectory: false)
<dir>/--<encoded-cwd>--<cwd-hash>/<timestamp>_<sha256-of-id>.jsonl
```

- **Flat layout (`exactDirectory: true`).** `sessions.storage.dir`, `--session-dir`, `ATOMIC_SESSIONS_STORAGE`, SDK `{ kind: "jsonl", dir }`, `SessionManager` string-directory overloads, and `JsonlSessionStore.open(dir, { exactDirectory: true })` write files directly inside `<dir>` and do not scan subdirectories.
- **Nested layout (`exactDirectory: false`).** The legacy `~/.atomic/agent/sessions` folder, and direct `JsonlSessionStore.open(dir)` calls, keep the files of each project in a subdirectory named `--<encoded-cwd>--<cwd-hash>`. An example is `--work-a-b--812eaaeb954a` for `/work/a-b`. In these calls, `exactDirectory` is `false` by default. Both parts come from the resolved working directory, lowercased on Windows, so every spelling of one directory gets one folder:
  - `<encoded-cwd>` is that path without its leading separator, with `/`, `\`, and `:` replaced by `-` and cut to at most 160 UTF-8 bytes.
  - `<cwd-hash>` is the first 12 hex characters of the path's SHA-256, so `/work/a-b`, `/work/a/b`, and `/work/a:b` get separate folders.

  A symlink and its target are separate paths, so they get separate folders. `getDefaultSessionDirPath(cwd)` returns the folder of `cwd` under `~/.atomic/agent/sessions`; call it instead of building the name yourself.
- **Folders from earlier versions.** Earlier versions named a project folder `--<encoded-cwd>--` from the path as spelled, with no length limit, so distinct working directories could share it. A nested store used `--<sha256-of-cwd>--` instead when that name was longer than 180 bytes. These folders and their files stay where they are:
  - A nested store reads every project folder and filters sessions by their recorded `cwd`.
  - `SessionManager.list(cwd, dir)`, `continueRecent(cwd, dir)`, and `findById(cwd, id, dir)` with `dir` set to `getDefaultSessionDirPath(cwd)` also read the earlier `--<encoded-cwd>--` folder. `SessionManager.list(cwd, dir)` lists only sessions recorded for `cwd`, from every folder it reads.

Do not mix both layouts on the same directory. Files stored in project folders are invisible to `exactDirectory: true` stores. In both layouts, each filename combines the session creation timestamp and the 64-character hex SHA-256 hash of the session ID.

Resume and fork selection match by session ID rather than file path. Local artifacts and tool-result files stay on the filesystem even when a session is stored in a database.

<Note>
**Deleting sessions.** To delete individual sessions safely in all stores, use `/resume` (`Ctrl+D`). Or call `sessionManager.deleteSession(sessionId)` on an open manager for a different session. See [Resuming and deleting sessions](/sessions#resuming-and-deleting-sessions). To remove one session, never delete a shared SQLite database file. If you delete a `.jsonl` file manually in a JSONL store, its `<session>.jsonl.idx` index sidecar stays.
</Note>

## Session version

`SessionManager` writes format-4 headers with `createdAt` and `parentSessionId`. Sessions in formats 1, 2, and 3, along with early format-4 files that use `timestamp` and `parentSession`, upgrade automatically when opened, resumed, imported, or forked.

Reading upgrades older records in memory, while listing sessions and looking up headers leave files untouched. Opening an older JSONL session writes its upgrade atomically under the file lock before saving subsequent entries.

Future versions, unrecognized version numbers, and structurally invalid entries are rejected, and unloadable sessions are omitted from resume listings. A complete final line without a trailing newline is accepted. An unfinished final line left by a crashed process is ignored with one warning naming the file, and the next saved entry removes it. A damaged record before the final line is rejected.

## Type definitions

Inspect the exported TypeScript declarations in your installed packages:

- `@bastani/atomic`: `SessionManager`, `SessionHeader`, `SessionEntry`, `UsageEntry`, `CustomMessageEntry`, and `BranchSummaryEntry`. Importing `@bastani/atomic` also merges `BashExecutionMessage`, `CustomMessage`, and `BranchSummaryMessage` into `@bastani/atomic-agent-core`'s `AgentMessage` union.
- `@bastani/atomic-ai`: `SystemMessage`, `UserMessage`, `AssistantMessage`, `ToolResultMessage`, `Usage`, and `StopReason`.
- `@bastani/atomic-agent-core`: `AgentMessage`.

## Message types

Session entries store `AgentMessage` objects (and `SystemMessage` checkpoints). Understanding these shapes helps when parsing exports or building extensions.

### Content blocks

Messages hold arrays of typed content blocks:

```typescript
interface TextContent {
  type: "text";
  text: string;
}

interface ImageContent {
  type: "image";
  data: string;      // base64 encoded
  mimeType: string;  // For example, "image/jpeg" or "image/png"
}

interface ThinkingContent {
  type: "thinking";
  thinking: string;
}

interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
}
```

### Base message types

These message types come from `@bastani/atomic-ai`:

```typescript
interface SystemMessage {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: Tool[];
  toolsRemoved?: ToolReference[];
  timestamp: number;
}

interface UserMessage {
  role: "user";
  content: string | (TextContent | ImageContent | DocumentContent)[];
  timestamp: number;  // Unix ms
}

interface AssistantMessage {
  role: "assistant";
  content: (TextContent | ThinkingContent | ToolCall | FallbackContent)[];
  api: string;
  provider: string;
  model: string;
  usage: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp: number;
}

interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  details?: JsonValue;           // Tool-specific durable metadata
  usage?: Usage;                 // Tool's own and nested billed usage
  nestedCalls?: NestedToolCalls; // Bounded metadata, not nested outputs
  isError: boolean;
  timestamp: number;
  durationMs?: number;
}

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}
```

The `StopReason` union in `@bastani/atomic-ai` is `"pending" | "stop" | "length" | "toolUse" | "error" | "aborted" | "deferred"`. Terminal events replace `"pending"` before the assistant message is saved, so `"pending"` does not appear in session JSONL.

System messages record prompt and tool changes in chronological order. Later `content` appends instructions, `sections` patches named sections (`null` deletes a section), and `toolsAdded` or `toolsRemoved` updates tool availability. Resume and branch selection replay that branch's state. Compaction entries can carry a `systemMessage` checkpoint replayed before the boundary message; system instructions are never sent to a compactor model. Older sessions record a declaration on their next request rather than on open, and forced per-run prompts are not written to the transcript.

If a process stops after writing a `toolUse` assistant message but before appending every matching `toolResult`, Atomic leaves the append-only history unchanged. Reopening the session synthesizes an interrupted error result for each unanswered call in derived context before rendering, compaction, or the next provider request. That error states that execution was interrupted and its result is unavailable without claiming the tool had no side effects. Derived context also drops orphaned and duplicate tool results, while the original JSONL remains the persisted record.

Nested tool calls are stored on their parent `toolResult` rather than as standalone messages. `nestedCalls` holds `{ calls, complete }`, where each call records its ID, name, status, optional arguments, duration, and error. Atomic keeps at most 256 calls and omits arguments over 8 KiB per call or 32 KiB across the parent. `complete: false` indicates an incomplete record; do not treat `nestedCalls` as a full audit log or assume omitted calls had no side effects. Nested outputs are not stored there.

### Extended message types

These message types are defined in `@bastani/atomic` and merged into `AgentMessage`:

```typescript
interface BashExecutionMessage {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode: number | undefined;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  excludeFromContext?: boolean;  // true for !! prefix commands
  timestamp: number;
}

interface CustomMessage<T = unknown> {
  role: "custom";
  customType: string;            // Extension identifier
  content: string | (TextContent | ImageContent)[];
  display: boolean;              // Show in TUI
  details?: T;                   // Extension-specific metadata
  timestamp: number;
}

interface BranchSummaryMessage {
  role: "branchSummary";
  summary: string;
  fromId: string | null;         // Entry branched from
  timestamp: number;
}
```

Active compaction boundaries appear in rebuilt context as visible `custom` messages with `customType: "compaction"`.

### AgentMessage union

The `AgentMessage` union combines base and extended message types:

```typescript
type AgentMessage =
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | BashExecutionMessage
  | CustomMessage
  | BranchSummaryMessage;
```

Atomic saves `SystemMessage` objects in `SessionMessageEntry` entries to track prompt and tool changes on each branch. But Atomic replays them into the system prompt and tool set of the session separately. They do not appear in `AgentMessage`.

## Entry base

All entries except `SessionHeader` extend `SessionEntryBase`:

```typescript
interface SessionEntryBase {
  type: string;
  id: string;              // 8-char hex ID
  parentId: string | null; // Parent entry ID (null for first entry)
  timestamp: string;       // ISO timestamp
}
```

Entries loaded in the active context window keep their exact `id` and `parentId` strings. Very large IDs count toward memory even when the message is short or referenced only by a compaction boundary. Atomic does not shorten IDs when copying or importing a session.

## Entry types

The following sections describe the session header and each tree entry type. JSON examples are formatted across multiple lines for readability; on disk, each entry is one compact JSON line.

### SessionHeader

The first line of the file holds session metadata and is not a tree entry. Its `id` identifies the session, and it has no `parentId`:

```json
{
  "type": "session",
  "version": 4,
  "id": "uuid",
  "createdAt": "2024-12-03T14:00:00.000Z",
  "cwd": "/path/to/project"
}
```

Sessions created from another session through `/fork`, `/clone`, or `newSession({ parentSession })` include `parentSessionId`:

```json
{
  "type": "session",
  "version": 4,
  "id": "uuid",
  "createdAt": "2024-12-03T14:00:00.000Z",
  "cwd": "/path/to/project",
  "parentSessionId": "original-session-id"
}
```

When a fork crosses into a different storage backend, Atomic also sets `parentInOtherStore: true` on the header and prints `Parent history is in its original store or is no longer available.` when the forked session reopens.

Any session with `internal: true` in its header is excluded from `/resume`, `atomic -r`, `-c`, and `history://sessions`, while remaining openable by exact ID. Fresh subagent sessions and `newSession({ internal: true })` set this flag:

```json
{
  "type": "session",
  "version": 4,
  "id": "uuid",
  "createdAt": "2024-12-03T14:00:00.000Z",
  "cwd": "/path/to/project",
  "internal": true
}
```

Atomic does not infer internal status from `parentSessionId`, so ordinary user forks remain listed.

### SessionMessageEntry

A conversation message whose `message` field holds an `AgentMessage` or `SystemMessage`. Queued messages also store an optional `queuedMessageId` receipt ID:

```json
{
  "type": "message",
  "id": "a1b2c3d4",
  "parentId": "prev1234",
  "timestamp": "2024-12-03T14:00:01.000Z",
  "message": { "role": "user", "content": "Hello" }
}
```

An assistant reply and its matching tool result use the same `message` entry wrapper:

```json
{
  "type": "message",
  "id": "b2c3d4e5",
  "parentId": "a1b2c3d4",
  "timestamp": "2024-12-03T14:00:02.000Z",
  "message": {
    "role": "assistant",
    "content": [{ "type": "text", "text": "Hi!" }],
    "provider": "anthropic",
    "model": "claude-sonnet-4-5",
    "usage": { "input": 10, "output": 5, "totalTokens": 15 },
    "stopReason": "stop"
  }
}
```

A matching tool result entry references the call by `toolCallId`:

```json
{
  "type": "message",
  "id": "c3d4e5f6",
  "parentId": "b2c3d4e5",
  "timestamp": "2024-12-03T14:00:03.000Z",
  "message": {
    "role": "toolResult",
    "toolCallId": "call_123",
    "toolName": "bash",
    "content": [{ "type": "text", "text": "output" }],
    "isError": false
  }
}
```

### ModelChangeEntry

Recorded when the active model changes mid-session:

```json
{
  "type": "model_change",
  "id": "d4e5f6g7",
  "parentId": "c3d4e5f6",
  "timestamp": "2024-12-03T14:05:00.000Z",
  "provider": "openai",
  "modelId": "gpt-4o"
}
```

When a [model fallback](/settings#fallbackmodels) switches models, the entry also includes `fallback`. It records the requested model (`requested`), the model that failed or lacked credentials (`from`), and the error (`reason`). When fallback skips candidates without sending a request, `fallback.skipped` lists each `{ model, provider, reason }` where `reason` is `"no-credentials"`, `"auth-failed"`, `"rate-limited"`, or `"quota-exhausted"`:

```json
{
  "type": "model_change",
  "id": "e5f6g7h8",
  "parentId": "d4e5f6g7",
  "timestamp": "2024-12-03T14:06:00.000Z",
  "provider": "anthropic",
  "modelId": "claude-opus-4-8",
  "fallback": {
    "requested": "openai/gpt-4o",
    "from": "openai/gpt-4o",
    "reason": "503 Service Unavailable"
  }
}
```

When fallback skips one or more candidates before switching, `skipped` records each skipped model:

```json
{
  "type": "model_change",
  "id": "f6g7h8i9",
  "parentId": "e5f6g7h8",
  "timestamp": "2024-12-03T14:07:00.000Z",
  "provider": "github-copilot",
  "modelId": "gpt-6.1-sol",
  "fallback": {
    "requested": "openai/gpt-5",
    "from": "openai/gpt-5",
    "reason": "No API key found for openai",
    "skipped": [
      {
        "model": "openai/gpt-5",
        "provider": "openai",
        "reason": "no-credentials"
      },
      {
        "model": "anthropic/claude-opus-4-8",
        "provider": "anthropic",
        "reason": "no-credentials"
      }
    ]
  }
}
```

### ThinkingLevelChangeEntry

Recorded when the thinking or reasoning level changes:

```json
{
  "type": "thinking_level_change",
  "id": "e5f6g7h8",
  "parentId": "d4e5f6g7",
  "timestamp": "2024-12-03T14:06:00.000Z",
  "thinkingLevel": "high"
}
```

### UsageEntry

Records auxiliary model usage (such as prompt cache warming with `kind: "cache_warm"`) toward session totals without adding anything to LLM context:

```json
{
  "type": "usage",
  "id": "u1v2w3x4",
  "parentId": "e5f6g7h8",
  "timestamp": "2024-12-03T14:06:10.000Z",
  "kind": "cache_warm",
  "provider": "anthropic",
  "model": "claude-sonnet-4-5",
  "usage": {
    "input": 1200,
    "output": 0,
    "cacheRead": 0,
    "cacheWrite": 1200,
    "totalTokens": 1200,
    "cost": {
      "input": 0,
      "output": 0,
      "cacheRead": 0,
      "cacheWrite": 0.0045,
      "total": 0.0045
    }
  }
}
```

Fields: `kind` (string category), `provider`, `model`, `usage` (`Usage`), and optional `note`.

### CompactionEntry {#compactionentry}

Created by `/compact`, RPC `compact`, and automatic compaction. The `summary` field holds the boundary message the model sees next—either a `Context cleared` message or a `Context compacted` message with compacted text, followed by recovery instructions. `firstKeptEntryId` is `null` because no earlier message stays in context.

An entry is active only when `details.strategy` is `"verbatim-lines"`:

```json
{
  "type": "compaction",
  "id": "c1",
  "parentId": "m9",
  "timestamp": "2026-11-17T10:00:00.000Z",
  "summary": "Context cleared. Your earlier conversation (51,234 tokens)...",
  "firstKeptEntryId": null,
  "tokensBefore": 51234,
  "details": {
    "strategy": "verbatim-lines",
    "promptVersion": 7,
    "parameters": { "query": "fix the test" },
    "stats": {
      "linesBefore": 812,
      "linesDeleted": 812,
      "linesKept": 0,
      "rangeCount": 0,
      "tokensBefore": 51234,
      "tokensAfter": 2210,
      "percentReduction": 95.7
    },
    "form": "cleared",
    "history": {
      "sessionId": "019f6a2e-...",
      "rangeUnit": "entries",
      "entriesBefore": 4210,
      "boundaryEntry": 4211,
      "totalEntries": 4211
    }
  }
}
```

<Note>
**Schema compatibility markers.** `"strategy": "verbatim-lines"`, `promptVersion: 7`, and `stats.rangeCount: 0` are retained from earlier line-based compaction versions as stable schema discriminators. They mark an active compaction boundary even on a memory-compaction clear (`form: "cleared"`).
</Note>

Rebuilt context contains one visible `custom` message with `customType: "compaction"` holding `summary`. Messages appended after the boundary stay ordinary messages, and resuming requires no model request.

`CompactionEntry` has these optional top-level fields:

- `usage`: compactor usage.
- `fromHook`: `true` when an extension supplied compacted text.
- `systemMessage`: replayed system prompt and tool checkpoint.
- `coveredThroughEntryId`: see the next paragraph.
- `recallSessionId`: legacy fork history link source.

**`coveredThroughEntryId`.** Atomic writes it during resume-budget compaction on Claude models with fixed thinking budgets. As a result, added resume context replays after the boundary. This context is updated instructions, blueprint context, or recovery notices. It is also on boundaries that earlier versions wrote while a tool call waited for its result. Atomic does not write a boundary while a tool call waits.

Key `details` fields include:

- `form`: `"cleared"` or `"compacted"`.
- `backend` and `model`: present on compacted entries (`"compactor"` or `"extension"`, plus `provider/model` for a compactor).
- `fallbackReason`: present when a configured compactor was not used and Atomic cleared context instead.
- `history`: locates the boundary in `history://sessions/<sessionId>` with `rangeUnit: "entries"`, `entriesBefore`, `boundaryEntry`, and `totalEntries`.
- `historyAccess`: `"read-search"` or `"session-history-tool"`.
- `backupPath`: optional pre-compaction backup path (JSONL stores only).

See [Persistence and resume](/compaction/reference#persistence-and-resume) for every field.

### ContextEditEntry {#contexteditentry}

Append-only edit of one earlier context-producing entry. It changes only future model context; raw history, UI display, exports, and session accounting keep the original entry intact:

```json
{
  "type": "context_edit",
  "id": "g6h7i8j9",
  "parentId": "f6g7h8i9",
  "timestamp": "2024-12-03T14:11:00.000Z",
  "targetId": "c3d4e5f6",
  "replacement": null
}
```

Targets can be user, assistant, tool-result, or custom-message entries. `replacement: null` removes the target from model context. A non-null `replacement` replaces only its content. String replacements for assistant and tool-result entries normalize to one text block. When several edits target the same entry on a branch, the latest edit wins. Edits are branch-relative, so navigating before the edit restores the original contribution.

Atomic writes `context_edit` entries when omitting failed attempts from model context, such as provider retries, model fallbacks, overflow or length recoveries, and interrupted empty replies. Extensions can append them from `turn_end` and `agent_before_settle`.

### BranchSummaryEntry {#branchsummaryentry}

Created when `/tree` switches away from a branch with a summary of the abandoned path up to the common ancestor:

```json
{
  "type": "branch_summary",
  "id": "g7h8i9j0",
  "parentId": "a1b2c3d4",
  "timestamp": "2024-12-03T14:15:00.000Z",
  "fromId": "f6g7h8i9",
  "summary": "Branch explored approach A..."
}
```

Optional fields:

- `details`: `{ readFiles: string[], modifiedFiles: string[] }` for built-in summaries, or custom extension data.
- `usage`: optional token usage from the summary model call.
- `fromHook`: `true` if supplied by an extension, `false` or omitted if generated by Atomic.

### CustomEntry

Extension state persistence that does not enter LLM context:

```json
{
  "type": "custom",
  "id": "h8i9j0k1",
  "parentId": "g7h8i9j0",
  "timestamp": "2024-12-03T14:20:00.000Z",
  "customType": "my-extension",
  "data": { "count": 42 }
}
```

Use a unique `customType` to identify your extension's entries on reload. Atomic also writes built-in custom entry types for internal state, including:

- `atomic.tool-output`: written before a tool result pointing to `tool-output://<sha256>` when oversized output from an unloaded subagent is stored with the session. `data` holds `{ toolCallId, hash, bytes }`. Exported JSONL files also include `base64` once per blob; import and fork verify each blob against `hash`, store it, and drop `base64`:

```json
{
  "type": "custom",
  "id": "i9j0k1l2",
  "parentId": "h8i9j0k1",
  "timestamp": "2024-12-03T14:21:00.000Z",
  "customType": "atomic.tool-output",
  "data": {
    "toolCallId": "call_1",
    "hash": "9c56...",
    "bytes": 1048576
  }
}
```

- `atomic.leaf`: written with no `data` when `/tree` navigates without a summary. Its `parentId` is the selected entry, or `null` when resetting to an empty conversation. When it is the last entry, the session reopens at its parent. `getTree()` and `getChildren()` omit it, and it contributes nothing to context:

```json
{
  "type": "custom",
  "id": "j0k1l2m3",
  "parentId": "c3d4e5f6",
  "timestamp": "2024-12-03T14:22:00.000Z",
  "customType": "atomic.leaf"
}
```

- `atomic.snapshot`: small worktree snapshot pointer (fields `version`, `snapshotId`, `chain`, `generation`, `storageUrl`, `manifestKey`, `manifestSha256`, `baseId`, `baseRawSha256`, `savedAt`) referencing a disk-image snapshot stored in external [snapshot storage](/worktree-snapshots/cloud-storage). Snapshot data itself never goes into session history.
- `atomic.snapshot.removed`: lightweight tombstone that lazily replaces pre-0.11.0 `worktree_snapshot` entries in place while preserving `id`, `parentId`, and `timestamp`.
- `resume_timings`: records millisecond restore and blueprint durations for `/session snapshot`. It has these fields:
  - `phases` holds only the phases that ran: `fetch`, `reconstruct`, `materialize`, `lfs`, `verify`, `publish`, and `seed`.
  - `mode` is `"fresh"`, `"claimed"`, `"seeded"`, `"in-place"`, or `"degraded"`.
  - `fetch` is `"none"`, `"shallow"`, `"full"`, or `"bundle"`.
  - `exit` is `"ok"`, `"failed"`, or `"timed-out"`.

  Read it with `latestResumeTimings(sessionManager)` and format it with `formatResumeTimings()`:

```json
{
  "type": "custom",
  "id": "k1l2m3n4",
  "parentId": "j0k1l2m3",
  "timestamp": "2024-12-03T14:23:00.000Z",
  "customType": "resume_timings",
  "data": {
    "version": 1,
    "startedAt": "2024-12-03T14:22:00.000Z",
    "restores": [
      {
        "root": "/home/me/project",
        "mode": "fresh",
        "fetch": "full",
        "ms": 18520,
        "phases": {
          "fetch": 9900,
          "materialize": 1400,
          "verify": 210,
          "publish": 12
        }
      }
    ],
    "blueprint": [
      {
        "section": "maintenance",
        "name": "npm install",
        "ms": 8600,
        "exit": "ok"
      }
    ],
    "firstPromptReadyMs": 28400,
    "blueprintReadyMs": 28300
  }
}
```

- `workspace_binding`: records a session's bound worktree path (`{ kind: "bound-workspace", worktree }`) when opened against a specific workspace binding. Atomic also uses additional reserved `customType` keys for Intercom memberships, tool deactivation, web search results, and task completion tracking.

### CustomMessageEntry

Extension messages that enter LLM context unless `excludeFromContext` is `true`:

```json
{
  "type": "custom_message",
  "id": "i9j0k1l2",
  "parentId": "h8i9j0k1",
  "timestamp": "2024-12-03T14:25:00.000Z",
  "customType": "my-extension",
  "content": "Injected context...",
  "display": true
}
```

- `content`: string or `(TextContent | ImageContent)[]`, matching `UserMessage` text and image blocks.
- `display`: `true` displays in the TUI with distinct styling; `false` hides the message.
- `details`: optional extension metadata, never sent to the LLM.
- `excludeFromContext`: `true` marks a display-only message excluded from model requests.

### LabelEntry

User-defined bookmark on an entry:

```json
{
  "type": "label",
  "id": "j0k1l2m3",
  "parentId": "i9j0k1l2",
  "timestamp": "2024-12-03T14:30:00.000Z",
  "targetId": "a1b2c3d4",
  "label": "checkpoint-1"
}
```

Set `label` to `undefined` to clear a bookmark.

### SessionInfoEntry

Session metadata such as the display name set by `/name`, `--name` / `-n`, or `atomic.setSessionName()`:

```json
{
  "type": "session_info",
  "id": "k1l2m3n4",
  "parentId": "j0k1l2m3",
  "timestamp": "2024-12-03T14:35:00.000Z",
  "name": "Refactor auth module"
}
```

The session selector displays `name` instead of the first message when set. Setting the name the session already has writes no duplicate entry. Appending a `session_info` entry with an empty `name` clears the display name durably. Use `getSessionNameState()` or the `hasName` flag on `SessionInfo` to distinguish a never-named session (`{ hasName: false }`) from a cleared one (`{ hasName: true }`); `getSessionName()` returns `undefined` in both cases.

### SessionSummaryEntry

Generated one-line session summary written when the agent goes idle and shown in `/resume`. Never sent to the LLM:

```json
{
  "type": "session_summary",
  "id": "l2m3n4o5",
  "parentId": "k1l2m3n4",
  "timestamp": "2024-12-03T14:36:00.000Z",
  "summary": "Refactored auth module token refresh and added retry tests",
  "summarizedThroughId": "j0k1l2m3",
  "usage": { "input": 812, "output": 21 }
}
```

- `summary`: stored one-line text with collapsed whitespace and bounded length (up to 160 characters, truncated with `…`).
- `summarizedThroughId`: entry ID of the latest user or assistant message covered by the summary. Tool results do not invalidate it, but any newer user or assistant message or a later `branch_summary` retires it.
- `usage`: optional token usage from the summary request, counted toward session totals.

### WorktreeSnapshotEntry (retired in 0.11.0) {#worktreesnapshotentry}

Atomic 0.10.x and earlier wrote `type: "worktree_snapshot"` entries storing Git-patch worktree state inside session history. Atomic 0.11.0+ no longer writes `worktree_snapshot` entries; active disk-image snapshots store data in external `snapshots.storage` and record only small `custom` (`customType: "atomic.snapshot"`) pointers in session history.

Atomic lazily replaces existing pre-0.11.0 `worktree_snapshot` entries in place with `custom` (`customType: "atomic.snapshot.removed"`) tombstones. It does this after your first prompt settles. For unopened sessions, it does this after a 24-hour quiet window. Conversations, branches, and forks stay unchanged.

See [Save and restore worktree snapshots](/worktree-snapshots) and [Worktree snapshots reference](/worktree-snapshots/reference).

## Saved diagnostic notices

Built-in stores save turn-ending diagnostic lines, such as cancelled retry errors, separately from session entries so reopening a session can display them in place. Each saved line is capped at 4,096 UTF-8 bytes and ends with ` … [diagnostic truncated]` if trimmed, while the live terminal error stays intact.

These records are not session entries. `/tree`, model requests, compaction, token totals, conversation exports, and continuation logic ignore them. Copying a JSONL file or importing a session does not transfer them.

Cache-miss and dropped-thinking notices are derived from saved assistant replies. When a compacted session opens on its active context window, Atomic does not reload discarded history to reconstruct earlier notice counts.

## Tree structure

Entries form a tree rooted at the first entry (`parentId: null`). Each subsequent entry points to its parent through `parentId`, branching adds sibling children from an earlier entry, and the leaf marks the active position:

```text
[user] ── [assistant] ── [user] ── [assistant] ─┬─ [user] ← current leaf
                                                │
                                                └─ [branch_summary] ── [user]
```

## Context projection

`buildSessionProjection()` does these steps:

1. It walks the active branch from root to leaf.
2. It replays model and thinking-level changes.
3. It selects the latest `compaction` entry with `details.strategy === "verbatim-lines"`.
4. It applies the latest `context_edit` for each target.

It returns model-visible messages paired with their source entries (`entries[].sourceEntry` and `entries[].messages`). Omitted targets emit no message, content replacements preserve the source entry's role and metadata, and raw entries stay untouched. `buildSessionContext()` returns only the messages, thinking level, and model used for provider requests.

- Without an active boundary, message, custom-message, and branch-summary entries emit verbatim.
- With `firstKeptEntryId: null`, Atomic emits the boundary message and post-boundary messages only.
- With `coveredThroughEntryId`, entries between `coveredThroughEntryId` and the compaction boundary replay as ordinary messages after the boundary message. Atomic uses this for resume-budget additions on Claude models with fixed thinking budgets, and for older mid-tool-call boundaries.
- With a legacy string `firstKeptEntryId`, Atomic emits one `customType: "compaction"` message that combines the boundary text and the kept tail. Context edits apply, and retained images stay. Post-boundary messages follow it. If that entry ID is missing, Atomic omits pre-boundary entries, and does not bring back older history.
- Retired `context_compaction` entries and non-verbatim `compaction` entries are skipped as archival records.

## Legacy and retired entry types

Older session files might contain archival fields and entry types that Atomic parses for export and audit without reapplying to active context:

- **`ContextCompactionEntry` (`type: "context_compaction"`).** Earlier versions stored logical entry and content-block deletions in `context_compaction` records (`deletedTargets`, `protectedEntryIds`, `stats`). Atomic never writes or applies them, so content they previously hid might reappear on resume until compaction writes an active boundary.
- **Non-verbatim `compaction` entries and `compactionSummary` messages.** Older `compaction` entries without `details.strategy: "verbatim-lines"`, legacy `compactionSummary` messages, and `custom` entries with `customType: "atomic:background-compaction-result"` remain parseable but are inert in active context.
- **Legacy `workflow` header metadata.** Older workflow-stage sessions carried `workflow` (`runId`, `stageId`, `stageName`) on `SessionHeader`. Atomic does not write `workflow` metadata and preserves existing fields read-only during export and import.

## Parse a session file

The following TypeScript example reads a `.jsonl` session file line by line and prints a summary of each entry type:

```typescript
import { readFileSync } from "node:fs";

const lines = readFileSync("session.jsonl", "utf8").trim().split("\n");

for (const line of lines) {
  const entry = JSON.parse(line);

  switch (entry.type) {
    case "session":
      console.log(`Session v${entry.version ?? 1}: ${entry.id}`);
      break;
    case "message": {
      const content = JSON.stringify(entry.message.content);
      console.log(`[${entry.id}] ${entry.message.role}: ${content}`);
      break;
    }
    case "model_change":
      console.log(
        `[${entry.id}] Model: ${entry.provider}/${entry.modelId}`,
      );
      break;
    case "thinking_level_change":
      console.log(`[${entry.id}] Thinking: ${entry.thinkingLevel}`);
      break;
    case "usage": {
      const tokens = entry.usage.totalTokens;
      console.log(
        `[${entry.id}] Usage (${entry.kind}): ` +
          `${entry.provider}/${entry.model} ${tokens} tokens`,
      );
      break;
    }
    case "compaction":
      if (entry.details?.strategy === "verbatim-lines") {
        const form = entry.details.form ?? "compacted";
        console.log(
          `[${entry.id}] Compaction boundary: ${form}, ` +
            `${entry.tokensBefore} tokens before`,
        );
      } else {
        console.log(`[${entry.id}] Retired summary-compaction record`);
      }
      break;
    case "context_compaction":
      console.log(`[${entry.id}] Retired logical-deletion record`);
      break;
    case "context_edit": {
      const action = entry.replacement === null ? "omitted" : "replaced";
      console.log(
        `[${entry.id}] Context edit on ${entry.targetId}: ${action}`,
      );
      break;
    }
    case "branch_summary":
      console.log(`[${entry.id}] Branch from ${entry.fromId}`);
      break;
    case "custom":
      console.log(
        `[${entry.id}] Custom (${entry.customType}): ` +
          `${JSON.stringify(entry.data)}`,
      );
      break;
    case "custom_message":
      console.log(
        `[${entry.id}] Extension message (${entry.customType}): ` +
          `${entry.content}`,
      );
      break;
    case "label":
      console.log(
        `[${entry.id}] Label "${entry.label}" on ${entry.targetId}`,
      );
      break;
    case "session_info":
      console.log(
        `[${entry.id}] Session name: ${entry.name ?? "(cleared)"}`,
      );
      break;
    case "session_summary":
      console.log(`[${entry.id}] Summary: ${entry.summary}`);
      break;
  }
}
```

## SessionManager API {#sessionmanager-api}

Await `create`, `open`, `continueRecent`, `forkFrom`, and every session mutation. A resolved mutation has committed to its store, and a failed write rejects with a typed storage error without publishing the entry. `SessionManager` has no `flush` method.

`inMemory()` selects memory storage explicitly without filesystem I/O. Factories without an explicit store or directory resolve configured storage, defaulting to the shared local SQLite database. Passing a directory selects JSONL explicitly. Store-open failures never fall back to memory. To open SQLite, PostgreSQL, JSONL, or memory stores, see [SDK session storage](/sdk/storage), [Storage](/storage), and [Session management](/sdk/reference#session-management).

<Note>
**Store ownership and closing.** `SessionManager` has no `close()` method. Calling `SessionManager.create(cwd)`, `SessionManager.continueRecent(cwd)`, or `SessionManager.open(filePath)` without passing a `SessionStore` opens an internal store that `createAgentSession({ sessionManager })` does not close during `session.dispose()`. Close `sessionManager.getSessionStore().close()` when finished, or open and close a `SessionStore` explicitly and pass it to `SessionManager.create(store, cwd)` or `SessionManager.open(store, sessionId)`. Calling `close()` twice on a direct `SqlSessionStore`, `JsonlSessionStore`, or `MemorySessionStore` throws `StoreClosedError`, and `SqlSessionStore.close()` leaves a caller-owned `database` open. See [SDK session storage](/sdk/storage).
</Note>

By default, when you open an existing session, only the active tail window loads into memory, not the full history. The tail window is the entries from the latest compaction boundary, and the required branch metadata. The following sections note whether each method inspects only entries loaded in memory or reads older entries from storage on demand.

### Static creation methods

- `SessionManager.create(cwd, sessionDir?, options?)`: create a new session in configured storage, or in flat-layout JSONL when `sessionDir` is provided.
- `SessionManager.create(store, cwd, options?)`: create a new session in a supplied `SessionStore`.
- `SessionManager.open(store, sessionId, cwdOverride?, options?)`: open an existing session by exact ID in any `SessionStore` (required for SQLite and PostgreSQL sessions), raising `SessionNotFoundError` if missing. `SessionOpenOptions` accepts `{ history?: "tail" | "full", leafId?: string }`:
  - `"tail"` (default) loads from the latest compaction window.
  - `"full"` loads all stored entries into memory.
  - `leafId` resumes from a specific entry, not from the current leaf.

  `continueRecent(store, cwd, options?)` and `openSessionById()` share the same options.
- `SessionManager.open(path, sessionDir?, cwdOverride?, options?)`: open a JSONL file directly by filesystem path, creating it if missing. This is a JSONL file API only and cannot open a SQLite or PostgreSQL session ID.
- `SessionManager.continueRecent(cwd, sessionDir?, options?)` or `continueRecent(store, cwd, options?)`: continue the most recent regular session or create a new one. Pass `{ includeInternal: true }` to include internal sessions.
- `SessionManager.inMemory(cwd?, options?)`: create an empty memory-only session synchronously. To seed entries, await `SessionManager.inMemory(cwd, options, entries)` without mutating the supplied array until it resolves.
- `SessionManager.forkFrom(sourcePath, targetCwd, sessionDir?, options?)`: fork a JSONL file into the target store. For database sessions, open the session by ID and await `manager.forkTo(targetCwd, targetStore?, options?)`.
- `SessionManager.importFromJsonl(inputPath, cwd, targetStoreOrDir?)`: import a JSONL export preserving its ID and upgrading older supported formats. Raises `SessionExistsError` if the ID already exists, and opens at the active context window.

### Static list methods

- `SessionManager.list(cwd, storeOrDir?, onProgress?, options?)`: list sessions for one project (`cwd` is always the first argument), excluding internal sessions by default. When `storeOrDir` is omitted, Atomic opens and closes configured storage automatically.
- `SessionManager.listAll(storeOrDir?, onProgress?, options?)` or `SessionManager.listAll(onProgress?, signal?)`: list sessions across all projects in the store. The first argument is `storeOrDir` or `onProgress`, never `cwd`; passing a string scans that string as a JSONL directory instead of filtering by project. When `storeOrDir` is omitted, Atomic opens and closes configured storage automatically.

Both methods accept `{ includeInternal: true, signal }`. Select sessions by `SessionInfo.id`. `SessionInfo.path` holds a JSONL path when available and otherwise the session ID; do not treat it as a filesystem path.

### Session management methods

- `newSession(options?)`: start a new session. `NewSessionOptions` accepts `id`, `parentSession`, and `internal` (`internal: true` hides the session from `/resume`, `atomic -r`, `-c`, and `history://sessions` while keeping it openable by ID).
- `openSessionById(sessionId, cwdOverride?, sessionDirectory?, options?)`: open an existing session by exact ID from the active store of this manager, and return a new `SessionManager`. When you give `sessionDirectory`, it opens from a flat-layout JSONL directory. Accepts `SessionOpenOptions` (`{ history?, leafId? }`).
- `setSessionFile(path)`: switch directly to a JSONL file. For ID-based loading, create a new manager with `SessionManager.open(store, sessionId)` or `manager.openSessionById(sessionId)`.
- `createBranchedSession(leafId, options?)`: extract a branch into a new session in the same store (pass `{ history?: "tail", id?: string }` to copy only the active tail or set a custom ID).
- `forkTo(cwd, targetStoreOrDir?, options?)`: copy the session into a new session at the destination.
- `deleteSession(sessionId)`: delete another session and its entries from the active store. Deleting a missing ID is a no-op. It rejects the open session. It raises `SessionOpenElsewhereError` if a different live Atomic session holds an open-session marker for it. These rules apply to the marker:
  - It is stored in SQL `session_open` or `<agentDir>/open-sessions/<id>/<token>.json`.
  - It is refreshed every 15 seconds.
  - It expires after 60 seconds on a different host. A same-host marker without a process start time, such as on macOS, expires after 24 hours without a refresh.
  - It is different from the per-agent-dir `session-claims/` resume lock.

  A session deleted while running fails its next save once with `SessionDeletedError`. `SessionStore.delete(sessionId)` is the unguarded store-level operation underneath.

### Append methods

The following append methods return `Promise<string>` resolving to the created entry ID, except `appendUsage()`, which returns `Promise<UsageEntry>`:

| Method | Returns | Action |
| --- | --- | --- |
| `appendMessage(message, options?)` | `Promise<string>` | Append a message entry (optional `{ queuedMessageId?: string }`) |
| `appendThinkingLevelChange(level)` | `Promise<string>` | Record a thinking-level change |
| `appendModelChange(provider, modelId, fallback?)` | `Promise<string>` | Record a model change (optional `ModelFallbackRecord`) |
| `appendUsage(kind, provider, model, usage, note?)` | `Promise<UsageEntry>` | Record auxiliary model usage without adding it to LLM context |
| `appendCompaction(compactedText, firstKeptEntryId, tokensBefore, details, usage?, coveredThroughEntryId?, precondition?)` | `Promise<string>` | Append a durable compaction boundary (`null` for `firstKeptEntryId` on active boundaries) |
| `appendCustomEntry(customType, data?)` | `Promise<string>` | Append extension state (excluded from LLM context) |
| `appendSessionInfo(name)` | `Promise<string>` | Set the session display name (empty string clears it) |
| `appendSessionSummary(summary, summarizedThroughId, usage?)` | `Promise<string>` | Store a generated resume-picker summary anchored to a message |
| `appendCustomMessageEntry(customType, content, display, details?, excludeFromContext?)` | `Promise<string>` | Append an extension message |
| `appendLabelChange(targetId, label)` | `Promise<string>` | Set or clear an entry bookmark label |
| `appendContextEdit(targetId, replacement)` | `Promise<string>` | Append a branch-local context edit (`null` omits the target; `{ content }` replaces only its content) |

### Tree navigation methods

Await `branch`, `resetLeaf`, `recordBranch`, and `branchWithSummary`. The following read methods are synchronous:

| Method | Returns | Action |
| --- | --- | --- |
| `getLeafId()` | `string \| null` | Return the current leaf entry ID |
| `getLeafEntry()` | `SessionEntry \| undefined` | Return the current leaf entry |
| `getEntry(id)` | `SessionEntry \| undefined` | Return an entry loaded in memory by ID |
| `getBranch(fromId?)` | `SessionEntry[]` | Walk from an entry to the root |
| `getTree()` | `SessionTreeNode[]` | Return the tree of entries loaded in memory; use `readHistory()` or `loadFullHistory()` for older entries |
| `getChildren(parentId)` | `SessionEntry[]` | Return direct child entries loaded in memory |
| `getLabel(id)` | `string \| undefined` | Return the label for an entry |
| `branch(entryId)` | `Promise<void>` (async) | Move the leaf to an earlier entry in memory only (the session reopens at its last saved entry) |
| `resetLeaf()` | `Promise<void>` (async) | Reset the leaf to `null` in memory only |
| `recordBranch(entryId \| null)` | `Promise<void>` (async) | Move the leaf like `branch()` or `resetLeaf()` and persist the move so the session reopens there |
| `branchWithSummary(branchFromId, summary, details?, fromHook?, usage?, fromId?)` | `Promise<string>` (async) | Branch from `branchFromId` (`string \| null`) with a context summary and return the created entry ID |

### Context, history, and metadata methods

- `buildSessionProjection(mode?)`: return the context-edited projection (`entries` with source entries and model-visible messages, plus `thinkingLevel` and `model`). Pass `"transcript"` for saved chat rows that keep original displayed content for edited or omitted entries while hiding non-displayed custom messages. For a live session, `session.transcriptMessages` also includes unsaved live messages.
- `buildSessionContext()`: return messages, thinking level, and model for the LLM.
- `buildContextEntries()`: return active-branch entries after the latest compaction boundary.
- `getEntries()`: return raw entries loaded in memory, excluding the header. System tool-change messages and `atomic.appendEntry()` extension entries on the active branch stay loaded here; use `readHistory()` or `readEntry(id)` for older retired entries.
- `hasFullHistory()`: return whether every stored entry is loaded in memory.
- `loadFullHistory()`: load every stored entry on every branch into memory. Prefer `readHistory()` so large sessions stay bounded; Atomic itself never calls `loadFullHistory()`.
- `readHistory(options?)`: iterate pages of `{ seq, entry }` with `SessionHistoryReadOptions`:
  - `fromSeq` / `toSeq`: inclusive stored sequence bounds.
  - `direction`: `"forward"` (default) or `"backward"` (starts from the latest page while keeping entries inside each page chronological).
  - `cursor`: resume from `page.nextCursor` without passing new bounds.
  - `limit`: cap entries returned per page.
  - `adjacent`: when `true`, populate `page.adjacent` (`{ older?, newer?, current? }`) cursors for bidirectional navigation without maintaining a cursor stack.
  - `branchLeafSeq`: walk only entries on the path from that stored sequence to the root, including pre-compaction history.
  - `pageEntries`: larger page size for full-session scans (such as exports), still bounded by page byte limits.
  - `signal`: optional `AbortSignal`.
  - Entries over 1 MiB appear as `{ kind: "oversized", seq, bytes }` references instead of truncated objects. Replaced or recreated sessions reject rather than mixing generations.
- `readHistoryChunks(reference, { offset?, signal? }?)`: read an oversized entry's encoded UTF-8 bytes in chunks of at most 64 KiB. Track consumed bytes to resume at an offset and decode with a streaming UTF-8 decoder.
- `readSessionHistory(store, sessionId, options?)` and `readSessionHistoryChunks(store, reference, options?)`: imported from `@bastani/atomic/storage` for read-only paged and chunked access directly from a `SessionStore` without opening a `SessionManager`.
- `readEntry(id)`: read one entry by ID, including entries outside the loaded window, or return `undefined` if absent.
- `getOmittedHistoryTotals()`: return usage and message counts omitted by a tail window, or `undefined` when full history is loaded.
- `getLastSeq()`: return the session's last stored sequence number, including entries not loaded in memory.
- `getEntrySeq(id)` and `findEntrySeq(id)`: `getEntrySeq` returns the sequence of a loaded entry synchronously. `findEntrySeq` finds the sequence of an entry in the store, and does not load earlier transcript entries.
- `forEachStoredEntry(fromSeq, visit)`: visit every stored entry from `fromSeq` in store order, paging older entries without holding them in memory, and resolve to the last visited sequence.
- `getAdmissionKeys()` and `getSessionRecoveryState()`: inspect persisted deduplication state used when recovering interrupted sessions. An **admission key** is a durable deduplication token. Atomic records it for delivered peer messages, queued prompts, or subagent completions. As a result, a replay of interrupted deliveries after a crash never processes the same event two times.
  - `getAdmissionKeys().has(key)` checks synchronously if a key is already recorded.
  - `getSessionRecoveryState()` returns the persisted admission keys and delivered Intercom message IDs. For a tail window, it also returns `acknowledgedIntentIds`. These are the IDs of loaded `task-completion-intent` entries whose completion was acknowledged outside the window. As a result, those completions are not delivered again.
- `getHeader()`: return the session header metadata.
- `getSessionName()` and `getSessionNameState()`: return the display name (`undefined` if unset or cleared), or the durable name state (`{ hasName: false }`, `{ hasName: true }`, or `{ hasName: true, name }`).
- `getCwd()`, `getSessionDir()`, `getSessionId()`, `getSessionStore()`, `getSessionFile()`, and `isPersisted()`: examine these items of the session, in the same order:
  - The working directory.
  - The JSONL directory, or an empty string for non-JSONL stores.
  - The exact ID.
  - The active `SessionStore`.
  - The optional JSONL file path.
  - If the store is persisted, not in-memory.

### SessionManager and transfer errors

The following table lists the typed errors thrown by `SessionManager` operations and storage transfers:

| Class | Fields | When |
| --- | --- | --- |
| `SessionEntryError` | `entryId`, `reason` (`"missing"`, `"inactive"`, `"not-editable"`, `"not-forkable"`, `"invalid-replacement"`) | Target entry is missing, off the active branch, or invalid for context edits or forking |
| `SessionHistoryNotLoadedError` | `sessionId` | A full-history operation ran on a tail-loaded `SessionManager` (use `readHistory()` or `loadFullHistory()`) |
| `SessionIdError` | `sessionId` | Custom session ID is empty or violates `^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$` |
| `SessionDeletedError` | `sessionId` | The open session was deleted from its store; fails the next append once, then stops saving |
| `SessionOpenElsewhereError` | `sessionId`, `pid`, `host` | `deleteSession()` refused because another live process holds an open-session marker for the session |
| `SessionAlreadyOpenError` | `sessionId`, `pid`, `host`, `exitCode` (`75`) | Resume refused because another live process on the same agent directory already holds the session claim |
| `ForkSourceIncompleteError` | `sessionId`, `sourceId`, `sourceSeq` | Copying a shared-history fork failed because a parent row or chunk is missing; nothing was written (runtime error class, not re-exported from `@bastani/atomic`) |
| `StorageTransferError` | `path`, `line?`, `id?`, `reason` | Export or import failed validation before writing anything |
| `StorageImportIncompleteError` | `written`, `notWritten` | Multi-session import failed partway through; re-running the import writes only `notWritten` sessions |
