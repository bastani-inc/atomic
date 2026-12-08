---
title: "Use Atomic in the terminal"
sidebarTitle: "Use interactive mode"
description: "Use Atomic's fullscreen terminal interface, editor shortcuts, slash commands, message queue, and session export tools."
---

This guide covers everyday coding in Atomic's fullscreen terminal interface: editor shortcuts, `@` file references, `!` shell commands, slash commands, message queueing, and exporting or sharing sessions. For a conceptual overview, see [How Atomic works](/how-atomic-works). For every flag and subcommand, see [CLI reference](/reference/cli).

## Before you begin

Complete [Install Atomic](/getting-started/installation) and [Authenticate a provider](/getting-started/authentication).

## First-time setup

On a fresh install (when `ATOMIC_CODING_AGENT_DIR` is unset and `~/.atomic/agent/settings.json` doesn't exist yet), interactive mode shows a two-step **First-Time Setup** screen before the editor:

1. **Choose a theme:** Pick **Dark**, **Light**, or **System** (matching your detected terminal appearance, with live preview as you move through options).
2. **Choose an analytics preference:** Opt in or out of anonymous usage analytics. Atomic stores your choice and a local random tracking ID in `settings.json`; it doesn't transmit analytics data.

Move with `↑` and `↓` (or `j` and `k`), confirm with `Enter`, or press `Esc` or `Ctrl+C` to skip setup without writing `settings.json`.

## Understand the screen layout

Atomic divides the terminal into four areas:

- **Startup header:** Key shortcuts plus lists of loaded context files, prompt templates, skills, and extensions. Press `Ctrl+O` to expand source paths. Custom themes don't appear here; pick them in `/settings`.
- **Transcript:** Your messages, assistant replies, tool calls, tool results, notices, errors, and extension UI.
- **Editor:** The prompt box where you type. Its border color shows the active thinking level.
- **Footer:** Token usage, cache usage, cost, and context usage sit above the editor. Below it, Atomic shows the active model, thinking level, working directory, Git branch, and session name while idle—or the interrupt hint while working (`esc to interrupt` on `main`, `esc to pause` while viewing a subagent).

When background subagents run, the [agent panel](/background-tasks#the-agent-panel) appears below the footer. Select a subagent to swap the transcript and send prompts directly to it. On an empty prompt:

- Press `↓` to focus the agent panel.
- Press `←` while viewing a subagent to return to `main`.
- Press `Ctrl+X Ctrl+K` twice within 3 seconds to stop all background work.
- Press `?` to see active shortcuts.

Built-in overlays such as `/settings`, `/model`, or custom extension views replace the editor temporarily while open.

### Startup animation and working indicator

The startup animation introduces Atomic on launch; press any key (including `Ctrl+C`) to skip straight to the prompt. Set `quietStartup` to `true` to hide it, or `"header"` to keep it. Non-TTY runs, Apple `Terminal.app`, and `ATOMIC_REDUCED_MOTION=1` skip animation and show the static mark.

To disable terminal colors and text styles (bold, italic, dim, underline, inverse, strikethrough), set `NO_COLOR` (to any value, including an empty string) or `FORCE_COLOR=0` / `FORCE_COLOR=false`. Setting `FORCE_COLOR` to `1`, `2`, `3`, `true`, or `""` forces color output.

While the agent works, `∀` pulses beside a status line showing elapsed time and output tokens. A new run resets the meter; steering keeps the current meter. Retry, fallback, compaction, cancellation, and error notices take priority, and approval prompts hide ordinary status text. Extensions can [customize the working indicator](/tui#pattern-4b-working-indicator-customization).

During compaction, `∀` stays still with elapsed time and the cancel key. Afterward, Atomic shows one boundary line—`⚛ Context cleared · 182.0k tokens`, or `⚛ Context compacted · morph/morph-compactor · 182.0k → 21.4k tokens` when a compactor model ran. Press `Ctrl+O` (or click the line) to inspect what was compacted and where the earlier conversation lives in session history.

### Interact with the transcript

Use these pointer and scroll interactions while reading the transcript:

- **Expand or collapse one block:** Click any expandable block (tool calls, grouped summaries, `!` shell blocks, finished-agent cards, or compaction boundaries) to toggle it without changing other blocks. Press `Ctrl+O` to toggle all blocks at once.
- **Inspect grouped agent and task notices:** When two or more routine background notices arrive back to back (completed tasks, resumed subagents, informational Intercom messages, or healthy heartbeats), Atomic folds them into one summary line with per-kind counts and the latest headline, updating it in place as more arrive. Click the summary line to list each notice in arrival order, then click any item to expand its full body, or press `Ctrl+O` to expand every item. Failed tasks, Intercom questions awaiting a reply, delivery errors, interrupts, and alerts always break the group and stay visible on their own.
- **Follow tool calls that run together:** When the agent runs `read`, `search`, or `find` calls back to back (and `bash` calls in subagent and task chats), Atomic draws them as one summary row from the moment each call starts. The row updates in place, such as `Reading 3 files…` while a call runs and `Read 3 files` once all finish, so the transcript doesn't jump. A single call gets the same one-row summary. Visible assistant text or thinking, another kind of tool call, or a new message starts a new row. A call that fails or moves to the background appears on its own. Click the row or press `Ctrl+O` to see each call.
- **See images from reads:** A collapsed summary row doesn't draw images. It names them instead, such as `Read 1 image` or `Read 2 files and 1 image`. Click the row or press `Ctrl+O` to see them.
- **Click key hints:** Click key hints below the prompt, in dialogs, or in `/tasks` to trigger that action without losing your draft.
- **Scroll and jump back:** Scroll with your mouse wheel, or hold `Alt+wheel` to scroll five times faster when your terminal forwards `Alt` with wheel events. While scrolled up, the current turn's prompt stays pinned at the top, and a pill above the editor reads `↓ jump to bottom · ctrl+end`, or `↓ N new messages · ctrl+end` after messages arrive. Click the pill or press `ctrl+end` to return to the end.

See [Transcript scrolling and mouse](/keybindings#transcript-scrolling-and-mouse) for mouse selection, auto-copy, right-click paste, and paging shortcuts.

## Use editor features

The following table summarizes the most useful editor shortcuts:

| Task | How to do it |
| --- | --- |
| Reference a project file | Type `@` to fuzzy-search files |
| Complete a path | Press `Tab` |
| Browse or search prompt history | Press `↑` / `↓` for recent prompts; press `Ctrl+R` to search past prompts and insert a match without sending |
| Insert a newline | Press `Shift+Enter` or `Ctrl+J` |
| Attach an image | Paste with `Cmd+V` (macOS), `Ctrl+V` (Linux or tmux on macOS), or `Alt+V` / `Ctrl+V` (Windows and WSL), or drag into supported terminals ([Terminal setup](/terminal-setup)) |
| Run a shell command and share its output with the model | Type `!COMMAND` |
| Run a shell command locally without sharing output | Type `!!COMMAND` |
| Edit your prompt in an external editor | Press `Ctrl+G` (opens `externalEditor`, `$VISUAL`, or `$EDITOR`; falls back to `notepad` on Windows or `nano` on macOS and Linux) |

Key editor behaviors to know:

- **`@` file picker and completion:** Fuzzy-searches project files while respecting `.gitignore` and skipping `.git/`. Paths containing spaces wrap in quotes automatically (for example `@"path with spaces"`). If `fd` isn't available, the picker falls back to single-directory listing. In `@` and `/` menus, `Tab` completes without sending and `Enter` inserts an `@` path or runs a `/` command.
- **Prompt history (`↑` / `↓` and `Ctrl+R`):** `↑` and `↓` step through up to 100 recent prompts from the current run (collapsing consecutive duplicates) for whichever agent you view. `Ctrl+R` searches saved prompts newest first and deduplicates matches across the session:
  - For prompt templates and skills (for example `/skill:tdd edge cases`), `Ctrl+R` searches the **unexpanded command you typed** rather than the expanded text.
  - If an extension rewrites a prompt through the [`input` event](/extensions/events#input), `Ctrl+R` searches the rewritten text while `↑` and `↓` step through what you typed.
  - While viewing a subagent, `Ctrl+R` searches that subagent's 100-entry editor history instead of the full session store.
  - Press `Esc` once to clear your search query, and a second time to close search without losing your draft or interrupting the agent. Avoid typing secrets directly into prompts.
- **Interactive shell commands (`!` and `!!`):** Only one `!` or `!!` command can run at a time; submitting another warns and restores your draft. Native Windows uses PowerShell (`pwsh.exe`, then `powershell.exe`; see [Windows](/windows)), while Linux, macOS, and WSL use Bash. Each command gets the aliases, functions, and `PATH` from your shell's startup files, as in your terminal (see [Use your shell aliases, functions, and PATH](/shell-aliases)). Atomic also adds [`shellCommandPrefix`](/settings#shell) before each command, so match your active shell's syntax. Press `Esc` or `Ctrl+C` to cancel a running command. `!` and `!!` are disabled while viewing a subagent; press `←` on an empty prompt to return to `main`.
- **Double-Escape (`doubleEscapeAction`):** Pressing `Esc` twice within 500 ms on an empty, idle editor opens `/tree` by default. Change it to `"tree"`, `"fork"`, or `"none"` in [Settings](/settings#interface-and-display).
- **Suspend or open a subshell:** On macOS, Linux, and WSL, `Ctrl+Z` suspends Atomic and `fg` resumes it. On native Windows, `Alt+Z` opens an interactive PowerShell subshell while background tasks keep running (type `exit` to return), keeping `Ctrl+Z` for editor undo.

See [Keybindings](/keybindings) for all shortcuts and customization.

## Type while Atomic starts {#startup-typing}

You don't need to wait for startup to finish before typing. In interactive mode, typing and editing keys work right away while `Enter`, command shortcuts, and mouse events wait until the session is ready.

<Tip>
If a startup dialog appears (such as first-time setup, a project trust prompt, `--resume`, or a cross-project fork confirmation), text you typed waits as a draft and never auto-submits or answers the dialog for you. Review the draft and press `Enter` after startup finishes.
</Tip>

## Run everyday slash commands

Type `/` in the editor to open command completion. [Extensions](/extensions) can register custom commands, [skills](/skills) run as `/skill:SKILL_NAME`, and [prompt templates](/prompt-templates) expand as `/TEMPLATE_NAME`.

Commands that take no arguments run only when entered by themselves; adding extra text sends the line to the model as a regular message. While viewing a subagent, built-in commands target `main` (confirming destructive actions, refusing `/model` and `/thinking`, and using `/copy` for the viewed subagent's last reply), while skills, templates, and user or project extension commands target the viewed subagent.

The following table lists the everyday commands you use most often:

| Command | What it does |
| --- | --- |
| `/login [PROVIDER_ID]` | Sign in with a subscription or OAuth account, or save an API key ([Authenticate a provider](/getting-started/authentication)) |
| `/usage` | Check [subscription usage](/guides/subscription-usage) across signed-in accounts without interrupting a running reply |
| `/logout [PROVIDER_ID]` | Remove saved credentials from `~/.atomic/agent/auth.json` (leaves environment variables and `models.json` untouched) |
| `/model [PROVIDER/MODEL]` | Switch models and save your startup default ([Choose a model](/models/choose-a-model)); exact matches switch immediately, and other text pre-filters the picker (`←`/`→` adjust effort, `Tab` toggles scoped or all models) |
| `/thinking [LEVEL]` | Set the thinking level and save your startup default (rejects levels unsupported by the active model) |
| `/scoped-models` | Enable, disable, and reorder models for `Ctrl+P` cycling ([`enabledModels`](/settings#enabledmodels)) |
| `/settings` | Change [theme](/themes), delivery mode, transport, and other [settings](/settings); type to search, press `Enter` or `Space` to toggle or open pickers, and `Esc` clears search before closing |
| `/resume [SESSION_ID]` | Open a session by exact ID or unique 8-hex prefix, or browse saved sessions when omitted |
| `/new` | Start a new session |
| `/name [SESSION_NAME]` | Set the session display name, or print the current name when omitted (warns `Usage: /name <name>` if unnamed) |
| `/session [snapshot]` | Show session ID, name, token and cache usage, and per-model cost; pass `snapshot` to inspect [worktree snapshots](/worktree-snapshots) and diffs |
| `/tools` | Show active [tools](/tools) and why other tools are disabled |
| `/tasks [TASK_ID]` | Inspect [background tasks](/background-tasks) (subagents and shells), or open one task by ID |
| `/tree` | Browse the session tree and branch from any earlier turn |
| `/fork` | Start a new session branching from an earlier user message |
| `/clone` | Copy the active branch into a new session |
| `/compact [INSTRUCTIONS]` | Clear or compact the context window (requires at least two messages; takes over an active auto-compaction) |
| `/copy` | Copy the viewed agent's last assistant message to your clipboard |
| `/export [OUTPUT_PATH]` | Export to HTML (`atomic-session-SESSION_ID.html` in the current directory by default, or named after the JSONL file on JSONL stores), or export to JSONL when `OUTPUT_PATH` ends in `.jsonl` |
| `/import EXPORT_FILE` | Import an exported `.jsonl` session (asks for confirmation before replacing the current session) |
| `/share` | Upload `session.jsonl` as a secret GitHub gist using `gh` and print both viewer and gist URLs |
| `/trust` | Save a [project trust](/security) decision (restart Atomic for a changed decision to apply to the current session) |
| `/reload` | Reload keybindings, extensions, skills, prompts, themes, context files, `settings.json`, and `models.json` (refused while streaming or compacting) |
| `/hotkeys` | Show common editor, app, and extension shortcuts (press `?` on an empty prompt or picker for contextual shortcuts) |
| `/exit`, `/quit` | Exit Atomic |

Atomic's built-in integrations also register `/agents` ([Run subagents](/subagents)), `/mcp` ([MCP servers](/mcp-servers)), `/intercom` ([Coordinate sessions with Intercom](/intercom)), `/llama` ([Local models with llama.cpp](/llama-cpp)), and `/curator`, `/websearch`, `/search`, `/google-account` ([Web access](/web-access)).

For every command and its exact parsing rules, see [Slash commands](/slash-commands).

## Queue and interrupt messages {#message-queue}

Because your terminal stays responsive while the session runs ([How Atomic works](/how-atomic-works)), you can keep typing, steer a turn, queue follow-ups, or cancel work mid-stream.

The same shortcuts work on `main` and while viewing a subagent, except `Esc` pauses a viewed subagent instead of interrupting `main`:

| Goal | macOS / Linux | Windows / WSL | Effect |
| --- | --- | --- | --- |
| Queue a steering message | `Enter` | `Enter` | Runs after the current turn finishes its tool calls |
| Queue a follow-up message | `Alt+Enter` | `Ctrl+Q` | Runs after the agent finishes all current work |
| Abort and restore queue | `Esc` | `Esc` | Aborts active or queued work, moves queued messages back into the editor, and pauses until your next ordinary message |
| Clear, interrupt, or exit | `Ctrl+C` | `Ctrl+C` | Clears editor text first; on an empty editor aborts work and holds queued messages in order; pressing twice within 0.8 s while idle exits |
| Pull queued messages back | `Alt+Up` | `Alt+Q` | Returns queued messages to the editor without aborting active work or unpausing |

Every steering message you queue before the current tool calls finish goes into the agent's next request, in the order you sent them. To send them one request at a time instead, set `steeringMode` to `"one-at-a-time"`. Steering messages always run ahead of follow-ups in submission order, and both run ahead of queued background notices (such as task completions or Intercom messages) so a busy backlog never delays what you typed.

The agent reads a backlog of notices at most 25 per turn, so a message you send while it reads one waits for that turn only. Messages, templates, and skills submitted during compaction or retry waits queue in order until compaction ends or is cancelled, while non-prompt commands such as `/settings`, `/tasks`, and `/model` run right away.

Interrupts hold only messages still waiting in the queue. A message the agent already started stays in the transcript; if an interrupt cancels its reply before any output arrives, Atomic closes it cleanly instead of stranding it.

On Windows and WSL, follow-up queueing uses `Ctrl+Q` and dequeue uses `Alt+Q` to avoid Windows Terminal's `Alt+Enter` fullscreen toggle. Configure delivery rules with `steeringMode` and `followUpMode` in [Settings](/settings#message-delivery).

### Interrupt grace period and manual recovery

A normal interrupt asks active work to stop cleanly. Pending tool calls cancel right away. If a running tool call doesn't finish within **10 seconds** (override with [`ATOMIC_TOOL_ABORT_GRACE_MS`](/environment-variables#diagnostics-and-performance)), the turn moves on with an abort notice and ignores late output from that call.

<Note>
**Recover a stuck dialog or session with `Ctrl+C`:** If a custom extension dialog stops responding, `Ctrl+C` closes it. If the session process stops answering—or a cancel or queue-clear stalls for more than one second—`Ctrl+C` restarts the session process. Recovery never triggers automatically. Check `/tasks` and the transcript before repeating an interrupted action.
</Note>

If sending fails, Atomic restores your unsent text (including pasted content) ahead of anything typed meanwhile and keeps later queued messages in order. See [Application keybindings](/keybindings#application).

## Sessions and project instructions

Atomic saves sessions automatically in `~/.atomic/workflows/journal.sqlite` by default, with opt-in JSONL directories and shared PostgreSQL session storage. Resume from the shell with `atomic -c`, `atomic -r`, `atomic --session SESSION_ID`, `atomic --fork SESSION_ID`, `atomic --name "SESSION_NAME"`, `atomic --import EXPORT_FILE`, or run ephemerally with `atomic --no-session`. See [Manage sessions](/sessions), [Manage context and compaction](/compaction), and [CLI session options](/reference/cli#session-options).

Atomic loads project instructions (`AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md`) automatically for trusted projects and supports `SYSTEM.md` and `APPEND_SYSTEM.md`. See [Add project instructions](/getting-started/project-instructions) or disable them for one run with `--no-context-files` (`-nc`).

To search or read earlier sessions from inside a conversation, use `history://`. See [Recall earlier work](/sessions#recalling-earlier-work).

## Export and share sessions {#exporting-and-sharing-sessions}

Use these commands to export, import, or share saved sessions:

- **Export to HTML or JSONL:** Run `/export [OUTPUT_PATH]`. Without a filename, Atomic writes `atomic-session-SESSION_ID.html` in the current directory (or `atomic-session-FILE_NAME.html`, named after the JSONL file, on JSONL stores). Pass a path ending in `.jsonl` (case-insensitive) to export the active branch as JSONL. Wrap paths containing spaces in matching quotes (`"..."` or `'...'`). In exported HTML, press `T` to toggle thinking blocks, `O` to toggle tool output, and `H` to show hidden custom messages.
- **Import a JSONL export:** Run `/import EXPORT_FILE`. Atomic asks for confirmation before replacing the current session.
- **Share with `/share`:** Exports a copy of the session as `session.jsonl` (stripping worktree snapshot contents and large tool-output blobs), uploads it as a secret GitHub gist with `gh`, and prints both:
  - **`Share URL`:** Opens the gist in `https://bastani.ai/session/` (override with [`ATOMIC_SHARE_VIEWER_URL`](/environment-variables)).
  - **`Gist`:** The raw GitHub gist URL.

`/share` requires the GitHub CLI (`gh`) installed and signed in (`gh auth login`). Press `Esc` or `Ctrl+C` during upload to cancel.

<Warning>
Treat exported and shared sessions as sensitive. Transcripts can include source code, file paths, and credentials—review a session before sharing it with anyone who has the link.
</Warning>

## Troubleshoot interactive mode

Check these common fixes if interactive mode behaves unexpectedly:

- **`!` and `!!` commands are disabled:** You are viewing a subagent transcript. Press `←` on an empty prompt to return to `main`, then run the command.
- **`/reload` is refused:** Atomic blocks `/reload` while a reply is streaming or compacting. Wait for the turn to settle or press `Esc`, then run `/reload`.
- **`Alt+Enter` toggles fullscreen on Windows Terminal:** Use `Ctrl+Q` to queue a follow-up and `Alt+Q` to pull queued messages back on Windows and WSL.
- **Session or extension dialog stops responding:** Press `Ctrl+C` to close a stuck extension dialog or restart a stalled session process, then check `/tasks` before retrying.

## Next steps

<Columns cols={2}>
  <Card title="CLI reference" href="/reference/cli">
    Every flag, subcommand, model-matching rule, and exit code.
  </Card>
  <Card title="Slash commands" href="/slash-commands">
    Complete list of built-in and bundled extension slash commands.
  </Card>
  <Card title="Keybindings" href="/keybindings">
    All keyboard shortcuts, picker controls, and custom keybindings.
  </Card>
  <Card title="How Atomic works" href="/how-atomic-works">
    Mental model of the turn loop, responsive UI, and context assembly.
  </Card>
</Columns>
