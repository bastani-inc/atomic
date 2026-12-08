---
title: "Compaction reference"
sidebarTitle: "Compaction"
description: "Reference for compaction parameters, HTTP compactor contract, saved boundary fields, session_history tool, extension hooks, SDK concurrency, error classes, exports, branch summaries, and settings."
---

This reference is for extension authors, SDK users, and anyone who runs a remote compactor. It documents these items:

- The exact compaction parameters of Atomic.
- The remote compactor HTTP contract.
- Saved session entry fields, and `session_history` tool limits.
- Extension hooks, SDK concurrency rules, typed error classes, and package exports.
- The branch summary format, and settings.

For conceptual guides and setup steps, see [Manage context and compaction](/compaction), [Use memory compaction](/compaction/memory-compaction), and [Use custom compaction models](/compaction/custom-compactors).

## Parameters

Extension events and compaction results carry one parameter:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `query` | Latest user request | Your `/compact` instructions when provided, otherwise the text of the latest user request (or `"the latest user request"` when no user message exists on the active branch). A compactor model receives it as its query. |

Instructions passed to `/compact`, `session.compact({ query })`, `ctx.compact({ query })`, or RPC `compact` are appended to the boundary message after the recovery steps. Automatic compaction passes no custom instructions.

Configure endpoint-specific options on each compactor model: `compactionParams`, `endpointPath`, `timeoutMs`, `maxTokens`, and `headers`. Configure them in [`models.json`](/models#remote-compaction-models), or with [`atomic.registerProvider()`](/custom-provider/api-reference) (`ProviderCompactorModelConfig`). Never configure them as top-level `session.compact()` or `settings.json` compaction options. See [Settings](#settings). When `compactionParams` is omitted, Atomic adds no provider-specific body fields. As a result, the remote API uses its own defaults.

Compacted text from a compactor model or a `session_before_compact` hook has no built-in size cap. Only an explicit `maxTokens` on a compactor model limits its response. `estimateTextTokens()` estimates the size at 4 ASCII characters or 1 non-ASCII character for each token. `maxTokens` has no default. The default request timeout is exported from `@bastani/atomic`:

| Default | Export | Model override field | Meaning |
| --- | --- | --- | --- |
| `120000` | `COMPACTOR_REQUEST_TIMEOUT_MS` | `timeoutMs` | Wall-clock limit on one compactor request, in milliseconds |

### Compactor request contract {#compactor-request-contract}

Each compactor provider declares an `api` identifier and `baseUrl` (for example, built-in `morph/morph-compactor` declares `api: "morph-compact"` and `baseUrl: "https://api.morphllm.com/v1"`). Custom compactors in `models.json` or `atomic.registerProvider()` must declare `api` at the provider or model level unless overriding an existing compactor model.

Atomic sends an HTTP `POST` with a JSON body to `BASE_URL` followed by `ENDPOINT_PATH`. These are the `baseUrl` and `endpointPath` of the model. `endpointPath` is `"/compact"` by default. `""` sends `POST` directly to `baseUrl`:

- **Message framing (`messages`):** An array of `{ role: "user" | "assistant", content: string }` items produced by `buildCompactorMessages()`. Prior compaction boundaries appear first (labeled `[Previously compacted history]`), followed by remaining LLM-visible messages in order. The `content` of each item starts with a `<keepContext>\nLABEL\n</keepContext>` header. `LABEL` is one of these values:
  - `[User]` or `[Assistant]`.
  - `[Tool result: TOOL_NAME]` or `[Tool result: TOOL_NAME (error)]`. `TOOL_NAME` is the name of the tool.
  - `[Shell execution]`.
  - `[Extension context: CUSTOM_TYPE]`. `CUSTOM_TYPE` is the `customType` of the message.
  - `[Previous branch summary]`.

  These rules also apply:
  - Lines longer than 2,000 characters wrap (`wrapLongLines()`).
  - Images become `[Image omitted from text compaction (MIME_TYPE)]`, with the MIME type of the image.
  - Atomic omits thinking blocks, and skips `excludeFromContext` messages.
- **Payload precedence:** Atomic copies defined keys from `compactionParams` first, then writes `messages`, `query`, and `model` last so `compactionParams` cannot override core fields.
- **Headers and authentication:** Sends `Content-Type: application/json`, and merges resolved provider and model `headers`. When `apiKey` is present and no explicit `Authorization` header is set, it adds `Authorization: Bearer API_KEY`. `API_KEY` is the `apiKey` of the model. `apiKey`, or one or more custom headers, satisfy the credential check. Atomic throws `missing-credentials` only when both are absent.
- **Credential redaction in errors and output:** Atomic removes the credentials of the request from HTTP error excerpts, failure reasons, and compacted output:
  - The API key.
  - The values of `Authorization`, `Proxy-Authorization`, `X-API-Key`, `API-Key`, and `X-Goog-Api-Key`.
  - Values of 8 or more characters of other headers whose name looks like a credential, such as `X-Auth-Token`.

  In error text, Atomic also removes their JSON-escaped and URL-encoded forms. It removes a credential of 4 to 7 characters only where it stands alone. If a credential is shorter than 4 characters, HTTP errors show only status, such as `HTTP 401`. Network errors then show `error text not shown: the request's credential is too short to hide in it`. The own messages of Atomic (`malformed response`, `empty output`, `timed out after 2 minutes`) contain no request text, and appear as written.
- **Error body truncation:** On non-2xx HTTP responses, Atomic reads a maximum of **8 KiB** of the response body. It redacts secrets, normalizes control characters and whitespace, and truncates the excerpt to **500 characters**.
- **Response parsing:** Joins non-empty `messages[].content` strings when present, otherwise reads `output`. Optional `usage` is saved only when **both** `usage.input_tokens` and `usage.output_tokens` are numbers.
- **Automatic fallback:** All failures fall back automatically to memory compaction (`form: "cleared"`), with `fallbackReason` set. Failures are a missing `baseUrl` or missing credentials, a network or HTTP error, or a timeout. Malformed or empty output, output larger than a configured `maxTokens`, and `Esc` / `abortCompaction()` are also failures.

Compaction resets Claude's signed reasoning chain, so `thinking` and `redacted_thinking` blocks do not survive a boundary. See [Preserved thinking and model switches](/models/reference#preserved-thinking-and-model-switches) for behavior between boundaries.

## Automatic trigger and continuation limits {#automatic-trigger-and-continuation-limits}

Automatic compaction and response continuation follow these limits:

- **Automatic skip condition:** Automatic compaction skips when the system prompt and clear boundary together already reach or exceed the automatic trigger (`systemPrompt + boundary >= trigger`), letting [`fallbackModels`](/settings#fallbackmodels) handle provider overflow.
- **Completed answer preservation:** An assistant answer that finishes over the automatic threshold stays as the last answer of the session. As a result, `prompt()`, RPC `get_last_assistant_text`, and `/copy` can read it. Atomic compacts immediately before the next request.
- **Overflow recovery:** On a provider context-overflow error, Atomic compacts and retries the interrupted turn at most once per turn.
- **Truncated responses (`stopReason: "length"`):**
  - Stopped with `length` before the requested output cap: 1 compact-and-retry, or at most 1 direct continuation if nothing can be compacted.
  - Hit the requested output cap: up to **3** direct continuations.
  - Output-budget error: at most **1** direct continuation.

## The `session_history` tool {#the-session_history-tool}

The tool allowlist of an agent can omit `read` or `search`, for example in a restricted subagent. Then Atomic registers one read-only tool named `session_history` (`SESSION_HISTORY_TOOL_NAME`). It does this after the first context clear of the agent, or on resume when `read` or `search` is absent. The following table lists the parameters for `session_history`:

| Parameter | Type | Behavior |
| --- | --- | --- |
| `pattern` | `string` (optional) | Case-sensitive regular expression search over this session's history with 0 surrounding context lines. Combine with `lines` to restrict the search to an entry range or `?cursor=` continuation URL. |
| `lines` | `string` (optional) | 1-based saved-entry range (`"100-300"` or `"120"`) or a `?cursor=` continuation URL from an earlier truncated call. |

The `session_history` tool enforces these limits and isolation rules:

- **Limits:** Reads clamp to at most **400 entries** per call (`MAX_READ_ENTRIES`), and output truncates at **50,000 characters** (`MAX_OUTPUT_CHARS`).
- **Isolation:** `session_history` reaches only `history://sessions/SESSION_ID`. `SESSION_ID` is the ID of its own session. It rejects URLs for other sessions, files, or projects. The other tools of the agent do not change.

## Persistence and resume {#persistence-and-resume}

A successful compaction appends a `type: "compaction"` entry (see [`CompactionEntry`](/session-format#compactionentry)):

```json
{
  "type": "compaction",
  "id": "c1",
  "parentId": "m9",
  "timestamp": "2026-11-17T10:00:00.000Z",
  "summary": "Context cleared. Your earlier conversation (51,234 tokens) ...",
  "firstKeptEntryId": null,
  "tokensBefore": 51234,
  "details": {
    "strategy": "verbatim-lines",
    "promptVersion": 7,
    "parameters": { "query": "fix the failing test" },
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
**Schema compatibility fields:** `"strategy": "verbatim-lines"`, `promptVersion: 7`, and `stats.rangeCount: 0` remain stable schema discriminators so active boundaries stay distinguishable from retired summary-compaction entries, even on a zero-line clear (`form: "cleared"`).
</Note>

The following table describes each saved field:

| Field | Meaning |
| --- | --- |
| `summary` | Full boundary message sent to the model: `Context cleared` or `Context compacted` text, any compacted text, recovery steps, and any `/compact` instructions |
| `firstKeptEntryId` | Always `null` on the boundaries Atomic writes, because no earlier message stays in context |
| `tokensBefore` | Provider-aware whole-context token count before the boundary, used for budgeting and the chat boundary line |
| `coveredThroughEntryId` | Written during resume-budget compaction on Claude models with fixed thinking budgets so newly added resume context (changed instructions, blueprint context, or recovery notices) replays after the boundary; also present on boundaries written by earlier releases while a tool call waited for its result |
| `usage` | Compactor endpoint usage when reported |
| `fromHook` | `true` when an extension supplied compacted text from `session_before_compact` |
| `systemMessage` | Optional replayed system prompt and tool state checkpoint at this boundary |
| `details.form` | `"cleared"` (no model call) or `"compacted"` (compactor or extension supplied replacement text) |
| `details.backend` | `"compactor"` or `"extension"`, present only on `"compacted"` boundaries |
| `details.model` | Compactor ID as `provider/model` when a compactor produced the text |
| `details.fallbackReason` | Reason a configured compactor was not used and context was cleared instead |
| `details.history` | Boundary location in `history://sessions/SESSION_ID`: `rangeUnit: "entries"`, `entriesBefore`, `boundaryEntry`, and `totalEntries` |
| `details.historyAccess` | `"read-search"` or `"session-history-tool"`. Resumed sessions receive `session_history` whenever `read` or `search` is absent from resumed tools |
| `details.stats` | Heuristic estimates: `tokensAfter` counts the system prompt and boundary message, `linesBefore` counts replaced context lines, `linesKept` counts compacted lines (`0` on a clear), and `rangeCount` is `0` |
| `details.backupPath` | Path to the pre-compaction backup (`SESSION_FILE.TIMESTAMP.LABEL.bak`: the session file's path, the time of the backup, and its label; never auto-deleted). Populated only for JSONL stores, never SQLite, PostgreSQL, or memory stores (see [Session storage](/storage)). |

Only `compaction` entries with `details.strategy: "verbatim-lines"` affect active context. Resuming reuses the saved boundary text directly without another model request, and later messages remain ordinary messages. Inactive legacy formats do not reapply historical omissions, so content they hid might reappear on resume.

## Extension hooks

Atomic provides three compaction hooks alongside `session_before_tree` for branch navigation (see [Extension hooks for branch summarization](#extension-hooks-for-branch-summarization)).

### `session_before_compact`

Cancel compaction or provide offline replacement text before any compactor call runs:

```typescript
atomic.on("session_before_compact", async (event) => {
  const { reason, parameters, preparation, branchEntries, signal } = event;
  if (signal.aborted) return { cancel: true };

  // Optional offline replacement; empty or whitespace text is ignored.
  if (reason === "manual" && branchEntries.length > 100) {
    const requests = preparation.region.lines.filter((line) =>
      line.startsWith("[User]: "),
    );
    return { compactedText: requests.join("\n") };
  }
});
```

`preparation` (`VerbatimCompactionPreparation`) is deep-frozen (mutating it throws `TypeError`):

- `preparation.region` (`NumberedRegion`): the full active context since the last boundary, serialized for hooks.
  - `lines` holds one line for each element, with role prefixes (`[User]: `, `[Assistant]: `, `[Assistant tool calls]: `, `[Tool result]: `). It starts with the prior boundary text, if there is one.
  - Optional `messageSpans` gives `{ role, start, end, previousSummary? }` 1-based line ranges for each serialized message.
  - `tokenEstimate` gives its estimated token count.
- `preparation.regionEntryIds`: array of session entry IDs covered by `preparation.region`.
- `preparation.parameters.query`: `/compact` instructions or the latest user request.
- `preparation.firstKeptEntryId` (`null`) and `preparation.keptTailMessageCount` (`0`): fixed compatibility fields.

Return `{ cancel: true }` to cancel compaction, or `{ compactedText }` to write a `Context compacted` boundary offline without provider credentials (wrapped in `<compacted-context>` followed by recovery instructions). Empty or whitespace-only text counts as no replacement so the configured compaction form runs normally. Extension-supplied `compactedText` has no built-in size limit.

### `session_compact`

Observe-only event emitted after the boundary is saved:

```typescript
atomic.on("session_compact", async (event) => {
  // form: "cleared" | "compacted"
  console.log(event.result.form, event.result.backend, event.result.model);
  // Set when a configured compactor wasn't used
  console.log(event.result.fallbackReason);
  // { sessionId, rangeUnit: "entries", entriesBefore, boundaryEntry, ... }
  console.log(event.result.history);
  console.log(event.compactionEntry.details.strategy); // "verbatim-lines"
  console.log(event.fromExtension);
});
```

`event.result.compactedText` matches the saved entry's `summary`. Observer errors are isolated and never roll back the saved boundary.

### `session_compact_failed`

Observe-only event emitted when a manual, threshold, or overflow compaction fails or is cancelled:

```typescript
atomic.on("session_compact_failed", async (event) => {
  console.log(event.reason, event.errorMessage);
  console.log(event.aborted, event.willRetry, event.fromExtension);
});
```

`errorMessage` is absent when cancelled. `fromExtension` marks failures after a `session_before_compact` handler supplied replacement text, and no boundary is saved. A compactor endpoint error is not a compaction failure because Atomic falls back to clearing context and reports `fallbackReason` on `session_compact`.

## SDK concurrency and message queuing {#sdk-concurrency-and-message-queuing}

For `session.compact()` usage and return types, see [Compaction and tree navigation](/sdk#compaction-and-tree-navigation). SDK compaction calls follow these concurrency and queueing rules:

- **Shared manual runs:** Concurrent manual `session.compact()` calls share one run and resolve to the same result. Calling `abortCompaction()` cancels the run for all waiters, or falls back to clearing context if a compactor request is already in flight.
- **Manual takeover:** A manual compaction call that arrives during automatic compaction cancels the automatic work and its continuation. Then it runs after active work settles. If the automatic boundary already committed, it comes after that boundary.
- **Automatic continuations:** Automatic continuations—including output-cap continuations—belong to the original prompt. Both the `prompt()` promise and `agent_settled` complete only after the full continuation chain finishes.
- **Waiting messages:** User messages that arrive during compaction wait in arrival order until compaction ends. Then they run one time. These messages are typed input, prompt templates, skills, SDK `prompt()`, RPC `prompt`, or extension `sendUserMessage()`. If an earlier waiting message already started a turn, later messages without `streamingBehavior` or `deliverAs` queue behind it as steering.
- **Inspecting and clearing queued input:** Waiting messages appear in `getSteeringMessages()`, `getFollowUpMessages()`, and `queue_update` events, and `clearQueue()` returns them without sending them. Before the TUI runs an extension command during compaction, it hands already-typed messages to the session so messages sent by the command run after them.
- **Turn hooks:** SDK `prepareNextTurn` and `prepareNextTurnWithContext` callbacks receive the rebuilt context after mid-turn compaction. Returning `{ action: "end" }` from `finishTurn` keeps queued input pending until an explicit prompt or continuation, while mid-turn compaction resumes streaming automatically.

## Compaction errors {#compaction-errors}

`setCompactionModel()`, RPC `set_compaction_model`, session compaction calls, and direct `requestCompactorOutput()` calls throw subclasses of `CompactionError`. Branch on the class or `error.code`, not the message text.

<Note>
Reading an invalid `compactionModel` or `compaction.reserveTokens` value from `settings.json` throws a plain `Error` instead of `CompactionConfigError`.
</Note>

The following table lists every `CompactionError` subclass, error code, and retry rule:

| Class | `code` | `retryable` | Subclass fields | When |
| --- | --- | --- | --- | --- |
| `CompactionConfigError` | `invalid-setting` | `false` | `source`, `field`, `scope?` | `setCompactionModel()` receives a non-string or whitespace-padded `model`; RPC `set_compaction_model` also validates `scope` (`"global" \| "project"`) and `persist` (`boolean`) at runtime |
| `CompactionCancelledError` | `cancelled` | `false` | `reason?` | Compaction is cancelled by an abort signal or `session_before_compact` returning `{ cancel: true }` |
| `CompactionStateError` | `nothing-to-compact`, `pending-tool-call`, `no-model-selected`, `snapshot-failed`, `boundary-not-built` | `false` | `detail?` | `session.compact()` cannot run in the current session state |
| `CompactorFailure` | `missing-base-url`, `missing-credentials`, `request-aborted`, `timeout`, `http-error`, `network-error`, `malformed-response`, `empty-output`, `compactor-failed` | `true` for `timeout`, `network-error`, and HTTP `408`/`429`/`5xx`; `false` otherwise | `status?`, `timeoutMs?`, `model?` | Direct `requestCompactorOutput()` fails (during `session.compact()`, Atomic catches `CompactorFailure` and falls back to clearing context) |

Every `CompactionError` exposes `code`, `hint`, `retryable`, and `fields()`. Use `isCompactionError`, `isCompactionConfigError`, `isCompactionCancelledError`, `isCompactionStateError`, `isCompactorFailure`, `findCompactionError`, and `isRetryableCompactionError` to match errors across realms or cause chains. Use `serializeCompactionError`, `parseSerializedCompactionError`, and `rehydrateCompactionError` to preserve the typed class across worker or RPC boundaries (the RPC client rehydrates `compaction_error` responses automatically).

## Package exports

`@bastani/atomic` exports these compaction and branch-summarization functions, errors, constants, and types:

| Export | Purpose |
| --- | --- |
| `CompactionError`, `CompactionConfigError`, `CompactionCancelledError`, `CompactionStateError`, `CompactorFailure` | Typed compaction error family (`code`, `hint`, `retryable`, `fields()`) |
| `isCompactionError`, `isCompactionConfigError`, `isCompactionCancelledError`, `isCompactionStateError`, `isCompactorFailure`, `findCompactionError`, `isRetryableCompactionError` | Type guards and cause-chain helpers for compaction errors |
| `serializeCompactionError`, `parseSerializedCompactionError`, `rehydrateCompactionError` | Cross-process serialization and rehydration for `CompactionError` |
| `buildBoundaryText(input, totalEntries)` | Builds the boundary message for a session, history location, and optional instructions or compacted text |
| `buildCompactorMessages(messages, isBoundary)` | Frames active context messages in the wire format sent to a compactor |
| `requestCompactorOutput(request)` | Sends one `CompactorRequest` to a compactor endpoint; resolves `{ text, usage? }` or throws `CompactorFailure` / `CompactionCancelledError` |
| `resolveCompactionModel(configured, models)` | Resolves `compactionModel` to a `CompactionModelSelection` (`auto` with any fallback reason, or a compactor) |
| `classifyCompactionModel(configured, models)` | Classifies a `compactionModel` string as `"auto"`, `"compactor"`, `"chat"`, `"classifier"`, or `"unknown"` |
| `prepareCompactionBoundary`, `shouldCompact`, `calculateContextTokens`, `getLastAssistantUsage`, `DEFAULT_COMPACTION_SETTINGS` | Compaction threshold checks, token counting, boundary preparation, and default compaction settings |
| `estimateTokens`, `estimateTextTokens`, `wrapLongLines`, `serializeConversation`, `serializeConversationForCompaction` | Token estimation, 2,000-character line wrapping, and conversation serializers |
| `collectEntriesForBranchSummary`, `prepareBranchEntries`, `generateBranchSummary` | Branch-entry collection, budget trimming, and branch summary generation |
| `COMPACTOR_REQUEST_TIMEOUT_MS` | Default wall-clock request timeout in milliseconds (`120000`) when a compactor model omits `timeoutMs` |
| `SESSION_HISTORY_TOOL_NAME` | `"session_history"`, the read-only history tool granted after clearing when `read` or `search` is absent |

Exported TypeScript types: `CompactorModel`, `CompactorApi`, `ProviderCompactorModelConfig`, `CompactionForm`, `CompactionBackend`, `CompactionHistoryLocation`, `CompactionModelKind`, `CompactionModelSelection`, `CompactorMessage`, `CompactorRequest`, `CompactionErrorCode`, `SerializedCompactionError`, `BranchSummaryEntry`, `BranchPreparation`, `BranchSummaryResult`, `CollectEntriesResult`, `FileOperations`, `GenerateBranchSummaryOptions`, `LineRange`, `VerbatimCompactionDetails`, `VerbatimCompactionParameters`, `VerbatimCompactionPreparation`, and `VerbatimCompactionResult`.

## Branch summaries {#branch-summaries}

The following sections specify the built-in branch-summary template, entry schema, serialization behavior, and extension hook.

### Branch summary format {#branch-summary-format}

Built-in branch summarization prepends `"The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\n"` and formats structured Markdown with these sections:

```markdown
## Goal
[What the user is trying to accomplish]

## Constraints & Preferences
- [Requirements mentioned by user]

## Progress
### Done
- [x] [Completed tasks]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues, if any]

## Key Decisions
- **[Decision]**: [Rationale]

## Next Steps
1. [What should happen next]

<read-files>
path/to/file1.ts
path/to/file2.ts
</read-files>

<modified-files>
path/to/changed.ts
</modified-files>
```

### `BranchSummaryEntry` structure

`BranchSummaryEntry` is exported from `@bastani/atomic` (see [`BranchSummaryEntry`](/session-format#branchsummaryentry)). Default branch summarization stores cumulative file lists in `details`, while extensions can store custom metadata:

```typescript
interface BranchSummaryEntry<T = unknown> {
  type: "branch_summary";
  id: string;
  parentId: string | null;
  timestamp: string; // ISO timestamp
  fromId: string;    // Entry we navigated from
  summary: string;
  details?: T;       // Implementation-specific data (not sent to LLM)
  usage?: Usage;     // Usage from the summary model call
  fromHook?: boolean; // true if supplied by an extension
}

// Default branch summarization stores this shape in details:
interface BranchSummaryDetails {
  readFiles: string[];
  modifiedFiles: string[];
}
```

### Message serialization and edge cases

Branch-summary prompts serialize conversation messages with role labels so the model summarizes instead of continuing the conversation:

```text
[User]: What they said
[Assistant]: Response text
[Assistant tool calls]: read(path="src/auth.ts"); edit(path="src/db.ts", ...)
[Tool result]: Output from tool
```

Thinking blocks are omitted. Built-in branch summarization truncates every tool result to **500 characters** before serialization (with a marker naming how many characters were removed). Calling `serializeConversation()` directly on unshortened messages truncates tool results at 2,000 characters.

Key edge cases in `generateBranchSummary()`:

- **Empty branch:** When no summarizable messages exist in the abandoned segment, `generateBranchSummary()` returns `{ summary: "No content to summarize" }` without calling the model.
- **Nested branch summaries near the budget:** The walk from newest to oldest can reach `tokenBudget`. Then an earlier `branch_summary` entry is still included if `totalTokens < tokenBudget * 0.9`. As a result, Atomic does not drop nested branch context when almost sufficient space remains.
- **Replacing the default prompt:** Setting `replaceInstructions: true` alongside `customInstructions` on `GenerateBranchSummaryOptions` replaces the built-in structured summary prompt instead of appending `Additional focus: ...`.

### Extension hooks for branch summarization {#extension-hooks-for-branch-summarization}

`session_before_tree` fires before `/tree` navigation whether or not you requested a summary. Handlers can cancel navigation or supply a custom summary:

```typescript
atomic.on("session_before_tree", async (event, ctx) => {
  const { preparation, signal } = event;

  // preparation.targetId - destination entry ID
  // preparation.oldLeafId - current leaf being abandoned
  // preparation.commonAncestorId - shared ancestor entry ID
  // preparation.entriesToSummarize - entries in the abandoned branch
  // preparation.userWantsSummary - whether the user requested a summary

  // Cancel navigation:
  return { cancel: true };

  // Provide a custom summary (applied only when userWantsSummary is true):
  if (preparation.userWantsSummary) {
    return {
      summary: {
        summary: "Your summary...",
        details: { /* custom data */ },
      },
    };
  }
});
```

`SessionBeforeTreeEvent` and `SessionBeforeTreeResult` are exported from `@bastani/atomic`.

## Settings {#settings}

Configure compaction in `~/.atomic/agent/settings.json` or a trusted project's `.atomic/settings.json` (legacy `.pi` paths are also supported):

```json
{
  "compactionModel": "auto",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384
  }
}
```

For the complete `compaction` and `branchSummary` settings table, see [Compaction settings](/settings#compaction). To change between memory compaction (`auto`) and a registered compactor, see [Select a compaction model](/compaction/custom-compactors#select-a-compaction-model). `"compaction": { "enabled": false }` disables automatic compaction. Manual `/compact` stays available.

<Note>
**Removed settings:** These retired compaction keys are ignored without error if still present in `settings.json` (or passed to `session.compact()`): `compaction.compression_ratio`, `compaction.preserve_recent`, `compaction.keepContextShare`, `compaction.query`, `compaction.planningTimeoutMs`, `compaction.modelOverrides`, `compaction.background`, `compaction.backgroundThresholdPercent`, and `compaction.historyRecall`. Configure endpoint-specific parameters such as `compression_ratio` or `preserve_recent` under `compactionParams` in `models.json` instead.
</Note>

## Historical formats

Older compaction records remain parseable:

- Earlier `type: "compaction"` entries with `details.strategy: "verbatim-lines"` and no `details.form` kept filtered conversation lines or a summary. They stay active and replay as written, showing `Context compacted` (or `Context cleared` for boundaries that started a fresh window).
- Retired `type: "context_compaction"` records stored logical entry and content-block deletions. They are inert, so previously hidden content might reappear when an old session resumes.
- Older `type: "compaction"` entries without `details.strategy: "verbatim-lines"` stored summary prose and are also inert.
