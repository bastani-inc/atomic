<p align="center">
  <a href="https://github.com/bastani-inc/atomic">
    <img alt="Atomic logo" src="https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/docs/logo.svg" width="324">
  </a>
</p>

<p align="center">
  <b>Terminal coding-agent runtime with codemode, subagents, MCP, web access, and Intercom.</b>
</p>

<p align="center">
  <a href="https://docs.bastani.ai/"><img alt="Docs" src="https://img.shields.io/badge/docs-atomic-blue?style=flat-square" /></a>
  <a href="https://discord.gg/9CvdXUGXR4"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@bastani/atomic"><img alt="npm" src="https://img.shields.io/npm/v/@bastani/atomic?style=flat-square" /></a>
  <a href="https://github.com/bastani-inc/atomic"><img alt="GitHub" src="https://img.shields.io/badge/github-bastani--inc%2Fatomic-181717?style=flat-square&logo=github" /></a>
</p>

---

Atomic is a terminal coding-agent runtime for developers who want engineering loops that they can examine and verify. Atomic gives you these tools:

- Built-in tools for file edits and shell commands.
- [Codemode](docs/codemode.md) to write scripts for multi-step checks.
- [Subagents](docs/subagents.md) to give work to isolated contexts.

You can extend Atomic with TypeScript [extensions](#extensions), [skills](#skills), [prompt templates](#prompt-templates), and [themes](#themes). You can share them as [Atomic packages](#atomic-packages) through npm or Git.

Atomic includes first-party integrations for [subagents](docs/subagents.md), [Model Context Protocol (MCP) servers](docs/mcp-servers.md), [web access](docs/web-access.md), and [Intercom](docs/intercom.md). By default, Atomic saves sessions in local SQLite session storage. Several machines can also share sessions through one PostgreSQL database ([Session storage](docs/storage.md)). Together with [worktree snapshots](docs/worktree-snapshots.md) and [environment blueprints](docs/guides/resume-on-any-machine.md#set-the-environment-up-with-a-blueprint), you can resume a session on a different machine. For multi-step tasks, see [Orchestration](docs/orchestration.md). To change an earlier workflow file into a skill, see [Migrating workflows](docs/orchestration/migrating-workflows.md).

You can run Atomic interactively, in print or JSON mode, over RPC for process integration, or in your app through the TypeScript SDK.

Full documentation: [docs.bastani.ai](https://docs.bastani.ai/) | Contributing: [CONTRIBUTING.md](https://github.com/bastani-inc/atomic/blob/main/CONTRIBUTING.md)

## Table of contents

This README covers the following topics:

- [Quick start](#quick-start)
- [Providers and models](#providers-and-models)
- [Interactive mode](#interactive-mode)
  - [Editor](#editor)
  - [Commands](#commands)
  - [Keyboard shortcuts](#keyboard-shortcuts)
  - [Message queue](#message-queue)
- [Sessions](#sessions)
  - [Management](#management)
  - [Branch sessions](#branch-sessions)
  - [Compaction](#compaction)
- [Settings](#settings)
  - [Model scoping with enabledModels](#model-scoping-with-enabledmodels)
  - [Telemetry and update checks](#telemetry-and-update-checks)
- [Context files](#context-files)
- [Customization](#customization)
  - [Prompt templates](#prompt-templates)
  - [Skills](#skills)
  - [Extensions](#extensions)
  - [Themes](#themes)
  - [Atomic packages](#atomic-packages)
- [Programmatic usage](#programmatic-usage)
- [Philosophy](#philosophy)
- [CLI reference](#cli-reference)
- [Troubleshoot common issues](#troubleshooting)
- [Contribute and develop](#contribute-and-develop)
- [License](#license)
- [See also](#see-also)

---

## Quick start

Do these steps to install Atomic, connect a model provider, and start a session.

### Before you begin

Before you install Atomic, make sure that you have these items:

- **Installer tools:** `curl` and `tar` on macOS, Linux, or Windows Subsystem for Linux (WSL), or PowerShell on Windows.
- **Model-provider access:** A subscription sign-in that Atomic supports, or an API key.
- **Package-manager installs only:** Node.js 24.20.0 or later.

### Native install (recommended)

On macOS, Linux, or in a WSL terminal, run this command:

```bash
curl -fsSL https://bastani.ai/atomic/install.sh | sh
```

On Windows, run this command in PowerShell:

```powershell
irm https://bastani.ai/atomic/install.ps1 | iex
```

To make sure that the installation is correct, open a new terminal and run this command:

```bash
atomic --version
```

The command shows the installed Atomic version. If your shell cannot find `atomic`, add the install directory to your `PATH`. The installer output tells you how.

If you installed Atomic with npm, pnpm, or Bun, [switch to the native installer](https://docs.bastani.ai/getting-started/installation#switch-to-the-native-installer).

### Authenticate and run

To authenticate with an API key, export the key. Then start Atomic:

```bash
export ANTHROPIC_API_KEY=API_KEY
atomic
```

Replace the following:

- `API_KEY`: your Anthropic API key.

To sign in with a subscription or a browser sign-in, start Atomic:

```bash
atomic
```

In the editor, enter `/login` and select your provider.

To check your credentials before you start a session, run `atomic auth check --provider PROVIDER`. Replace `PROVIDER` with a provider ID such as `anthropic`. To check the provider of one model, use `--model MODEL`. Replace `MODEL` with a model ID.

By default, Atomic loads these built-in coding tools: `read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, and `codemode`. On native Windows, it also loads `powershell` when it is available. The `edit` tool does exact-text replacement, and it does not need an earlier `read`. For tool details, see [Built-in tools](docs/tools.md).

**Platform guides:** [Windows](docs/windows.md) | [Alpine/musl Linux](docs/getting-started/installation.md#alpine-and-musl-linux-archives) | [tmux](docs/tmux.md) | [Herdr](docs/herdr.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

### Advanced installation options

You can also install Atomic as a global package with npm, pnpm, or Bun. The native installer is better. By default, package-manager installs use [Node.js 24.20.0 or newer](https://docs.bastani.ai/getting-started/installation#nodejs-version), also when you install with Bun. Run one of these commands:

```bash
npm install -g @bastani/atomic
# or: pnpm add -g @bastani/atomic
# or: bun add -g @bastani/atomic
```

For installer options, updates, and how to uninstall, see [Install Atomic](https://docs.bastani.ai/getting-started/installation).

---

<div id="providers--models"></div>

## Providers and models

For each built-in provider, Atomic includes a curated list of models that can use tools. Authenticate with `/login` or an API key. Then select a model with `/model` (`Ctrl+L`).

Atomic supports browser and subscription sign-ins through `/login` for these providers:

- OpenRouter (browser Proof Key for Code Exchange (PKCE), optional key minting)
- Anthropic Claude Pro/Max
- OpenAI ChatGPT Plus/Pro (Codex)
- OpenAI ChatGPT sign-in (`openai`)
- GitHub Copilot
- Kimi Code (device authorization with automatic token refresh)
- Meta (Muse subscription)
- xAI (Grok/X subscription)

Atomic also supports API-key authentication for these providers: Anthropic, Anthropic API (`anthropic-api`), Ant Ling, OpenAI, OpenAI API (`openai-api`), OpenAI Decisions (`openai-decisions`), OpenAI Images (`openai-images`), Azure OpenAI, DeepSeek, NVIDIA NIM, Google Gemini, Google Decisions (`google-decisions`), Gemini Images (`google-images`), Google Vertex, Amazon Bedrock, Mistral, Groq, Cerebras, Cloudflare AI Gateway, Cloudflare Workers AI, xAI, OpenRouter, Vercel AI Gateway, ZAI, ZAI Coding Plan (China), OpenCode Zen, OpenCode Go, Hugging Face, Fireworks, Together AI, Baseten, Kimi For Coding, Meta, MiniMax, MiniMax (China), Moonshot AI, Moonshot AI (China), Morph, Qwen Token Plan, Qwen Token Plan (Individual), Qwen Token Plan (China), Qwen Token Plan (Individual, China), TypeSafe, Xiaomi MiMo, and Xiaomi MiMo Token Plan (China / Amsterdam / Singapore).

For provider setup and environment variables, see [Providers](docs/providers.md).

Atomic supports these model capabilities and custom-endpoint options:

- **Structured tool arguments:** Some models support strict JSON Schema or grammar-constrained tool calls. These models apply tool input schemas automatically. A tool can need strict constraints that a model does not support. Then the call fails with an error, and Atomic does not silently use a fallback. See [Extension authoring](docs/extensions/authoring.md#constrained-sampling) and [RPC protocol](docs/rpc/protocol.md#get_available_models).
- **Bearer auth for Anthropic:** When you set `ANTHROPIC_AUTH_TOKEN`, Atomic authenticates to Anthropic-compatible gateways with an `Authorization: Bearer` header. It does not send `x-api-key`. This applies to chat and summary requests.
- **Custom providers and models:** Add providers that are compatible with OpenAI, Anthropic, or Google in `models.json` of the active agent directory. This file is usually `~/.atomic/agent/models.json`. Atomic does not merge it with the legacy `.pi` file.
  - In that file, you can also configure custom sampling parameters, thinking token budgets, finish-reason behavior, and persisted `llama.cpp` models.
  - For custom APIs and OAuth, write an extension.
  - See [Custom models](docs/models.md) and [Custom providers](docs/custom-provider.md).

---

## Interactive mode

<p align="center"><img src="docs/images/interactive-mode.png" alt="Atomic interactive terminal UI showing the startup header, conversation messages, prompt editor, and footer status bar" width="600"></p>

The fullscreen terminal user interface (TUI) has four areas, from top to bottom:

- **Startup header:** Keybinding hints, and the loaded context files, prompt templates, skills, and extensions. To see all keybindings, run `/hotkeys`.
- **Messages:** Prompts, responses, tool calls and results, notices, errors, and extension UI.
- **Editor:** The input box. Its border color shows the active thinking level. A status row shows the streaming activity.
- **Footer:** Working directory, session name, token and cache usage, cost, context usage, and active model.

[Extensions](#extensions) can replace the editor or show temporary dialogs, such as `/settings` or selectors. They can also add widgets, status lines, custom footers, and overlays.

### Editor

The following table shows frequent editor actions:

| Feature | How |
| --- | --- |
| File reference | Type `@` to fuzzy-search project files. |
| Path completion | Press **Tab** to complete paths. |
| Multi-line input | Press `Shift+Enter` or `Ctrl+J` (`Ctrl+Enter` or `Shift+Enter` on Windows Terminal). |
| Images | Press `Ctrl+V` (`Alt+V` or `Ctrl+V` on Windows and WSL) or drag onto the terminal. |
| Shell commands | Run `!command` to send the output to the model. Run `!!command` to run without sending the output. |

For all editing shortcuts, see [Keybindings](docs/keybindings.md).

### Commands

To see the commands, type `/` in the editor. [Extensions](#extensions) register custom commands. [Skills](#skills) run as `/skill:<name>`. [Prompt templates](#prompt-templates) expand as `/<template>`.

The following table shows the built-in slash commands:

| Command | Description |
| --- | --- |
| `/login [provider]`, `/logout [provider]` | Configure or remove OAuth and API-key credentials. |
| `/model [provider/model]` | Change the model, and save it as the startup default. |
| `/thinking [level]` | Change the thinking level, and save it as the startup default. |
| `/scoped-models` | Enable or disable models for `Ctrl+P` cycling. |
| `/settings` | Edit theme, message delivery, transport, and other preferences. |
| `/usage` | Show usage for signed-in subscription accounts. |
| `/resume [id]` | Select a past session from a list, or open one directly. |
| `/new` | Start a new session. |
| `/name <name>` | Set the session display name. |
| `/session [snapshot]` | Show session ID, storage, messages, tokens, and cost, or inspect worktree snapshots. |
| `/tree` | Go to a point in the session, and branch from there. |
| `/fork` | Create a new session from an earlier user message. |
| `/clone` | Duplicate the active branch into a new session. |
| `/compact [instructions]` | Clear or compact the context window. The agent gets the details that it needs from the history. |
| `/copy` | Copy the last assistant message to the clipboard. |
| `/export [file]` | Export the session to HTML (default) or `.jsonl`. |
| `/import <file>` | Import and resume a session from a JSONL export. |
| `/share` | Upload the session as a secret GitHub gist, with an HTML link that you can share. |
| `/tools` | Show active, inactive, and missing tools. |
| `/tasks` | Inspect and manage running subagents and background shells. |
| `/trust` | Save the project trust decision for future sessions. |
| `/reload` | Load keybindings, extensions, skills, prompts, and context files again. Active custom themes load again automatically when you save them. |
| `/hotkeys` | List all keyboard shortcuts. |
| `/changelog` | Show version history. |
| `/exit`, `/quit` | Exit Atomic. |

**Bundled extension commands:** `/agents` ([subagents](docs/subagents.md)), `/mcp` ([MCP servers](docs/mcp-servers.md)), `/intercom` ([Intercom](docs/intercom.md)), `/websearch`, `/curator`, `/search`, `/google-account` ([web access](docs/web-access.md)), and `/llama` ([`llama.cpp`](docs/llama-cpp.md) router models).

### Keyboard shortcuts

For the full list, run `/hotkeys`. To customize bindings, edit `~/.atomic/agent/keybindings.json`, or the same file under `ATOMIC_CODING_AGENT_DIR`. For all action IDs, see [Keybindings](docs/keybindings.md).

The following table shows the default keyboard shortcuts:

| Key | Action |
| --- | --- |
| `Ctrl+C` | Interrupt active or queued work. When Atomic is idle, clear the editor. |
| `Ctrl+C` twice (idle) | Quit Atomic. |
| `Escape` | Cancel active work and hold queued messages. |
| `Escape` twice | Open `/tree`. |
| `Ctrl+L` | Open the model selector. |
| `Ctrl+P` or `Shift+Ctrl+P` (`Alt+P` on Windows and WSL) | Go to the next or previous scoped model. |
| `Shift+Tab` | Go to the next thinking level. |
| `Ctrl+O` | Collapse or expand tool output. |
| `Ctrl+T` | Collapse or expand thinking blocks. |
| `Ctrl+G` | Open the current editor buffer in your external editor. |

### Message queue

You can queue messages while the agent works:

- **`Enter`:** Queues a steering message. Atomic delivers it after the tool calls of the current turn are complete.
- **`Alt+Enter`** (macOS and Linux) or **`Ctrl+Q`** (Windows and WSL): Queues a follow-up message. Atomic delivers it after the agent completes all work.
- **`Escape`** or **`Ctrl+C`:** Cancels active work, and pauses the queued messages in place. When you send the next usual message, Atomic resumes the held messages one time, in order. While Atomic is idle, `Ctrl+C` clears the editor. A second quick press quits, and Atomic does not release the held messages.
- **`Alt+Up`** (macOS and Linux) or **`Alt+Q`** (Windows and WSL): Puts queued messages back in the editor. Atomic does not resume them.

To configure these settings, see [Settings](docs/settings.md):

- `steeringMode`: `"all"` (default) or `"one-at-a-time"`.
- `followUpMode`: `"one-at-a-time"` (default) or `"all"`.
- `transport`: `"sse"`, `"websocket"`, `"websocket-cached"`, or `"auto"`.

---

## Sessions

Sessions store an append-only tree of entries (`id` and `parentId`). As a result, you can branch in place in one session. For more information, see these pages:

- [Session format](docs/session-format.md)
- [Session storage](docs/storage.md)
- [Worktree snapshots](docs/worktree-snapshots.md)
- [Resume on any machine](docs/guides/resume-on-any-machine.md#set-the-environment-up-with-a-blueprint)

### Management

Atomic saves sessions automatically for each working directory. By default, it uses the local SQLite session storage (`~/.atomic/workflows/journal.sqlite`). It can also use a shared PostgreSQL database. See [Session storage](docs/storage.md). Atomic can still read the legacy JSONL files in `~/.atomic/agent/sessions/` and `~/.pi/agent/sessions/`.

Use these CLI flags to open, import, name, or fork sessions:

```bash
atomic -c                    # Continue the most recent session
atomic -r                    # Browse and pick a past session
atomic --no-session          # Ephemeral run (released history might use disk)
atomic --session <id|prefix> # Open an exact ID or unique 8-hex UUID prefix
atomic --import <file>       # Import a format-4 JSONL export into storage
atomic --session-id <id>     # Open or create an exact project-local session ID
atomic --name "Refactor"     # Set the session display name
atomic --fork <id|prefix>    # Fork an exact ID or unique 8-hex UUID prefix
```

To copy the current session ID for `--session`, `--session-id`, or `--fork`, run `/session` in interactive mode.

<a id="branching"></a>

### Branch sessions

Use these commands to branch and copy the session history:

- **`/tree`:** Go to an earlier entry, and continue on a new branch in the same session. In `/tree`, use these keys:
  - Type to search.
  - `Ctrl+Left` or `Ctrl+Right`, or `Alt+Left` or `Alt+Right`: fold branches, or move between branches.
  - `Left` or `Right`: page.
  - `Ctrl+O`: change the filter (`default`, `no-tools`, `user-only`, `labeled-only`, `all`).
  - `Shift+L`: bookmark an entry with a label.
  - `Shift+T`: show or hide label timestamps.
- **`/fork`:** Select an earlier user message on the active branch. Atomic copies the path up to that message into a new session, and loads that prompt into the editor.
- **`/clone`:** Copy the full active branch into a new session, at the current point.
- **`--fork <id|prefix>`:** From the CLI, fork an existing session into the current project.

<p align="center"><img src="docs/images/tree-view.png" alt="Atomic interactive session tree view displaying branched turns, bookmarks, and filter options" width="600"></p>

### Compaction

When a session is near the context limit, compaction clears the active context window. By default, compaction makes no model call. Atomic leaves a recovery pointer for the agent. The pointer tells the agent where the earlier history is, and what to get back first with `read` and `search`: `<keepContext>` spans, requests, and constraints.

When you set `compactionModel`, that model replaces the context with a summary. Examples are `morph/morph-compactor` or a [custom remote compactor](docs/compaction/custom-compactors.md#configure-morph-or-add-a-custom-compactor).

Compaction works in two ways, and the full history stays:

- **Manual:** Run `/compact [instructions]`. The instructions tell the agent what to get back first.
- **Automatic:** Enabled by default. It runs on context overflow, where it compacts and tries again one time. It also runs near the limit. Configure it in `/settings` or `settings.json`.
- **The full history stays:** To see earlier entries again, use `/tree`. See [Compaction](docs/compaction.md).

Extensions can hide or replace an earlier message for future model turns with `context_edit`. The raw history and the usage records do not change:

```typescript
const assistantId = await sessionManager.appendMessage(partialAssistant);
// Omit from model context while keeping history.
await sessionManager.appendContextEdit(assistantId, null);
```

---

## Settings

Use `/settings` in interactive mode, or edit the JSON files directly in these locations:

| Location | Scope |
| --- | --- |
| `~/.atomic/agent/settings.json` | Global. The legacy `~/.pi/agent/settings.json` also works. |
| `.atomic/settings.json` | Project override. Atomic reads it only after you trust the project. The legacy `.pi/settings.json` also works. |

For all options and defaults, see [Settings](docs/settings.md).

### Model scoping with enabledModels

Set `enabledModels` in `settings.json`, or give `--models <patterns>` on the CLI. This setting limits the models for `Ctrl+P` cycling, and the models that subagents can select. The entries work in these ways:

- **Exact matches:** `provider/model-id`, for example `anthropic/claude-sonnet-4-6`, matches that model directly. The match is not case-sensitive.
- **Glob patterns:** Entries with `*`, `?`, or `[...]` match against `provider/id` and the bare model ID, for example `anthropic/claude-*` or `*:high`.
- **Fuzzy matching:** If an entry has no glob characters and matches no exact ID, Atomic uses substring matching across the available models.
- **Thinking suffixes:** To pin a thinking level for an entry, add `:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh`, or `:max`. The suffix is not case-sensitive.
- **Interactive behavior:** When you save selections in `/scoped-models`, Atomic writes exact `provider/id` entries. When you select a model outside the scope with `/model`, Atomic automatically adds it to the global `enabledModels`.

For the full precedence, deduplication, and `fallbackModels` rules, see [Settings](docs/settings.md).

### Telemetry and update checks

At startup, Atomic does two independent network checks:

- **Update check:** Checks for a newer Atomic release. To disable it, set `ATOMIC_SKIP_VERSION_CHECK=1` (legacy `PI_SKIP_VERSION_CHECK=1`).
- **Version-adoption telemetry:** Measures if releases reach real interactive launches, and which versions stay in use. Atomic sends one `GET` request with no body to `https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption?version=<version>`. The request has the standard `atomic/<version> (<platform>; <runtime>; <arch>)` User-Agent. It has no UUID, cookie, auth header, or user data.
  - **When Atomic sends it:** Only in interactive mode. Atomic sends it on the first launch with new settings, or on the first launch after an upgrade to a version with changelog entries. Atomic does not send it on every launch, on npm install, on a reinstall that keeps the settings, or in `-p` or RPC mode.
  - **What is stored:** Only the UTC date, the version, and an aggregate count. To serve the request, the hosting provider (Cloudflare) processes transient connection metadata (IP, TLS).
  - **Consent:** Atomic sends the ping only if you share anonymous usage data in the first-run setup (`"enableAnalytics": true`). **Don't share** is the default. To override that choice, set `"enableInstallTelemetry"` to `true` or `false` in the global `settings.json`. `ATOMIC_TELEMETRY=0` (`PI_TELEMETRY=0`) disables the ping, and `ATOMIC_TELEMETRY=1`, `true`, or `yes` enables it. These settings do not change update checks.

To disable all network calls at startup, use `--offline`, or set `ATOMIC_OFFLINE=1` (`PI_OFFLINE=1`). This disables update checks, package update checks, and version-adoption telemetry. With `ATOMIC_OFFLINE=0` or `false`, Atomic stays online.

---

## Context files

At startup, Atomic loads `AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` in this order:

1. `~/.atomic/agent/` (global). The legacy `~/.pi/agent/` also works.
2. The parent directories, from the top down to the current directory
3. The current directory

In a directory, `AGENTS.override.md` replaces `AGENTS.md` and `CLAUDE.md`. Atomic joins the files from different directories. To disable the context files, use `--no-context-files` (`-nc`).

### System prompt

To replace the default system prompt, use `.atomic/SYSTEM.md` (project) or `~/.atomic/agent/SYSTEM.md` (global). To add text to the end of it, use `APPEND_SYSTEM.md`. The legacy `.pi/` paths also work.

---

## Customization

Change Atomic with prompt templates, skills, extensions, themes, and packages that you can share.

### Prompt templates

Save reusable Markdown prompts in `~/.atomic/agent/prompts/`, in `.atomic/prompts/`, or in an [Atomic package](#atomic-packages). The legacy `.pi/` paths also work. To expand a prompt, use `/<name>` with positional arguments: `$1`, `$2`, `$@`, `$ARGUMENTS`, or defaults such as `${1:-correctness}`:

```markdown
<!-- ~/.atomic/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: ${1:-correctness}
Additional context: $ARGUMENTS
```

For full syntax, see [Prompt templates](docs/prompt-templates.md).

### Skills

Skills are capability packages that load when they are necessary. They follow the [Agent Skills standard](https://agentskills.io). To start a skill, use `/skill:<name>`. The agent can also load a skill automatically from its description. Each `SKILL.md` needs YAML frontmatter with `name` and a `description` that is not empty:

```markdown
---
name: release-checklist
description: Run the repository release checks before tagging a version.
---

# Release checklist

## Steps

1. Run `npm run check`.
2. Run `npm run test:unit`.
```

Atomic finds skills in these locations:

- `~/.atomic/agent/skills/` (legacy `~/.pi/agent/skills/`) and `~/.agents/skills/`.
- In trusted projects only: `.atomic/skills/` (legacy `.pi/skills/`), and `.agents/skills/` in `cwd` and its parent directories. Atomic stops at the Git repository root, or at the file system root outside a repository.
- [Atomic packages](#atomic-packages).

For the rules to write skills and for precedence, see [Skills](docs/skills.md).

### Extensions

Extensions are TypeScript modules. They register tools, commands, keybindings, event handlers, and custom TUI components. This example registers a tool, a slash command, and a `tool_call` handler:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  atomic.registerTool({ name: "deploy", ... });
  atomic.registerCommand("stats", { ... });
  atomic.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can be `async`. Atomic waits for it before the startup continues. For example, an extension can get a remote model list before it calls `atomic.registerProvider()`. You can give the factory parameter any name. Older extensions and examples call it `pi`.

`turn_end` and `agent_before_settle` handlers can add structural entries and request a one-shot continuation. Always guard `continue: true`, so that it cannot loop forever. Turns that end in an error or an abort always exit. See [Extension events](docs/extensions/events.md).

Put extensions in `~/.atomic/agent/extensions/`, in `.atomic/extensions/`, or in an [Atomic package](#atomic-packages). The legacy `.pi/` paths also work. See [Extensions](docs/extensions.md) and [Extension examples](examples/extensions/).

### Themes

Atomic includes six built-in themes: `dark`, `light`, `catppuccin-frappe`, `catppuccin-latte`, `catppuccin-macchiato`, and `catppuccin-mocha`. Active custom themes watch their file path. When you save the file, the theme loads again automatically. This also applies to project themes, package themes, `--theme` themes, and renamed themes.

Put custom themes in `~/.atomic/agent/themes/`, in `.atomic/themes/`, or in an [Atomic package](#atomic-packages). The legacy `.pi/` paths also work. See [Themes](docs/themes.md).

### Atomic packages

You can share extensions, skills, prompts, themes, subagent definitions, MCP servers, and storage adapters through npm or Git. To find packages, go to [npmjs.com](https://www.npmjs.com/search?q=keywords%3Aatomic-package) or [Discord](https://discord.com/channels/1456806362351669492/1457744485428629628).

> **Warning:** Atomic packages run with full system access. Extensions run any code, and skills can tell the model to run commands. Before you install a third-party package, examine its source code.

Use these commands to install, update, list, configure, and remove packages:

```bash
atomic install npm:@scope/atomic-tools
atomic install npm:@scope/atomic-tools@1.2.3    # Pinned version
atomic install git:github.com/org/repo
atomic install git:github.com/org/repo@v1       # Pinned tag or commit
atomic install git:git@github.com:org/repo
atomic install https://github.com/org/repo@v1
atomic install ssh://git@github.com/org/repo@v1
atomic remove npm:@scope/atomic-tools           # Alias: atomic uninstall
atomic list
atomic update                                   # Update Atomic only
atomic update --all                             # Update Atomic and packages
atomic update --extensions                      # Update packages only
atomic update --models                          # Force-refresh model catalogs
atomic update --self --force                    # Reinstall even if current
atomic update npm:@scope/atomic-tools           # Update one package
atomic config [-l]                              # Enable or disable resources
```

Know these details when you manage packages:

- For installs in the project only, add `-l`. Atomic then uses `.atomic/git/` and `.atomic/npm/`. Global Git installs are in `~/.atomic/agent/git/`.
- `atomic update --extensions` and `--all` skip Git packages that are pinned with `@ref`. To move a package to a different ref, run `atomic install git:HOST/ORG/REPO@REF`. Replace `HOST/ORG/REPO` with the Git path of the package, and `REF` with the branch, tag, or commit.
- Git packages install their runtime dependencies automatically with `npm`, `bun`, or `pnpm`. To wrap your package manager, use `npmCommand` in `settings.json`.

Declare the resources under the `atomic` key in `package.json`. The legacy `pi` key also works. You can also use the convention directories `extensions/`, `skills/`, `prompts/`, and `themes/`:

```json
{
  "name": "my-atomic-package",
  "keywords": ["atomic-package"],
  "atomic": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"]
  }
}
```

For all packaging options and filters, see [Packages](docs/packages.md).

---

## Programmatic usage

Embed Atomic in TypeScript apps with the SDK, or integrate it from any language over RPC.

### SDK

This example creates a session that uses a local SQLite database. It sends a prompt, and then disposes of the session:

```typescript
import { createAgentSession } from "@bastani/atomic";

// Builds a ModelRuntime from the active agent directory's auth.json and
// models.json by default. Pass `sessionStore` for SQLite, JSONL, in-memory,
// or PostgreSQL persistence.
const { session } = await createAgentSession({
  sessionStore: { kind: "sqlite", path: "./sessions.sqlite" },
});

try {
  await session.prompt("What files are in the current directory?");
} finally {
  await session.dispose();
}
```

For more SDK capabilities, see these guides:

- **Session storage:** Configure SQLite, JSONL, in-memory, or PostgreSQL 16+ (`@bastani/atomic-storage-postgres`) session storage with `createAgentSession()` or `createAgentSessionRuntime()`. See [SDK session storage](docs/sdk/storage.md) ([docs.bastani.ai/sdk/storage](https://docs.bastani.ai/sdk/storage)).
- **Structured decisions:** Make typed classifier or chat decisions that a schema validates, without a session. Use `decide()` and `generateStructuredOutput()`. See [Structured decisions](docs/sdk/structured-decisions.md).
- **Multi-session runtimes and guides:** See [TypeScript SDK](docs/sdk.md), [SDK web server](docs/sdk/web-server.md), and [SDK examples](examples/sdk/).

### RPC mode

To start Atomic in JSON-RPC mode over stdin and stdout, run this command:

```bash
atomic --mode rpc
```

RPC uses strict JSONL framing, with LF between records. Split records on `\n` only. Do not use line readers that also split on Unicode line separators in JSON payloads, such as Node `readline`. See [RPC mode](docs/rpc.md).

---

## Philosophy

Atomic has a small core that you can extend, and first-party integrations for frequent engineering workflows:

- **Extensible core:** Replace tools, UI components, providers, and procedures through [extensions](#extensions), [skills](#skills), and [Atomic packages](#atomic-packages).
- **Bundled integrations:** Subagents, MCP, web access, and Intercom are packaged extensions. As a result, you can configure and replace them.
- **Explicit security:** Control trust for each project with `/trust`. Isolate execution in containers, or add custom confirmation hooks with extensions.
- **Composable task execution:** Use codemode scripts, subagents, background tasks (`/tasks`), and file-based todos together. You are not limited to one fixed pipeline.

---

## CLI reference

Run Atomic with this syntax:

```bash
atomic [options] [--] [@files...] [messages...]
```

### Subcommands

A subcommand does one job and exits without starting a session. `atomic --help` lists the following subcommands:

```text
  atomic install <source> [-l]     Install a package (-l: this project only)
  atomic remove <source> [-l]      Remove a package (uninstall is an alias)
  atomic update [source] [--all]   Update the CLI, a package, or everything (--all)
  atomic list                      List installed packages
  atomic config [-l]               Turn extensions, skills, prompts, and themes on or off
  atomic auth <command>            Sign in or out, check a provider, or print a credential
  atomic claude setup-token        Print a one-year Claude subscription token without saving it
  atomic usage [--json]            Show usage for signed-in accounts
  atomic mcp <command>             Configure MCP servers, check connections, and sign in
  atomic storage <command>         Check and set up session storage; export and import sessions; free disk space
  atomic intercom <command>        Show, restart, or upgrade this machine's Intercom broker
  atomic snapshots <command>       Save, restore, and roll back worktree snapshots
  atomic blueprint cache-key       Print cache keys and paths for a runner's cache action (actions/cache)
  atomic <command> --help          Show help for a command
```

For the options and exit codes of each subcommand, see the [CLI reference](docs/reference/cli.md#subcommands).

### Modes

These flags select the execution mode:

| Flag | Description |
| --- | --- |
| *(default)* | Interactive fullscreen TUI. |
| `-p`, `--print` | Show the response and exit. Piped stdin comes before the prompt text. |
| `--mode json` | Stream events as JSON lines ([JSON event stream](docs/json.md)). |
| `--mode rpc` | JSON-RPC over stdin and stdout ([RPC mode](docs/rpc.md)). |
| `--export <file> [output]` | Export a session to HTML. |

### Model options

These flags control the model selection, the thinking level, and fallbacks:

| Option | Description |
| --- | --- |
| `--provider <name>` | The provider to search for `--model`. Needs `--model`. |
| `--model <pattern>` | A model ID or pattern. Supports `provider/id` and `:<thinking>`, which is not case-sensitive. |
| `--api-key <key>` | Overrides the API key. |
| `--thinking <level>` | Thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `--models <patterns>` | Patterns for `Ctrl+P` cycling, separated by commas. Supports globs and fuzzy matching. |
| `--fallback-models <models>` | `provider/model[:thinking]` IDs, separated by commas. For this run, Atomic uses them in order as fallbacks. |
| `--no-fallback` | Disable automatic model fallback for this run. |
| `--list-models [search]` | List available models. |

### Session and storage options

These flags select, import, fork, or configure session storage:

| Option | Description |
| --- | --- |
| `-c`, `--continue` | Continue the most recent session. |
| `-r`, `--resume` | Browse and pick a past session. |
| `--session <id\|prefix>` | Open by exact ID or unique 8-hex UUID prefix. |
| `--import <file>` | Import a format-4 JSONL export into storage. |
| `--session-id <id>` | Open or create an exact project session ID. |
| `--fork <id\|prefix>` | Fork by exact ID or unique 8-hex UUID prefix. |
| `--session-dir <dir>` | Select a JSONL directory for session storage and lookup. |
| `--session-store <path>` | Select a SQLite session database. |
| `--session-prefix <prefix>` | Table prefix for `--session-store` (default: empty). |
| `--storage <json>` | JSON for the shared storage selection of this process. Atomic never saves it. |
| `--storage-file <path>` | Read the `--storage` JSON selection from a file. |
| `--name <name>`, `-n <name>` | Set the session display name. |
| `--no-session` | Do not save a resumable session. [Released history can use the disk](docs/sessions.md). |

### Tool options

These flags filter the active tools for a run:

| Option | Description |
| --- | --- |
| `--tools <list>`, `-t <list>` | An allowlist of tool names or `*` patterns (built-in, extension, custom), separated by commas. MCP tools stay unless an entry starts with `mcp__`. A list with only `+name` and `-name` entries changes the default selection. Intercom obeys the allowlist and the exclusions. |
| `--exclude-tools <list>`, `-xt <list>` | A denylist of tool names or `*` patterns, separated by commas. It also applies to MCP tools and Intercom. |
| `--no-builtin-tools`, `-nbt` | Disables built-in tools by default. Extension and custom tools stay enabled. This flag selects tools only. To skip the load of the built-in extensions, use `--no-builtin-extensions`. |
| `--no-tools`, `-nt` | Disables all tools, also Intercom, and also when you give `--tools`. |

The default built-in tools are `read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, and `codemode`. On native Windows, `powershell` is also a default when it is available. See [Built-in tools](docs/tools.md).

### Project trust options

These flags override project trust for one run:

| Option | Description |
| --- | --- |
| `--approve`, `-a` | Trust project-local resources for this run. |
| `--no-approve`, `-na` | Ignore project-local resources for this run. |

Project trust controls `.atomic` and `.pi` resources, project settings, project context files, and the project `.agents/skills`. To manage saved decisions, use `/trust`. See [Security](docs/security.md).

### Resource options

These flags load or disable extensions, skills, templates, themes, and context files:

| Option | Description |
| --- | --- |
| `-e`, `--extension <source>` | Load an extension from a path, npm, or Git, or a built-in extension as `builtin:NAME` (repeatable). |
| `--no-extensions`, `-ne` | Loads no extension from settings, packages, extension folders, or legacy configuration. Built-in extensions and `-e` sources still load. |
| `--no-builtin-extensions` | Loads none of the optional built-in extensions: subagents, MCP, web access, codemode, tool search, and llama.cpp. Intercom is mandatory, so it still loads. `-e builtin:NAME` sources also still load. |
| `--no-mcp` | Disable built-in MCP support for this run. |
| `--skill <path>` | Load a skill (repeatable). |
| `--no-skills`, `-ns` | Disable skill discovery. |
| `--prompt-template <path>` | Load a prompt template (repeatable). |
| `--no-prompt-templates`, `-np` | Disable prompt template discovery. |
| `--theme <path>` | Load a theme (repeatable). |
| `--use-theme <name[/name]>` | Set the interactive theme for this run without saving it. |
| `--no-themes` | Disable theme discovery. |
| `--no-context-files`, `-nc` | Disable context-file loading. |

To override `settings.json`, use `--no-*` together with explicit flags, for example `--no-extensions -e ./my-ext.ts`. For a run with only the core tools, Intercom, and your `-e` sources, use both `--no-extensions` and `--no-builtin-extensions`.

### Other options

These flags control system prompts, network access, diagnostics, and output:

| Option | Description |
| --- | --- |
| `--system-prompt <text>` | Replaces the default system prompt. Context files and skills are still added. |
| `--append-system-prompt <text>` | Adds text or file contents to the end of the system prompt (repeatable). |
| `--offline` | Disables network operations at startup: update checks, package updates, and telemetry. |
| `--debug` | Enables debug mode for this run, the same as `ATOMIC_DEBUG=1`. |
| `--verbose` | Forces a verbose startup. |
| `--` | Stops option parsing. Atomic uses the remaining arguments as prompts or `@file` inputs. |
| `-h`, `--help` | Shows help. |
| `-v`, `--version` | Shows the version. |

### File arguments

To attach files to the prompt, put `@` before them:

```bash
atomic @prompt.md "Answer this"
atomic -p @screenshot.png "What's in this image?"
atomic @code.ts @test.ts "Review these files"
```

### Examples

These commands show frequent interactive, print, model, and read-only invocations:

```bash
# Interactive with initial prompt
atomic "List all .ts files in src/"
# Non-interactive print mode
atomic -p "Summarize this codebase"
# Prompt starting with a dash
atomic -p -- "- Summarize these points"
# Piped stdin
cat README.md | atomic -p "Summarize this text"
# Provider/model prefix
atomic --model openai/gpt-4o "Help me refactor"
# Thinking level shorthand
atomic --model sonnet:high "Solve this complex problem"
# Scope Ctrl+P cycling
atomic --models "claude-*,gpt-4o"
# Read-only mode
atomic --tools read,search,find -p "Review the code"
# Explicit thinking level
atomic --thinking high "Solve this complex problem"
```

### Environment variables

When both an `ATOMIC_*` variable and its legacy `PI_*` alias are set, the `ATOMIC_*` variable has priority. For the complete list, see [Environment variables](docs/environment-variables.md).

The following table shows the main runtime environment variables:

| Variable | Description |
| --- | --- |
| `AI_AGENT` | The CLI, RPC, binary entry points, and child processes of Atomic set it to `atomic`, so that tools can identify them. The environment object of the caller does not change. |
| `ATOMIC_CODING_AGENT_DIR` | Overrides the configuration directory. The default is `~/.atomic/agent`. Legacy name: `PI_CODING_AGENT_DIR`. |
| `ATOMIC_CODING_AGENT_SESSION_DIR` | A value that is not empty selects a JSONL session directory. `--session-dir` and `--no-session` override it. It has no legacy `PI_*` alias. |
| `ATOMIC_STORAGE` | JSON for the shared storage selection of sessions and Intercom. |
| `ATOMIC_SESSIONS_STORAGE` | JSON for the storage selection of sessions only. It conflicts with `ATOMIC_CODING_AGENT_SESSION_DIR`. |
| `ATOMIC_PACKAGE_DIR` | Overrides the package directory, for Nix or Guix store paths. Legacy name: `PI_PACKAGE_DIR`. |
| `ATOMIC_OFFLINE` | `1`, `true`, or `yes` disables network calls at startup. `0` or `false` stays online. Legacy name: `PI_OFFLINE`. |
| `ATOMIC_SKIP_VERSION_CHECK` | Skips the version check at startup. Legacy name: `PI_SKIP_VERSION_CHECK`. |
| `ATOMIC_SELF_UPDATE_COMMAND` | A custom command for self-updates with `atomic update`. Legacy name: `PI_SELF_UPDATE_COMMAND`. |
| `ATOMIC_TELEMETRY` | Overrides version-adoption pings: `1`, `true`, or `yes`, or `0`, `false`, or `no`. Legacy name: `PI_TELEMETRY`. |
| `ATOMIC_DEBUG` | `1` enables debug mode for this run. Legacy name: `PI_DEBUG`. |
| `ATOMIC_REDUCED_MOTION` | `1` skips startup animations and uses a static working indicator. |
| `ATOMIC_NO_PTY` | `1` disables PTY allocation for `bash` and `powershell` commands. Legacy name: `PI_NO_PTY`. |
| `ATOMIC_CACHE_RETENTION` | The retention of the provider prompt cache: `long` (default), `short`, or `none`. Legacy name: `PI_CACHE_RETENTION`. |
| `ATOMIC_OAUTH_CALLBACK_HOST` | The bind host for the local OAuth callback server during `/login`. The default is `127.0.0.1`. Legacy name: `PI_OAUTH_CALLBACK_HOST`. |
| `ATOMIC_SHARE_VIEWER_URL` | The base URL for `/share` links. The default is `https://bastani.ai/session/`. Legacy name: `PI_SHARE_VIEWER_URL`. |
| `ATOMIC_STDIN_TIMEOUT_MS` | In print mode, the time in milliseconds to wait for piped stdin before the start. The default is `2000`. `0` waits until EOF. Legacy name: `PI_STDIN_TIMEOUT_MS`. |
| `ATOMIC_TOOL_ABORT_GRACE_MS` | The grace period in milliseconds for an interrupted tool call before Atomic continues. The default is `10000`. |
| `ATOMIC_HEAP_MB` | The Node heap limit in MiB for the agent process. `0` keeps the default of Node. Legacy name: `PI_HEAP_MB`. |
| `NODE_COMPILE_CACHE` | Overrides the compile-cache directory of Node. `NODE_DISABLE_COMPILE_CACHE=1` disables the cache. |
| `VISUAL`, `EDITOR` | The external editor that `Ctrl+G` opens. |

Shell commands (`bash` and `powershell`) get a snapshot of the session at execution time in `ATOMIC_SESSION_ID`, `ATOMIC_PROVIDER`, `ATOMIC_MODEL`, and `ATOMIC_REASONING_LEVEL`. Matching `PI_*` aliases are also set. Atomic does not show session file paths. Other environment variables pass through with no change.

---

<a id="troubleshooting"></a>

## Troubleshoot common issues

Use these checks to correct frequent installation, authentication, and trust problems:

- **`atomic: command not found` after the install:** Open a new terminal, or add the install directory that the installer showed to your `PATH`. See [Install Atomic](https://docs.bastani.ai/getting-started/installation).
- **No models are available, or authentication errors occur:** To check the credentials, run `atomic auth check --provider PROVIDER`. Replace `PROVIDER` with a provider ID such as `anthropic`. You can also start `atomic` and run `/login`. See [Providers](docs/providers.md).
- **Project extensions, skills, or `.atomic/settings.json` do not load:** Run `/trust` in the project. For one run, start with `atomic --approve`. See [Security](docs/security.md).
- **You work offline, or behind a restricted network:** To skip update checks and telemetry, use `--offline` or set `ATOMIC_OFFLINE=1`.

<a id="contributing-and-development"></a>

## Contribute and develop

See [CONTRIBUTING.md](https://github.com/bastani-inc/atomic/blob/main/CONTRIBUTING.md) and [Development and diagnostics](docs/development.md).

## License

MIT

## See also

These packages are published together with `@bastani/atomic`:

- [@bastani/atomic-ai](https://www.npmjs.com/package/@bastani/atomic-ai): Unified LLM client and provider catalog
- [@bastani/atomic-agent-core](https://www.npmjs.com/package/@bastani/atomic-agent-core): Agent loop with tool execution, streaming, and hooks
- [@bastani/atomic-tui](https://www.npmjs.com/package/@bastani/atomic-tui): Differential terminal UI library
- [@bastani/atomic-codemode](https://www.npmjs.com/package/@bastani/atomic-codemode): Sandboxed JavaScript execution for tool scripting
- [@bastani/atomic-schema](https://www.npmjs.com/package/@bastani/atomic-schema): TypeScript-first JSON Schema builder and validator
- [@bastani/atomic-telemetry](https://www.npmjs.com/package/@bastani/atomic-telemetry): Vendor-neutral telemetry contracts, metrics, and trace renderers ([docs](docs/libraries/telemetry.md))
- [@bastani/atomic-storage-postgres](https://www.npmjs.com/package/@bastani/atomic-storage-postgres): Optional PostgreSQL 16+ storage adapter ([docs](docs/libraries/storage-postgres.md))
