---
title: "Build with Atomic"
sidebarTitle: "Build with Atomic"
description: "Choose how to customize an Atomic session, extend it with TypeScript or MCP, or embed it in your own software."
---

This guide is for developers customizing Atomic for a repository, connecting external tools, or embedding the agent runtime in their own software. Use it to pick the lightest customization or integration mechanism for your task.

If you're new to Atomic, start with the [Quickstart](/quickstart) or [How Atomic works](/how-atomic-works). To look up an exact CLI flag, setting, or API signature, see the [Reference index](/reference).

## Choose the lightest mechanism

Start at the top of the following table and stop at the first mechanism that fits your task:

| What you want to do | Start with | Code required |
| --- | --- | --- |
| Expand a reusable Markdown prompt from a `/command` | [Create prompt templates](/prompt-templates) | None |
| Give the agent on-demand instructions and optional scripts | [Use skills](/skills) | Optional scripts |
| Connect external tools and data sources over Model Context Protocol (MCP) | [MCP servers](/mcp-servers) | Configuration only |
| Delegate a focused, bounded task to a child agent | [Subagents](/subagents) | None |
| Coordinate live sessions on one host or across machines | [Intercom](/intercom) | None |
| Run multi-step fan-out, checks, and recovery logic | [Orchestration](/orchestration) | JavaScript in codemode |
| Add custom tools, slash commands, lifecycle hooks, or custom UI | [Build extensions](/extensions) | TypeScript or JavaScript |
| Bundle and version customizations to share across teams | [Install and manage packages](/packages) | Package manifest |

<Note>
To rebuild dependencies and caches automatically when a restored worktree wakes on another machine or CI runner, define `.atomic/blueprint.yaml` as an [environment blueprint](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint).
</Note>

## Customize models and providers

Use the following guides to switch models, configure compatible endpoints, or implement custom provider integrations:

<Columns cols={2}>
  <Card title="Choose a model" href="/models/choose-a-model">
    Switch chat models, thinking levels, scoped models, and fallbacks day to day.
  </Card>
  <Card title="Custom models" href="/models">
    Add model entries, parameter overrides, or compatible endpoints in `models.json`.
  </Card>
  <Card title="Remote compaction models" href="/compaction/custom-compactors">
    Tune built-in Morph compaction parameters or connect your own remote compaction endpoint.
  </Card>
  <Card title="Custom providers" href="/custom-provider">
    Implement a provider API, classifier, remote compactor, or OAuth flow that Atomic doesn't ship.
  </Card>
</Columns>

## Customize appearance and controls

Use the following guides to adjust terminal colors and interactive keyboard shortcuts:

<Columns cols={2}>
  <Card title="Create themes" href="/themes">
    Switch built-in palettes, follow terminal light or dark mode, or author custom JSON themes with live hot reload.
  </Card>
  <Card title="Keybindings" href="/keybindings">
    Rebind interactive shortcuts and navigation keys in `keybindings.json`.
  </Card>
</Columns>

## Embed Atomic in your own software

Compare print mode, JSON Lines (JSONL) event streams, Remote Procedure Call (RPC) mode, and the TypeScript SDK in [Programmatic modes](/programmatic), then open the integration guide that fits your stack:

<Columns cols={2}>
  <Card title="TypeScript SDK" href="/sdk">
    Embed Atomic directly in Node.js apps with full session and tool control.
  </Card>
  <Card title="SDK session storage" href="/sdk/storage">
    Wire local SQLite, JSONL, in-memory, or PostgreSQL session storage into `createAgentSession()`.
  </Card>
  <Card title="Structured decisions" href="/sdk/structured-decisions">
    Run typed classifier or chat decisions with `decide()` and `generateStructuredOutput()`.
  </Card>
  <Card title="Web server guide" href="/sdk/web-server">
    Stream agent runs from an HTTP server or Next.js App Router endpoint.
  </Card>
  <Card title="RPC mode" href="/rpc">
    Drive an Atomic session over stdin and stdout JSONL from any language.
  </Card>
  <Card title="JSON event stream mode" href="/json">
    Run non-interactive prompts that emit structured JSONL events.
  </Card>
  <Card title="TUI components" href="/tui">
    Build custom terminal user interface (TUI) components for extensions and embedded hosts.
  </Card>
  <Card title="Standalone libraries" href="/libraries">
    Use Atomic's six core packages (`ai`, `tui`, `agent-core`, `codemode`, `schema`, and `telemetry`) and the optional PostgreSQL storage adapter (`@bastani/atomic-storage-postgres`) directly.
  </Card>
</Columns>
