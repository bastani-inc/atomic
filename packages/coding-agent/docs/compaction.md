---
title: "Manage context and compaction"
sidebarTitle: "Manage compaction"
description: "Keep long sessions within the model's context window using memory compaction (default) or a custom compaction model."
---

This guide explains how Atomic keeps long conversations within a model's context limit without losing your history, when compaction runs automatically, and how to run or cancel `/compact` manually.

Every model has a finite context window. When your active conversation nears that limit, Atomic compacts active context using one of **two forms** while keeping every earlier message verbatim in session history:

<Columns cols={2}>
  <Card title="1. Memory compaction (default)" href="/compaction/memory-compaction">
    Clears active context with no extra model call and no parameters. The agent searches and reads exact earlier turns from session history on demand.
  </Card>
  <Card title="2. Custom compaction models" href="/compaction/custom-compactors">
    Sends active context once to a dedicated remote compactor (`morph/morph-compactor` or your own HTTP endpoint), falling back automatically to memory compaction on any error.
  </Card>
</Columns>

For related topics and API contracts:

<Columns cols={2}>
  <Card title="Summarize branches" href="/compaction/branch-summaries">
    Optional prose summary generated when you leave a branch with `/tree`. Separate from compaction.
  </Card>
  <Card title="Compaction reference" href="/compaction/reference">
    Compactor HTTP contract, saved boundary fields, extension hooks, continuation limits, SDK concurrency, error classes, and settings.
  </Card>
</Columns>

## Compare compaction forms

The following table compares both compaction forms alongside branch summaries:

| Form | When it runs | Extra model call | Parameters | What the model sees after the boundary |
| --- | --- | --- | --- | --- |
| [Memory compaction](/compaction/memory-compaction) | Default (`compactionModel` is `""` or `"auto"`), or automatic fallback when a compactor fails | None | None | System prompt and one `Context cleared` boundary pointing to session history |
| [Custom compaction model](/compaction/custom-compactors) | `compactionModel` names a registered compactor (or an extension returns compacted text) | One compactor request | Only what you set on the model (`compactionParams`, optional `maxTokens`, `timeoutMs`) | System prompt and one `Context compacted` boundary with `<compacted-context>` plus history recovery steps |
| [Branch summaries](/compaction/branch-summaries) | Optional, when `/tree` leaves a branch | One summary request | `branchSummary.reserveTokens`, optional focus prompt | A branch summary attached at the new tree position |

## When compaction runs {#when-compaction-runs}

Atomic runs compaction in five situations:

- **Automatic threshold:** Estimated context usage passes the model's context window minus `compaction.reserveTokens` (default `16384`). Atomic checks after tool results finish, before follow-up turns, and before every new request. If a reply finishes over the threshold, Atomic keeps it visible so you can read or `/copy` it, then compacts right before the next request. When a provider reports zero usage, Atomic estimates visible message size instead of skipping the check.
- **Resumed near the window:** On a Claude model with a fixed thinking budget, the first prompt after resume clears earlier conversation if new resume context (updated `AGENTS.md`, blueprint context, or recovery notices) would crowd out the thinking budget. Those resume additions remain in context after the boundary. When automatic compaction is off or clearing doesn't run, Atomic shrinks the thinking budget to fit instead.
- **Context overflow:** On a provider context-overflow error, Atomic compacts and retries the interrupted turn automatically.
- **Truncated reply:** When a reply stops because of a token or output limit, Atomic automatically continues or compacts and retries (see [Automatic trigger and continuation limits](/compaction/reference#automatic-trigger-and-continuation-limits) for exact limits).
- **Manual:** Run `/compact [<instructions>]` in the terminal, or call compaction from the SDK or RPC.

## Run `/compact` with focus instructions

Pass optional focus instructions to `/compact` to tell the agent (and any configured compactor) what to preserve first:

```text
/compact keep the migration plan and the names of the failing tests
```

Atomic appends your instructions to the boundary message after the recovery steps and sends them as the query to any configured compactor model.

## Safety, backups, and cancellation

A compaction boundary never lands mid-stream or between a tool call and its result:

- **Safe timing:** Running `/compact` stops the active run before starting. If a tool call is still waiting for its result, `/compact` asks you to wait until it finishes; automatic compaction waits for the result automatically.
- **Nothing to compact:** When nothing new has entered context since the last boundary, compaction does nothing and `/compact` reports `Nothing to compact`. Automatic compaction also skips when the system prompt and clear boundary alone already fill the threshold, letting [`fallbackModels`](/settings#fallbackmodels) handle provider overflow.
- **Cancel with `Esc`:** Press `Esc` to cancel compaction before the boundary commits and leave the session unchanged. If a custom compactor request is already in flight, `Esc` stops that request and falls back to memory compaction instead.
- **Queued input and commands:** Messages you send during compaction wait in arrival order and run automatically after compaction finishes. Non-prompt commands (`/settings`, `/tasks`) run right away during compaction, `/compact` takes over an automatic compaction, and session switches (`/new`) cancel compaction immediately.
- **Automatic continuations:** Continuations stay part of the original prompt until the chain finishes, so external status monitors such as [Herdr](/herdr) remain active across continuations.

<Note>
**Pre-compaction backups (JSONL stores only):** Before writing a boundary in a JSONL directory store, Atomic saves a best-effort copy beside the session file at `<session-file>.<timestamp>.<label>.bak` (these files aren't deleted automatically). If the backup fails (for example on a full disk), Atomic still writes the boundary. SQLite, PostgreSQL, and in-memory stores don't write separate backup files (see [Session storage](/storage)).
</Note>

For SDK compaction calls, concurrency, cancellation helpers, and extension hooks, see [Compaction and tree navigation](/sdk#compaction-and-tree-navigation) and [SDK concurrency and message queuing](/compaction/reference#sdk-concurrency-and-message-queuing).

## Read the boundary in chat

Both the main chat and subagent views in `/tasks` show one compact line per boundary:

```text
⚛ Context cleared · 182.0k tokens
⚛ Context compacted · morph/morph-compactor · 182.0k → 21.4k tokens
```

A boundary supplied by an extension names `extension` as its source. If a configured compactor wasn't used, a `Compaction model not used (<reason>); context cleared instead` notice appears right beneath the line. Click the line or press `Ctrl+O` to expand the recovery instructions and any compacted text.

## How failed turns affect token counts

When counting tokens and checking compaction thresholds, Atomic counts only what the next request actually sends. After Atomic recovers from a provider retry, model fallback, context overflow, or truncated response, the failed attempt stays in raw history for inspection while Atomic omits it from future model context and threshold checks (see [Session file format](/session-format#contexteditentry)).

## Troubleshoot compaction

Check these causes if `/compact` doesn't behave as expected:

- **`/compact` says `Nothing to compact`:** No new messages have entered context since the previous boundary. Continue working or check `/tree`.
- **`/compact` asks you to wait for a tool call:** A tool call hasn't returned its result yet. Wait for it to finish (or press `Esc` to abort the turn), then run `/compact`.
- **Custom compactor fell back to clearing context:** Check the `Compaction model not used (...)` line beneath the boundary for the exact cause (missing credentials, timeout, DNS block, or response longer than your `maxTokens`), and see [Automatic fallback to memory compaction](/compaction/custom-compactors#automatic-fallback-to-memory-compaction).

## Next steps

- Learn how Atomic's default zero-call recovery works in [Use memory compaction](/compaction/memory-compaction).
- Configure Morph or your own remote endpoint in [Use custom compaction models](/compaction/custom-compactors).
- Inspect wire contracts, saved entry fields, and SDK error classes in [Compaction reference](/compaction/reference).
