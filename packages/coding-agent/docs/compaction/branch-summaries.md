---
title: "Summarize branches"
sidebarTitle: "Branch summaries"
description: "Optionally summarize an abandoned conversation branch when switching paths with /tree."
---

This guide shows how to keep a summary of an abandoned branch when you change positions with [`/tree`](/sessions#branching-with-tree). It also shows how to skip the summary prompt when you do not want a summary.

<Note>
Branch summaries are separate from `/compact` and are not affected by `compactionModel`. When you change branches with `/tree`, Atomic makes an optional prose summary of the branch that you left. Compaction uses [memory compaction](/compaction/memory-compaction) or a [custom compaction model](/compaction/custom-compactors) on your active context.
</Note>

## Before you begin

To let Atomic make a summary when you change branches with `/tree`, you need an active session with many turns, and an authenticated model provider.

## Summarize when switching branches

When you select a different branch in `/tree`, Atomic prompts you to choose one of three options:

1. **No summary:** Switch immediately without sending a model request.
2. **Summarize with the default prompt:** Generate a structured summary of the abandoned branch and attach it at the new position.
3. **Summarize with custom focus instructions:** Guide what the summary highlights before switching.

To skip this prompt and default to **No summary**, add `branchSummary.skipPrompt` to `~/.atomic/agent/settings.json` (or `.atomic/settings.json`):

```json
{
  "branchSummary": {
    "skipPrompt": true
  }
}
```

## How branch summarization works

Atomic collects recent messages from the abandoned branch back to the common ancestor. It keeps `branchSummary.reserveTokens` (default `16384`) of the context window of the model free for the summary prompt and reply. When the context window is unknown, Atomic uses `128000`:

```text
Tree before navigation:

         ┌─ B ─ C ─ D (old leaf, being abandoned)
    A ───┤
         └─ E ─ F (target)

Common ancestor: A
Entries to summarize: B, C, D

After navigation with summary:

         ┌─ B ─ C ─ D ─ [summary of B,C,D]
    A ───┤
         └─ E ─ F (new leaf)
```

Key behaviors:

- **Empty abandoned branch:** If the abandoned branch contains no summarizable messages, Atomic records `"No content to summarize"` without calling the model.
- **Thinking level and completeness:** Summary calls inherit your session's `thinkingLevel` unless it is `"off"`, and Atomic rejects incomplete summaries instead of saving cut-off text.
- **File tracking:** Built-in branch summaries keep a cumulative list of read and changed files. They include the file lists from earlier built-in branch summaries. Atomic does not parse extension-supplied summaries for file lists.
- **Cache-safe requests:** Branch summary requests run without tools and skip prompt cache writes so summarizing an abandoned branch never disturbs prompt caching on your main branch.

## Troubleshoot branch summaries

Check these fixes if a branch summary fails or stalls:

- **Summary fails due to quota or retry limits:** Branch summary calls retry temporary failures within [your retry settings](/settings#retries-outside-chat). If your account is out of quota or the server asks for a wait longer than your retry limit, Atomic stops without retrying. Run `/tree` again and select **No summary** to switch branches immediately.
- **Summary takes too long:** Press `Esc` while the summary is generating to cancel it and return to `/tree`.

## Next steps

For the exact summary prompt template, `BranchSummaryEntry` schema, serialization limits, and the `session_before_tree` extension hook, see [Branch summary format](/compaction/reference#branch-summary-format) and [Extension hooks for branch summarization](/compaction/reference#extension-hooks-for-branch-summarization).
