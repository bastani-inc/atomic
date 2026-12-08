---
title: "Task guides"
sidebarTitle: "Task guides"
description: "Task guides for everyday terminal work, sessions, compaction, subagents, models, and security."
---

Use these task guides to do specific tasks in Atomic. They cover daily terminal workflows, session management, delegation to many agents, model selection, and isolation.

If you are new to Atomic, start with the [Quickstart](/quickstart). It shows you how to install Atomic, sign in, and do your first task. For a plain-language overview, read [How Atomic works](/how-atomic-works).

## Use Atomic daily

<Columns cols={2}>
  <Card title="Use interactive mode" href="/usage">
    Terminal editor, `@` file references, `!` shell commands, message queues, and prompt history search.
  </Card>
  <Card title="Run non-interactively" href="/guides/non-interactive">
    One-shot prompts with `-p`, stdin through a pipe, JSON event streams, and headless scripts.
  </Card>
  <Card title="Configure Atomic" href="/guides/configuration">
    Set global defaults in `~/.atomic/agent/settings.json`, and override settings for each project.
  </Card>
  <Card title="Manage sessions" href="/sessions">
    Resume, name, search, branch with `/tree`, fork, clone, and recall past sessions.
  </Card>
  <Card title="Worktree snapshots" href="/worktree-snapshots">
    Save and restore the state of a Git repository together with your session history.
  </Card>
  <Card title="Resume on any machine" href="/guides/resume-on-any-machine">
    Share PostgreSQL session storage across hosts, and build dependencies again with `.atomic/blueprint.yaml`.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long runs in the context limits with memory compaction or custom remote compactors.
  </Card>
  <Card title="Custom compaction models" href="/compaction/custom-compactors">
    Use the built-in Morph compaction, or connect your own remote compactor endpoint with automatic fallback.
  </Card>
</Columns>

## Delegate and automate

<Columns cols={2}>
  <Card title="Orchestrate multi-step work" href="/orchestration">
    Use skills, subagents, and verification loops together to plan and validate larger tasks.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Give independent work to new or forked subagents, isolate edits in worktrees, and control runs.
  </Card>
  <Card title="Background tasks" href="/background-tasks">
    Start, examine, steer, pause, and stop background subagents and shells in `/tasks`.
  </Card>
  <Card title="Coordinate sessions with Intercom" href="/intercom">
    Send messages and questions to live sessions or sibling subagents, on one machine or through a shared database.
  </Card>
  <Card title="Team and CI setup" href="/guides/team-setup">
    Share Intercom across a team with PostgreSQL, keep sessions private, and configure CI runners.
  </Card>
  <Card title="Computer use" href="/computer-use">
    Automate browsers, native desktop apps, and terminals on macOS, Linux, and Windows.
  </Card>
  <Card title="Verification" href="/verification">
    Reproduce bugs and collect evidence that others can verify, in terminal, browser, and desktop workflows.
  </Card>
</Columns>

## Models and providers

<Columns cols={2}>
  <Card title="Choose a model" href="/models/choose-a-model">
    Compare subscriptions, API keys, local models, and custom endpoints, and configure model cycling.
  </Card>
  <Card title="Check subscription usage" href="/guides/subscription-usage">
    Check limits and resets in the terminal, from a script, or with the SDK.
  </Card>
  <Card title="Model providers" href="/providers">
    Connect subscription logins, API keys, and cloud gateways (Bedrock, Vertex AI, Azure, NIM).
  </Card>
  <Card title="Local models with llama.cpp" href="/llama-cpp">
    Run local GGUF models with a `llama.cpp` router, and manage them with `/llama`.
  </Card>
</Columns>

## Security and isolation

<Columns cols={2}>
  <Card title="Security" href="/security">
    Read about project trust boundaries, OS tool permissions, and credential guarantees.
  </Card>
  <Card title="Containerization" href="/containerization">
    Isolate Atomic or its tool execution in Gondolin, Docker, or OpenShell.
  </Card>
</Columns>

## Build and reference

To extend Atomic, embed it in code, or find exact flags and schemas, see these sections:

- **[Build with Atomic](/build):** Write [skills](/skills), [prompt templates](/prompt-templates), [themes](/themes), [extensions](/extensions), [custom models](/models), [custom providers](/custom-provider), or [Atomic packages](/packages). To embed Atomic, use the [TypeScript SDK, RPC, or JSON mode](/programmatic).
- **[Reference index](/reference):** Find [CLI options](/reference/cli), [Slash commands](/slash-commands), [Settings](/settings), [Environment variables](/environment-variables), [Keybindings](/keybindings), [Built-in tools](/tools), [Codemode](/codemode), [MCP servers](/mcp-servers), [Web access](/web-access), [Session storage](/storage), [Platform setup](/reference#platform-setup), and [Diagnostics and debugging](/development).
