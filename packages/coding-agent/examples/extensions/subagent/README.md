# Subagent example extension

A standalone example extension that shows how to build a custom `subagent` tool by spawning separate `atomic` subprocesses with isolated context windows.

> **Note:** Atomic already bundles a full in-process `@bastani/subagents` extension with background execution, Intercom coordination, worktree isolation, and session persistence. Use this example as a reference for building custom delegation extensions; for production multi-agent work, see [Subagents](../../../docs/subagents.md).

## Before you begin

Before you run this example, confirm you have the following:

- Atomic installed on your `PATH` (each delegated task spawns an `atomic` subprocess)
- Provider credentials configured with `/login` or an API key environment variable

## Features

This example demonstrates the following capabilities:

- **Isolated context:** Each subagent runs in a separate `atomic` subprocess.
- **Streaming output:** Shows tool calls and progress as they happen.
- **Parallel execution:** Runs up to 50 tasks with up to four running concurrently.
- **Markdown rendering:** Renders final output as Markdown in the expanded terminal user interface (TUI) view (`Ctrl+O`).
- **Usage tracking:** Displays turns, tokens, cost, and context usage per agent.
- **Cancellation:** Propagates `Ctrl+C` / `Escape` to stop running child processes.

## Structure

The extension directory contains the following modules and sample agent definitions:

```text
subagent/
├── README.md            # This file
├── index.ts             # Extension entry point and tool registration
├── agents.ts            # Agent discovery logic
├── display.ts           # Tool call and output formatting helpers
├── render.ts            # Collapsed and expanded TUI rendering
├── runner.ts            # Subprocess execution and concurrency limiter
├── schemas.ts           # Tool parameter schemas and limits
├── types.ts             # Shared TypeScript interfaces
└── agents/              # Sample agent definitions
    ├── scout.md         # Fast recon, returns compressed context
    ├── planner.md       # Creates implementation plans
    ├── reviewer.md      # Code review
    └── worker.md        # General-purpose (full capabilities)
```

## Install or run

To try the extension for a single run without installing it, pass the directory to `--extension`:

```bash
atomic --extension ./packages/coding-agent/examples/extensions/subagent
```

To install the extension and sample agent definitions into `~/.atomic/agent/` from the repository root, symlink the entire extension directory under a distinct name (such as `subagent-example`, because `~/.atomic/agent/extensions/subagent/` is the bundled `@bastani/subagents` extension's own config directory) and copy or symlink the sample agents:

```bash
mkdir -p ~/.atomic/agent/extensions ~/.atomic/agent/agents
ln -sfn "$(pwd)/packages/coding-agent/examples/extensions/subagent" \
  ~/.atomic/agent/extensions/subagent-example

for f in packages/coding-agent/examples/extensions/subagent/agents/*.md; do
  ln -sf "$(pwd)/$f" ~/.atomic/agent/agents/"$(basename "$f")"
done
```

This example registers a tool named `subagent`, which shares its name with Atomic's bundled `@bastani/subagents` tool. To confirm this example is active, start Atomic, run a task with the sample `scout` agent, and verify that the collapsed view shows this example's usage line (such as `3 turns ↑… ↓… $… ctx:… model`).

## Security model

This extension spawns a separate `atomic` subprocess with a delegated system prompt and tool/model configuration. Keep the following trust rules in mind:

- **Default scope:** Loads only user-level agents from `~/.atomic/agent/agents/`.
- **Project-local agents:** `.atomic/agents/*.md` (with legacy `.pi/agents/*.md` fallback) are repository-controlled prompts that can instruct the model to read files or run shell commands. Pass `agentScope: "both"` or `"project"` only in repositories you trust.
- **Confirmation prompt:** In interactive mode, the tool prompts for confirmation before running project-local agents. Pass `confirmProjectAgents: false` to skip the prompt.

## Usage

After loading the extension, ask Atomic to run single or parallel agents.

To delegate one task to a single agent, enter a prompt such as:

```text
Use scout to find all authentication code
```

To run multiple agents concurrently, enter a prompt such as:

```text
Run 2 scouts in parallel: one to find models, one to find providers
```

## Tool modes

The tool supports two execution modes:

| Mode | Parameter | Description |
| --- | --- | --- |
| Single | `{ agent, task }` | Runs one agent on one task. |
| Parallel | `{ tasks: [...] }` | Runs multiple tasks concurrently (max 50 tasks, four concurrent). |

## Output display

The extension renders task output across the following views:

- **Collapsed view (default):** Shows the status icon (`✓`, `✗`, or `⏳`), agent name, the last 5–10 tool calls and text items, and usage stats (`3 turns ↑input ↓output RcacheRead WcacheWrite $cost ctx:contextTokens model`).
- **Expanded view (`Ctrl+O`):** Shows the full task text, every tool call with formatted arguments, final Markdown output, and per-task usage.
- **Parallel streaming:** Shows live status for all tasks (`⏳` running, `✓` done, `✗` failed) and an aggregate summary such as `2/3 done, 1 running`.
- **Tool call formatting:** Formats common tool calls cleanly (for example `$ command` for `bash`, `read src/auth.ts:1-10` for `read`, and `search /token/ in src/` for `search`).

## Agent definitions

Agents are Markdown files with YAML frontmatter and a system prompt body:

```markdown
---
name: api-scout
description: Inspect API routes and return file references
tools: read, search, find, ls
model: claude-haiku-4-5
---

Inspect the API handlers and summarize each route with file and line references.
```

Discovery searches the following directories:

- `~/.atomic/agent/agents/*.md`: User-level agents (always loaded).
- `.atomic/agents/*.md` (legacy `.pi/agents/*.md` also works): Project-level agents (loaded only with `agentScope: "project"` or `"both"`).

Project agents override user agents with the same name when `agentScope` is `"both"`.

## Sample agents

The `agents/` directory ships four sample agent definitions:

| Agent | Purpose | Model | Tools |
| --- | --- | --- | --- |
| `scout` | Fast codebase recon | `claude-haiku-4-5` | `read`, `search`, `find`, `ls`, `bash` |
| `planner` | Implementation plans | `claude-sonnet-4-5` | `read`, `search`, `find`, `ls` |
| `reviewer` | Code review | `claude-sonnet-4-5` | `read`, `search`, `find`, `ls`, `bash` |
| `worker` | General-purpose | `claude-sonnet-4-5` | All default tools |

## Ordered work

This example focuses on direct single-agent and independent parallel delegation. When a task needs ordered steps, review loops, or handoffs between children, use Atomic's bundled `subagent` tool from the parent chat or a codemode script; see [Orchestration](../../../docs/orchestration.md).

## Limitations

This example has the following limitations:

- Collapsed view truncates output to the last 10 items (press `Ctrl+O` to view everything).
- Agents are discovered fresh on each invocation so you can edit definitions mid-session.
- Parallel mode caps at 50 tasks and four concurrent subprocesses.
