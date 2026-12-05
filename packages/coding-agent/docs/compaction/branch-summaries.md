---
title: "Summarize branches"
sidebarTitle: "Branch summaries"
description: "Optionally summarize an abandoned conversation branch when switching paths with /tree."
---

This guide shows how to carry a summary of an abandoned branch forward when you switch positions with [`/tree`](/sessions#branching-with-tree), and how to skip the summary prompt when you don't want one.

<Note>
Branch summaries are separate from `/compact` and aren't affected by `compactionModel`. Switching branches with `/tree` generates an optional prose summary of the branch you left, whereas compaction uses [memory compaction](/compaction/memory-compaction) or a [custom compaction model](/compaction/custom-compactors) on your active context.
</Note>

## Before you begin

Have an active session with multiple turns and an authenticated model provider if you want Atomic to generate a summary when you switch branches with `/tree`.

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

Atomic collects recent messages from the abandoned branch back to the common ancestor while reserving `branchSummary.reserveTokens` (default `16384`) of headroom from the model's context window (defaulting to `128000` when unknown) for the summary prompt and reply:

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
- **File tracking:** Built-in branch summaries keep a cumulative list of read and modified files, carrying forward file lists from earlier built-in branch summaries (extension-supplied summaries aren't parsed for file lists).
- **Cache-safe requests:** Branch summary requests run without tools and skip prompt cache writes so summarizing an abandoned branch never disturbs prompt caching on your main branch.

## Troubleshoot branch summaries

Check these fixes if a branch summary fails or stalls:

- **Summary fails due to quota or retry limits:** Branch summary calls retry temporary failures within [your retry settings](/settings#retries-outside-chat). If your account is out of quota or the server asks for a wait longer than your retry limit, Atomic stops without retrying. Run `/tree` again and select **No summary** to switch branches immediately.
- **Summary takes too long:** Press `Esc` while the summary is generating to cancel it and return to `/tree`.

## Next steps

For the exact summary prompt template, `BranchSummaryEntry` schema, serialization limits, and the `session_before_tree` extension hook, see [Branch summary format](/compaction/reference#branch-summary-format) and [Extension hooks for branch summarization](/compaction/reference#extension-hooks-for-branch-summarization).
