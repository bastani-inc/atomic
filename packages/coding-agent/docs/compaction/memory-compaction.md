---
title: "Use memory compaction"
sidebarTitle: "Memory compaction"
description: "Atomic's default compaction form: clear the active context window with no extra model call and recover exact details from session history on demand."
---

This guide explains how **memory compaction** works. Memory compaction is the default compaction form of Atomic. The guide also explains how to pin critical rules with `<keepContext>` tags, and how restricted agents recover history without `read` or `search`.

Memory compaction is active whenever `compactionModel` is unset, `""`, or `"auto"`. It needs no setup, sends no extra model call, and requires no tuning parameters. Atomic does not ask a model to write a lossy summary. It clears the active context window, and gives the agent a `Context cleared` pointer to the verbatim history of this session (`history://sessions/SESSION_ID`). On the next turn, the agent searches and reads exact earlier entries on demand.

## How memory compaction works

<Steps>
  <Step title="Clear the active context window">
    Atomic writes a `Context cleared` compaction boundary. Nothing is deleted: every earlier user message, assistant reply, tool call, and tool result stays verbatim in session storage.
  </Step>
  <Step title="Give the agent an exact history pointer">
    After the boundary, the model sees only the system prompt and one `Context cleared` message naming:
    - how many tokens the earlier conversation held;
    - the exact `history://sessions/SESSION_ID` URL for this session;
    - which saved entry numbers hold the earlier conversation, the boundary's entry position, and the total entry count;
    - any `/compact` focus instructions you passed.
  </Step>
  <Step title="Recover exact details on demand">
    On its next turn, the agent first searches that exact session URL. A plain `history://sessions` search skips the current session. Then the agent reads narrow ranges of approximately 200 entries with `read history://sessions/SESSION_ID:N-M`. It follows continuation URLs when a read stops early and opens full saved tool outputs (`tool-output://` or `artifact://`) when it needs untruncated logs.
  </Step>
</Steps>

### Example boundary message

The following example shows a typical `Context cleared` boundary message:

```text
Context cleared. Your earlier conversation (182,340 tokens) is no longer in your context window. It is stored verbatim in this session's history at history://sessions/019f6a2e-...: entries 1-4210 hold the earlier conversation, this boundary is entry 4211, and the history has 4211 entries now. Before you continue, recover what the task needs from there.

Recover what you need, in this order:
1. Every <keepContext> span, verbatim and whole: search history://sessions/019f6a2e-... for "keepContext". ...
2. The user's objectives and latest requests; constraints and prohibitions ...

How to recover:
- Search first ...

Then continue the task.
```

See [Recall earlier work](/sessions#recalling-earlier-work) for how `history://` URLs read and search saved entries.

### Recovery order

The boundary instructs the agent to recover information in priority order:

1. Every `<keepContext>` span verbatim and whole by searching the session URL for `keepContext`.
2. These items, with the newest items first:
   - Your goals and latest requests.
   - Constraints and prohibitions.
   - Key decisions and rationale.
   - Important identifiers (branches, worktrees, pull requests, run IDs, file paths, commands).
   - Open work, and needed tool results.

## Pin critical rules with `<keepContext>` tags

Wrap constraints or facts the agent must never drop in `<keepContext>` and `</keepContext>` tags:

```text
<keepContext>
You are researching only. Do not implement code changes.
</keepContext>
```

These tags do not pin text permanently in the context window. Instead, the boundary instructs the agent to search session history for every `<keepContext>` span and read each one verbatim before anything else. Custom compaction models can also honor the tags.

<Tip>
Put each opening and closing tag on its own line. Tag prohibitions, acceptance criteria, and key identifiers, and keep tagged spans short so recovery stays fast.
</Tip>

## Agents without `read` or `search` {#agents-without-read-or-search}

The tool allowlist of an agent can omit `read` or `search`, for example in a restricted subagent. Then Atomic automatically gives one read-only tool named `session_history`. It does this after the first context clear, or on resume when `read` or `search` is absent.

With `session_history`, the agent can search and read narrow entry ranges from its own session. It cannot reach other sessions, files, or projects. All other tool restrictions stay. For exact parameters and output caps, see [The `session_history` tool](/compaction/reference#the-session_history-tool).

<Note>
Memory compaction also runs automatically as the fallback whenever a [custom compaction model](/compaction/custom-compactors) is unauthenticated, unreachable, times out, or returns unusable output.
</Note>

## Next steps

- Need a remote compactor model instead? See [Use custom compaction models](/compaction/custom-compactors).
- Looking for saved boundary fields or extension hooks? See [Compaction reference](/compaction/reference).
