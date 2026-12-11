---
title: "Use Atomic in the terminal"
sidebarTitle: "Use interactive mode"
description: "Use Atomic's fullscreen terminal interface, editor shortcuts, slash commands, message queue, and session export tools."
---

This guide is about daily coding in the fullscreen terminal interface of Atomic. It covers editor shortcuts, `@` file references, `!` shell commands, slash commands, the message queue, and session export and sharing. For a conceptual overview, see [How Atomic works](/how-atomic-works). For all flags and subcommands, see the [CLI reference](/reference/cli).

## Before you begin

Complete [Install Atomic](/getting-started/installation) and [Authenticate a provider](/getting-started/authentication).

## First-time setup

Interactive mode shows a setup screen with two steps before the editor when these conditions are true:

- `ATOMIC_CODING_AGENT_DIR` is unset.
- `~/.atomic/agent/settings.json` does not exist.

The setup screen has these steps:

1. **Select a theme:** Select **Dark**, **Light**, or **System (matches your terminal colors)**. Atomic selects the option that matches the terminal appearance that it found. When you move through the options, the theme changes immediately.
2. **Select an analytics preference:** Opt in to anonymous usage analytics, or opt out. Opt-out is the default. Atomic stores your choice in `settings.json`. If you opt in, Atomic also stores a random local tracking ID. If you opt in, it also sends one anonymous [version ping](/settings#telemetry-and-update-checks) after an install or an update.

   If you opt in, Atomic also tells model providers such as OpenRouter that requests come from Atomic. Atomic sends no other analytics data.

To move between options, use `↑` and `↓`, or `j` and `k`. To confirm, press `Enter`. To skip the setup, press `Esc` or `Ctrl+C`. If you skip the setup, Atomic does not write `settings.json`.

## Understand the screen layout

Atomic divides the terminal into four areas:

- **Startup header:** Key shortcuts, and lists of the loaded context files, prompt templates, skills, and extensions. To show the source paths, press `Ctrl+O`. Custom themes do not appear here. To select a custom theme, use `/settings`.
- **Transcript:** Your messages, assistant replies, tool calls, tool results, notices, errors, and extension UI.
- **Editor:** The prompt box where you type. The color of its border shows the active thinking level.
- **Footer:** Token usage, cache usage, cost, and context usage are above the editor. Below the editor, Atomic shows information that depends on the state:
  - When Atomic is idle, it shows the active model, the thinking level, the working directory, the Git branch, and the session name.
  - When Atomic works, it shows the interrupt hint: `esc to interrupt` on `main`, or `esc to pause` when you view a subagent.

When background subagents run, the [agent panel](/background-tasks#the-agent-panel) appears below the footer. Select a subagent to show its transcript and to send prompts directly to it. On an empty prompt, you can use these keys:

- To focus the agent panel, press `↓`.
- To go to `main` when you view a subagent, press `←`.
- To stop all background work, press `Ctrl+X Ctrl+K` two times in 3 seconds.
- To see the active shortcuts, press `?`.

Built-in overlays, such as `/settings` and `/model`, and custom extension views replace the editor while they are open.

### Startup animation and working indicator

At launch, Atomic shows a startup animation. To skip to the prompt, press any key, also `Ctrl+C`. To hide the animation, set `quietStartup` to `true`. To keep it, set `quietStartup` to `"header"`. Non-TTY runs, the Apple `Terminal.app`, and `ATOMIC_REDUCED_MOTION=1` show the static mark and no animation.

Terminal text styles are bold, italic, dim, underline, inverse, and strikethrough. To disable colors and these styles, set `NO_COLOR` to any value, also an empty string. You can also set `FORCE_COLOR=0` or `FORCE_COLOR=false`. To force color output, set `FORCE_COLOR` to `1`, `2`, `3`, `true`, or `""`.

While the agent works, `∀` pulses next to a status line. The status line shows the elapsed time and the output tokens. A new run resets the meter. Steering keeps the current meter.

Retry, fallback, compaction, cancellation, and error notices have priority. Approval prompts hide the usual status text. Extensions can [customize the working indicator](/tui#pattern-4b-working-indicator-customization).

During compaction, `∀` does not move. The status line shows the elapsed time and the cancel key. After compaction, Atomic shows one boundary line:

- `⚛ Context cleared · 182.0k tokens`, when no compactor model ran.
- `⚛ Context compacted · morph/morph-compactor · 182.0k → 21.4k tokens`, when a compactor model ran.

To see what Atomic compacted, press `Ctrl+O` or click the line. The details also show where the earlier conversation is in the session history.

### Interact with the transcript

When you read the transcript, you can use these pointer and scroll actions:

- **Expand or collapse one block:** Click an expandable block to toggle it. The other blocks do not change. Expandable blocks are tool calls, grouped summaries, `!` shell blocks, cards of finished agents, and compaction boundaries. To toggle all blocks at the same time, press `Ctrl+O`.
- **Examine grouped agent and task notices:** Two or more routine background notices can arrive one after the other. Examples are completed tasks, resumed subagents, informational Intercom messages, and healthy heartbeats.
  - Atomic shows these notices as one summary line, which updates when more notices arrive. The line counts each kind and shows the newest notice, for example `▸ 2 finished · 1 message — worker: All tests pass`.
  - When every notice is about resumed subagents, the line names each subagent by its Intercom name and says what woke it, for example `▸ 2 subagents resumed — reviewer-77aa11bb-1 (tester-2b3c4d5e-5), +1`. Each subagent counts once. To see the task that each one runs as, expand the line.
  - To list each notice in the order of arrival, click the summary line. To expand the full body of an item, click the item. To expand all items, press `Ctrl+O`.
  - Some notices always break the group and stay visible separately: failed tasks, Intercom questions that wait for a reply, delivery errors, interrupts, and alerts.
- **Follow tool calls that run together:** The agent can run `read`, `search`, or `find` calls one after the other. In subagent and task chats, this also applies to `bash` calls.
  - Atomic shows such calls as one summary row from the start of each call. The row updates in place, so the transcript does not jump. For example, it shows `Reading 3 files…` while a call runs and `Read 3 files` when all calls are complete.
  - A single call gets the same summary row.
  - Visible assistant text or thinking, a different kind of tool call, or a new message starts a new row.
  - A call that fails or moves to the background appears on its own.
  - To see each call, click the row or press `Ctrl+O`.
- **See images from reads:** A collapsed summary row does not show images. It names them, for example `Read 1 image` or `Read 2 files and 1 image`. To see the images, click the row or press `Ctrl+O`.
- **Click key hints:** You can click the key hints below the prompt, in dialogs, and in `/tasks`. A click does the action, and your draft does not change.
- **Scroll and return to the end:** To scroll, use your mouse wheel. If your terminal sends `Alt` with wheel events, hold `Alt+wheel` to scroll five times faster.
  - When you scroll up, the prompt of the current turn stays at the top. A pill above the editor shows `↓ jump to bottom · ctrl+end`. After new messages arrive, it shows `↓ N new messages · ctrl+end`.
  - To go to the end, click the pill or press `ctrl+end`.

For mouse selection, automatic copy, right-click paste, and paging shortcuts, see [Transcript scrolling and mouse](/keybindings#transcript-scrolling-and-mouse).

## Use editor features

The following table shows the most useful editor shortcuts:

| Task | How to do it |
| --- | --- |
| Reference a project file | Type `@` to fuzzy-search files. |
| Complete a path | Press `Tab`. |
| Browse or search the prompt history | For recent prompts, press `↑` or `↓`. To search past prompts, press `Ctrl+R`. A match goes into the editor, and Atomic does not send it. |
| Insert a newline | Press `Shift+Enter` or `Ctrl+J`. |
| Attach an image | Paste with `Cmd+V` (macOS), `Ctrl+V` (Linux, or tmux on macOS), or `Alt+V` or `Ctrl+V` (Windows and WSL). You can also drag the image into a terminal that supports it ([Terminal setup](/terminal-setup)). |
| Run a shell command and share its output with the model | Type `!COMMAND`. |
| Run a shell command on your machine without sharing the output | Type `!!COMMAND`. |
| Edit your prompt in an external editor | Press `Ctrl+G`. Atomic opens `externalEditor`, `$VISUAL`, or `$EDITOR`. If none is set, it opens `notepad` on Windows, or `nano` on macOS and Linux. |

Know these editor behaviors:

- **`@` file picker and completion:** The picker fuzzy-searches project files. It obeys `.gitignore` and skips `.git/`.
  - Paths that contain spaces get quotes automatically, for example `@"path with spaces"`.
  - If `fd` is not available, the picker shows the files of one directory only.
  - In the `@` and `/` menus, `Tab` completes the item and does not send it. `Enter` inserts an `@` path or runs a `/` command.
- **Prompt history (`↑`, `↓`, and `Ctrl+R`):** `↑` and `↓` move through a maximum of 100 recent prompts from the current run. They apply to the agent that you view. Consecutive duplicates show as one prompt. `Ctrl+R` searches saved prompts, newest first, and shows each match one time across the session.
  - For prompt templates and skills, for example `/skill:tdd edge cases`, `Ctrl+R` searches the **unexpanded command that you typed**, not the expanded text.
  - An extension can rewrite a prompt through the [`input` event](/extensions/events#input). In this case, `Ctrl+R` searches the rewritten text, and `↑` and `↓` show what you typed.
  - When you view a subagent, `Ctrl+R` searches the editor history of that subagent (100 entries), not the full session store.
  - To clear your search query, press `Esc` one time. To close the search, press `Esc` a second time. Your draft stays, and the agent continues. Do not type secrets directly into prompts.
- **Interactive shell commands (`!` and `!!`):** Only one `!` or `!!` command can run at a time. If you send a second command, Atomic shows a warning and puts your draft back in the editor.
  - Native Windows uses PowerShell: first `pwsh.exe`, then `powershell.exe`. For more information, see [Windows](/windows). Linux, macOS, and WSL use Bash.
  - Each command gets the aliases, functions, and `PATH` from the startup files of your shell, as in your terminal. For more information, see [Use your shell aliases, functions, and PATH](/shell-aliases).
  - Atomic also adds [`shellCommandPrefix`](/settings#shell) before each command. As a result, the prefix must use the syntax of your active shell.
  - To cancel a running command, press `Esc` or `Ctrl+C`.
  - When you view a subagent, `!` and `!!` are disabled. To go to `main`, press `←` on an empty prompt.
- **Double-Escape (`doubleEscapeAction`):** By default, two presses of `Esc` in 500 ms on an empty, idle editor open `/tree`. To change this action, set it to `"tree"`, `"fork"`, or `"none"` in [Settings](/settings#interface-and-display).
- **Suspend Atomic or open a subshell:** On macOS, Linux, and WSL, `Ctrl+Z` suspends Atomic, and `fg` resumes it. On native Windows, `Alt+Z` opens an interactive PowerShell subshell, and background tasks continue to run. To return to Atomic, type `exit`. On Windows, `Ctrl+Z` stays the undo key of the editor.

For all shortcuts and how to customize them, see [Keybindings](/keybindings).

## Type while Atomic starts {#startup-typing}

You do not have to wait for the startup to complete before you type. In interactive mode, typing and editing keys work immediately. `Enter`, command shortcuts, and mouse events wait until the session is ready.

<Tip>
A startup dialog can appear, for example the first-time setup, a project trust prompt, `--resume`, or the confirmation for a fork from a different project. The text that you typed waits as a draft. It never sends itself, and it never answers the dialog for you. After the startup is complete, examine the draft and press `Enter`.
</Tip>

## Run everyday slash commands

To open command completion, type `/` in the editor. [Extensions](/extensions) can register custom commands. [Skills](/skills) run as `/skill:SKILL_NAME`. [Prompt templates](/prompt-templates) expand as `/TEMPLATE_NAME`.

A command that takes no arguments runs only when you enter it alone. If you add more text, Atomic sends the line to the model as a usual message.

When you view a subagent, the target of a command depends on its type:

- Built-in commands go to `main`. Atomic asks you to confirm destructive actions, and it refuses `/model` and `/thinking`. `/copy` copies the last reply of the subagent that you view.
- Skills, templates, and user or project extension commands go to the subagent that you view.

The following table shows the commands that you use most frequently:

| Command | What it does |
| --- | --- |
| `/login [PROVIDER_ID]` | Signs in with a subscription or an OAuth account, or saves an API key ([Authenticate a provider](/getting-started/authentication)). |
| `/usage` | Shows the [subscription usage](/guides/subscription-usage) of your signed-in accounts. A running reply continues. |
| `/logout [PROVIDER_ID]` | Removes saved credentials from `~/.atomic/agent/auth.json`. Environment variables and `models.json` do not change. |
| `/model [PROVIDER/MODEL]` | Changes the model and saves it as your startup default ([Choose a model](/models/choose-a-model)). An exact match changes the model immediately. Other text filters the picker. In the picker, `←` and `→` change the effort, and `Tab` toggles between scoped models and all models. |
| `/thinking [LEVEL]` | Sets the thinking level and saves it as your startup default. Atomic refuses levels that the active model does not support. |
| `/scoped-models` | Enables, disables, and reorders the models for `Ctrl+P` cycling ([`enabledModels`](/settings#enabledmodels)). |
| `/settings` | Changes the [theme](/themes), the delivery mode, the transport, and other [settings](/settings). Type to search. Press `Enter` or `Space` to toggle a setting or open a picker. `Esc` clears the search first, then closes the view. |
| `/resume [SESSION_ID]` | Opens a session by exact ID or by a unique 8-hex prefix. With no ID, it shows the saved sessions. |
| `/new` | Starts a new session. |
| `/name [SESSION_NAME]` | Sets the display name of the session. With no name, it shows the current name. If the session has no name, it shows `Usage: /name <name>`. |
| `/session [snapshot]` | Shows the session ID, the name, token and cache usage, and the cost for each model. With `snapshot`, it shows the [worktree snapshots](/worktree-snapshots) and diffs. |
| `/tools` | Shows the active [tools](/tools), and why other tools are disabled. |
| `/tasks [TASK_ID]` | Shows the [background tasks](/background-tasks) (subagents and shells), or opens one task by ID. |
| `/tree` | Shows the session tree. You can branch from an earlier turn. |
| `/fork` | Starts a new session that branches from an earlier user message. |
| `/clone` | Copies the active branch into a new session. |
| `/compact [INSTRUCTIONS]` | Clears or compacts the context window. The session must have a minimum of two messages. This command takes control of an active automatic compaction. |
| `/copy` | Copies the last assistant message of the agent that you view to your clipboard. |
| `/export [OUTPUT_PATH]` | Exports the session to HTML or to JSONL. For details, see [Export and share sessions](#exporting-and-sharing-sessions). |
| `/import EXPORT_FILE` | Imports an exported `.jsonl` session. Atomic asks you to confirm before it replaces the current session. |
| `/share` | Uploads `session.jsonl` as a secret GitHub gist with `gh`. It shows the viewer URL and the gist URL. |
| `/trust` | Saves a [project trust](/security) decision. To apply a changed decision to the current session, restart Atomic. |
| `/reload` | Loads keybindings, extensions, skills, prompts, themes, context files, `settings.json`, and `models.json` again. Atomic refuses it while a reply streams or while compaction runs. |
| `/hotkeys` | Shows frequent editor, app, and extension shortcuts. For shortcuts that apply to the current view, press `?` on an empty prompt or in a picker. |
| `/exit`, `/quit` | Exits Atomic. |

The built-in integrations of Atomic also register these commands:

- `/agents`: see [Run subagents](/subagents).
- `/mcp`: see [MCP servers](/mcp-servers).
- `/intercom`: see [Coordinate sessions with Intercom](/intercom).
- `/llama`: see [Local models with llama.cpp](/llama-cpp).
- `/curator`, `/websearch`, `/search`, and `/google-account`: see [Web access](/web-access).

For all commands and their exact parsing rules, see [Slash commands](/slash-commands).

## Queue and interrupt messages {#message-queue}

Your terminal stays responsive while the session runs ([How Atomic works](/how-atomic-works)). As a result, you can continue to type, steer a turn, queue follow-ups, or cancel work during a stream.

The same shortcuts work on `main` and when you view a subagent. The only difference is `Esc`: it pauses a subagent that you view, and it interrupts `main`.

| Goal | macOS and Linux | Windows and WSL | Effect |
| --- | --- | --- | --- |
| Queue a steering message | `Enter` | `Enter` | Runs after the current turn completes its tool calls. |
| Queue a follow-up message | `Alt+Enter` | `Ctrl+Q` | Runs after the agent completes all current work. |
| Abort and restore the queue | `Esc` | `Esc` | Aborts active or queued work, and moves queued messages back into the editor. Atomic then pauses until your next usual message. |
| Clear, interrupt, or exit | `Ctrl+C` | `Ctrl+C` | First clears the editor text. On an empty editor, aborts work and keeps queued messages in order. Two presses in 0.8 s while idle exit Atomic. |
| Get queued messages back | `Alt+Up` | `Alt+Q` | Puts queued messages back in the editor. Active work continues, and a pause stays. |

All steering messages that you queue before the current tool calls are complete go into the next request of the agent. They go in the order that you sent them. To send them one request at a time, set `steeringMode` to `"one-at-a-time"`. Steering messages always run before follow-ups, in the order that you sent them. Both run before queued background notices, such as task completions or Intercom messages. As a result, a large backlog of notices never delays what you typed.

The agent reads a maximum of 25 notices from a backlog in each turn. As a result, a message that you send while the agent reads a backlog waits for that one turn only. During compaction or a retry wait, Atomic queues messages, templates, and skills in order until the compaction is complete or cancelled. Commands that are not prompts, such as `/settings`, `/tasks`, and `/model`, run immediately.

An interrupt keeps only the messages that still wait in the queue. A message that the agent started stays in the transcript. If an interrupt cancels its reply before output arrives, Atomic closes the message correctly, so it does not stay incomplete.

On Windows and WSL, follow-up queueing uses `Ctrl+Q`, and dequeue uses `Alt+Q`. These keys prevent a conflict with the fullscreen toggle of Windows Terminal (`Alt+Enter`). To configure the delivery rules, use `steeringMode` and `followUpMode` in [Settings](/settings#message-delivery).

### Interrupt grace period and manual recovery

A usual interrupt asks the active work to stop correctly. Pending tool calls cancel immediately. A running tool call has **10 seconds** to complete. To change this time, set [`ATOMIC_TOOL_ABORT_GRACE_MS`](/environment-variables#diagnostics-and-performance). After this time, the turn continues with an abort notice and ignores late output from that call.

<Note>
**Recover a dialog or a session that does not respond:** If a custom extension dialog stops responding, `Ctrl+C` closes it. If the session process stops responding, `Ctrl+C` restarts the session process. This also applies when a cancel or a queue clear waits for more than one second. Recovery never starts automatically. Before you do an interrupted action again, check `/tasks` and the transcript.
</Note>

If a send fails, Atomic puts your unsent text, also pasted content, back in the editor. The restored text comes before the text that you typed while Atomic tried to send it. Later queued messages stay in order. For more information, see [Application keybindings](/keybindings#application).

## Sessions and project instructions

By default, Atomic saves sessions automatically in `~/.atomic/workflows/journal.sqlite`. You can also select JSONL directories or shared PostgreSQL session storage. To resume from the shell, use one of these commands:

- `atomic -c`
- `atomic -r`
- `atomic --session SESSION_ID`
- `atomic --fork SESSION_ID`
- `atomic --name "SESSION_NAME"`
- `atomic --import EXPORT_FILE`

To run without a saved session, use `atomic --no-session`. For more information, see [Manage sessions](/sessions), [Manage context and compaction](/compaction), and [CLI session options](/reference/cli#session-options).

In trusted projects, Atomic loads project instructions (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md`) automatically. Atomic also supports `SYSTEM.md` and `APPEND_SYSTEM.md`. For more information, see [Add project instructions](/getting-started/project-instructions). To disable project instructions for one run, use `--no-context-files` (`-nc`).

To search or read earlier sessions from a conversation, use `history://`. For more information, see [Recall earlier work](/sessions#recalling-earlier-work).

## Export and share sessions {#exporting-and-sharing-sessions}

Use these commands to export, import, or share saved sessions:

- **Export to HTML or JSONL:** Run `/export [OUTPUT_PATH]`.
  - With no filename, Atomic writes `atomic-session-SESSION_ID.html` in the current directory. On JSONL stores, the name comes from the JSONL file: `atomic-session-FILE_NAME.html`.
  - To export the active branch as JSONL, give a path that ends in `.jsonl`. The extension is not case-sensitive.
  - If a path contains spaces, put it in matching quotes (`"..."` or `'...'`).
  - In the exported HTML, use these keys: `T` toggles thinking blocks, `O` toggles tool output, and `H` shows hidden custom messages.
- **Import a JSONL export:** Run `/import EXPORT_FILE`. Atomic asks you to confirm before it replaces the current session.
- **Share with `/share`:** This command exports a copy of the session as `session.jsonl`. The copy does not contain worktree snapshot contents or large blobs of tool output. Atomic uploads the copy as a secret GitHub gist with `gh`. Then it shows two URLs:
  - **`Share URL`:** Opens the gist in `https://bastani.ai/session/`. To use a different viewer, set [`ATOMIC_SHARE_VIEWER_URL`](/environment-variables).
  - **`Gist`:** The raw GitHub gist URL.

`/share` needs the GitHub CLI (`gh`). `gh` must be installed and signed in (`gh auth login`). To cancel during the upload, press `Esc` or `Ctrl+C`.

<Warning>
Exported and shared sessions are sensitive. Transcripts can contain source code, file paths, and credentials. Examine a session before you share it. All persons who have the link can see the session.
</Warning>

## Troubleshoot interactive mode

If interactive mode does not work as you expect, examine these frequent problems:

- **`!` and `!!` commands are disabled:** You view the transcript of a subagent. Press `←` on an empty prompt to go to `main`. Then run the command.
- **Atomic refuses `/reload`:** Atomic blocks `/reload` while a reply streams or while compaction runs. Wait until the turn is complete, or press `Esc`. Then run `/reload`.
- **`Alt+Enter` toggles fullscreen in Windows Terminal:** On Windows and WSL, use `Ctrl+Q` to queue a follow-up. Use `Alt+Q` to get queued messages back.
- **A session or an extension dialog stops responding:** Press `Ctrl+C`. This closes a stuck extension dialog, or restarts a session process that stopped. Then check `/tasks` before you try again.

## Next steps

<Columns cols={2}>
  <Card title="CLI reference" href="/reference/cli">
    All flags, subcommands, model-matching rules, and exit codes.
  </Card>
  <Card title="Slash commands" href="/slash-commands">
    The complete list of built-in slash commands and the slash commands of bundled extensions.
  </Card>
  <Card title="Keybindings" href="/keybindings">
    All keyboard shortcuts, picker controls, and custom keybindings.
  </Card>
  <Card title="How Atomic works" href="/how-atomic-works">
    The model of the turn loop, the responsive UI, and context assembly.
  </Card>
</Columns>
