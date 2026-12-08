---
title: "How Atomic works"
sidebarTitle: "How Atomic works"
description: "Understand Atomic's turn loop, responsive terminal UI, context assembly, session trees, compaction, and trust boundaries."
---

This guide explains how Atomic runs tasks and manages the conversation history. It also explains how Atomic stays in the context limits of the model and how it applies project trust. The guide does not describe the internal code. Read it to know how Atomic behaves before you change settings or automate workflows.

To go directly to the installation and a first task, see the [Quickstart](/quickstart).

<Warning>
**Tools run with the permissions of your operating-system (OS) user.** Before Atomic loads repository settings, instructions, extensions, skills, subagents, or MCP servers, it checks **project trust**. But project trust is not a sandbox. Enabled tools and extensions run with the permissions of your OS user. Before you run Atomic on untrusted code or in unattended automation, read [Security](/security) and [Containerization](/containerization).
</Warning>

## The agent turn loop

Atomic records each conversation in a **session**. A session is a durable history of messages, tool calls and results, model changes, snapshots, and compaction boundaries. The entries make a tree. As a result, you can return to an earlier entry and branch, and you keep the earlier work. The path from the start of the session to your current position is the **active branch**. The active branch supplies the history for the next model request.

When you send a prompt, Atomic runs a turn loop:

<Steps>
  <Step title="Build and send the request">
    Atomic saves your message to the active branch. It assembles the system prompt and the active conversation history, and attaches the definitions of the enabled tools. Then it sends the request to the model provider that you selected.
  </Step>
  <Step title="Stream the reply and run tools">
    The provider streams assistant text, optional reasoning blocks, and tool calls. Atomic records the reply and runs each tool call in your environment. Then it saves each tool result. This completes one turn.
  </Step>
  <Step title="Continue or wait for you">
    If tool results or queued messages need a new model reply, Atomic starts the next turn automatically. If not, Atomic stops and waits for your next prompt.
  </Step>
</Steps>

### Guide or stop an active turn

You do not have to wait for a run to complete before you give Atomic a new direction. The following table shows the default shortcuts:

| Goal | Default shortcut | When it runs |
| --- | --- | --- |
| Steer the active run | `Enter` | Runs after the current assistant turn and its tool calls are complete. It changes the direction of the work during the run. |
| Queue a follow-up | `Alt+Enter` (`Ctrl+Q` on Windows and WSL) | Waits until the agent completes all pending turns. Then it starts the next task. |
| Get queued messages back | `Alt+Up` (`Alt+Q` on Windows and WSL) | Moves queued messages back into the editor. Then you can edit or discard them. |
| Cancel the current run | `Esc` | Stops the active model stream or tool call, and returns queued messages to the editor. |

For all queue and shortcut rules, see [Use interactive mode](/usage) and [Keybindings](/keybindings).

## Why the terminal stays responsive

In interactive mode, your terminal screen is separate from the process that runs model calls, tools, and extensions. They run independently. As a result, you can continue to type, scroll, check `/tasks`, queue messages, or cancel a turn while a long command or model call runs. If a turn stops or the session process exits unexpectedly, your unsent draft stays in the editor.

## What Atomic sends to the model

Before each request, Atomic assembles two inputs: the **system prompt** and the **conversation history**.

### System prompt order

Atomic puts stable instructions first and metadata that changes last. As a result, providers can use cached prompt prefixes again across turns. The system prompt has these parts, in this order:

1. **Base prompt, tools, and guidelines:** The default instructions of Atomic, or your replacement from `SYSTEM.md` or `--system-prompt`. This part also contains summaries of the active tools, coding guidelines, and the `APPEND_SYSTEM.md` or `--append-system-prompt` text.
2. **Built-in documentation pointers:** The locations of the local Atomic guides. With them, the agent can check Atomic features correctly when you ask about them.
3. **Project instructions:** The `AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` files that Atomic found. Atomic loads them from your global configuration, then from the ancestor directories down to your working directory. For more information, see [Add project instructions](/getting-started/project-instructions).
4. **Skill catalog:** Short descriptions of the available skills. Atomic loads the full `SKILL.md` instructions only when you run `/skill:SKILL_NAME` or when the agent reads the skill.
5. **Session metadata:** The active model and thinking level, the current working directory, and the current date. When session memory guidance is active, this part also contains the session folder.

### Conversation history and input expansion

On each turn, Atomic builds the message history from your active branch:

- **Input expansion:** Prompt templates (`/TEMPLATE_NAME`) and skill commands (`/skill:SKILL_NAME`) expand before the model gets them. `@file` references, pasted images, and the output of `!` shell commands go into the conversation. `!!` shell commands run on your machine, and their output does not go into the model context.
- **Clean active history:** Atomic replays the entries from the most recent compaction boundary forward. It does not send failed attempts that it already recovered from. The raw history keeps these attempts, so you can examine them.
- **Extension hooks:** Extensions can examine or change input and context before a request leaves Atomic.

## Sessions, branches, and snapshots

Each session is a tree of entries. As a result, you can try alternatives and keep your earlier work:

- **Branch in the same session (`/tree`):** Return to an earlier turn and continue from there in the same session.
- **Fork or clone (`/fork`, `/clone`):** `/fork` starts a separate session from an earlier user message. `/clone` copies your active branch to a new session.
- **Subagent sessions:** [Subagents](/subagents) run in child sessions. A child session starts empty, or as a fork of your conversation. Atomic saves child sessions in the same store as your main session. As a result, you can examine, resume, and export them.
- **Session storage:** By default, Atomic keeps conversations in a local SQLite database, `~/.atomic/workflows/journal.sqlite`. This database gives fast search and recall of session history. You can change to one JSONL file for each session. To resume sessions on different machines, you can also use a shared PostgreSQL database. For more information, see [Session storage](/storage).
- **Worktree snapshots:** Snapshots are opt-in. They are off by default on new installs and after an upgrade from 0.10.x. To enable them, run `atomic snapshots on --storage URL`. The command sets `snapshots.on` and a valid `snapshots.storage` URL (`az://`, `s3://`, `gs://`, or `file://`).
  - Atomic then saves chunked disk-image diffs against a prepared base. It saves them in the external snapshot storage, never in SQLite or PostgreSQL.
  - Atomic restores the worktree on the same OS, together with the setup steps in `.atomic/blueprint.yaml`.
  - If you request snapshots without valid storage, Atomic does not take a snapshot. The session continues normally and shows one plain notice.

  For more information, see [Save and restore worktree snapshots](/worktree-snapshots) and [Resume on any machine](/guides/resume-on-any-machine).

## Context limits and compaction

Each model has a context window with a maximum size. Atomic writes a compaction boundary when your active conversation is near that limit, or when you run `/compact`. A compaction boundary does not delete earlier messages from the session history. Atomic has these methods:

- **Memory compaction (default):** Clears the active context window with no extra model call. It points the agent to the exact session history (`history://`). On the next turn, the agent searches and reads exact earlier turns when it needs them. It does not use a summary that loses information.
- **Custom compaction models:** Sends the active context one time to a dedicated remote compactor, such as the built-in Morph compactor or your own endpoint. If that endpoint fails or times out, Atomic uses memory compaction automatically.
- **Branch summaries:** When `/tree` moves away from a branch, Atomic can make a summary of the branch that you leave. It attaches the summary at your target position.

For details and configuration, see [Manage context and compaction](/compaction).

## One runtime, five interfaces

Interactive chat, shell scripts, and embedded apps use the same turn loop, tools, extensions, and session storage. The following table shows the five interfaces:

| Interface | How to start it | Use it for |
| --- | --- | --- |
| Interactive terminal UI (TUI) | `atomic` | Daily coding, live tool inspection, `/tasks`, `/tree`, and subagents. |
| Print mode | `atomic -p "PROMPT"`, or stdin through a pipe | One-shot scripts, CI checks, and shell pipelines. |
| JSON event stream | `atomic --mode json` | Structured turn, message, and tool events on stdout. |
| Remote procedure call (RPC) mode | `atomic --mode rpc` | Control of a separate Atomic process through JSON commands on stdin and stdout. |
| TypeScript SDK | `createAgentSession()` | Atomic inside a Node.js or TypeScript application. |

To select an integration path, see [Run Atomic non-interactively](/guides/non-interactive) and [Programmatic use](/programmatic).

## Extensions and built-in integrations

Extensions are TypeScript modules. They add tools, slash commands, keyboard shortcuts, model providers, event handlers, and custom terminal views.

The built-in integrations of Atomic are [subagents](/subagents), [Intercom](/intercom), [MCP servers](/mcp-servers), [web access](/web-access), and [`llama.cpp`](/llama-cpp). They are ready from startup. They load their full runtimes only when you first use them, so Atomic starts fast.

For smaller customizations without TypeScript, use [skills](/skills), [prompt templates](/prompt-templates), [themes](/themes), and [Atomic packages](/packages).

## Project trust and OS permissions

Before Atomic loads files that the repository controls, it checks the **project trust** decision for your working directory:

- **Not loaded until you trust the project:** Project `settings.json`, extensions, skills, prompt templates, themes, subagents, `mcp.json`, `blueprint.yaml`, `SYSTEM.md`, `APPEND_SYSTEM.md`, and project or ancestor instruction files (`AGENTS.override.md`, `AGENTS.md`, and `CLAUDE.md`).
- **Always loaded:** Your global configuration and the global instruction files in `~/.atomic/agent/`.
- **Not a sandbox:** Project trust controls which repository files Atomic loads automatically. It does not limit what enabled tools (`bash`, `read`, `edit`, `write`) or loaded extensions can access on your machine.
  - To change saved decisions, use `/trust`.
  - To override the decision for one CLI run, use `--approve` (`-a`) or `--no-approve` (`-na`).
  - For isolation at the OS level, use containers.

## Next steps

<Columns cols={2}>
  <Card title="Use interactive mode" href="/usage">
    Learn the editor, message queues, file references, and daily shortcuts.
  </Card>
  <Card title="Manage sessions" href="/sessions">
    Resume, search, branch with `/tree`, fork, and recall past sessions.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Learn how memory compaction and custom compactors keep long runs fast.
  </Card>
  <Card title="Slash commands" href="/slash-commands">
    See all built-in slash commands and the slash commands of bundled extensions.
  </Card>
</Columns>
