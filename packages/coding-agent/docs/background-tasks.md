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

If the wait budget expires, you press `Esc`, or a user message or [Intercom](/intercom) message yields the wait, the subagent keeps running under the same task ID. Wait again or let its completion notice arrive. To hold, stop, or continue a subagent, use `pause`, `quit`, and `resume` (see [Run control](/subagents#run-control)).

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
  - Notices go only to the launching session. Multiple tasks finishing together arrive in one batch and start one turn in an idle chat; notices arriving while the model answers are read together in one follow-up request rather than one per notice.
  - When more than 5 consecutive notices of the same kind (subagents or commands) arrive together in one batch for the same session, Atomic combines that run into one summary notice rather than individual cards (a notice of another kind in between splits the run). The chat card shows outcome counts and a short preview when expanded. The model receives up to 10 excerpts and an index of up to 50 tasks. Open `/tasks` for individual output.
  - Another queued message arriving between two notices (such as an Intercom message) can split them into separate requests, and messages you send still go first. After an interrupt, notices wait for your next message.
  - When `subagent wait` already returned a subagent's result, its notice joins the chat without starting another turn, and `atomic -p` prints the answer rather than replying to the notice. If saving a notice fails, Atomic retries after 1 second and doubles the delay after each failure, up to 30 seconds.
- **One notice per run.** Each run of a subagent, its first and every resume, sends its own notice, which shows only what that run wrote. A notice that waited while the subagent ran again still shows its own run's answer, not the later one. A run that wrote no text shows no result. Expanding the notice (`Ctrl+O`) shows the same run, its prompt, tool calls and answer, without what a later run wrote. If the session no longer holds the entry where the run ended, it shows the session through its end. Opening the subagent's chat shows the whole conversation.
- **Late notices.** When a notice has waited 60 seconds without reaching its session, the footer shows one line about it, for example `A notice for worker-3 has waited 64 s`. With several late notices, the line counts them and names the one that has waited longest: `3 notices for 2 subagents have waited over 60 s; oldest: worker-3, 94 s`. The line changes at most every 30 seconds and clears after every late notice arrives. A notice for a subagent that isn't running waits for that subagent to run again and doesn't count as late. SDK and RPC hosts get the same information as `delivery_overdue` and `delivery_recovered` events (see [JSON event stream](/json#delivery-reports)).
- **Two kinds of pause and stop.** Pressing `Esc` while viewing a subagent pauses only its active turn (`‖ paused` in yellow under **Working**; sending a message continues it). Calling `subagent({ action: "pause" | "quit", id })`, pressing `x` twice in `/tasks` or the agent panel, or pressing `Ctrl+X Ctrl+K` stops the subagent resumably (red `◯` stopped, showing **paused · awaiting resume** or **quit · awaiting resume**). Both stay resumable by messaging the subagent or calling `resume`.
- **Resume IDs.** Expanding a completed, failed, paused, or quit subagent notice (`Ctrl+O`) displays `resume id CHILD_ID`. Permanently cancelled subagents, released subagents, and shells have no resume ID.

## Background shells {#background-shells}

When Atomic runs a [`bash`](/tools#bash) or [`powershell`](/tools#powershell) command, it watches the command for up to 10 seconds by default. If the command is still running when that window ends, Atomic returns a task ID (such as `task-1-0-3`) and leaves the command running in the background until it exits, you stop it, it hits a `timeout` or the 5 GiB disk output cap, or the session closes.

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

To start a dev server, file watcher, or tunnel without waiting, pass `wait: { kind: "background" }`. It runs with no time limit until you stop it with `kill` or `/tasks`, it exits on its own, or the session ends. Pass `heartbeatMs: 0` if you don't want periodic heartbeat check-ins. When the session closes or Atomic exits, background servers stop with their child processes and don't restart automatically on resume.

### Shell command slots

Atomic runs a limited number of shell commands at once, counting every session's and every subagent's shells together. A command you launch while all slots are taken waits in a queue and starts by itself when a running command ends. Atomic never stops a running command to make room, and commands that are stopping don't hold a slot.

A queued command works like any other shell task:

- It has its task ID at once, and the tool result says why it waits, for example `Command is queued (task task-1-0-7): 320 shell commands are running, the most Atomic runs at once (sized for this machine; tasks.maxShellCommands changes it). It starts by itself when one ends; kill stops it before it starts.`
- `bash({ action: "wait", id })` waits for it to start and finish, and `kill({ id })` removes it from the queue without running it.
- Its `timeout` counts from when it starts, not from when you launched it, and so does the run time its completion notice shows. A command stopped before it starts never ran, so its notice shows no run time.
- `/tasks` marks it **queued**. Its detail says **Waiting for a command slot**, and under **Why it waits** it names the limit that holds the command and what set that limit, and says the command starts by itself when one ends. The limit is either the number of shell commands Atomic runs at once (`tasks.maxShellCommands`, or sized for this machine when unset) or this session's share of them (`tasks.maxShellCommandsPerSession`, or half of the total when unset).

Slots are shared fairly:

- **Limit.** By default Atomic runs four commands per CPU, at least 32, within the system's open-file and process limits. To set the limit yourself, set [`tasks.maxShellCommands`](/settings#tasks).
- **Share per session.** One session, or one subagent, runs at most half of the limit at once by default, so dev servers and watchers that never end can't hold every slot. To change the share, set [`tasks.maxShellCommandsPerSession`](/settings#tasks).
- **Order.** Freed slots go to waiting sessions in turn, and each session's commands start in the order it launched them.
- **Queue size.** A session queues at most 1,024 commands. A launch past that fails with a message that says how to free room.

### Shells started by subagents

Subagents can run background `bash` and `powershell` commands. Your main session supervises their lifecycle so they can outlive the subagent until the main session closes, while their completion notices and heartbeats go only to the subagent that started them (never to main chat). Subagent-launched shells work as follows:

- Running subagent shells nest directly beneath their subagent in the agent panel (`⧗ shell COMMAND`).
- Press `Enter` on a nested shell to inspect its output in `/tasks` (`←` returns to the panel), or press `x` twice to stop only that shell.
- A subagent can wait on and `kill` only its own shells. Your main session can wait on or stop them by task ID, or stop all background subagents and shells with `Ctrl+X Ctrl+K`.
- A shell that finishes after its subagent stopped reports to the subagent when it next runs, also across an Atomic restart. The notice is saved in the subagent's own session, in your main session's store or in the subagent's own session file, never in your main session. If the subagent's session was deleted, the notice goes nowhere and the shell stays listed in `/tasks`. Other subagents' notices don't wait for it.

## Background history searches {#background-history-searches}

A `read` or `search` over `history://` uses the same 10-second default watch window and continues in the background as `history-N` for up to 2 minutes in all, across every `history://` URL the call names, then stops with a `continue with` URL for each URL it didn't finish. Each session allows up to **4** concurrent `history://` scans (separate from the [shell command slots](#shell-command-slots)). Manage background history scans as follows:

- Wait for a scan with `read({ action: "wait", id: "TASK_ID" })` or the same call to `search`, where `TASK_ID` is the scan's `history-N` task ID.
- Stop a scan with `kill({ id: "TASK_ID" })` (`Ctrl+X Ctrl+K` stops subagents and shells only, not history tasks).
- A wait or `kill` that names a history task the session doesn't have is refused. The error lists the session's history task IDs (running ones first, then recently finished ones) and the call to make with the newest.
- History tasks don't appear in `/tasks` or the agent panel and emit no heartbeats (see [Slow history searches](/sessions#slow-history-searches)).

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
| `○` | Queued for a concurrency slot. |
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
- **Steer, follow up, or pause.** Press `Enter` to send or steer (by default, every steer you send while the subagent works reaches its next request, in the order sent; see [`steeringMode`](/settings#message-delivery)), `Alt+Enter` (`Ctrl+Q` on Windows and Windows Subsystem for Linux (WSL)) to queue a follow-up, `Alt+Up` (`Alt+Q` on Windows and WSL) to pull queued messages back into the prompt, and `Esc` (or `Ctrl+C` on an empty prompt) to pause the subagent's active turn without affecting main chat. Sending a message to a finished, paused, or stopped subagent resumes it.
- **Questions and waited shells.** Questions (`ask_user_question` or approval dialogs) appear at the bottom of the subagent's transcript. While viewing a released subagent waiting on a shell, press `Alt+W` (or click `· alt+w opens it`) to inspect that shell in `/tasks`.
- **Slash commands.** Built-in session commands run on `main` (asking confirmation before rewriting `main` and refusing `/model` or `/thinking`), `/copy` copies the viewed subagent's last answer, and `/skill:SKILL_NAME`, prompt templates, and user or project extension commands run in the viewed subagent (see [Commands while viewing a subagent](/background-tasks/reference#commands-while-viewing-a-subagent) and [Slash commands](/slash-commands)).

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

Running shells and subagents send a periodic heartbeat to their launching chat every 15 minutes by default. A heartbeat is a routine status check, never a failure signal or stop trigger. Press `Ctrl+O` on a heartbeat card to expand recent shell lines or subagent status (elapsed time, last activity, current or last tool, turns, tool calls, and model).

Subagent-launched shells send heartbeats only to their launching subagent chat, never to main chat. While a launching subagent is paused, quit, released, closed, or unavailable, transient heartbeats for its shells are dropped rather than queued or routed to main chat. If the subagent resumes while a shell is still running, heartbeats resume at its next interval (completion notices remain tracked separately).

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

Background tasks belong to the session that launched them and don't cross between sessions:

- **Closing a session.** Background shells stop with their process trees when the session closes and never restart automatically on resume. Running subagents stay resumable and relaunch automatically when you reopen the launching session unless the [crash-loop guard](/subagents#automatic-restore-and-session-storage) pauses them after a repeat crash (queued subagents that hadn't started also stay paused until you resume them).
- **When Atomic stops and you resume.**
  - If Atomic stops while a background shell or a non-question detached subagent tool call runs (for example after a crash), Atomic never reruns it automatically on reopen. Background shells stop with Atomic and report an interruption by restart (sent to the launching subagent if a subagent started it), and interrupted non-question detached tool calls on released subagents receive a single interrupted-by-restart tool result so the subagent can decide what to restart.
  - Completed foreground shells that already returned inline and results already returned by a `wait` call never replay on resume. If one unseen background completion from the past 24 hours is waiting for the resumed session, it renders as a single notice card without starting a turn; when multiple completions or items older than 24 hours are waiting, Atomic combines them into **one** summary message without starting a turn, listing up to the newest **10** completions within **24 hours** and folding earlier items into one omitted-count line pointing to `/tasks`.
  - Child-launched shell notices stay scoped to their own child session (so a stalled child store doesn't block the parent's resume summary), and forked sessions (`--fork`, `/fork`) never replay pending task notices from the source session.
  - On Linux and macOS, shell output files are readable only by your account; when an interrupted shell displays as a single notice card, expanding it with `Ctrl+O` shows the end of its output if that attempt's private output file is still present. Another Atomic process starting its first command cleans up output files from stopped processes, keeping the newest account-private files written within the past day up to 64 MiB total.
- **Reloading a session.** `/reload` reloads settings and extensions, not processes:
  - Background shells keep running. `wait` and `kill` take the task IDs they had before the reload, and their completion notices arrive after it.
  - A shell command still queued for a slot (`Command is queued`) is stopped before it starts. Its notice says `/reload` stopped it, so run it again if you still need its result.
  - Running subagents are quit, so they stay resumable. Each one's notice names its `subagent({ action: "resume", id: "..." })` call.
  - Background `history-N` reads and searches are cancelled.
- **Retention.** `/tasks` lists all active tasks and normally the **256** most recently finished tasks. When a finished task leaves the list, Atomic deletes its shell output file, while its completion notice stays in the conversation and subagents remain resumable with `resume`:
  - Above 256 finished tasks, Atomic removes the oldest finished task whose completion notice was delivered (tasks with waiting notices stay longer).
  - Above **1,024** finished tasks, Atomic removes the oldest finished task even if its notice is still waiting.
  - A waiting notice still includes the shell's command and last 8 KB of output, held in memory under fixed per-session and per-process limits. Past either limit, the newest finished shells keep only their command and read their task record while retained; if evicted too, the notice reports `Output not kept` and suggests rerunning the command. Notices replayed after a restart show only how the shell ended.
  - After a session closes, it keeps its finished tasks only until another session closes.
- **Cleanup details and SDK contracts.** For Linux cgroup v2 containment (`ATOMIC_TASK_CGROUP=0`), unconfirmed teardown timeouts, and SDK error types, see [Lifetime, retention, and process cleanup](/background-tasks/reference#lifetime-retention-and-cleanup).

## Troubleshoot background tasks

The following table lists common background task errors and how to fix them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| `kill stops only bash and PowerShell commands and history:// reads or searches; TASK_ID is a subagent. Stop it with subagent({ action: "quit", id: "TASK_ID" }), which keeps it resumable.` | You passed a subagent task ID to `kill`. | Use `subagent({ action: "quit", id: "TASK_ID" })` or `subagent({ action: "pause", id: "TASK_ID" })` instead. |
| A shell command says `Command is queued (task ...)` and doesn't start | Atomic already runs as many shell commands as `tasks.maxShellCommands` allows, or this session or subagent already runs its share (`tasks.maxShellCommandsPerSession`). | Wait: it starts by itself when one ends. To start it sooner, stop a shell you no longer need with `kill` or `/tasks`. A raised setting applies after `/reload` or a restart. `/reload` keeps running shells, but it stops this session's queued ones before they start, so run those again. |
| `1024 commands from this session are already waiting for a free command slot` | This session queued 1,024 shell commands, the most one session queues. | Stop commands you no longer need with `kill` or `/tasks`, then run the command again. |
| Atomic refuses a new `history://` scan | Your session already has 4 live `history://` reads or searches running. | Wait for one to finish, or stop one with `kill({ id: "history-N" })`. |
| The footer says a notice has waited over 60 s | The session or subagent the notice is for isn't taking messages yet. For example, it's waiting on a tool call's result, it's paused, or the session store is slow to save. | Let the session or subagent finish its current call, or continue a paused subagent. The notice arrives once, in order, and the line clears. |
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
