---
title: "Background tasks reference"
sidebarTitle: "Background tasks"
description: "Tool observation and wait semantics, slash-command routing in subagent views, heartbeat sampling limits, process cleanup, and task SDK errors."
---

This reference is for agent, extension, and SDK authors who need exact behavior. For background tasks, it specifies these items:

- Tool observation contracts.
- Subagent slash-command routing.
- Agent panel layout rules.
- Heartbeat sampling limits.
- Process-tree cleanup behavior.
- `@bastani/atomic` SDK error classes.

For everyday interactive usage, see [Manage background tasks](/background-tasks).

## Observation and wait matrix {#choose-how-long-to-wait}

Tool calls choose foreground-first or immediate background observation through `wait` and `action: "wait"`. Observation budgets control only when a tool call returns; they never stop a running command or subagent.

The following table lists the observation behavior for every supported tool call shape:

| Call | Observation behavior |
| --- | --- |
| `bash`, `powershell`, or `history://` `read`/`search` without `wait` | Waits for the session's command observation budget (default `10000` ms), then returns a task ID (`task-...` or `history-...`) while the task continues in the background. |
| `bash`, `powershell`, or `history://` `read`/`search` with `wait: { kind: "background" }` | Returns a task ID immediately without waiting. `budgetMs` other than `0` is refused with `kind: "background"`. |
| `bash`, `powershell`, or `history://` `read`/`search` with `wait: { kind: "foreground" }` | Waits for the session's command observation budget (default `10000` ms), then continues in the background if still running. |
| `bash`, `powershell`, or `history://` `read`/`search` with `wait: { kind: "foreground", budgetMs }` (or `{ budgetMs }`) | Waits up to `budgetMs` milliseconds (finite non-negative number or plain decimal string; `0` returns immediately), then continues in the background if still running. |
| `{ action: "wait", id, budgetMs? }` on `bash`, `powershell`, `read`, or `search` | Observes an existing task from this session up to `budgetMs` (default `10000` ms when omitted; `0` polls immediately): a shell task (`task-...`) on `bash` or `powershell`, or a `history-...` task on `read` or `search`. Launch fields such as `command`, `timeout`, `path`, `pattern`, `paths`, and `wait` are rejected with an error naming each field to remove. |
| `subagent` launch | Always runs in the background and returns at admission. It never waits for other subagents. Any `wait` passed on launch is ignored (passing `wait: { kind: "foreground" }` adds a note pointing to `action: "wait"`). |
| `subagent({ action: "wait", id, budgetMs? })` | Waits up to `budgetMs` (default `tasks.wait.agentBudgetMs`, `30000` ms; `0` polls immediately). Yields on user steering (`input-needed`), inbound Intercom messages (`intercom-coordination`), heartbeats, or `Esc` without stopping the subagent. |
| Any listed call while it waits, a `subagent` launch before admission, `subagent({ action: "resume", id })`, an Intercom `send` that waits for delivery, an Intercom `ask` that waits for delivery or for its reply, or a `codemode` script | A message for the session ends the wait at once: your message (`input-needed`), or an Intercom message, a task heartbeat, or a task notice (`intercom-coordination`). The work continues, and its result arrives one time. See [A message ends a wait](/background-tasks#message-ends-wait). |

Observation follows these behavioral rules:

- **Cancelling a launch versus cancelling `action: "wait"`.** Pressing `Esc` (or aborting the call's `AbortSignal`) during the initial foreground wait of `bash`, `powershell`, or `history://` `read`/`search` cancels the underlying command or scan. Cancelling `{ action: "wait", id }` on an already-running task ends only the wait and leaves the task running with its original deadline.
- **Incremental output paging on running shells.** A call to `bash` or `powershell` with `{ action: "wait", id }` on a running shell returns a maximum of **8 KiB** of new output for each call. Atomic trims the output to a valid UTF-8 character boundary, and advances the wait offset. When more output is buffered, Atomic appends `[Additional output not shown; wait again to retrieve retained output.]`. A wait on a settled shell returns all retained output. Standard truncation with a full-output file path applies.
- **Timed-out shell waits.** Waiting on a shell stopped by its `timeout` returns `isError: true` and reports `Task <id> was cancelled (timed out after <N> seconds).`.
- **Unknown and evicted IDs.** Waiting on an unknown shell ID fails with `No background task "<id>" in this session`. Waiting on an evicted shell ID fails with `TaskEvicted: Task "<id>" finished and is no longer kept in this session`. Waiting on an unknown or expired history task fails with `Unknown history task <id>: it was never started here, or it ended long ago`.
- **SDK host default wait policy.** Custom SDK hosts can override automatic wait budgets. They can also set `tasks.wait.kind: "until-settled"`, so that omitted foreground budgets wait until completion. Explicit per-call `budgetMs` values still have priority. See [Supervised command SDK](/sdk/reference#supervised-command-sdk).

## Stop tasks and `CancelReceipt` {#stop-a-shell-task-from-a-tool-call}

To stop shell or history tasks that your session owns, use the `kill` tool. To stop all running shells and subagents, use `Ctrl+X Ctrl+K` in the UI.

### `kill` tool contract

`kill({ id })` stops a background shell (`bash` or `powershell`) or a background `history://` scan started by the current session:

- **Shell tasks.** Returns a summary line (`◼ stopping · cancellation requested`, `◯ cancelled`, or `● already completed · exit 0`) and a structured `CancelReceipt` in `details`:
  - `taskId`: The task identifier.
  - `decision`: `"already-settled" | "already-finishing" | "cancellation-requested"`.
  - `execution`: `{ kind: "queued" | "running" | "cancelling" | "settled", ... }`.
  - `cleanup`: `{ kind: "active" | "draining" | "reaped" | "quarantined" | "failed", ... }`. When `cleanup.kind === "failed"`, the tool result sets `isError: true`.
  - If a command finished before `kill` ran, its original outcome is preserved. Stopping a task never erases its output or completion notice.
- **History tasks (`history-N`).** Stops the scan, sends no completion notice, and returns plain text with `details: undefined` (no `CancelReceipt`).
- **Subagent tasks.** Calling `kill` with a subagent task ID fails with `kill stops only bash and PowerShell commands and history:// reads or searches; <id> is a subagent. Stop it with subagent({ action: "quit", id: "<id>" }), which keeps it resumable.` Use `subagent({ action: "quit", id })` or `subagent({ action: "pause", id })` instead.
- **Interactive stop-all (`Ctrl+X Ctrl+K`).** Stops every running or queued background subagent and shell owned by the session (including shells started by subagents). It does not stop background `history://` tasks.
- **Windows supervision.** Native Windows refuses background shell launches that it cannot supervise. Legacy Windows Subsystem for Linux (WSL) `bash.exe` stdin transport is not supported. For POSIX Bash, run Atomic inside WSL.

## Commands while viewing a subagent {#commands-while-viewing-a-subagent}

Slash commands route differently in these two cases:

- You see a subagent on the **main chat screen**, from the agent panel or `/tasks`.
- You see a subagent in **its own chat surface** in `/tasks`.

### Main-screen subagent view

The following table shows how each command or shortcut behaves while viewing a subagent on the main screen:

| Input or shortcut | Behavior while viewing a subagent on the main screen |
| --- | --- |
| `/settings`, `/usage`, `/scoped-models`, `/tasks`, `/resume`, `/export`, `/share`, `/trust`, `/login`, `/logout`, `/reload`, `/quit`, `/exit`, `app.session.resume` | Runs on `main` in place while the subagent stays visible. `/tasks` lists all tasks of the session; `/resume` opens the session picker. |
| Bundled extension commands (`/agents`, `/mcp`, `/intercom`, `/curator`, `/google-account`, `/search`, `/websearch`, `/llama`) | Runs on `main` in place while the subagent stays visible. |
| `/session`, `/tools`, `/changelog`, `/hotkeys`, `/name`, `/debug` | Switches to `main` first so output prints in the main transcript while preserving main's draft. |
| `/compact`, `/tree`, `/fork`, `/clone`, `/new`, `/import`, registered `/clear` or `/rewind`, `app.session.new`, `app.session.tree`, `app.session.fork` | Prompts for confirmation (`/<command> acts on the main conversation, not <agent>`, defaulting to **Cancel**). After confirmation, `/new` and `/import` switch to `main` immediately; `/fork` and `/clone` switch to `main` when complete. |
| `/model`, `/thinking`, `Ctrl+L`, `Ctrl+P`, `Shift+Ctrl+P`, `Shift+Tab` | Refused with a notice under the subagent transcript. Switch to `main` to change main's model or thinking level. |
| `!cmd`, `!!cmd` | Refused with `` `!` commands run in the main chat. Switch to main to run them. `` Text stays in the prompt. |
| `/copy` | Copies the viewed subagent's last assistant message to the clipboard. |
| `/skill:<name>`, prompt templates, user or project extension commands, ordinary text | Sent to the viewed subagent's own session using its skills, templates, and working directory. |

### Bare-only versus argument-taking built-in commands

Built-in commands split into two argument-matching groups while viewing a subagent:

- **Take arguments (intercepted with or without trailing text):** `/tasks`, `/model`, `/thinking`, `/export`, `/import`, `/name`, `/login`, `/logout`, `/compact`, `/resume`, plus `/session snapshot`.
- **Bare-only (intercepted only with no trailing text):** `/settings`, `/usage`, `/scoped-models`, `/share`, `/trust`, `/reload`, `/quit`, `/exit`, `/tools`, `/changelog`, `/hotkeys`, `/tree`, `/fork`, `/clone`, `/new`, `/copy`, `/debug`, and `/session` (other than `/session snapshot`). Appending extra text (such as `/copy that` or `/new idea`) sends the line to the subagent as ordinary text.

### Subagent chat inside `/tasks`

Inside a subagent's own chat surface in `/tasks`, only `/tasks` (listing that subagent's own tasks), `/copy`, and `/hotkeys` run locally. Every other built-in slash command is refused with `/<name> is not available in a subagent chat` and never sent as text. Skills, prompt templates, and user or project extension commands still run in the subagent's session.

See [Slash commands](/slash-commands) for the full command catalog.

## Agent panel and `/tasks` UI reference

The agent panel and `/tasks` adapt their layout to terminal width and support custom extension rows.

### Responsive columns, row limits, and timers

The panel and inspector apply these column, row, and preview rules:

- **Model column.** Displays `provider/model-id` and reasoning level, capped at **40 columns** (truncating the model ID while keeping the reasoning level). Updates on model fallback, resume, or effort change; blank when unknown.
- **Responsive breakpoints.** Task titles shorten first. Narrower than **100 columns** (or when a row lacks space for task and elapsed time), the model column hides. Narrower than **70 columns**, token counts hide. If fewer than **8 columns** remain for the task title, the title hides.
- **Row caps.** A maximum of **4** rows appear while the prompt has focus. `+N more` counts omitted rows, also nested shells. The subagent that you see, and its running shells, stay visible. Focusing the panel displays up to **8** rows at a time. The `main` row never counts toward either cap.
- **Stopped-row dimming.** Finished subagents leave the panel immediately unless viewed (a viewed finished row stays until you switch away or dismiss it with `x`). Stopped, paused, or interrupted subagents stay while other work runs, dim after **30 seconds**, and leave after nothing else is running.
- **Selection memory.** The panel remembers your last selected row (`main`, subagent, or a subagent opened from `/tasks` with `Enter` or click) and scroll position across visits. Leaving `/tasks` with `Esc` does not change the remembered row.
- **Shell output previews and large saved entries.**
  - `/tasks` shell output pages show the last **8 KiB** of retained output, from a valid UTF-8 character boundary. Atomic trims trailing blank lines. Narrower than **24 columns**, the output has no frame.
  - Shell detail pages display up to 10 wrapped lines from that 8 KiB tail.
  - Database-backed subagent transcripts load pages when you scroll. A single saved entry larger than **1 MiB** shows its position and byte count. As a result, you can read it through `history://` or an export.
- **Keybinding IDs.** Customize task shortcuts in `keybindings.json` (see [Keybindings](/keybindings)), including `app.list.stop` (`x`), `app.tasks.openWaited` (`Alt+W`), `app.session.resume`, and `app.session.new` / `tree` / `fork`.

### Extension panel sources

Extensions can contribute custom rows to the agent panel and `/tasks` through [`atomic.registerAgentPanelSource()`](/extensions/api-reference#atomic-registeragentpanelsource-source). An extension source can throw, or return invalid rows. Then Atomic hides the invalid rows of that source, and logs a warning one time for each source. Other rows and the chat stay usable. To register again, correct the extension, and run `/reload`.

## Heartbeat sampling and batching {#heartbeat-sampling-and-batching}

Task heartbeats follow these eligibility, sampling, batching, and routing rules:

- **Eligible states.** Only running shells and subagents emit heartbeats. Queued, stopping, completed, failed, killed, paused, quit, and `history://` tasks never emit heartbeats.
- **Cadence rules.** The interval (`heartbeatMs`, default `tasks.heartbeatMs` = `900000` ms / 15 minutes; `0` disables; minimum `60000` ms) counts from when the task started running. In parallel `subagent` calls, a per-task `heartbeatMs` overrides the top-level value. Resumed subagents keep their original launch's `heartbeatMs` (falling back to the chat default only if omitted originally).
- **Shell sampling.** Atomic samples shell output every **30 seconds** from the trailing **2 KiB** of output. It reports the total output size, the time since the last output, and a maximum of **6** non-empty trailing lines. Each line has a maximum of **160 characters**.
- **Subagent fields.** Subagent heartbeats report these fields:
  - Agent name, elapsed time, and time since the last activity.
  - Current or last tool call, turn count, and tool-call count.
  - Active model. After a fallback, also the fallback mismatch `model <ran>, not the requested <requested>`.
  - Attention states (`input-needed` or `no recent activity`).
- **Batching and caps.** Tasks for the same launching chat that come due in `min(1 minute, cadence / 4)` share one heartbeat. For example, this is 15 seconds on a 1-minute cadence. Tasks from different chats are never combined in one batch. One heartbeat describes a maximum of **8** tasks in full. It lists a maximum of **20** more by name, and summarizes the tasks after 28 as `; and N more`. In chat, a collapsed heartbeat card lists up to 5 tasks and counts the rest.
- **Backpressure and idle wake.**
  - Each launching chat tracks unread-heartbeat backpressure and 30-second rechecks independently. It holds a maximum of **1** unread heartbeat for each chat, and does not block other chats.
  - While an unread heartbeat waits in a chat, the due tasks of that chat check again every **30 seconds**. Missed intervals never stack or replay.
  - Heartbeats queue, and do not interrupt streaming text. They wake an idle main chat, also after an `Esc` interrupt. The exceptions are when `tasks.heartbeatWakesIdleSession` is `false`, or when you queued a draft and interrupted with `Ctrl+C`.
  - Heartbeats also yield an active `action: "wait"` call in the receiving chat while the task continues.
- **Automatic heartbeats.** Atomic sends each task's heartbeat to one chat:
  - For a subagent, that's the chat that started or resumed the run. If a worker starts a review, the worker receives the reviewer's heartbeats. The reviewer can share findings directly with teammates through [Intercom](/intercom).
  - Shells that a subagent started send heartbeats only to the chat of that subagent. This is true although the main session supervises their process lifecycle.
- **Unavailable subagents.** A launching subagent can be unavailable when the heartbeat of a shell comes due. Examples are paused (`Esc` or `subagent` `pause`/`quit`), released while it waits, completed, or closed.
  - Then Atomic drops that temporary heartbeat, and the shell moves to its next boundary. Atomic never queues it for resume, never wakes a released subagent for it, and never sends it to the main chat.
  - If the subagent resumes while its shell still runs, later heartbeats go to the resumed subagent on its next boundary.
  - Atomic tracks shell completion notices, and delivers them separately to the launching subagent.

## Lifetime, retention, and process cleanup {#lifetime-retention-and-cleanup}

Atomic bounds background output memory, enforces per-session task caps, and cleans up child process trees when commands exit or sessions close.

### Output and retention limits

The following table lists the output, concurrency, and retention limits for background tasks:

| Resource | Limit | Behavior when reached |
| --- | --- | --- |
| Shell live preview buffer | `1 MiB` (`1,048,576` B) | Bounds live preview memory while full output spools to disk. |
| Shell foreground spill threshold | `8 MiB` (`8,388,608` B) | Spills large foreground output cleanly without unbounded memory growth. |
| Shell disk output cap | `5 GiB` (`5,368,709,120` B) | Cancels runaway-output shells automatically with cause `"output-limit"` (`"output limit reached"`). |
| Shell commands starting at once | Four per CPU, at least 32 (`tasks.maxShellCommands`); one session or subagent starts at most half (`tasks.maxShellCommandsPerSession`). A command holds its slot until its first output, or 10 seconds without output. | Queues new launches, which start by themselves as soon as a starting command has started. Running commands hold no slot (counts every session's and subagent's shells). See [Shell command slots](/background-tasks#shell-command-slots). |
| Shell commands queued per session | `1,024` | Refuses a launch past it with a message saying how to free room. |
| Concurrent `history://` tasks per session | `4` | Refuses new history scans until one finishes or stops; separate from the shell command slots. |
| Background `history://` task time | 2 minutes from the start of its tool call, shared by every `history://` URL that call names | Stops the task with what it found and a `continue with` URL for each URL it did not finish. |
| Finished tasks retained per session | `256` (`FINISHED_TASK_RETENTION`) | Evicts the oldest finished task after its completion notice is delivered. Deletes evicted shell output files and keeps conversation notices and saved subagent sessions. |
| Finished tasks kept while notices wait | `1,024` | Evicts the oldest finished task even before its completion notice is delivered, so notices that are never delivered cannot keep records and output files. |
| Closed sessions that keep finished tasks | `1` | Keeps the finished tasks of the session that closed last. When another session closes, Atomic evicts the earlier closed session's finished tasks and deletes their shell output files. |
| Output files a stopped process left behind (a crash) | The newest ones only your account can read, written within the past 24 hours, up to `64 MiB` in all | Each Atomic process deletes the rest when it runs its first command. Another account's files never count against the `64 MiB`. If Atomic deletes the output file, the reopened session still shows the interrupted shell's notice, but without its output. Windows never shows this output. |
| Finished `history://` tasks retained | `16` | Kept in memory so late `action: "wait"` calls still return the result. |

### Process-tree containment and cleanup

Process-tree containment and cleanup vary by platform and teardown state:

- **Linux and macOS.** Each shell command runs in its own session. As a result, teardown stops child processes across process groups. It does not stop intentionally detached processes, such as `setsid` daemons, after they close stdout and stderr. On Linux with a user-owned **cgroup v2** hierarchy, Atomic also places background shells in cgroups for tighter process-tree containment. Set `ATOMIC_TASK_CGROUP=0` to disable cgroup v2 containment (for example, in containers with restrictive cgroup policies).
- **Windows.** Atomic uses Windows Job objects to stop process trees cleanly. On native Windows, Suspend (`Alt+Z`) opens a PowerShell subshell while background tasks keep running until you exit back to Atomic.
- **Apps and browsers across calls.** This teardown also ends apps and browsers that a call opened and left running. Examples are apps that `agent-desktop launch` opens on Windows and Linux, and the `agent-browser` daemon on Windows.

  To keep an app or browser running across calls, start it in a background call that stays open, with `wait: { kind: "background" }`. Use `agent-desktop launch notepad; sleep infinity` in `bash`, or `agent-desktop launch notepad; Start-Sleep -Seconds 86400` in `powershell`. It runs until you stop that task with `kill` or the session ends.
- **Ended-process note.** A `bash` or `powershell` command can exit by itself, and teardown then ends leftover processes. In this case, Atomic appends one line, such as `Ended 1 process this call started (notepad.exe).` After it, Atomic shows the background-call pattern. On macOS, it suggests `sleep 86400`, because `/bin/sleep` rejects `infinity`.

  The line appears on the own result of the call, or on a later `action: "wait"` result (`this command started`). Atomic does not add it for commands that `timeout`, `Esc`, `kill`, or session close stopped.
- **Which ended processes appear.** The note lists a maximum of three running processes in the Job object (Windows) or session (Linux and macOS) of the call. It counts the remaining processes (`and 2 more`). It never lists the shell itself, exited processes or zombies, `conhost.exe`, or `setsid` processes. On Windows, a native program launched with `&` in Git Bash keeps a `bash.exe` running beside it until exit, so the note names both.
- **Unconfirmed teardown and admission waits.** A shell can exit while a descendant keeps stdout or stderr open. Then Atomic keeps the exit code and output of the shell, and discards later writes. To confirm process-tree teardown (`cleanup.kind: "quarantined"`), it waits a maximum of **15 seconds** in the background, and a maximum of **15 seconds** more on session close. While waiting for confirmation, that shell holds its concurrency permit. New shell launches that only pending-cleanup permits block wait a maximum of **5 seconds**. Then they fail with `TaskCleanupAdmissionTimeoutError`.
- **Temporary worktrees on close.** Closing or switching sessions waits for subagent execution, output, and recovery notices while remaining batch Git worktree cleanup continues in the background (see [Temporary worktrees](/subagents#temporary-worktrees)).

## Task SDK errors

All four task error families are exported from `@bastani/atomic`. Branch on the class, type guard, or `code`, never on message text.

### `TaskEvictedError`

Thrown (or wrapped as `cause` on `TaskToolError` with `code: "TaskEvicted"`) when a task finished and its record was evicted under the [retention limits](#output-and-retention-limits):

- `code`: `"task_evicted"`
- `retryable`: `false`
- Fields: `taskId`, `retainedFinishedTasks`, `hint`
- Helpers: `isTaskEvictedError(error)`, `findTaskEvictedError(error)`, `rehydrateTaskEvictedError(serialized)`

### `TaskCleanupError` and `TaskCleanupAdmissionTimeoutError`

Thrown when shell process-tree teardown cannot be confirmed within the confirmation window, or when a new command waits 5 seconds behind unconfirmed-cleanup permits:

- `code`: `"task_cleanup_unconfirmed"` (both classes)
- `retryable`: `true` (`isRetryableTaskError(error)` returns `true`)
- `TaskCleanupError` fields: `phase` (`"session-close" | "app-shutdown" | "stage-pause" | "command-admission"`), `failures` (`readonly TaskCleanupFailure[]`), `hint`
- `TaskCleanupAdmissionTimeoutError`: Extends `TaskCleanupError` with `phase: "command-admission"`, `timeoutMs`, and `elapsedMs`
- Helpers: `isTaskCleanupError(error)`, `isTaskCleanupAdmissionTimeoutError(error)`, `isRetryableTaskError(error)`, `rehydrateTaskCleanupError(serialized)`

### `TaskToolError`

Thrown on shell `wait` and `kill` failures. Only `StaleGeneration` sets `retryable: true`. On `TaskEvicted`, `error.cause` is a `TaskEvictedError`.

The following table lists every `TaskToolError` code:

| `code` | Meaning | `retryable` |
| --- | --- | --- |
| `UnknownTask` | Task ID does not exist in this session. | `false` |
| `ScopeMismatch` | Task ID belongs to a different session. | `false` |
| `TaskEvicted` | Finished task's record was evicted under the [retention limits](#output-and-retention-limits) (`cause`: `TaskEvictedError`). | `false` |
| `OwnerClosed` | Session's task owner has closed. | `false` |
| `EnvironmentClosing` | Atomic runtime is shutting down. | `false` |
| `ObserverCancelled` | Wait call was cancelled by its caller signal. | `false` |
| `OutputUnavailable` | Retained task output is no longer readable. | `false` |
| `CleanupFailed` | Stopping or cleaning up the task failed. | `false` |
| `StaleGeneration` | Task list generation changed during read; retry the call. | `true` |

Helpers: `isTaskToolError(error)`, `rehydrateTaskToolError(serialized)`.

### `TaskMessageError` and `TaskMessageTimeoutError`

Thrown when sending a typed message into a task transcript fails.

The following table lists every `TaskMessageError` code:

| `code` | Meaning | `retryable` |
| --- | --- | --- |
| `task-unavailable` | Task is no longer available to receive messages. | `false` |
| `messages-unsupported` | Task kind does not accept transcript messages (for example, a shell task). | `false` |
| `delivery-refused` | Target agent refused delivery; check availability and retry. | `true` |
| `delivery-unconfirmed` | Delivery acknowledgement was not confirmed (`TaskMessageTimeoutError` sets `phase: "delivery-acknowledgement"`, `timeoutMs`, `elapsedMs`). Check the transcript before retrying. | `false` |

Helpers: `isTaskMessageError(error)`, `isTaskMessageTimeoutError(error)`, `isRetryableTaskMessageError(error)`, `findTaskMessageError(error)`, `rehydrateTaskMessageError(serialized)`.

## Related SDK documentation

For embedded host supervision APIs and panel registration, see the following pages:

- [Owner-bound task supervisor](/sdk/reference#owner-bound-task-supervisor)
- [Finished task retention and eviction](/sdk/reference#finished-task-retention-and-eviction)
- [Supervised command SDK](/sdk/reference#supervised-command-sdk)
- [`atomic.registerAgentPanelSource()`](/extensions/api-reference#atomic-registeragentpanelsource-source)
