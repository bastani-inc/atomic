---
title: "Manage context and compaction"
sidebarTitle: "Manage compaction"
description: "Keep long sessions within the model's context window using memory compaction (default) or a custom compaction model."
---

This guide tells you how Atomic keeps long conversations in the context limit of a model, and you keep all of your history. It also tells you when compaction runs automatically, and how to run or cancel `/compact` manually.

Each model has a limited context window. When your active conversation is near that limit, Atomic compacts the active context in one of **two forms**. Session history keeps all earlier messages, word for word:

<Columns cols={2}>
  <Card title="1. Memory compaction (default)" href="/compaction/memory-compaction">
    Clears the active context with no extra model call and no parameters. When the agent needs earlier turns, it searches and reads them from session history.
  </Card>
  <Card title="2. Custom compaction models" href="/compaction/custom-compactors">
    Sends the active context one time to a dedicated remote compactor (`morph/morph-compactor` or your own HTTP endpoint). If an error occurs, Atomic automatically uses memory compaction.
  </Card>
</Columns>

For related topics and API contracts, see these pages:

<Columns cols={2}>
  <Card title="Summarize branches" href="/compaction/branch-summaries">
    An optional prose summary that Atomic makes when you leave a branch with `/tree`. It is not part of compaction.
  </Card>
  <Card title="Compaction reference" href="/compaction/reference">
    Compactor HTTP contract, saved boundary fields, extension hooks, continuation limits, SDK concurrency, error classes, and settings.
  </Card>
</Columns>

## Compare compaction forms

The following table compares the two compaction forms and branch summaries:

| Form | When it runs | Extra model call | Parameters | What the model sees after the boundary |
| --- | --- | --- | --- | --- |
| [Memory compaction](/compaction/memory-compaction) | Default (`compactionModel` is `""` or `"auto"`), or the automatic fallback when a compactor fails | None | None | The system prompt and one `Context cleared` boundary that points to session history |
| [Custom compaction model](/compaction/custom-compactors) | `compactionModel` names a registered compactor, or an extension returns compacted text | One compactor request | Only the values that you set on the model (`compactionParams`, optional `maxTokens`, `timeoutMs`) | The system prompt and one `Context compacted` boundary with `<compacted-context>` and the history recovery steps |
| [Branch summaries](/compaction/branch-summaries) | Optional, when `/tree` leaves a branch | One summary request | `branchSummary.reserveTokens`, optional focus prompt | A branch summary at the new tree position |

## When compaction runs {#when-compaction-runs}

Atomic runs compaction in five situations:

- **Automatic threshold:** The estimated context usage is more than the context window of the model minus `compaction.reserveTokens` (default `16384`).
  - Atomic does this check after tool results are complete, before follow-up turns, and before each new request.
  - If a reply ends over the threshold, Atomic keeps it visible, so you can read it or `/copy` it. Then Atomic compacts immediately before the next request.
  - When a provider reports zero usage, Atomic estimates the size of the visible messages. It does not skip the check.
- **Resumed near the window:** This applies to a Claude model with a fixed thinking budget.
  - New resume context can leave too little space for the thinking budget. Examples are an updated `AGENTS.md`, blueprint context, or recovery notices. Then the first prompt after the resume clears the earlier conversation.
  - The resume context stays in context after the boundary.
  - When automatic compaction is off, or when the clear does not run, Atomic makes the thinking budget smaller, so that it fits.
- **Context overflow:** When a provider returns a context-overflow error, Atomic compacts and tries the interrupted turn again automatically.
- **Truncated reply:** When a reply stops because of a token or output limit, Atomic automatically continues. Or it compacts and tries again. For the exact limits, see [Automatic trigger and continuation limits](/compaction/reference#automatic-trigger-and-continuation-limits).
- **Manual:** Run `/compact [INSTRUCTIONS]` in the terminal, or start compaction from the SDK or RPC.

## Run `/compact` with focus instructions

To tell the agent (and a configured compactor) what to keep first, add focus instructions to `/compact`:

```text
/compact keep the migration plan and the names of the failing tests
```

Atomic adds your instructions to the boundary message, after the recovery steps. It also sends them as the query to a configured compactor model.

## Safety, backups, and cancellation

Atomic never puts a compaction boundary in the middle of a stream, or between a tool call and its result:

- **Safe timing:** `/compact` stops the active run before it starts. If a tool call has no result yet, `/compact` asks you to wait until the tool call is complete. Automatic compaction waits for the result automatically.
- **Nothing to compact:** If no new messages are in context since the last boundary, compaction does nothing, and `/compact` reports `Nothing to compact`. Automatic compaction also skips when the system prompt and the clear boundary alone fill the threshold. Then [`fallbackModels`](/settings#fallbackmodels) handles the provider overflow.
- **Cancel with `Esc`:** To cancel compaction before Atomic saves the boundary, press `Esc`. The session does not change. If a custom compactor request is already in progress, `Esc` stops that request, and Atomic uses memory compaction.
- **Queued input and commands:** Messages that you send during compaction wait in the order that they arrive. They run automatically after compaction is complete.
  - Commands that are not prompts, such as `/settings` and `/tasks`, run immediately during compaction.
  - `/compact` replaces an automatic compaction.
  - Commands that change the session, such as `/new`, cancel compaction immediately.
- **Automatic continuations:** Continuations stay part of the original prompt until the chain is complete. As a result, external status monitors such as [Herdr](/herdr) stay active across continuations.

<Note>
**Pre-compaction backups (JSONL stores only):** Before Atomic writes a boundary in a JSONL directory store, it tries to save a copy next to the session file, at `SESSION_FILE.TIMESTAMP.LABEL.bak`. Atomic does not delete these files automatically. If the backup fails, for example on a full disk, Atomic still writes the boundary. SQLite, PostgreSQL, and in-memory stores do not write separate backup files. See [Session storage](/storage).
</Note>

For SDK compaction calls, concurrency, cancellation helpers, and extension hooks, see [Compaction and tree navigation](/sdk#compaction-and-tree-navigation) and [SDK concurrency and message queuing](/compaction/reference#sdk-concurrency-and-message-queuing).

## Read the boundary in chat

The main chat and the subagent views in `/tasks` show one short line for each boundary:

```text
⚛ Context cleared · 182.0k tokens
⚛ Context compacted · morph/morph-compactor · 182.0k → 21.4k tokens
```

When an extension supplies a boundary, the line names `extension` as its source. If Atomic did not use a configured compactor, the notice `Compaction model not used (REASON); context cleared instead` shows immediately below the line. To expand the recovery instructions and the compacted text, click the line or press `Ctrl+O`.

## How failed turns affect token counts

When Atomic counts tokens and checks compaction thresholds, it counts only the content that the next request sends. Atomic can recover from a provider retry, a model fallback, a context overflow, or a truncated response. Then the failed attempt stays in the raw history, so that you can examine it. Atomic does not include it in future model context or in threshold checks. See [Session file format](/session-format#contexteditentry).

## Troubleshoot compaction

If `/compact` does not work as you expect, examine these causes:

- **`/compact` says `Nothing to compact`:** No new messages are in context since the previous boundary. Continue your work, or examine `/tree`.
- **`/compact` asks you to wait for a tool call:** A tool call has no result yet. Wait until it is complete, or press `Esc` to stop the turn. Then run `/compact`.
- **A custom compactor cleared the context instead:** The `Compaction model not used (...)` line below the boundary gives the exact cause: missing credentials, a timeout, a DNS block, or a response longer than your `maxTokens`. See [Automatic fallback to memory compaction](/compaction/custom-compactors#automatic-fallback-to-memory-compaction).

## Next steps

- To learn how the default recovery with no model call works, see [Use memory compaction](/compaction/memory-compaction).
- To configure Morph or your own remote endpoint, see [Use custom compaction models](/compaction/custom-compactors).
- For wire contracts, saved entry fields, and SDK error classes, see [Compaction reference](/compaction/reference).
