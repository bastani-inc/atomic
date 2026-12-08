---
title: "Atomic documentation"
sidebarTitle: "Introduction"
description: "Install Atomic, connect a model provider, and find guides, customization APIs, and CLI references."
---

Atomic is a coding agent that runs in your terminal. Start it in a repository and describe your goal. Atomic reads files, runs shell commands, and edits code. It can also give work to subagents. Atomic saves the full conversation history, so you can resume or branch a session later.

Use this page to install Atomic. Then go to the guide for the task that you want to do.

<Warning>
**Permissions and project trust.** Atomic's tools and extensions run with the permissions of your operating-system user. **Project trust** controls which repository items Atomic loads automatically: settings, instructions, extensions, skills, subagents, and Model Context Protocol (MCP) servers. Project trust is not a sandbox. Before you run Atomic on untrusted code or in unattended automation, read [Security](/security) and [Containerization](/containerization).
</Warning>

## Install Atomic

Run the native installer for your operating system. If you use Windows Subsystem for Linux (WSL), run the installer in your WSL terminal:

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

To make sure that the install is correct, open a new terminal and run this command:

```bash
atomic --version
```

Start Atomic in a project directory. Then sign in with `/login`. For a full walkthrough, see the [Quickstart](/quickstart).

If you installed Atomic with npm, pnpm, or Bun, see [Switch to the native installer](/getting-started/installation#switch-to-the-native-installer). If you must use a package manager, see [Advanced installation options](/getting-started/installation#advanced-installation-options).

## Start here

Select a starting guide for the task that you want to do first:

<Columns cols={2}>
  <Card title="Quickstart" href="/quickstart">
    Install Atomic, sign in to a model provider, do your first task, and add project instructions.
  </Card>
  <Card title="How Atomic works" href="/how-atomic-works">
    Learn how turns, context, sessions, compaction, and project trust work together.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Compare subscriptions, API keys, local llama.cpp models, and custom endpoints.
  </Card>
  <Card title="Use interactive mode" href="/usage">
    Learn the terminal editor, file references, shell shortcuts, message queues, and slash commands.
  </Card>
</Columns>

## Explore by task

Go directly to a feature for a specific task:

<Columns cols={2}>
  <Card title="Manage sessions" href="/sessions">
    Resume past work, search conversation history, and branch with `/tree`, `/fork`, and `/clone`.
  </Card>
  <Card title="Worktree snapshots and resume" href="/worktree-snapshots">
    Save the repository state with your session, and restore checkouts on this machine or on a different machine.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions in the model's limits. Clear the context when you choose, or use a custom compactor.
  </Card>
  <Card title="Run subagents and orchestration" href="/subagents">
    Divide independent tasks among background subagents, and verify multi-step work.
  </Card>
  <Card title="Coordinate sessions and background tasks" href="/intercom">
    Send messages to live sessions on one host or through a shared database. Monitor work in `/tasks`.
  </Card>
  <Card title="Connect MCP servers and customize Atomic" href="/mcp-servers">
    Add external tools through Model Context Protocol, or extend Atomic with skills, themes, and extensions.
  </Card>
</Columns>

## Browse by documentation section

The docs have three sections:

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

To find a specific topic, go to one of these pages:

- [Slash commands](/slash-commands)
- [CLI reference](/reference/cli)
- [Custom compaction models](/compaction/custom-compactors)
- [Resume on any machine](/guides/resume-on-any-machine)
- [Session storage](/storage)
- [Structured decisions](/sdk/structured-decisions)
- [Terminal setup](/terminal-setup)
- [Platform setup](/reference#platform-setup)
- [Diagnostics and debugging](/development)
