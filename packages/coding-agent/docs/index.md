---
title: "Atomic documentation"
sidebarTitle: "Introduction"
description: "Install Atomic, connect a model provider, and find guides, customization APIs, and CLI references."
---

Atomic is a coding agent that runs in your terminal. Point it at a repository and describe your goal: Atomic reads files, runs shell commands, edits code, delegates work to subagents, and saves full conversation history you can resume or branch later.

Use this page to install Atomic in one step or jump straight to the guide that matches what you want to do.

<Warning>
**Permissions and project trust.** Atomic's tools and extensions run with your operating-system user permissions. **Project trust** controls which repository settings, instructions, extensions, skills, subagents, and Model Context Protocol (MCP) servers Atomic loads automatically, but it isn't a sandbox. Review [Security](/security) and [Containerization](/containerization) before running Atomic on untrusted code or unattended automation.
</Warning>

## Install Atomic

Run the native installer for your operating system. If you use Windows Subsystem for Linux (WSL), run it in your WSL terminal:

<Tabs>
  <Tab title="macOS, Linux, WSL">
    ```bash
    curl -fsSL \
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
      | sh
    ```
  </Tab>
  <Tab title="Windows PowerShell">
    ```powershell
    (irm `
      https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
    ) | iex
    ```
  </Tab>
</Tabs>

Open a new terminal and confirm the install works:

```bash
atomic --version
```

Start Atomic in any project directory and sign in with `/login`, or follow the [Quickstart](/quickstart) for a complete walkthrough.

If you installed Atomic with npm, pnpm, or Bun, see [Switch to the native installer](/getting-started/installation#switch-to-the-native-installer). If you need a package-manager install, see [Advanced installation options](/getting-started/installation#advanced-installation-options).

## Start here

Pick a starting guide based on what you need first:

<Columns cols={2}>
  <Card title="Quickstart" href="/quickstart">
    Install Atomic, sign in to a model provider, finish your first task, and add project instructions.
  </Card>
  <Card title="How Atomic works" href="/how-atomic-works">
    Build a clear mental model of turns, context, sessions, compaction, and project trust.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Pick between subscriptions, API keys, local llama.cpp models, and custom endpoints.
  </Card>
  <Card title="Use interactive mode" href="/usage">
    Learn the terminal editor, file references, shell shortcuts, message queueing, and slash commands.
  </Card>
</Columns>

## Explore by task

Jump straight to a capability when you have a specific job in mind:

<Columns cols={2}>
  <Card title="Manage sessions" href="/sessions">
    Resume past work, search conversation history, and branch with `/tree`, `/fork`, and `/clone`.
  </Card>
  <Card title="Worktree snapshots and resume" href="/worktree-snapshots">
    Capture repository state with your session and restore checkouts locally or on another machine.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions within model limits by clearing context on demand or using a custom compactor.
  </Card>
  <Card title="Run subagents and orchestration" href="/subagents">
    Split independent tasks across background subagents and verify multi-step work.
  </Card>
  <Card title="Coordinate sessions and background tasks" href="/intercom">
    Message live sessions on one host or across a shared database, and monitor work in `/tasks`.
  </Card>
  <Card title="Connect MCP servers and customize Atomic" href="/mcp-servers">
    Add external tools over Model Context Protocol, or extend Atomic with skills, themes, and extensions.
  </Card>
</Columns>

## Browse by documentation section

The docs are organized into three tracks:

<Columns cols={3}>
  <Card title="Learn" href="/guides">
    Installation, daily terminal workflows, sessions, compaction, subagents, models, and security.
  </Card>
  <Card title="Build" href="/build">
    Skills, prompt templates, themes, extensions, packages, custom providers, SDK, RPC, and JSON mode.
  </Card>
  <Card title="Reference" href="/reference">
    CLI flags, slash commands, settings, environment variables, keybindings, tools, session storage, and schemas.
  </Card>
</Columns>

Looking for a specific topic? Jump directly to [Slash commands](/slash-commands), [CLI reference](/reference/cli), [Custom compaction models](/compaction/custom-compactors), [Resume on any machine](/guides/resume-on-any-machine), [Session storage](/storage), [Structured decisions](/sdk/structured-decisions), [Terminal setup](/terminal-setup), [Platform setup](/reference#platform-setup), or [Diagnostics and debugging](/development).
