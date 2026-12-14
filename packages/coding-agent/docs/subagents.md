---
title: "Run subagents"
sidebarTitle: "Run subagents"
description: "Delegate bounded work to bundled or custom subagents in the background, isolate edits in Git worktrees, and control running tasks."
---

Use subagents to delegate focused research, code reviews, debugging, or parallel edits to separate background sessions without crowding your main conversation. No extra package installation is needed. For writing custom agent definitions, see [Create custom subagents](/subagents/authoring). For exact discovery rules, model fallbacks, and `config.json` keys, see [Subagent reference](/subagents/reference).

The following table helps you choose between working in main chat and delegating to a subagent:

| What you want | Use this |
| --- | --- |
| Quick, interactive, or immediately blocking work | Keep it in your main chat. |
| Focused research, diff review, or debugging in isolation | Delegate to a `fresh`-context subagent. |
| Implementation that builds on decisions from the current chat | Delegate to `worker` (uses `fork` context by default). |
| Parallel edits without file conflicts | Launch a parallel `tasks` batch with `worktree: true` or named `worktree: { branch }`. |
| Multi-step coordination or reusable skills | Launch subagents from [codemode scripts](#from-codemode-scripts) (see [Orchestrate multi-step work](/orchestration)). |

Every subagent runs in the background. Let completion notices report back instead of polling, and call `subagent({ action: "wait", id })` only when your next step depends on the result.

## Start with plain language

To delegate work in chat, describe the goal, boundaries, and verification check in plain language. Atomic picks the specialist and execution shape (single subagent, parallel batch, or forked context) for you.

For example, ask Atomic to map a subsystem before editing:

```text
Map the authentication flow with focused subagents before I change it.
```

To run several independent review passes in parallel:

```text
Run a parallel review: one pass for current behavior, one for failure modes, and one for existing patterns.
```

To check external library behavior against local code:

```text
Research the upstream library behavior online, then compare it with our local implementation.
```

## Bundled agents

Atomic ships nine bundled specialists. All of them use `model: "auto"` with no pinned fallback chain. You can pin a role persistently in `settings.json` under `subagents.agentOverrides.AGENT_NAME.model` (replacing `AGENT_NAME` with the agent's name) or per call with `model`. A concrete `model` runs only that model and the agent's own `fallbackModels` (see [Fallback models](/subagents/reference#fallback-models)).

The following table lists each bundled agent, its default context, whether it edits files, and its preloaded skills:

| Agent | Purpose | Default context | Edits files? | Preloaded skills |
| --- | --- | --- | --- | --- |
| `codebase-locator` | Find relevant files, directories, tests, configs, and docs. | `fresh` | No | `how`, `why` |
| `codebase-analyzer` | Explain code behavior and trace data flow with `file:line` references. | `fresh` | No | `how`, `why`, `show-me`, `qlty` |
| `codebase-pattern-finder` | Find similar implementations, conventions, and test patterns. | `fresh` | No | `how`, `why` |
| `codebase-research-locator` | Find related `research/` and `specs/` documents. | `fresh` | No | `how`, `why` |
| `codebase-research-analyzer` | Extract decisions and active constraints from local docs. | `fresh` | No | `how`, `why`, `show-me` |
| `codebase-online-researcher` | Research official docs, libraries, and open-source code online (`bash` included; no `edit`/`write`). | `fresh` | Research notes only | `how`, `why`, `show-me` |
| `debugger` | Reproduce a failure, prove root cause, apply the minimal fix, and validate it. | `fresh` | Yes | `tdd`, `agent-browser`, `agent-desktop`, `herdr`, `tmux`, `qlty`, `how`, `why`, `show-me`, `no-comments` |
| `code-simplifier` | Simplify recent changes while preserving behavior. | `fresh` | Yes | `tdd`, `qlty`, `no-comments`, `how`, `why` |
| `worker` | Implement an approved task, validate the change, and escalate scope decisions. | `fork` | Yes | `tdd`, `agent-browser`, `agent-desktop`, `herdr`, `tmux`, `qlty`, `no-comments` |

The `worker`, `debugger`, and `code-simplifier` agents inherit the tools of the parent session, including codemode and MCP. Parent exclusions and explicit agent tool lists still apply. Read-only agents keep their tool lists.

`worker` also enables `defaultProgress: true` (isolated run-scoped `progress.md`), `inheritProjectContext: true`, and `inheritSkills: false`.

### Browse agents with `/agents`

To inspect active agents in an interactive session, run `/agents` (or `/agents FILTER`, where `FILTER` matches part of a name or description). Atomic groups definitions in precedence order: **Project**, **User**, **Built-in**, and **Package**. Use these keys in the browser:

- Type to filter by name, description, or source.
- Select an agent and press `Enter` to inspect its model, fallbacks, default context, tools, file path, and system prompt.
- Press `Esc` to return to the list, then again to return to chat.

`/agents` is read-only: it never launches or edits agents, and it hides shadowed or disabled definitions so the view matches runtime precedence. Leaving `/agents` open never marks [Herdr](/herdr) as blocked.

Outside interactive mode, run `subagent({ action: "list" })`. Unlike `/agents`, `action: "list"` hides overridden package agents while still showing shadowed user or built-in definitions alongside project overrides.

### Compose review panels

You can combine specialists from distinct angles and synthesize their findings in your main session. The following table maps common review angles to bundled specialists:

| Angle | Specialist |
| --- | --- |
| Current behavior and regressions | `codebase-analyzer` with `file:line` citations |
| Failure modes | `debugger` in inspect-only mode (no edits) |
| Project conventions | `codebase-pattern-finder` |
| Prior decisions | `codebase-research-locator` followed by `codebase-research-analyzer` |
| External API conformance | `codebase-online-researcher` |

For example, ask Atomic to run a three-angle diff review:

```text
Review the current diff with fresh-context specialists: analyze correctness, inspect failure modes without editing, and compare the implementation to existing patterns. Synthesize only issues worth fixing now.
```

## Context and Git worktrees

Choose the right context mode and Git worktree isolation before launching writers or independent reviewers.

### Fresh versus forked context {#fresh-vs-forked-context}

- **`context: "fresh"`** starts an isolated child session with only the agent's prompt and task. Use `fresh` for independent research and adversarial reviews.
- **`context: "fork"`** branches from the launching session's latest settled turn. If the session has no settled turn, Atomic refuses the launch instead of changing to `fresh`. The fork inherits the launching session's model, thinking level, active tool changes, and saved tool outputs. It does not replay Intercom cards or gain control of tasks in the inherited conversation.

<Warning>
If you omit `context` on a parallel `tasks` batch and **any** agent declares `defaultContext: fork` (such as `worker`), the **entire batch** runs in forked context. Pass `context: "fresh"` explicitly when you want fresh-context siblings alongside `worker`, or launch `worker` in a separate call.
</Warning>

Use `fork` when a subagent needs decisions from the launching session. A forked subagent sends the exact prefix that the launching session sent last: the system prompt, project context, skills, tools, and messages. After it, the subagent sends its own role, a brief handoff note, and its task.

- On the same model and thinking level, its first request reuses the launching session's prompt cache. It pays only for the new suffix.
- On a different model or provider, it does not share that cache.
- On a different thinking level, it can share only part of the cache.

In a fork, `inheritProjectContext` and `inheritSkills` do not hide what the launching session already sent. Those flags apply only to `fresh` subagents. The tool allowlist of the subagent still applies:

- A call to a tool that is not allowed returns an error that names the allowed tools.
- Call model-only tools such as `contact_supervisor` directly. Use `codemode` for other child tools that the provider cannot add to the initial tool list.

Fresh subagents inherit the launching session's model registry, authentication, and workspace discovery settings. A subagent's tool list can only narrow the permissions of the launching session.

### Temporary worktrees {#temporary-worktrees}

To isolate each parallel writer in a disposable Git worktree, pass `worktree: true` on a parallel `tasks` call:

```typescript
subagent({
  worktree: true,
  tasks: [
    { agent: "worker", task: "Implement the parser changes." },
    { agent: "worker", task: "Implement the CLI flag changes." },
  ],
});
```

Temporary worktrees follow these rules:

- **Parallel mode only.** Atomic creates temporary worktrees only for parallel `tasks: [...]` batches (or multiple single-agent calls emitted in one assistant message). On a standalone `{ agent, task }` call, `worktree: true` has no effect; use `worktree: { branch }` instead.
- **Clean tracked tree required.** Launch fails before starting any subagent if tracked files have staged or unstaged edits (`git status --porcelain --untracked-files=no`). Untracked files do not block launch.
- **Base branch.** Temporary worktrees branch from `origin/DEFAULT_BRANCH` (fetching if needed), falling back to `HEAD` when no `origin` remote or default branch exists:
  - Atomic reads the default branch from `origin/HEAD`. `git clone` sets it. From Git 2.48, `git fetch` sets it when it is missing. By default, `git fetch` does not update an existing `origin/HEAD`.
  - If `origin/HEAD` is not set, Atomic queries `origin` one time. It keeps the result until exit, or until the URL of `origin` changes. Failed queries, or empty remotes, try again on the next launch.
  - When the default branch of the remote changes, run `git remote set-head origin --auto` to update an existing `origin/HEAD` manually. On Git 2.48 and later, you can also enable `git config remote.origin.followRemoteHEAD always`. Then `git fetch` tracks changes.
  - On a single-branch clone, track a new default branch first with `git remote set-branches --add origin NEW_BRANCH` and fetch, replacing `NEW_BRANCH` with the remote's new default branch.
- **Automatic post-creation setup.** After Atomic makes each worktree, it does these steps:
  - It copies `.atomic/settings.local.json`, and an untracked `.atomic/settings.json`.
  - It shares `.husky` or `.git/hooks` through `core.hooksPath`.
  - It makes a symlink for `node_modules`, or a junction on Windows.
  - It copies the gitignored files that `.worktreeinclude` lists.
  - It runs `worktreeSetupHook`, if it is configured in [subagent `config.json`](/subagents/reference#subagent-config-json-reference).
- **Shared `cwd`.** Every task in a `worktree: true` batch must share the same `cwd`; per-task `cwd` overrides that differ are rejected.
- **Patch capture and cleanup.** After every subagent in the batch finishes, Atomic saves each subagent's changes as a patch under `worktree-diffs/RUN_ID` and removes the temporary worktrees and branches. If patch capture fails for a worktree, Atomic keeps that worktree on disk and reports it in the diff summary.
- **Paused, quit, and cancelled subagents.** Paused, quit, or session-closed subagents keep their temporary worktree only if it has uncommitted changes, untracked files, or new commits. Clean worktrees are removed; `resume` recreates them from base plus the saved patch (`task-INDEX-AGENT_NAME.EXECUTION.patch`). Permanently cancelled subagents release their worktrees, while unresumed stopped worktrees with changes remain under `.atomic/worktrees/`.
- **Waiting on cleanup.** `pause`, `quit`, completion, and failed resume wait for Git cleanup. Pressing `Esc` stops waiting without cancelling cleanup; cleanup lasting over 10 seconds warns and continues in the background. Do not delete a worktree directory while cleanup is finishing, a sibling holds the batch, or a Git process is still running.
- **Git hook integration.** Git hooks can check `ATOMIC_SUBAGENT_WORKTREE_PHASE=finishing` during teardown, and extensions can subscribe to `subagent:finishing` (see [SDK integration and errors](/subagents/reference#sdk-integration-and-errors)).

### Named worktrees {#named-worktrees}

To run a single subagent or specific parallel tasks on a permanent branch and directory, pass `worktree: { branch, base?, path? }`. You cannot combine named worktrees with `worktree: true`. A top-level named `worktree` object applies to every task in `tasks` that does not set its own `worktree`.

The following calls create named worktrees for single and parallel runs:

```typescript
subagent({
  agent: "worker",
  task: "Fix the parser.",
  worktree: { branch: "fix/parser" },
});

subagent({
  tasks: [
    {
      agent: "worker",
      task: "Add the API.",
      worktree: { branch: "feat/api", base: "origin/main" },
    },
    {
      agent: "worker",
      task: "Add the UI.",
      worktree: { branch: "feat/ui", path: "../ui-worktree" },
    },
  ],
});
```

Named worktrees differ from temporary worktrees in five ways:

- **No clean-tree requirement or automatic setup.** Named worktrees work with dirty local checkouts. They do not symlink `node_modules`, copy settings or `.worktreeinclude` files, set `core.hooksPath`, run `worktreeSetupHook`, or save diff patches.
- **Permanent ownership.** Atomic never deletes a named worktree or its branch. Resuming reuses the worktree, or checks the branch back out there if it was removed.
- **Branch and path rules.** `path` defaults to `.atomic/worktrees/BRANCH` (`/` replaced with `+`). Relative paths resolve against the caller's `cwd`, and an existing empty directory at `path` is allowed. New branches use `--no-track` and start from `base`, then `@{upstream}`, then `HEAD`. Atomic uses unused existing branches as-is and reuses a branch already checked out at `path`. Launch fails fast if the branch is checked out elsewhere or `path` contains something else.
- **Subdirectory `cwd`.** If your session runs in a repository subdirectory, the subagent starts in that same subdirectory in the worktree. If the subdirectory is not on the branch, the subagent starts in the worktree root.
- **Concurrency and hooks.** Different branches and paths run concurrently. Duplicate `(branch, path)` launches wait and reuse; the same branch at a different path fails after the first finishes. A checkout hook cannot synchronously create another named worktree for the same branch or path (`WorktreeReentryError`). Prefer `worktree: { ... }` over running `git worktree add` alongside subagents in the same turn.

<Note>
**Recover an interrupted named-worktree checkout.** External Git locks time out after 30 seconds (`another git process seems to be running at PATH`), and an interrupted prior checkout fails immediately (`an interrupted named-worktree checkout left an incomplete worktree at PATH`). To recover, do these steps:

1. Make sure that no Git process runs.
2. Make a copy of the files that you need.
3. Run `git worktree unlock PATH`.
4. Remove the directory.
5. Run `git worktree prune`.
6. Remove stale `HEAD.lock` or branch `.lock` files.

As an alternative to steps 3-6, run `git worktree remove --force --force PATH`. Never repair a partial checkout by deleting only `index.lock`.
</Note>

## Background launches and waiting {#background-launches-and-waiting}

Every `subagent` launch runs in the background and returns immediately with each subagent's `childId`, `taskId`, `intercomTarget`, and `intercomGroup`:

- `childId` (for example `1a2b3c4d:0`) is the subagent's permanent ID. Store it and use it for `status`, `pause`, `quit`, and `resume`.
- `taskId` (for example `task-1-0-2`) names one run of the subagent and is what `wait` takes. Resuming, waking, or restoring the subagent starts a new run with a new `taskId`; read the current one from `status` before you wait again.
- `intercomTarget` (for example `subagent-codebase-analyzer-1a2b3c4d-1`) is its Intercom address. Use it verbatim when messaging a subagent, never a `taskId`.
- `intercomGroup` is the Intercom group it joined. After `group: true`, the launching session is not in that group (see [Message subagents in another group](/orchestration#message-subagents-in-another-group)). When `intercomTarget` is present and `intercomGroup` is absent, the subagent joined the launching session's own home group. A subagent without `intercomTarget` has no Intercom.

Subagents return their results directly. Atomic does not infer acceptance gates, so put required tests, commands, or evidence checks directly in the task prompt.

The following examples launch a subagent, wait up to two minutes for its result, and check its status:

```ts
subagent({
  agent: "codebase-analyzer",
  task: "Trace the auth flow with file references.",
});
subagent({ action: "wait", id: "TASK_ID", budgetMs: 120000 });
subagent({ action: "status", id: "CHILD_ID" });
```

Replace the following:

- `TASK_ID`: The `taskId` returned by the launch or by the latest `status` (for example `task-1-0-2`).
- `CHILD_ID`: The `childId` returned by the launch (for example `1a2b3c4d:0`). `status` with a child ID lists the subagent under **Children**, with these items:
  - Its state, for example `starting`, `running`, or `completed`.
  - Its current `taskId`, `intercomTarget`, and `intercomGroup`.
  - The `resume` call, when you can resume it.

  It reads the saved records of the subagent. As a result, it answers while the subagent starts, and after you open the session again.

Keep these launch and wait behaviors in mind:

- **Waiting.** `subagent({ action: "wait", id: "TASK_ID", budgetMs? })` observes an existing task launched by this session for up to `budgetMs` milliseconds (default `30000` ms):
  - **Accepted IDs:** Pass a `taskId`, a child ID (`RUN_ID:INDEX`), an Intercom name, or a single-child run ID.
    - A `taskId`, also an earlier one, reports only that single run. It never reports a newer run of the same subagent. Do not resume or relaunch because an earlier run settled. See [Track subagents across runs](/orchestration#track-subagents-across-runs).
    - A child ID, Intercom name, or run ID follows the latest task of the subagent. If the subagent has no active task, it tells you how to resume it. An example is a subagent that is paused, or quit after a reopen.
  - **Non-destructive yields:** Ending a wait on budget expiry, `Esc`, user steering (`input-needed`), or an inbound Intercom message (`intercom-coordination`) leaves the subagent running. Wait again when you need its result (see [Observation and wait matrix](/background-tasks/reference#choose-how-long-to-wait)).
  - **Parameter handling:** `wait` reads only `id` and `budgetMs` and ignores other fields. A call with a task ID and no `action` waits too. Calling `action: "wait"` with `task` or `tasks` and no ID launches instead; passing both a task ID and `task` without `action` fails with both corrected calls.
- **Repeating tasks (`count`).** In parallel `tasks`, set `count` (integer `>= 1`) on an item to repeat it `N` times. Expanded items count toward `parallel.maxTasks` (when configured) and the per-call 10,000-task expansion cap.
- **Concurrency.** Many single-agent calls in one assistant message combine into one parallel run that shares `concurrency`. The shared options must be the same in those calls. One explicit `{ tasks: [...] }` call is better. Returning from launch or ending a wait does not free a running slot.
- **Heartbeats.** Running subagents send [task heartbeats](/background-tasks#task-heartbeats) every 15 minutes by default. Override with `heartbeatMs` (`0` disables; minimum `60000` ms).
- **Read directives (`reads`).** `reads` does not inline file contents. Instead, it prepends `[Read from: ABS_PATH, ...]` (resolved relative to the child's `cwd`) to the prompt so the subagent reads those files with its own tools. Single-agent mode accepts an array of paths or `false` (`reads: true` is rejected and frontmatter `defaultReads` is not applied). Parallel `tasks[]` uses `defaultReads` when `reads` is omitted or `true`, and disables it on `reads: false`.
- **Output files (`output` and `outputMode`).** When `output` is set, Atomic injects `**Output:** Write your findings to: OUTPUT_PATH`. If the subagent writes or updates that file, Atomic reads it back; otherwise Atomic writes the subagent's final text there (creating parent directories). Pass `output: true` to use frontmatter `output`, or `output: false` (or `"false"`) to disable it. `outputMode: "file-only"` requires an `output` path and returns only the saved-file reference inline on success (failures still return inline details). Duplicate `output` paths in one parallel batch are rejected.
- **Progress files (`progress` and `includeProgress`).** `progress: true` creates an isolated run-scoped `progress.md` in an artifacts directory outside your repository and child `cwd`. Omitting `progress` inherits `defaultProgress`, suppressed automatically when the prompt uses read-only phrasing (`review-only`, `no edits`, `do not edit`, or `leave files unchanged`). `includeProgress: true` adds progress telemetry only on direct blocking SDK runs without a background task host.
- **Settled output.** `wait` and `status` return a maximum of 16 KB inline, and `Full output: OUTPUT_PATH`. Atomic keeps the 256 most recent copies in a private temporary directory, and removes them on exit. When `output` was set, they also return `Requested output:`.
- **Startup progress and retries.** Before the first turn of a background-hosted subagent (the default), `status` reports `starting`, with its exact step and the elapsed time. The steps are `opening its session`, `loading its resources`, waiting for a session-startup slot, `creating its agent session`, `registering on Intercom`, and `dispatching its task`.

  If startup takes longer than `sessionStartTimeoutMs` (default 5 minutes), Atomic marks the attempt stalled. It releases the session of the attempt, and tries again one time. The stalled attempt can still hold its session after half the budget, with a maximum of 30 seconds. Then Atomic fails, and does not try again.
- **Session close and reopen.** Closing a session stops running subagents; reopening the same session restores them automatically unless the [crash-loop guard](#automatic-restore-and-session-storage) pauses them after a repeat crash.

### Inspect and switch to tasks

Run `/tasks` (or `/tasks TASK_ID`) or press `↓` on an empty prompt to focus the agent panel under the prompt. From either view you can monitor running, waiting, and finished subagents and their nested shells:

- **Switch to a subagent.** Select a subagent row and press `Enter` (or click it) to view its live transcript and message it on the shared chat screen. Press `←` on an empty prompt or select `main` in the panel to return without interrupting the subagent.
- **Pause or stop.** While viewing a working subagent, press `Esc` (or `Ctrl+C` on an empty prompt) to pause its active turn without affecting main chat. In `/tasks` or the agent panel, press `x` two times in three seconds to stop a running task so that you can resume it. Press `x` one time to dismiss a finished row.
- **Subagent shells and questions.** Running subagent shells nest beneath their subagent in the agent panel. A subagent's `ask_user_question` or approval dialogs wait inside its own transcript (**Needs input**) without blocking main chat.
- **Launch cards and history.** Each subagent renders `Agent(AGENT_NAME · SHORT_TASK_TITLE)` (`Ctrl+O` expands prompt, tool calls, and result). Atomic keeps live status for the 256 most recently finished runs plus all active runs; older subagents stay resumable with `subagent({ action: "resume", id })`.

For the full panel layout, keybindings, and slash-command routing, see [Manage background tasks](/background-tasks) and [Background tasks reference](/background-tasks/reference).

### Run control {#run-control}

Use `pause`, `quit`, and `resume` to control subagent runs. The `id` parameter accepts a child ID (`RUN_ID:INDEX`), task ID, Intercom name, or single-child run ID.

A subagent gets a new task ID each time it is resumed or woken. Any task ID it has run as still targets it for `pause`, `quit`, and `resume`, and the action applies to its current task. By contrast, `wait` reports only the specific task ID you name, even after the subagent moved on to a newer task.

Because task numbers restart when Atomic restarts, an older task ID can match more than one subagent. Atomic prefers a subagent running as that task ID now, then one whose latest task had it, then one that ran as it earlier. If two or more subagents tie at the same step, the call fails, lists their child IDs, and changes nothing. Pass the child ID as `id` when you are not sure.

The following examples show common run-control calls:

```ts
// Stop now; keep queued messages for resume
subagent({ action: "pause", id: "CHILD_ID" });
// Pause all running subagents of this session
subagent({ action: "pause", all: true });
// Stop gracefully; stays resumable
subagent({ action: "quit", id: "CHILD_ID" });
// Stop running and already-paused subagents
subagent({ action: "quit", all: true });
subagent({
  action: "resume",
  id: "CHILD_ID",
  message: "Focus on the failing test first.",
});
```

Replace the following:

- `CHILD_ID`: The subagent's child ID, any task ID it has run as, or its Intercom name.

Run control follows these rules:

- **`pause`.** Stops the active turn and keeps queued steering or follow-up messages to deliver once in order before `resume`'s `message`. Intercom messages to a paused subagent do not resume it; they wait without expiry and arrive after `resume`'s `message`.
- **`quit`.** Stops the subagent gracefully, including already-paused subagents, while keeping it resumable.
- **Awaiting resume.** Completion notices show `paused · awaiting resume` or `quit · awaiting resume` with `Stop reason: pause` or `quit` and the exact `resume` call. `subagent({ action: "status" })` lists them under **Awaiting resume** across restarts without auto-relaunching.
- **Queued parallel subagents.** You can `pause` or `quit` a subagent still queued to start. `resume` starts it with its original task, optional `message`, model, thinking level, worktree, and fork copy. It goes into the queue again. If its model or fork copy no longer exists, `resume` reports that it is gone.
- **`resume`.** Continues the subagent's saved session under the same child ID, Intercom name, and group (`all: true` is not supported). For paused, quit, or interrupted subagents, `message` runs before continuing; for completed or failed subagents, `message` starts a fresh turn. Omitting `message` prompts the subagent to continue or stop if done.
- **Resumable versus terminal.** Paused, quit, interrupted, completed, failed, and session-closed subagents are resumable. **Killed** (explicit cancellation) and **Gone** (unrestorable after restart) subagents are terminal and reject `resume`. Running subagents reject `resume`—pause or quit them first, or message them through Intercom. Failed resumes keep `worktree: true` checkouts intact.
- **Interrupting control calls.** Pressing `Esc` stops waiting on `pause`, `quit`, or `resume`. Already-requested stops finish, and unstarted resumes cancel cleanly.
- **Removed actions.** `kill` and `interrupt` were removed; calls fail and point to `{ action: "quit", id }`.

An expand hint can appear after you resume a subagent. To see what occurred, the task ID, and the message sent, press `Ctrl+O` or your custom expand binding.

#### Messages that resume a finished subagent

Any session allowed to message a subagent under Intercom group and reach rules can wake it. A single-target `intercom` `send` or `ask` to a completed or failed subagent returns immediately with `queued: true`. The launching session then resumes the subagent to process the message. Calling `subagent({ action: "resume", id: "INTERCOM_NAME", message })` for a subagent launched by another session sends `message` through that same wake queue.

Intercom cannot always confirm that the message got to the subagent. Then the result says that the message can still arrive and resume it. Before you resume again, ask the subagent, so that you do not send the message two times.

Messages to a paused or quit subagent wait in a durable queue without resuming it until the launching session continues it. Resumes that messages cause have a rate limit of 2 each minute and 6 each 10 minutes. Additional messages queue in order, and join the next combined wake. Atomic does not refuse them. Wake chains still stop at depth 4. See [Messages that resume a finished subagent](/intercom/reference#messages-that-resume-a-finished-subagent).

### Released subagents {#released-subagents}

A background subagent is **released** when it waits more than one minute on one of these calls:

- A long-running detachable external tool call, such as a continuous integration (CI) run, or a deploy tool marked detachable.
- A shell `wait` without a budget.
- An `intercom` `ask`.
- A blocking `contact_supervisor` (`need_decision` or `interview_request`).

The operation continues to run. The subagent releases its session resources, and wakes automatically when the result arrives. Released subagents behave as follows:

- **What you see.**
  - The launching session shows a dim notice (`◌ SUBAGENT_NAME is waiting on TOOL_NAME (CALL_ID)`) without starting a model turn. `/tasks`, the agent panel, and the launch card list it under **Waiting** with `◌`, and `subagent({ action: "status" })` reports `released · waiting on TOOL_NAME (CALL_ID)`.
  - The subagent can wait on a question (`contact_supervisor` or `intercom` `ask`). Then the notice that the model sees also names the pending ask ID for `intercom` `reply` (`replyTo`). The call ID is not an ask ID. To see that ID, expand the card of the question in chat.
- **Questions are already sent.**
  - A subagent releases on a question only after the question is delivered to its recipient (or queued for an away supervisor in `contact_supervisor`). An `intercom` `ask` to an away recipient returns immediately with the question queued and does not release the subagent.
  - Do not send the question again because the subagent was released. It wakes automatically in these cases: the answer or a failure arrives, the deadline passes, a different message arrives, or you resume it.
- **When it runs again.**
  - A woken subagent runs as a new task under the same child ID and Intercom name. The launching session shows one notice without starting a model turn: `◯ NAME resumed · REASON`. `NAME` is its Intercom name without the `subagent-` prefix, such as `builder-6cdcd805-1`. To see the new task, the task it replaces, the child ID, and the Intercom target, press `Ctrl+O`. The model gets the same facts.
  - `REASON` is `result arrived`, `message arrived`, `resume requested` (from its own chat), or `session restored` (on session reopen). Subagents waking within 250 ms share one notice, and calling `resume` directly returns the replacement task in its tool result without adding a notice.
  - Notices that arrive one after the other fold into one summary line that names who sent the message, such as `▸ builder-6cdcd805-1 resumed — message from build-bot`. See [Interact with the transcript](/usage#interact-with-the-transcript).
- **Inspecting, waking, or holding.** Opening a released subagent shows its saved transcript without waking it. Press `Alt+W` (or click `· alt+w opens it`) to inspect its newest waited shell in `/tasks`. Sending a message in its view or calling `resume` wakes it immediately. Pressing `x` twice or calling `pause` or `quit` disables auto-wake and holds arriving results until you `resume`.
  - An Intercom `send` or `ask` from another session also wakes it, within the same limits as for a finished subagent. These limits are 2 wakes each minute and 6 each 10 minutes.
  - A message over the limit is not refused. The `send` or `ask` returns at once as queued, and the message arrives in order at the next allowed wake. Wake chains stop at depth 4.
  - The broker that holds such a message keeps it across its own restart, as it keeps messages for a finished subagent. See [Released subagents](/intercom/reference#released-subagents) in the Intercom reference.
- **Late results and crash recovery.**
  - Something different can wake the subagent first. Then the waited call returns as still running. Its late result arrives as a notice card in the chat of the subagent. An unanswered question instead returns `This question is still waiting for its answer (pending ask ID ASK_ID). Do not ask it again: the answer arrives later as a message.`
  - Atomic saves queued messages before the wake, so that crashes do not lose them.
  - When you open the session again after a restart, interrupted detached tool calls that are not questions never run again automatically. Each one gets one interrupted-by-restart tool result. As a result, the subagent can decide what to start again. Local Intercom asks still time out, but multi-node database asks stay open.
  - Released subagents that wake start in the same machine-sized batches as new subagents, unless the crash-loop guard holds their results and pauses them. When `parallel.runningCapacity` is configured, it also caps how many woken subagents run at once.

For error codes reported when tracking or waking a released subagent fails, see [Released subagent error codes](/subagents/reference#sdk-integration-and-errors).

### Automatic restore and session storage

Atomic can exit, crash, or change sessions (`/new`, `/resume`, `/fork`). Then you can still resume running subagents. They start again automatically when you open the launching session again. They keep their Intercom name, group, model, thinking level, original agent definition, forked context, and unread queued messages. Queued subagents that did not start before a restart stay **paused · awaiting resume** until you call `subagent({ action: "resume", id: "CHILD_ID", message: "..." })`.

**Crash-loop protection.** When a session that you open again restores background subagents, Atomic saves a recovery-start marker. It expects the recovered process to run for 2 minutes, or to close cleanly.

- If that recovery ends uncleanly before 2 minutes, the **next** reopen trips the crash-loop guard.
- If Atomic cannot save the recovery-start marker, the guard trips immediately on the **current** reopen, before a child starts.

While the guard is tripped, Atomic does these actions:

- It marks running subagents `paused · awaiting resume`, and shows the explicit `subagent({ action: "resume", id: "CHILD_ID", message: "..." })` calls to use.
- It skips the automatic `resumeInFlight` startup resumption.
- It holds interrupted results on released subagents, and does not wake them automatically. It marks the subagents that wait for interrupted calls as paused.

Finished, paused, quit, and permanently cancelled subagents do not auto-relaunch, and session forks (`/fork`, `--fork`) never relaunch the original session's subagents. If Atomic cannot restore a subagent, it shows one recovery notice. The notice has its IDs, worktree or branch, `git` inspection commands, and relaunch call. Then Atomic marks it gone.

Each subagent keeps its session in the own [session storage](/storage) of the launching session. This storage is local SQLite by default, shared PostgreSQL, a JSON Lines (JSONL) directory, or in-memory. This is true for all `cwd` values, worktrees, forks, and codemode launches. Subagents resume, wake, and export wherever the launching session opens, including [another machine sharing the same database](/guides/resume-on-any-machine):

- **Visibility and `history://`.** Subagent sessions are marked internal, so `/resume`, `atomic -r`, `-c`, and `history://sessions` omit them. You can still read a subagent session directly with `history://sessions/SESSION_ID` (add `?project=PROJECT_DIR` if it ran in another directory or worktree). In SQLite and PostgreSQL session storage, forked subagents share their parent's conversation history instead of copying it (see [Shared-history forks](/storage#shared-history-forks)).
- **Unsaved sessions.** Sessions started with `--no-session` or in-memory session storage keep subagent sessions in memory and move finished transcripts to a temporary file cleaned on exit.
- **Worktree snapshots.** When [worktree snapshots](/worktree-snapshots) are enabled, subagents record snapshots of checkouts they modify so reopening restores the newest state cleanly.

## Coordination and swarms

Subagents coordinate directly with each other over Intercom and escalate scope decisions to the launching supervisor.

### Supervisor coordination

By default (`intercomBridge.mode: "always"` in `config.json`), Atomic injects both `intercom` and `contact_supervisor` into every subagent whose launching session has Intercom active. Tool frontmatter controls Intercom availability alone only when `intercomBridge.mode` is `"off"` (or `"fork-only"` for fresh subagents). A subagent without `read` or `search` also receives a read-only `session_history` tool after compaction to recover its own history (see [Agents without read or search](/compaction/memory-compaction#agents-without-read-or-search)). Supervisor coordination follows these rules:

- **Decision waits versus `intercom` `ask`.** `contact_supervisor({ reason: "need_decision", message })` and `interview_request` wait in the requesting subagent. When you answer with `intercom({ action: "reply", message: "..." })`, that same subagent continues. When many asks are open, use `pending` and `replyTo`. Never relaunch a subagent only to answer it. By contrast, `intercom` `ask` returns at delivery and delivers late replies as messages.
- **Non-blocking updates.** `intercom` `send` and `contact_supervisor({ reason: "progress_update", message })` return immediately without interrupting siblings or worktrees.
- **Escalating from a codemode script.** `contact_supervisor` is a direct tool call: a [codemode](/codemode) script cannot call it. Call it as its own tool call, outside the script. Inside a script, a subagent reaches its supervisor only with `tools.intercom({ action: "send", to: SUPERVISOR_TARGET, message })`, which does not wait for an answer, because scripts cannot `ask`. `SUPERVISOR_TARGET` stands for the supervisor's Intercom target, which the subagent's Intercom instructions name. A subagent without `contact_supervisor` in its tool list asks the same question with `intercom({ action: "ask", to: SUPERVISOR_TARGET, message })`.
- **Messaging a running subagent.**
  - Subagents register on Intercom before their first turn. Address a subagent by its `intercomTarget` or ID from `intercom list`, and set `delivery` to `"steer"` (default), `"followUp"`, or `"interrupt"` (see [The `intercom` tool](/intercom/reference#the-intercom-tool)).
  - A subagent can start with `group: true`, or with a `group` name that the launching session did not join. Then you can answer its questions, and send a maximum of 3 messages in 30 minutes after its latest message to you. To send more, join its `intercomGroup`. A session with a host-set [reach policy](/intercom/reference#reach-policies) already reaches its subagents' groups and cannot join groups outside its reach (see [Message subagents in another group](/orchestration#message-subagents-in-another-group)).
- **Embedded SDK sessions without background task management.** An SDK host can run a single subagent directly, without a background task host. Then `subagent` blocks until completion. A blocking `contact_supervisor` ends the subagent with `[TASK_CONTEXT]`. As a result, the caller can launch a new subagent with the answer of the supervisor.

### Peer coordination {#peer-coordination}

Peer-to-peer coordination is the default. Siblings in a parallel batch, or in a shared explicit `group`, find each other with `intercom({ action: "list" })`. They communicate directly with `send` and `ask`, and do not send peer updates through the supervisor. Without `group`, subagents join the launching session's current Intercom group, so the launching session can message them too.

Use peer coordination to share findings, divide file ownership or slow test runs, pass reproductions, and challenge disagreements with evidence. Each subagent still returns its own complete result. Reserve `contact_supervisor` for supervisor decisions. Peer asks and one blocking supervisor ask can wait concurrently. Run `/skill:intercom` for peer patterns.

The following parallel launch instructs three reviewers to coordinate findings directly over Intercom:

```typescript
const peerRules =
  "Your siblings review the same diff. Run intercom list to find them, " +
  "share every confirmed finding, ask them whatever you need, and debate " +
  "disagreements with evidence. Then return your own structured verdict.";

subagent({
  tasks: [
    {
      agent: "codebase-analyzer",
      task: `Review correctness of the auth changes. ${peerRules}`,
    },
    {
      agent: "codebase-analyzer",
      task: `Review security of the auth changes. ${peerRules}`,
    },
    {
      agent: "codebase-analyzer",
      task: `Review test coverage of the auth changes. ${peerRules}`,
    },
  ],
});
```

### Scale a swarm {#scaling-a-swarm}

Tune parallel limits and group boundaries when running large subagent batches:

- **Automatic admission and optional limits.**
  - By default, these values apply:
    - `parallel.maxTasks` has no limit. But a single call limits eager expansion to 10,000 tasks, and to 64 `worktree: true` or different named worktrees. Split larger swarms across many calls.
    - `parallel.concurrency` adds no separate limit for each launch.
    - `parallel.runningCapacity` sets no limit on running subagents.
  - Subagents start in batches that Atomic sizes for the machine, from the host CPU, memory, heap, and Linux open-file limits. Sessions take turns, with first-in, first-out (FIFO) order in each session. Extra subagents wait as queued (`○` in `/tasks` and the agent panel). A queued subagent starts after a subagent ahead of it begins its first turn. It never waits for running subagents to finish. When the event loop or heap has a high load, Atomic starts one subagent at a time.
  - To set an explicit limit, set `parallel.maxTasks`, `parallel.concurrency`, or `parallel.runningCapacity` in `config.json`. Or give `concurrency` in each call.
- **Teams.** Intercom groups have no member cap. Give each team a named `group` (or `group: true` for a unique shared universally unique identifier (UUID) group); members can still reach the supervisor through `contact_supervisor`. The supervisor is not a member of a team's group unless it joins the team's `intercomGroup`.

### Launch subagents from codemode scripts {#from-codemode-scripts}

When both `codemode` and `subagent` are active, `tools.subagent()` launches the same background subagents and resolves at admission, not completion. Admitted subagents belong to the launching session and keep running even if the script returns, throws, or times out. Separate `tools.subagent()` calls are not merged automatically; pass `tasks: [...]` for a parallel batch.

The following script launches two workers in a shared Intercom group and saves their launch receipts:

```js
const { tasks } = await tools.subagent({
  tasks: [
    { agent: "worker", task: "Check the examples." },
    { agent: "worker", task: "Check the links." },
  ],
  group: true,
});
store("checks", tasks);
return tasks;
```

Single and parallel launches both return `{ action: "launch", tasks }`. Each slot contains `agent`, `state` (`"admitted"`, `"queued"`, or `"refused"` with `reason`), `taskId`, `childId`, and `intercomTarget` and `intercomGroup` when available. Both workers in the preceding script report the same `intercomGroup`. Do not retry already-started siblings if one slot is refused.

Keep these script-mode rules in mind:

- **Wait budgets.** In `wait`, `budgetMs` takes a finite non-negative number, or a plain decimal string such as `"2000"`. The default is `30000` ms, also when a host sets unlimited foreground waits. A value of `0` checks immediately.
- **`wait` outcomes.**
  - `wait` returns `outcome: "settled"`, `"running"`, or `"stopped-waiting"` (when the script's signal aborts; script timeouts cancel `wait`, not the subagent). On settled results, non-released `pause` and `quit` stops resolve to `result.status: "paused"` (`result.reason: "pause"` or `"quit"`), while a released child resolves to `result.status: "cancelled"`.
  - A released attempt keeps no output of its own, because its session continues in the waking attempt. Its `result.reason` names `/tasks TASK_ID`, where you can read its transcript.
  - `wait` reports only the named task. When the child has moved to a newer task, the settled result keeps the `result` of the earlier attempt. It adds `currentTaskId` and `currentState` (such as `"running"`). A direct `wait` also adds them on its last line.
- **Inspect and control.** Call `list`, `get`, `models`, and `status`. After you open a session again, compare `children` in `status`, and read the current `taskId` of each subagent there. Call `pause`, `quit`, or `resume` with `id`. For `pause` and `quit`, you can also use `all: true`. Only the main session can create, update, or delete agent definitions through a direct tool call.
- **Temporary worktrees.** `status` can report `finishing` while `wait` still returns `running`. Check `worktreeNote` or `worktreeNotes` in script results before deleting any temporary worktree directory.

## Configure defaults and start timeouts

Configure subagent runtime defaults in `~/.atomic/agent/extensions/subagent/config.json` (falling back to `~/.pi/agent/extensions/subagent/config.json` when the Atomic file is absent) and inspect scoped models with `subagent({ action: "models" })`. Subagents enforce your active `enabledModels` / `--models` / `/scoped-models` scope and skip providers without credentials before launch. For every `config.json` key, model resolution rule, fallback chain, and tool parameter, see [Subagent reference](/subagents/reference).

### Subagent start timeouts {#subagent-start-timeouts}

Subagents have a five-minute (`300000` ms) startup budget covering session open, resource load, agent session creation, and task dispatch. Time spent queued before the start does not count.

To raise the startup budget, set `sessionStartTimeoutMs` (`1` to `2147483647` ms) in `~/.atomic/agent/extensions/subagent/config.json`:

```json
{ "sessionStartTimeoutMs": 600000 }
```

Exceeding the budget fails with `SessionStartTimeoutError` (shown in `status` and serialized as `startError` for SDK callers). The following table lists each failure phase and recovery action:

| `phase` | Blocked on | Action |
| --- | --- | --- |
| `admission` | Waiting for a session slot. | Free concurrent capacity and retry. |
| `setup` | Opening session, loading resources, or extension startup. | Check session storage or extensions, or raise `sessionStartTimeoutMs`, then retry. |
| `dispatch` | Session started, but `input` or `before_agent_start` blocked dispatch. | Inspect extension handlers and retry. |
| `event-loop` | The main thread was saturated during startup. | Reduce concurrent load and retry. |

For SDK configuration (`createAgentSession`, `builtins: { subagents: false }`, `excludedTools: ["subagent"]`, `humanInput`) and error rehydration, see [Subagent children in the SDK](/sdk#subagent-children) and [Session start errors](/sdk/reference#session-start-errors).

## Delegation boundaries

`subagents.maxDepth` limits the number of levels below the main session. The main session is the root at depth `0`. Its direct children have depth `1`. The default limit of `3` permits three levels of subagents. At the limit, a subagent must do its work directly.

To disable nesting but keep direct children, use this setting in `~/.atomic/agent/settings.json` or `.atomic/settings.json`:

```json
{ "subagents": { "maxDepth": 1 } }
```

Both `fresh` and `fork` subagents need the `subagent` tool and a depth below the limit to delegate. Each session can use `status`, `wait`, `pause`, `quit`, and `resume` only for subagents it launches. The launching session receives status and completion notices in its own chat. Subagents cannot create, update, or delete agent definitions.

For example, if a `worker` launches a `codebase-analyzer`, open the worker's chat in `/tasks` to inspect the analysis. The worker can resume the analyzer. The main session can resume the worker, not the analyzer.

<Note>
**Removed acceptance-gate fields.** Remove `acceptance` or `completionGuard: false` from older calls or agent files. Tool-based updates remove `completionGuard` automatically. Put the required tests, commands, or evidence checks directly in the task prompt.
</Note>

## Troubleshoot subagents

The following table lists common subagent launch and control issues and how to fix them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| `worktree: true` fails before launch | Tracked files have uncommitted edits, or tasks in the batch set different `cwd` values. | Commit or stash tracked edits and use one shared `cwd`, or use a named `worktree: { branch }`. |
| `worktree: true` does not create a worktree | Single-agent `{ agent, task }` launches ignore `worktree: true`. | Use `worktree: { branch: "BRANCH_NAME" }` for an isolated single-agent checkout. |
| `resume` fails on a subagent | The subagent is still running, permanently cancelled (`killed`), or unrestorable (`gone`). | Message a running subagent over Intercom (or `pause`/`quit` it first). Launch a fresh subagent if it is `killed` or `gone`. |
| An Intercom send to a subagent fails with `join it to send` or `its return path has closed` | The subagent is in an Intercom group the launching session has not joined, for example after `group: true`. | Run `intercom({ action: "join", group: "INTERCOM_GROUP" })` with the `intercomGroup` from its launch or `status` result, then send again. |
| A fresh sibling ran in forked context | Another task in the same batch used an agent with `defaultContext: fork` (such as `worker`) while `context` was omitted. | Pass `context: "fresh"` explicitly or launch `worker` in a separate call. |
| `reads: true` is rejected | Single-agent mode accepts only an array of paths or `false`. | Pass an array of paths in single-agent mode, or use parallel `tasks[]` to apply `defaultReads`. |
| Subagent launch fails naming `enabledModels` | The requested model is outside your active `--models` / `/scoped-models` allowlist, or `enabledModels` matches zero models. | Check `subagent({ action: "models" })` and widen your model scope or pick an allowed model. |

## Next steps

<Columns cols={2}>
  <Card title="Create custom subagents" href="/subagents/authoring">
    Define custom Markdown agents, YAML frontmatter fields, and built-in overrides.
  </Card>
  <Card title="Subagent reference" href="/subagents/reference">
    Discovery precedence, automatic model selection, fallback models, `config.json`, and tool parameters.
  </Card>
  <Card title="Manage background tasks" href="/background-tasks">
    Agent panel, `/tasks`, steering, stopping work, and task heartbeats.
  </Card>
  <Card title="Orchestrate multi-step work" href="/orchestration">
    Coordinate parallel subagents from codemode and recover cleanly after interruptions.
  </Card>
</Columns>
