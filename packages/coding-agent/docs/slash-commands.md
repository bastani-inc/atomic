---
title: "Slash commands"
sidebarTitle: "Slash commands"
description: "Reference for built-in slash commands, bundled extension commands, argument parsing, subagent view routing, and collision numbering."
---

This reference is for developers who use the interactive terminal user interface (TUI) of Atomic. It lists these items:

- The 27 core built-in slash commands.
- The eight bundled extension commands.
- The unlisted `/debug` command.
- Argument parsing rules.
- Subagent view routing.

For custom commands, see [Prompt templates](/prompt-templates), [Skills](/skills), or [Extension API reference](/extensions/api-reference).

To see the commands that are available in your active session, type `/` in the prompt editor, and filter with autocomplete. After you add or edit extensions, skills, prompt templates, or themes on disk, run `/reload`. Atomic then loads the changes, and you do not have to restart.

## Models and authentication

The following table lists slash commands for switching models, setting thinking effort, and managing provider accounts:

| Command | Arguments | Description |
| --- | --- | --- |
| `/model` | `[<provider/model>]` | Opens the model selector, switches directly on an exact match, or pre-filters the selector. Inside the selector, press `←` or `→` to adjust thinking effort on reasoning models, and press `Tab` to switch between scoped and all models. |
| `/thinking` | `[<level>]` | Opens the thinking-level selector, or sets and saves a level directly (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`). |
| `/scoped-models` | None (bare only) | Opens the selector to enable or disable models included in `Ctrl+P` and `Shift+Ctrl+P` quick cycling. |
| `/login` | `[<provider>]` | Configures subscription, account, or API-key authentication. Passing a provider jumps straight to sign-in, opens the method chooser, or filters the provider list. |
| `/usage` | None (bare only) | Shows [subscription usage](/guides/subscription-usage) for your signed-in subscription accounts without interrupting a reply. Press `m` to open **Manage usage** when shown, `r` to refresh, or `Esc` to close. |
| `/logout` | `[<provider>]` | Removes stored credentials from `~/.atomic/agent/auth.json` (and legacy `~/.pi/agent/auth.json`). Does not clear environment variables, CLI flags, or `models.json` keys. |

## Sessions and context

The following table lists slash commands for starting, switching, branching, inspecting, and compacting sessions:

| Command | Arguments | Description |
| --- | --- | --- |
| `/new` | None (bare only) | Starts a fresh empty session in the current working directory. |
| `/resume` | `[session-id]` | Opens the session picker, or switches directly by exact session ID or unique 8-character hex prefix. |
| `/name` | `[<name>]` | Sets the session display name shown in `/resume` and `/session`. When run bare, prints the saved name if set, or warns `Usage: /name <name>` if unnamed. |
| `/session` | `[snapshot]` | When bare, shows the session name (if set), session storage location, ID, message and token counts, cache hit rate, wasted cache cost, and total and per-model cost breakdown. Running `/session snapshot` lists recorded [worktree snapshots](/worktree-snapshots), diffs them against the current tree, and shows last-resume timings. |
| `/tree` | None (bare only) | Opens the session tree to inspect history and switch branches without losing previous turns. In a [snapshot worktree](/worktree-snapshots#restore-files-from-a-point), it offers to restore that point's files too. |
| `/fork` | None (bare only) | Lets you pick an earlier user message and start a new session branched from that point. In a [snapshot worktree](/worktree-snapshots#restore-files-from-a-point), it offers to restore that point's files too. |
| `/clone` | None (bare only) | Duplicates the active session at its current position into a new session. |
| `/compact` | `[instructions]` | Compacts the active context window with optional focus instructions. Takes over automatic compaction if one is running, and warns `Nothing to compact (no messages yet)` when fewer than two messages exist. See [Context and compaction](/compaction). |

## Export and sharing

The following table lists slash commands for copying assistant output, exporting or importing sessions, and sharing transcripts:

| Command | Arguments | Description |
| --- | --- | --- |
| `/copy` | None (bare only) | Copies the last assistant message (or the viewed subagent's last assistant message) to the clipboard. |
| `/export` | `[<path>]` | Exports the active session. Defaults to `atomic-session-<sessionId>.html` in the current working directory (for JSONL directory stores, uses the session file's base name instead of the session ID), or exports JSON Lines (JSONL) when `<path>` ends in `.jsonl`. Wrap paths containing spaces in single or double quotes; Atomic ignores extra tokens after the first path. |
| `/import` | `<path.jsonl>` | Prompts for confirmation, then imports and switches to a JSONL session while preserving its ID and working directory. Wrap paths containing spaces in quotes; Atomic ignores extra tokens after the first path. |
| `/share` | None (bare only) | Exports the session as `session.jsonl` and uploads it as a secret GitHub gist (`gh gist create --public=false`), printing both the web viewer URL (`Share URL:`) and raw `Gist:` URL. Requires GitHub CLI (`gh`) installed and authenticated with `gh auth login`. Press `Esc` or `Ctrl+C` to cancel while uploading. |

<Warning>
**Review sessions before exporting or sharing.** Exported files and shared gists can include prompts, tool arguments, command output, file contents, and any secrets that appeared during the conversation.
</Warning>

## Runtime, tasks, and workspace

The following table lists slash commands for settings, tools, background tasks, project trust, hotkeys, and exiting:

| Command | Arguments | Description |
| --- | --- | --- |
| `/settings` | None (bare only) | Opens the interactive settings menu. |
| `/tools` | None (bare only) | Lists active tools, inactive tools with reasons, missing helper binaries, and which Git binary Atomic uses. |
| `/tasks` | `[<task-id>]` | Opens the [background task inspector](/background-tasks) for running and completed subagents and shells, or jumps directly to a specific task ID. |
| `/trust` | None (bare only) | Opens the project trust selector and saves a trust decision for future sessions. Restart Atomic for the new decision to take effect in the active session. |
| `/reload` | None (bare only) | Reloads keybindings, extensions, skills, prompt templates, themes, and project context files. Wait for active streaming or compaction to finish first. |
| `/hotkeys` | None (bare only) | Prints the table of editor, core app, and extension keyboard shortcuts. Press `?` for shortcuts specific to the active view, or see [Keybindings](/keybindings). |
| `/changelog` | None (bare only) | Prints Atomic's release changelog entries inside the chat transcript. |
| `/exit` | None (bare only) | Exits Atomic cleanly. |
| `/quit` | None (bare only) | Exits Atomic cleanly (alias for `/exit`). |

## Bundled extension commands

Atomic ships eight slash commands through its bundled extensions. They are available by default without installing extra packages.

The following table lists all bundled extension slash commands:

| Command | Arguments | Description |
| --- | --- | --- |
| `/agents` | `[<filter>]` | Opens the interactive subagent browser to inspect available [subagents](/subagents) and their configurations, optionally pre-filtered by `<filter>`. |
| `/mcp` | `[login\|logout\|reconnect] [server]` | When bare, opens the interactive [Model Context Protocol (MCP) server](/mcp-servers) manager (or prints status outside the TUI). Subcommands sign in, sign out, or reconnect a server, with tab completion for subcommands and eligible server names. |
| `/intercom` | None | Opens the [Intercom](/intercom) overlay to view live sessions and send direct messages (also bound to `Alt+M`). |
| `/llama` | None | Opens the interactive [`llama.cpp`](/llama-cpp) router model manager to load, unload, or download Hugging Face GGUF models (interactive mode only). |
| `/curator` | `[on\|off\|none\|summary-review]` | Sets the [web-access](/web-access) search curator workflow (`on` sets `summary-review`, `off` sets `none`, and bare switches between them). |
| `/websearch` | `[<query1>, <query2>, ...]` | Opens the interactive browser web-search curator, optionally pre-populated with comma-separated search queries. |
| `/search` | None | Browses, inspects, or deletes stored [web-access](/web-access) search and fetch results. |
| `/google-account` | None | Prints the active Google account detected for Gemini Web search (requires `allowBrowserCookies: true` in `~/.atomic/web-search.json`). |

## Unlisted diagnostic command

Atomic also includes one unlisted diagnostic command that does not show in `/` autocomplete. See [Diagnostics and debugging](/development) for redaction warnings and usage.

The following table describes `/debug`:

| Command | Arguments | Description |
| --- | --- | --- |
| `/debug` | None (bare only) | Appends a diagnostic snapshot of the rendered terminal lines (with visible widths) and unredacted session messages (JSONL) to `~/.atomic/agent/atomic-debug.log` (or under `ATOMIC_CODING_AGENT_DIR`), then prints the file path. |

## Command syntax and argument rules {#parsing-and-argument-rules}

When you submit a line that starts with `/`, Atomic splits `/name args` at the first whitespace character. A whitespace character is a space, a tab, or a line break. A carriage return and line feed (CRLF) count as one break. Atomic intercepts a core built-in only in the cases that follow. They depend on whether that command accepts arguments:

- **Argument-taking built-ins (10 commands):** `/tasks`, `/model`, `/thinking`, `/export`, `/import`, `/name`, `/login`, `/logout`, `/compact`, and `/resume`. Atomic intercepts these whether you run them bare or pass arguments.
- **Exact-subcommand built-in (1 command):** `/session`. Atomic intercepts `/session` only when bare or when the argument is literally `snapshot` (`/session snapshot`, with no extra trailing words). Any other text after `/session` passes through as ordinary chat text.
- **Bare-only built-ins (16 listed commands plus `/debug`):** `/settings`, `/usage`, `/scoped-models`, `/share`, `/trust`, `/reload`, `/quit`, `/exit`, `/tools`, `/changelog`, `/hotkeys`, `/tree`, `/fork`, `/clone`, `/new`, `/copy`, and `/debug`. Atomic intercepts these only when nothing follows the command name. Adding trailing text—such as `/copy that` or `/new approach`—sends the line to the model as a regular chat message.

## Extension, prompt template, and skill commands

Beyond built-ins, three resource types add slash commands:

- **Extensions:** Commands registered with `atomic.registerCommand()` run immediately—even while the model streams or compaction runs—without entering the message queue. See [Extension API reference](/extensions/api-reference).
- **Prompt templates:** Markdown templates appear under their filename (for example `/review` or `/pr-check`) and expand into user message text before sending. See [Prompt templates](/prompt-templates).
- **Skills:** Skills are invocable as `/skill:<name> [args]` when skill commands are enabled. See [Skills](/skills).

When you submit a line starting with `/`, Atomic resolves it in the following order:

1. Interactive built-in commands (subject to the preceding parsing rules).
2. Registered extension commands (including bundled extension commands).
3. Extension `input` hooks (which can handle or transform the text).
4. Skill command expansion (`/skill:<name>`).
5. Prompt template expansion (`/<template>`).
6. Ordinary chat text sent to the model.

### Command collision numbering

Two or more loaded extensions can register the same command name, for example `review`. Then Atomic renames each of these commands with a numeric suffix that starts at 1, in extension load order: `/review:1`, `/review:2`, and so on. No bare `/review` command stays.

## Slash commands in a subagent view {#routing-while-viewing-a-subagent}

Atomic shares one chat screen between the `main` conversation and any subagent you select from the agent panel or `/tasks`. When you run a slash command while viewing a subagent, Atomic routes it based on what it affects.

The following table shows how slash commands behave while you view a subagent:

| Commands | Behavior while viewing a subagent |
| --- | --- |
| `/settings`, `/usage`, `/scoped-models`, `/tasks`, `/resume`, `/export`, `/share`, `/trust`, `/login`, `/logout`, `/reload`, `/exit`, `/quit` | Run on `main` in place while the subagent stays on screen. |
| All eight bundled extension commands (`/agents`, `/mcp`, `/intercom`, `/curator`, `/google-account`, `/search`, `/websearch`, `/llama`) | Run on `main` in place while the subagent stays on screen. |
| `/session`, `/session snapshot`, `/tools`, `/changelog`, `/hotkeys`, `/name`, `/debug` | Switch the screen to `main` first so printed output lands in the main transcript (preserving main's draft). |
| `/compact`, `/tree`, `/fork`, `/clone`, `/new`, `/import`, and any registered extension command named `/clear` or `/rewind` | Ask to confirm first (`/<command> acts on the main conversation, not <agent>`, defaulting to **Cancel**). After you confirm, `/new` and `/import` switch to `main` immediately; `/fork` and `/clone` switch after the new session is ready; cancelling restores your text to the subagent prompt. |
| `/model`, `/thinking` | Refused with a notice under the subagent transcript. Switch back to `main` to change the main conversation's model or thinking level. |
| `/copy` | Copies the viewed subagent's last assistant message to the clipboard. |
| `/skill:<name>`, prompt templates, user or project extension commands, and non-matching slash text | Sent to the viewed subagent's own session using its own skills, templates, extensions, and working directory. |

<Note>
**Dedicated subagent chat views in `/tasks`:** In a standalone subagent chat page that you open in `/tasks`, these rules apply:

- `/tasks`, `/copy`, and `/hotkeys` run locally for that subagent.
- Other built-ins show `/<name> is not available in a subagent chat`, and they do not go to the subagent.
- Skills, templates, extension commands, and usual text go directly to the subagent.
</Note>

## Troubleshoot slash commands {#troubleshooting}

Use these checks if a slash command does not work as you expect:

- **A bare-only command went to the model as chat text:** Remove trailing words after bare-only commands (such as `/new`, `/copy`, `/tools`, or `/settings`), or check that `/session` has no arguments other than `snapshot`.
- **Atomic refuses `/model` or `/thinking`:** You are in a subagent transcript. Press `←` on an empty prompt to go back to `main`. Then run the command again.
- **A custom extension command is missing or renamed:** Run `/reload` after saving files on disk. If two extensions registered the same name, check `/` autocomplete for numbered names such as `/review:1` and `/review:2`.
- **`/share` reports that `gh` is not installed or not authenticated:** Install the GitHub CLI from [cli.github.com](https://cli.github.com/), and run `gh auth login`. Then run `/share` again.
- **An updated `/trust` choice did not load project resources yet:** Restart Atomic, so that the updated trust decision applies to the active session.

## Next steps

Explore related interactive commands and customization guides:

- [Keybindings](/keybindings): remap shortcuts and learn interactive navigation controls.
- [Background tasks](/background-tasks) and [Subagents](/subagents): inspect and steer background work.
- [Prompt templates](/prompt-templates) and [Skills](/skills): add reusable project and personal slash commands.
