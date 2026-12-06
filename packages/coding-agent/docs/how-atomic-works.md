---
title: "How Atomic works"
sidebarTitle: "How Atomic works"
description: "Understand Atomic's turn loop, responsive terminal UI, context assembly, session trees, compaction, and trust boundaries."
---

This guide gives you a clear mental model of how Atomic runs tasks, manages conversation history, stays within model context limits, and enforces project trust—without diving into internal code. Read it if you want to predict how Atomic behaves before tuning settings or automating workflows.

To jump straight into installation and a first task instead, see [Quickstart](/quickstart).

<Warning>
**Tools run with your operating-system (OS) permissions.** Atomic checks **project trust** before loading repository settings, instructions, extensions, skills, subagents, or MCP servers, but project trust isn't a sandbox. Enabled tools and extensions execute with your OS user permissions. Review [Security](/security) and [Containerization](/containerization) before running Atomic on untrusted code or unattended automation.
</Warning>

## The agent turn loop

Atomic records every conversation in a **session**—a durable history of messages, tool calls and results, model switches, snapshots, and compaction boundaries. Entries form a tree so you can jump back and branch without losing earlier work. The path from the start of the session to your current position is the **active branch**, and it supplies the history for the next model request.

When you send a prompt, Atomic runs a turn loop:

<Steps>
  <Step title="Build and send the request">
    Atomic saves your message to the active branch, assembles the system prompt and active conversation history, attaches the enabled tool definitions, and sends the request to your chosen model provider.
  </Step>
  <Step title="Stream the reply and run tools">
    The provider streams assistant text, optional reasoning blocks, and tool calls. Atomic records the reply, runs each tool call in your environment, and saves each tool result. That finishes one turn.
  </Step>
  <Step title="Continue or wait for you">
    If tool results or queued messages need another model reply, Atomic starts the next turn automatically. Otherwise, it stops and waits for your next prompt.
  </Step>
</Steps>

### Guide or stop an active turn

You don't have to wait for a run to finish before redirecting Atomic:

| Goal | Default shortcut | When it runs |
| --- | --- | --- |
| Steer the active run | `Enter` | Runs after the current assistant turn and its tool calls settle, redirecting work mid-run. |
| Queue a follow-up | `Alt+Enter` (`Ctrl+Q` on Windows and WSL) | Waits until the agent finishes all pending turns, then starts the next task. |
| Pull queued messages back | `Alt+Up` (`Alt+Q` on Windows and WSL) | Moves queued messages back into the editor so you can edit or discard them. |
| Cancel the current run | `Esc` | Stops the active model stream or tool call and restores queued messages to the editor. |

See [Use interactive mode](/usage) and [Keybindings](/keybindings) for full queueing and shortcut rules.

## Why the terminal stays responsive

In interactive mode, Atomic separates your terminal screen from the process running model calls, tools, and extensions. Because they run independently, you can keep typing, scrolling, checking `/tasks`, queueing messages, or cancelling a turn even while a long command or model call is in flight. If a turn stalls or the session process exits unexpectedly, your unsent draft stays intact in the editor.

## What Atomic sends to the model

Before every request, Atomic assembles two inputs: the **system prompt** and the **conversation history**.

### System prompt order

Atomic places stable instructions first and changing metadata last so providers can reuse cached prompt prefixes across turns:

1. **Base prompt, tools, and guidelines:** Atomic's default instructions (or your replacement from `SYSTEM.md` or `--system-prompt`), summaries of active tools, coding guidelines, and any `APPEND_SYSTEM.md` or `--append-system-prompt` text.
2. **Built-in documentation pointers:** Locations of Atomic's local guides so the agent can check Atomic features accurately when asked.
3. **Project instructions:** Discovered `AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` files loaded from your global config down through ancestor directories to your working directory. See [Add project instructions](/getting-started/project-instructions).
4. **Skill catalog:** Short descriptions of available skills. Full `SKILL.md` instructions load on demand only when you run `/skill:<name>` or the agent reads the skill.
5. **Session metadata:** The active model and thinking level, current working directory, current date, and—when session memory guidance is active—the session folder.

### Conversation history and input expansion

On each turn, Atomic builds the message history from your active branch:

- **Input expansion:** Prompt templates (`/template`) and skill commands (`/skill:<name>`) expand before reaching the model. `@file` references, pasted images, and `!` shell command outputs enter the conversation, while `!!` shell commands run locally without entering model context.
- **Clean active history:** Atomic replays entries from the most recent compaction boundary forward and omits failed attempts that Atomic already recovered from (while keeping them in raw history for inspection).
- **Extension hooks:** Extensions can inspect or adjust input and context before a request leaves Atomic.

## Sessions, branches, and snapshots

Because every session is a tree of entries, you can explore alternatives without overwriting earlier work:

- **Branch in place (`/tree`):** Jump back to any earlier turn and continue from there inside the same session.
- **Fork or clone (`/fork`, `/clone`):** Start a separate session from an earlier user message (`/fork`) or copy your active branch (`/clone`).
- **Subagent sessions:** [Subagents](/subagents) run in child sessions—either fresh or forked from your conversation—saved in the same store so you can inspect, resume, and export them alongside your main session.
- **Session storage:** By default, Atomic keeps conversations in a local SQLite database (`~/.atomic/workflows/journal.sqlite`) with fast search and session history recall. You can switch to per-session JSONL files or a shared PostgreSQL database to resume sessions across machines. See [Session storage](/storage).
- **Worktree snapshots:** Snapshots are opt-in and off by default on fresh installs and after upgrading from 0.10.x. When requested on with an explicit, valid `snapshots.storage` URL (such as `az://`, `s3://`, `gs://`, or `file://`), Atomic saves chunked disk-image diffs against a prepared repository base in external snapshot storage—never in SQLite or PostgreSQL—and restores the worktree image on the same OS alongside `.atomic/blueprint.yaml` setup steps (see [Save and restore worktree snapshots](/worktree-snapshots) and [Resume on any machine](/guides/resume-on-any-machine)). When snapshots are requested on without valid storage, no snapshot is taken anywhere and the session continues normally with one plain notice.

## Context limits and compaction

Every model has a finite context window. When your active conversation nears that limit—or when you run `/compact`—Atomic writes a compaction boundary without deleting prior messages from session history:

- **Memory compaction (default):** Clears the active context window with no extra model call and points the agent to exact session history (`history://`). On the next turn, the agent searches and reads exact earlier turns on demand instead of relying on a lossy summary.
- **Custom compaction models:** Sends the active context once to a dedicated remote compactor (such as built-in Morph or your own endpoint) and falls back automatically to memory compaction if that endpoint fails or times out.
- **Branch summaries:** When `/tree` switches away from a branch, Atomic can optionally summarize the abandoned branch and attach that summary at your target position.

See [Manage context and compaction](/compaction) for details and configuration.

## One runtime, five interfaces

Interactive chat, shell scripts, and embedded apps all share the same turn loop, tools, extensions, and session storage:

| Interface | How to start it | Best for |
| --- | --- | --- |
| Interactive terminal UI (TUI) | `atomic` | Everyday coding, live tool inspection, `/tasks`, `/tree`, and subagents. |
| Print mode | `atomic -p "<prompt>"` or piped stdin | One-shot scripts, CI checks, and shell pipelines. |
| JSON event stream | `atomic --mode json` | Reading structured turn, message, and tool events from stdout. |
| Remote procedure call (RPC) mode | `atomic --mode rpc` | Driving a separate Atomic process over stdin and stdout JSON commands. |
| TypeScript SDK | `createAgentSession()` | Embedding Atomic directly inside a Node.js or TypeScript application. |

See [Run Atomic non-interactively](/guides/non-interactive) and [Programmatic use](/programmatic) to choose an integration path.

## Extensions and built-in integrations

Extensions are TypeScript modules that add tools, slash commands, keyboard shortcuts, model providers, event handlers, and custom terminal views.

Atomic's built-in integrations—[subagents](/subagents), [Intercom](/intercom), [MCP servers](/mcp-servers), [web access](/web-access), and [`llama.cpp`](/llama-cpp)—stay ready from startup and load their full runtimes on first use so launch stays fast.

For lighter customization without writing TypeScript, use [skills](/skills), [prompt templates](/prompt-templates), [themes](/themes), and [Atomic packages](/packages).

## Project trust and OS permissions

Before loading repository-controlled files, Atomic checks a **project trust** decision for your working directory:

- **Blocked until trusted:** Project `settings.json`, extensions, skills, prompt templates, themes, subagents, `mcp.json`, `blueprint.yaml`, `SYSTEM.md`, `APPEND_SYSTEM.md`, and project or ancestor instruction files (`AGENTS.override.md`, `AGENTS.md`, and `CLAUDE.md`).
- **Always loaded:** Your global configuration and global instruction files in `~/.atomic/agent/`.
- **Not a sandbox:** Project trust controls which repository files Atomic loads automatically—it doesn't restrict what enabled tools (`bash`, `read`, `edit`, `write`) or loaded extensions can access on your machine. Use `/trust` to update saved decisions, `--approve` (`-a`) or `--no-approve` (`-na`) for one-run CLI overrides, and containers when you need OS-level isolation.

## Next steps

<Columns cols={2}>
  <Card title="Use interactive mode" href="/usage">
    Learn the editor, queueing, file references, and everyday shortcuts.
  </Card>
  <Card title="Manage sessions" href="/sessions">
    Resume, search, branch with `/tree`, fork, and recall past sessions.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    See how memory compaction and custom compactors keep long runs fast.
  </Card>
  <Card title="Slash commands" href="/slash-commands">
    Browse every built-in and bundled extension slash command.
  </Card>
</Columns>
