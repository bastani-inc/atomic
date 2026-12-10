---
title: "Manage background tasks"
sidebarTitle: "Manage background tasks"
description: "Monitor, steer, and stop background subagents, shell commands, and history searches while continuing your conversation."
---

Use this guide to run, monitor, steer, and stop background subagents, shell commands, and history searches without blocking your main conversation. For exact tool contracts, slash-command routing in subagent views, heartbeat batching limits, process cleanup, and SDK errors, see [Background tasks reference](/background-tasks/reference).

The following table matches each task-management goal to the right command or shortcut:

| What you want | Use this |
| --- | --- |
| See running subagents and switch views | Focus the [agent panel](#the-agent-panel) (`↓` on an empty prompt). |
| Inspect all subagents, shells, and full output | Run [`/tasks`](#open-the-task-inspector) (or `/tasks TASK_ID`). |
| Wait for a task's result from a tool call | Call `{ action: "wait", id, budgetMs? }` on `subagent`, `bash`, `powershell`, `read`, or `search`. |
| Stop one shell or history task | Call `kill({ id })`, or press `x` twice in `/tasks`. |
| Pause, quit, or resume a subagent | Call `subagent({ action: "pause" \| "quit" \| "resume", id })`, or press `x` twice in `/tasks` or the agent panel. |
| Stop all background subagents and shells | Press `Ctrl+X` then `Ctrl+K` (twice within three seconds). |

## Background subagents

Every subagent runs in the background. Describe bounded work in plain language and keep working in your main chat while it runs:

```text
Have a codebase-analyzer trace the authentication flow in the background.
Keep working with me here while it runs.
```

Each launch returns immediately with **Launched in background** and each subagent's task ID. Parallel launches receive independent IDs, and tasks beyond the concurrency limit wait in the queue. Run `/agents` to browse available specialists.

### Wait instead of restarting

When your next step depends on a subagent's result, wait on its task ID instead of launching a second subagent:

```ts
subagent({
  agent: "codebase-analyzer",
  task: "Trace the authentication flow.",
});
subagent({ action: "wait", id: "TASK_ID", budgetMs: 120000 });
subagent({ action: "status", id: "TASK_ID" });
```

Replace the following:

- `TASK_ID`: The task ID returned by the launch.

The wait can end before the subagent is complete. For example, the wait budget expires, you press `Esc`, or a user or [Intercom](/intercom) message yields the wait. Then the subagent continues to run with the same task ID. Wait again, or let its completion notice arrive. To hold, stop, or continue a subagent, use `pause`, `quit`, and `resume` (see [Run control](/subagents#run-control)).

### Completion notices

When a background task finishes or stops, Atomic adds one notice line to the launching chat without waiting for a model reply. Press `Ctrl+O` to expand a shell's retained output lines or a subagent's full result:

```text
 ● Background command "npm run build" completed (exit code 0) · 3m 2s
 ◯ Background command "Sleep 300 seconds in background" was stopped
 ● debugger finished · 1h 31m
   ⎿  Authentication starts in …
      (ctrl+o for the full result)
 ◯ debugger quit · awaiting resume
 ◌ worker is waiting on bash (toolu_01) · 16m 16s
```

Keep these completion rules in mind:

- **Delivery.**
  - Notices go only to the session that started the task.
  - When many tasks are complete at the same time, their notices arrive in one batch, and start one turn in an idle chat.
  - Notices that arrive while the model answers are read together in one follow-up request, not one request for each notice.
  - More than 5 consecutive notices of the same kind (subagents or commands) can arrive together in one batch for the same session. Then Atomic combines that sequence of notices into one summary notice, instead of individual cards. A notice of a different kind between them splits the sequence.
  - The chat card shows outcome counts, and a short preview when you expand it. The model gets a maximum of 10 excerpts and an index of a maximum of 50 tasks. For individual output, open `/tasks`.
  - Another queued message arriving between two notices (such as an Intercom message) can split them into separate requests, and messages you send still go first. After an interrupt, notices wait for your next message.
  - When `subagent wait` already returned the result of a subagent, its notice joins the chat and does not start a new turn. `atomic -p` shows the answer, and does not reply to the notice.
  - If the save of a notice fails, Atomic tries again after 1 second. It doubles the delay after each failure, to a maximum of 30 seconds.
- **Late notices.** SDK and RPC hosts get a `delivery_overdue` event for a notice that waited 60 seconds, and `delivery_recovered` when it arrives. See [JSON event stream](/json#delivery-reports).
- **One notice per run.** Each run of a subagent, its first and every resume, sends its own notice, which shows only what that run wrote. A notice that waited while the subagent ran again still shows its own run's answer, not the later one. A run that wrote no text shows no result. Expanding the notice (`Ctrl+O`) shows the same run, its prompt, tool calls and answer, without what a later run wrote. If the session no longer holds the entry where the run ended, it shows the session through its end. Opening the subagent's chat shows the whole conversation.
- **Two kinds of pause and stop.**
  - `Esc` while you see a subagent pauses only its active turn. It shows `‖ paused` in yellow below **Working**. A message continues it.
  - `subagent({ action: "pause" | "quit", id })`, `x` two times in `/tasks` or the agent panel, or `Ctrl+X Ctrl+K` stops the subagent, and you can resume it. It shows a red `◯` stopped mark, with **paused · awaiting resume** or **quit · awaiting resume**.
  - To resume in both cases, send a message to the subagent or call `resume`.
- **Resume IDs.** Expanding a completed, failed, paused, or quit subagent notice (`Ctrl+O`) displays `resume id CHILD_ID`. Permanently cancelled subagents, released subagents, and shells have no resume ID.

## A message ends a wait {#message-ends-wait}

When a message for the session arrives, a tool call that waits for a result moves to the background at once. The model reads the message at its next step, and does not wait for the call. The message can be one that you send, an Intercom message, a task heartbeat, or a task notice.

These calls move to the background:

- A `bash` or `powershell` command that the model watches, and `{ action: "wait" }` on a shell task.
- A `history://` read or search, and `{ action: "wait" }` on a history task.
- `subagent({ action: "wait", id })`. The subagent continues to run.
- `subagent({ action: "resume", id })` while the subagent starts again. The resume continues, and the result of the subagent arrives as a completion notice. If the subagent cannot start, a message tells you why.
- An Intercom `send` that waits for delivery. The send keeps its place in the order of your sends, and a message gives its outcome.
- An Intercom `ask` that waits for delivery or for its reply. The ask stays pending, and the reply arrives later as a message.
- A `subagent` launch while it prepares its subagents, for example while it creates a worktree. The launch continues, and a message gives its task IDs or tells you why it failed.
- A `codemode` script, with the calls that it awaits. The calls continue for the script, and the result of the script arrives later as a completion notice. Later tool calls do not wait for the script.

The work continues, and its result arrives one time: in the call, or later as a notice. If a message already waits for the next step when one of these calls starts, the call moves to the background at once. A follow-up message waits for the end of the run, so it moves only a call that is already waiting.

## Background shells {#background-shells}

When Atomic runs a [`bash`](/tools#bash) or [`powershell`](/tools#powershell) command, by default it watches the command for a maximum of 10 seconds. If the command still runs when that window ends, Atomic returns a task ID, such as `task-1-0-3`. A message for the session also ends the window at once (see [A message ends a wait](#message-ends-wait)). The command continues to run in the background until one of these events occurs:

- It exits.
- You stop it.
- It reaches a `timeout` or the 5 GiB disk output limit.
- The session closes.

The following examples show foreground observation, immediate backgrounding, waiting, and stopping a shell task:

```ts
// Watch for up to 10 seconds, then continue in the background if still running
bash({ command: "npm test" });

// Start in the background immediately
bash({ command: "npm run build", wait: { kind: "background" } });

// Watch for up to 30 seconds before backgrounding
bash({ command: "npm test", wait: { kind: "foreground", budgetMs: 30000 } });

// Check progress or wait on a running shell
bash({ action: "wait", id: "TASK_ID", budgetMs: 5000 });

// Stop a running shell
kill({ id: "TASK_ID" });
```

Replace the following:

- `TASK_ID`: The shell's task ID (for example `task-1-0-3`).

Shell backgrounding follows three key rules:

- **Optional deadline (`timeout`).** Commands have no time limit unless you pass a positive `timeout` in seconds (no upper cap). When the deadline passes, Atomic stops the command and reports a timeout failure.
- **Cancelling `wait` versus cancelling a launch.** Pressing `Esc` during `action: "wait"` ends only the wait and leaves the command running. Pressing `Esc` during the initial foreground wait of a brand-new `bash` or `powershell` call stops the command.
- **Stopping with `kill`.** Pass only the shell's task ID (never a process ID (PID) or subagent ID). `kill` starts teardown and reports whether cleanup finished; wait for settlement before assuming files or ports are free (see [Stop tasks and `CancelReceipt`](/background-tasks/reference#stop-a-shell-task-from-a-tool-call)).

### Run long-lived servers and watchers

To start a dev server, file watcher, or tunnel without waiting, pass `wait: { kind: "background" }`. It runs with no time limit until you stop it with `kill` or `/tasks`, it exits on its own, or the session ends. Pass `heartbeatMs: 0` if you do not want periodic heartbeat check-ins. When the session closes or Atomic exits, background servers stop with their child processes and do not restart automatically on resume.

### Shell command slots

Atomic starts a limited number of shell commands at once, counting every session's and every subagent's shells together. A command holds its slot only while it starts: until its first output, or for 10 seconds when it prints nothing. Then it gives its slot back and runs on, so dev servers and watchers that never end hold no slot.

A command you launch while all slots are taken waits in a queue. It starts by itself as soon as one of the starting commands has started. It never waits for a running command to end, and Atomic never stops a running command to make room.

A queued command works like any other shell task:

- It has its task ID at once, and the tool result says why it waits, for example `Command is queued (task task-1-0-7): 320 shell commands are starting, the most Atomic starts at once (sized for this machine; tasks.maxShellCommands changes it). It starts by itself as soon as one of them has started; kill stops it before it starts.`
- `bash({ action: "wait", id })` waits for it to start and finish, and `kill({ id })` removes it from the queue without running it.
- Its `timeout` counts from when it starts, not from when you launched it, and so does the run time its completion notice shows. A command stopped before it starts never ran, so its notice shows no run time.
- `/tasks` marks it **queued**. Its detail says **Waiting for a command slot**. In **Why it waits**, it names the limit that holds the command and the source of that limit. It also says that the command starts automatically as soon as one of the starting commands has started. The limit is one of these values:
  - The number of shell commands that Atomic starts at the same time (`tasks.maxShellCommands`). When it is unset, Atomic calculates it for this machine.
  - The share of this session (`tasks.maxShellCommandsPerSession`). When it is unset, it is half of the total.

Slots are shared fairly:

- **Limit.** By default Atomic starts four commands per CPU at once, at least 32, within the system's open-file and process limits. To set the limit yourself, set [`tasks.maxShellCommands`](/settings#tasks).
- **Share for each session.** By default, one session or one subagent starts a maximum of half of the limit at the same time. As a result, one session's burst of launches cannot hold all slots. To change the share, set [`tasks.maxShellCommandsPerSession`](/settings#tasks).
- **Order.** Freed slots go to waiting sessions in turn, and each session's commands start in the order it launched them.
- **Queue size.** A session queues at most 1,024 commands. A launch past that fails with a message that says how to free room.

### Shells started by subagents

Subagents can run background `bash` and `powershell` commands. Your main session supervises their lifecycle. As a result, they can continue after the subagent stops, until the main session closes. Their completion notices and heartbeats go only to the subagent that started them, never to the main chat. Shells that subagents start work in these ways:

- Running subagent shells nest directly beneath their subagent in the agent panel (`⧗ shell COMMAND`).
- To examine the output of a nested shell in `/tasks`, press `Enter` on it. `←` goes back to the panel. To stop only that shell, press `x` two times.
- A subagent can wait on and `kill` only its own shells. Your main session can wait on or stop them by task ID, or stop all background subagents and shells with `Ctrl+X Ctrl+K`.
- A shell that is complete after its subagent stopped reports to the subagent when it runs next, also across an Atomic restart.
  - Atomic saves the notice in the own session of the subagent. This is in the store of your main session, or in the own session file of the subagent. It is never in your main session.
  - If the session of the subagent was deleted, the notice goes to no location, and the shell stays in `/tasks`.
  - The notices of other subagents do not wait for it.

## Background history searches {#background-history-searches}

A `read` or `search` over `history://` uses the same default watch window of 10 seconds. Then it continues in the background as `history-N`, for a maximum of 2 minutes in total, across all `history://` URLs that the call names. Then it stops, with a `continue with` URL for each URL that it did not complete. Each session allows a maximum of **4** `history://` scans at the same time. This limit is separate from the [shell command slots](#shell-command-slots). Manage background history scans in these ways:

- Wait for a scan with `read({ action: "wait", id: "TASK_ID" })` or the same call to `search`, where `TASK_ID` is the scan's `history-N` task ID.
- Stop a scan with `kill({ id: "TASK_ID" })` (`Ctrl+X Ctrl+K` stops subagents and shells only, not history tasks).
- A wait or `kill` that names a history task the session does not have is refused. The error lists the session's history task IDs (running ones first, then recently finished ones) and the call to make with the newest.
- History tasks do not appear in `/tasks` or the agent panel and emit no heartbeats (see [Slow history searches](/sessions#slow-history-searches)).

## The agent panel {#the-agent-panel}

Under the prompt, the agent panel lists `main` followed by your session's active background subagents and any running shells nested beneath them. The viewed chat shows a filled `●` and a bold label:

```text
  ● main
  ◯ worker    openai/gpt-5.4 high                    fix shipping batches           41m · ↓ 96.1k tokens
  ◯ debugger  anthropic/claude-opus-4-6 medium       fix spawn lock                 18m · ↓ 87.4k tokens
    ⧗ shell                                          npm test                                        12s
  ◯ worker    anthropic/claude-sonnet-4-6 high       picker clamp                           stopped · 6m
```

The following table lists the status marks shared across the agent panel, `/tasks`, and completion notices:

| Mark | Meaning |
| --- | --- |
| `◯` (grey) or `●` (bold) | Running (`●` marks the chat on screen). |
| `◆` | Needs input (displays the subagent's question). |
| `‖` (yellow) | Active turn paused with `Esc`. |
| `○` | Queued to start. |
| `◌` (dim) | [Released while waiting](/subagents#released-subagents) on a long-running call or shell. |
| `●` (green) or `✗` | Completed or failed. |
| `◼` or `◯` (red) | Stopping or stopped (user stop, timeout, or `pause`/`quit` awaiting resume). |
| `⧗` | Running shell nested beneath its subagent. |

To navigate the agent panel, press `↓` on an empty prompt. The selected row shows Atomic's selection cursor (`∀`) before its status mark:

- Press `↑` or `↓` to move across `main`, subagents, and nested shells (wrapping from bottom to top).
- Press `Enter` or `→` to switch the chat screen to that subagent (or open a nested shell's output in `/tasks`).
- Press `x` twice within three seconds to stop a running subagent or shell, or press `x` once to dismiss a finished row.
- Press `Esc`, `←`, or `↑` past the top row to return focus to the prompt without switching views. Press `?` to show panel keys.
- In fullscreen mode, click any row or footer hint (`↓ N agents`, `/tasks to manage`) to switch or open it directly.

## View and message a subagent

Selecting a subagent swaps the shared chat screen to its live transcript and routes your prompt to that subagent while your main session continues uninterrupted:

- **Switch back.** Press `←` on an empty prompt (or select `main` in the panel) to return to main chat. Each agent keeps its own unsent draft and prompt history (`↑`, `↓`, `Ctrl+R`).
- **Steer, follow up, or pause.**
  - `Enter`: send or steer. By default, each steer that you send while the subagent works goes to its next request, in the order sent. See [`steeringMode`](/settings#message-delivery).
  - `Alt+Enter` (`Ctrl+Q` on Windows and Windows Subsystem for Linux (WSL)): queue a follow-up.
  - `Alt+Up` (`Alt+Q` on Windows and WSL): put queued messages back in the prompt.
  - `Esc`, or `Ctrl+C` on an empty prompt: pause the active turn of the subagent. The main chat is not affected.

  A message to a subagent that is complete, paused, or stopped resumes it.
- **Questions and waited shells.** Questions (`ask_user_question` or approval dialogs) appear at the bottom of the subagent's transcript. While viewing a released subagent waiting on a shell, press `Alt+W` (or click `· alt+w opens it`) to inspect that shell in `/tasks`.
- **Slash commands.**
  - Built-in session commands run on `main`. They ask for confirmation before they change `main`, and they refuse `/model` or `/thinking`.
  - `/copy` copies the last answer of the subagent that you see.
  - `/skill:SKILL_NAME`, prompt templates, and user or project extension commands run in the subagent that you see.

  See [Commands while viewing a subagent](/background-tasks/reference#commands-while-viewing-a-subagent) and [Slash commands](/slash-commands).

## Open the task inspector {#open-the-task-inspector}

Run `/tasks` (or `/tasks TASK_ID`) to inspect all running and recent subagents and main-chat shells grouped under **Needs input**, **Working**, and **Done**. Opening or closing `/tasks` never interrupts running work.

The following table lists the `/tasks` keyboard controls:

| Action | Keys |
| --- | --- |
| Select row (marked with `∀`) | `↑` / `↓` |
| Peek card (and quick reply box for active subagents) | `Space` |
| Open subagent chat, answer question, or open shell output | `Enter` / `→` (or click) |
| Filter by name or task | `/` (`Enter` keeps filter, `Esc` clears) |
| Stop running task / dismiss finished row | `x` twice within 3 s / `x` once |
| Type a line into an interactive (`pty: true`) shell | `i` on its row or in its output (shown as `i input`) |
| Stop all background subagents and shells | `Ctrl+X` then `Ctrl+K` (confirm twice) |
| Scroll transcript or shell output | `PageUp` / `PageDown`, mouse wheel, `Ctrl+Home` / `Ctrl+End` |
| Expand or collapse tool output and thinking blocks | `Ctrl+O` / `Ctrl+T` |
| Go back or close `/tasks` | `Esc` / `←` (`?` shows all keys) |

## Task heartbeats {#task-heartbeats}

By default, running shells and subagents send a heartbeat to the chat that started them every 15 minutes. A heartbeat is a routine status check. It is never a failure signal or a stop trigger. To expand recent shell lines or the subagent status, press `Ctrl+O` on a heartbeat card. The status shows the elapsed time, the last activity, the current or last tool, turns, tool calls, and the model.

Shells that a subagent started send heartbeats only to the chat of that subagent, never to the main chat. The subagent can be paused, quit, released, closed, or not available. During that time, Atomic drops the temporary heartbeats of its shells. It does not queue them or send them to the main chat. If the subagent resumes while a shell still runs, heartbeats start again at the next interval. Atomic tracks completion notices separately.

To override the interval per call, pass `heartbeatMs` (`0` disables; minimum `60000` ms / 1 minute):

```ts
bash({
  command: "npm run e2e",
  wait: { kind: "background" },
  heartbeatMs: 300000,
});
subagent({
  agent: "codebase-analyzer",
  task: "Map auth callers.",
  heartbeatMs: 0,
});
```

To change the global default, set [`tasks.heartbeatMs`](/settings#tasks) in `settings.json`. To stop heartbeats from waking an idle session, set `tasks.heartbeatWakesIdleSession: false`. For sampling intervals, batching caps, and unread-heartbeat rules, see [Heartbeat sampling and batching](/background-tasks/reference#heartbeat-sampling-and-batching).

## Lifetime and cleanup

Background tasks belong to the session that launched them and do not cross between sessions:

- **Closing a session.** When the session closes, background shells stop with their process trees. They never start again automatically on resume.
  - You can resume running subagents. They start again automatically when you open the session that started them again.
  - The exception is when the [crash-loop guard](/subagents#automatic-restore-and-session-storage) pauses them after a repeated crash. Queued subagents that did not start also stay paused until you resume them.
- **When Atomic stops and you resume.**
  - Atomic can stop while a background shell, or a detached subagent tool call that is not a question, runs. An example is a crash. Atomic never runs them again automatically when you open the session again.
  - Background shells stop with Atomic, and report an interruption by restart. If a subagent started the shell, the report goes to that subagent.
  - Interrupted detached tool calls that are not questions, on released subagents, get one interrupted-by-restart tool result. As a result, the subagent can decide what to start again.
  - On resume, Atomic never sends again completed foreground shells that already returned inline, or results that a `wait` call already returned.
  - One unseen background completion from the past 24 hours can wait for the resumed session. Atomic shows it as one notice card, and does not start a turn.
  - Many completions, or items older than 24 hours, can wait. Then Atomic combines them into **one** summary message, and does not start a turn. The message lists a maximum of the newest **10** completions in **24 hours**. It puts earlier items into one line with the count of omitted items, which points to `/tasks`.
  - Notices of shells that a child started stay in the session of that child. As a result, a child store that does not respond does not block the resume summary of the parent.
  - Forked sessions (`--fork`, `/fork`) never send again the pending task notices of the source session.
  - On Linux and macOS, only your account can read shell output files. An interrupted shell can show as one notice card. If the private output file of that attempt is still present, `Ctrl+O` expands the card and shows the end of the output.
  - When a different Atomic process starts its first command, it removes output files of stopped processes. It keeps the newest private files of the account that were written in the past day, to a maximum of 64 MiB in total.
- **Reloading a session.** `/reload` reloads settings and extensions, not processes:
  - Background shells keep running. `wait` and `kill` take the task IDs they had before the reload, and their completion notices arrive after it.
  - A shell command still queued for a slot (`Command is queued`) is stopped before it starts. Its notice says `/reload` stopped it, so run it again if you still need its result.
  - Running subagents are quit, so they stay resumable. Each one's notice names its `subagent({ action: "resume", id: "..." })` call.
  - Background `history-N` reads and searches are cancelled.
- **Retention.** `/tasks` lists all active tasks, and usually the **256** most recently completed tasks. When a completed task leaves the list, Atomic deletes its shell output file. Its completion notice stays in the conversation, and you can still resume subagents with `resume`:
  - Above 256 finished tasks, Atomic removes the oldest finished task whose completion notice was delivered (tasks with waiting notices stay longer).
  - Above **1,024** finished tasks, Atomic removes the oldest finished task even if its notice is still waiting.
  - A waiting notice still includes the command and the last 8 KB of output of the shell. Atomic keeps them in memory, with fixed limits for each session and each process.
  - After either limit, the newest completed shells keep only their command, and read their task record while it is kept. If Atomic also removes that record, the notice reports `Output not kept`, and suggests that you run the command again.
  - Notices that Atomic sends again after a restart show only how the shell ended.
  - After a session closes, it keeps its finished tasks only until another session closes.
- **Cleanup details and SDK contracts.** For Linux cgroup v2 containment (`ATOMIC_TASK_CGROUP=0`), unconfirmed teardown timeouts, and SDK error types, see [Lifetime, retention, and process cleanup](/background-tasks/reference#lifetime-retention-and-cleanup).

## Troubleshoot background tasks

The following table lists common background task errors and how to fix them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| `kill stops only bash and PowerShell commands and history:// reads or searches; TASK_ID is a subagent. Stop it with subagent({ action: "quit", id: "TASK_ID" }), which keeps it resumable.` | You passed a subagent task ID to `kill`. | Use `subagent({ action: "quit", id: "TASK_ID" })` or `subagent({ action: "pause", id: "TASK_ID" })` instead. |
| A shell command says `Command is queued (task ...)` and does not start | Atomic is already starting as many shell commands as `tasks.maxShellCommands` allows, or this session or subagent is already starting its share (`tasks.maxShellCommandsPerSession`). | Wait: it starts by itself as soon as one of them has started, within about 10 seconds. A raised setting applies after `/reload` or a restart. `/reload` keeps running shells, but it stops this session's queued ones before they start, so run those again. |
| `1024 commands from this session are already waiting for a free command slot` | This session queued 1,024 shell commands, the most one session queues. | Stop commands you no longer need with `kill` or `/tasks`, then run the command again. |
| Atomic refuses a new `history://` scan | Your session already has 4 live `history://` reads or searches running. | Wait for one to finish, or stop one with `kill({ id: "history-N" })`. |
| `TaskEvicted` when waiting on an older shell task | Atomic deleted the task's record and output file under the [retention rules](#lifetime-and-cleanup). | Read the original completion notice in chat, or rerun the command if you need fresh output. |
| An app or browser opened by `bash`/`powershell` closes right away | Atomic tears down processes a finished shell call left behind (apps on Windows/Linux, `agent-browser` daemon on Windows). | Start it in a background call that stays open (`wait: { kind: "background" }`) and stop that task with `kill` when done. |

## Next steps

<Columns cols={2}>
  <Card title="Background tasks reference" href="/background-tasks/reference">
    Tool wait matrix, subagent slash-command routing, heartbeat batching limits, cgroup cleanup, and SDK errors.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Bundled specialists, fresh versus forked context, Git worktrees, run control, and peer coordination.
  </Card>
  <Card title="Built-in tools" href="/tools#bash">
    Parameters and output limits for `bash`, `powershell`, `kill`, `read`, and `search`.
  </Card>
  <Card title="Keybindings" href="/keybindings">
    Remap task panel, stop, waited-shell, and transcript navigation shortcuts.
  </Card>
</Columns>
