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

Atomic is a terminal coding-agent runtime for developers who want inspectable, verifiable engineering loops. Use built-in tools for file edits and shell commands, [codemode](docs/codemode.md) to script multi-step checks, and [subagents](docs/subagents.md) to delegate work to isolated contexts. Extend Atomic with TypeScript [extensions](#extensions), [skills](#skills), [prompt templates](#prompt-templates), and [themes](#themes), or share them as [Atomic packages](#atomic-packages) through npm or Git.

Atomic bundles first-party integrations for [subagents](docs/subagents.md), [Model Context Protocol (MCP) servers](docs/mcp-servers.md), [web access](docs/web-access.md), and [Intercom](docs/intercom.md). Sessions save to local SQLite session storage by default, or several machines can share them through one PostgreSQL database ([Session storage](docs/storage.md)), paired with [worktree snapshots](docs/worktree-snapshots.md) and [environment blueprints](docs/guides/resume-on-any-machine.md#set-the-environment-up-with-a-blueprint) for cross-machine resume. For multi-step tasks, see [Orchestration](docs/orchestration.md); to convert an earlier workflow file into a skill, see [Migrating workflows](docs/orchestration/migrating-workflows.md).

Run Atomic interactively, in print or JSON mode, over RPC for process integration, or embedded through the TypeScript SDK.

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

Follow these steps to install Atomic, connect a model provider, and start a session.

### Before you begin

Before you install Atomic, confirm you have the following:

- **Installer tools:** `curl` and `tar` on macOS, Linux, or Windows Subsystem for Linux (WSL), or PowerShell on Windows.
- **Model-provider access:** A supported subscription sign-in or an API key.
- **Package-manager installs only:** Node.js 24.20.0 or later.

### Native install (recommended)

On macOS, Linux, or inside a WSL terminal, run the following command:

```bash
curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
```

On Windows, run the following command in PowerShell:

```powershell
irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex
```

Confirm that the installation succeeded by opening a new terminal and running:

```bash
atomic --version
```

The command prints the installed Atomic version. If your shell can't find `atomic`, follow the installer output to add the install directory to your `PATH`.

If you installed Atomic with npm, pnpm, or Bun, [switch to the native installer](https://docs.bastani.ai/getting-started/installation#switch-to-the-native-installer).

### Authenticate and run

To authenticate with an API key, export the key and start Atomic:

```bash
export ANTHROPIC_API_KEY=API_KEY
atomic
```

Replace the following:

- `API_KEY`: Your Anthropic API key.

To sign in with an existing subscription or browser sign-in instead, start Atomic and run `/login`:

```bash
atomic
```

In the editor, enter `/login` and choose your provider. To confirm your credentials before starting a session, run `atomic auth check --provider PROVIDER`, replacing `PROVIDER` with a provider ID such as `anthropic`. To check the provider of one model instead, pass `--model MODEL`, replacing `MODEL` with a model ID.

By default, Atomic loads built-in coding tools (`read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, `codemode`, plus `powershell` on native Windows when available). The `edit` tool performs exact-text replacement without requiring an earlier `read`. For tool details, see [Built-in tools](docs/tools.md).

**Platform guides:** [Windows](docs/windows.md) | [Alpine/musl Linux](docs/getting-started/installation.md#alpine-and-musl-linux-archives) | [tmux](docs/tmux.md) | [Herdr](docs/herdr.md) | [Terminal setup](docs/terminal-setup.md) | [Shell aliases](docs/shell-aliases.md)

### Advanced installation options

You can also install Atomic as a global package with npm, pnpm, or Bun, though the native installer is recommended. Package-manager installs use [Node.js 24.20.0 or newer](https://docs.bastani.ai/getting-started/installation#nodejs-version) by default, even if you install with Bun. Run one of the following commands:

```bash
npm install -g @bastani/atomic
# or: pnpm add -g @bastani/atomic
# or: bun add -g @bastani/atomic
```

For installer options, updates, and uninstalling, see [Install Atomic](https://docs.bastani.ai/getting-started/installation).

---

<div id="providers--models"></div>

## Providers and models

Atomic ships a curated list of tool-capable models for each built-in provider. Authenticate with `/login` or an API key, then pick any model with `/model` (`Ctrl+L`).

Atomic supports browser and subscription sign-ins through `/login` for the following providers:

- OpenRouter (browser Proof Key for Code Exchange (PKCE), optional key minting)
- Anthropic Claude Pro/Max
- OpenAI ChatGPT Plus/Pro (Codex)
- OpenAI ChatGPT sign-in (`openai`)
- GitHub Copilot
- Kimi Code (device authorization with automatic token refresh)
- Meta (Muse subscription)
- xAI (Grok/X subscription)

Atomic also supports API-key authentication for Anthropic, Anthropic API (`anthropic-api`), Ant Ling, OpenAI, OpenAI API (`openai-api`), OpenAI Decisions (`openai-decisions`), OpenAI Images (`openai-images`), Azure OpenAI, DeepSeek, NVIDIA NIM, Google Gemini, Google Decisions (`google-decisions`), Google Vertex, Amazon Bedrock, Mistral, Groq, Cerebras, Cloudflare AI Gateway, Cloudflare Workers AI, xAI, OpenRouter, Vercel AI Gateway, ZAI, ZAI Coding Plan (China), OpenCode Zen, OpenCode Go, Hugging Face, Fireworks, Together AI, Baseten, Kimi For Coding, Meta, MiniMax, MiniMax (China), Moonshot AI, Moonshot AI (China), Morph, Qwen Token Plan, Qwen Token Plan (Individual), Qwen Token Plan (China), Qwen Token Plan (Individual, China), TypeSafe, Xiaomi MiMo, and Xiaomi MiMo Token Plan (China / Amsterdam / Singapore).

For provider setup and environment variables, see [Providers](docs/providers.md).

Atomic supports the following model capabilities and custom-endpoint options:

- **Structured tool arguments:** Models that support strict JSON Schema or grammar-constrained tool calling enforce tool input schemas automatically. When a tool requires strict constraints that a model doesn't support, the call fails with an error instead of silently falling back. See [Extension authoring](docs/extensions/authoring.md#constrained-sampling) and [RPC protocol](docs/rpc/protocol.md#get_available_models).
- **Bearer auth for Anthropic:** Setting `ANTHROPIC_AUTH_TOKEN` authenticates Anthropic-compatible gateways with an `Authorization: Bearer` header (without sending `x-api-key`) across chat and summary requests.
- **Custom providers and models:** Add OpenAI-, Anthropic-, or Google-compatible providers in the active agent directory's `models.json` (normally `~/.atomic/agent/models.json`; not merged with legacy `.pi`). Configure custom sampling parameters, thinking token budgets, finish-reason behavior, and persisted `llama.cpp` models there, or write an extension for custom APIs and OAuth. See [Custom models](docs/models.md) and [Custom providers](docs/custom-provider.md).

---

## Interactive mode

<p align="center"><img src="docs/images/interactive-mode.png" alt="Atomic interactive terminal UI showing the startup header, conversation messages, prompt editor, and footer status bar" width="600"></p>

The fullscreen terminal user interface (TUI) has four areas from top to bottom:

- **Startup header:** Keybinding hints (run `/hotkeys` for all), loaded context files, prompt templates, skills, and extensions.
- **Messages:** Prompts, responses, tool calls and results, notices, errors, and extension UI.
- **Editor:** Input box whose border color reflects the active thinking level, with a status row showing streaming activity.
- **Footer:** Working directory, session name, token and cache usage, cost, context usage, and active model.

[Extensions](#extensions) can replace the editor, show temporary dialogs (such as `/settings` or selectors), or add widgets, status lines, custom footers, and overlays.

### Editor

The following table lists common editor actions:

| Feature | How |
| --- | --- |
| File reference | Type `@` to fuzzy-search project files. |
| Path completion | Press **Tab** to complete paths. |
| Multi-line input | Press `Shift+Enter` or `Ctrl+J` (`Ctrl+Enter` or `Shift+Enter` on Windows Terminal). |
| Images | Press `Ctrl+V` (`Alt+V` or `Ctrl+V` on Windows and WSL) or drag onto the terminal. |
| Shell commands | Run `!command` to send output to the model, or `!!command` to run without sending output. |

For all editing shortcuts, see [Keybindings](docs/keybindings.md).

### Commands

Type `/` in the editor to browse commands. [Extensions](#extensions) register custom commands, [skills](#skills) run as `/skill:<name>`, and [prompt templates](#prompt-templates) expand as `/<template>`.

The following table lists the built-in slash commands:

| Command | Description |
| --- | --- |
| `/login [provider]`, `/logout [provider]` | Configure or remove OAuth and API-key credentials. |
| `/model [provider/model]` | Switch models and save the choice as the startup default. |
| `/thinking [level]` | Switch the thinking level and save it as the startup default. |
| `/scoped-models` | Enable or disable models for `Ctrl+P` cycling. |
| `/settings` | Edit theme, message delivery, transport, and other preferences. |
| `/usage` | Show usage for signed-in subscription accounts. |
| `/resume [id]` | Browse and pick a past session, or open one directly. |
| `/new` | Start a new session. |
| `/name <name>` | Set the session display name. |
| `/session [snapshot]` | Show session ID, storage, messages, tokens, and cost, or inspect worktree snapshots. |
| `/tree` | Jump to any point in the session and branch from there. |
| `/fork` | Create a new session from an earlier user message. |
| `/clone` | Duplicate the active branch into a new session. |
| `/compact [instructions]` | Clear or compact the context window; the agent recovers needed details from history. |
| `/copy` | Copy the last assistant message to the clipboard. |
| `/export [file]` | Export the session to HTML (default) or `.jsonl`. |
| `/import <file>` | Import and resume a session from a JSONL export. |
| `/share` | Upload as a secret GitHub gist with a shareable HTML link. |
| `/tools` | Show active, inactive, and missing tools. |
| `/tasks` | Inspect and manage running subagents and background shells. |
| `/trust` | Save the project trust decision for future sessions. |
| `/reload` | Reload keybindings, extensions, skills, prompts, and context files (active custom themes hot-reload on save). |
| `/hotkeys` | List all keyboard shortcuts. |
| `/changelog` | Show version history. |
| `/exit`, `/quit` | Exit Atomic. |

**Bundled extension commands:** `/agents` ([subagents](docs/subagents.md)), `/mcp` ([MCP servers](docs/mcp-servers.md)), `/intercom` ([Intercom](docs/intercom.md)), `/websearch`, `/curator`, `/search`, `/google-account` ([web access](docs/web-access.md)), and `/llama` ([`llama.cpp`](docs/llama-cpp.md) router models).

### Keyboard shortcuts

Run `/hotkeys` for the full list, or customize bindings in `~/.atomic/agent/keybindings.json` (or under `ATOMIC_CODING_AGENT_DIR`). For every action ID, see [Keybindings](docs/keybindings.md).

The following table lists the default keyboard shortcuts:

| Key | Action |
| --- | --- |
| `Ctrl+C` | Interrupt active or queued work; when idle, clear the editor. |
| `Ctrl+C` twice (idle) | Quit Atomic. |
| `Escape` | Cancel active work and hold queued messages. |
| `Escape` twice | Open `/tree`. |
| `Ctrl+L` | Open the model selector. |
| `Ctrl+P` / `Shift+Ctrl+P` (`Alt+P` on Windows and WSL) | Cycle scoped models forward or backward. |
| `Shift+Tab` | Cycle the thinking level. |
| `Ctrl+O` | Collapse or expand tool output. |
| `Ctrl+T` | Collapse or expand thinking blocks. |
| `Ctrl+G` | Open the current editor buffer in your external editor. |

### Message queue

You can queue messages while the agent is still working:

- **`Enter`:** Queues a steering message, delivered after the current turn's tool calls finish.
- **`Alt+Enter`** (macOS and Linux) or **`Ctrl+Q`** (Windows and WSL): Queues a follow-up message, delivered after the agent finishes all work.
- **`Escape`** or **`Ctrl+C`:** Cancels active work and pauses queued messages in place. Sending the next regular message resumes held messages once in order. While idle, `Ctrl+C` clears the editor and a second quick press quits without releasing held messages.
- **`Alt+Up`** (macOS and Linux) or **`Alt+Q`** (Windows and WSL): Pulls queued messages back into the editor instead of resuming them.

Configure `steeringMode` (default `"all"`, or `"one-at-a-time"`), `followUpMode` (default `"one-at-a-time"`, or `"all"`), and `transport` (`"sse"`, `"websocket"`, `"websocket-cached"`, `"auto"`) in [Settings](docs/settings.md).

---

## Sessions

Sessions store an append-only tree of entries (`id` and `parentId`), so you can branch in place within one session. For format, session storage, worktree snapshots, and cross-machine resume details, see [Session format](docs/session-format.md), [Session storage](docs/storage.md), [Worktree snapshots](docs/worktree-snapshots.md), and [Resume on any machine](docs/guides/resume-on-any-machine.md#set-the-environment-up-with-a-blueprint).

### Management

Sessions auto-save per working directory in the default local SQLite session storage (`~/.atomic/workflows/journal.sqlite`), or in a shared PostgreSQL database. See [Session storage](docs/storage.md). Legacy `~/.atomic/agent/sessions/` and `~/.pi/agent/sessions/` JSONL files remain readable.

Use the following CLI flags to open, import, name, or fork sessions:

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

Run `/session` interactively to copy the current session ID for `--session`, `--session-id`, or `--fork`.

<a id="branching"></a>

### Branch sessions

Use the following commands to branch and copy session history:

- **`/tree`:** Jump to any earlier entry and continue on a new branch without creating a new session. Type to search, press `Ctrl+Left`/`Ctrl+Right` or `Alt+Left`/`Alt+Right` to fold or jump branches, and press `Left`/`Right` to page. Press `Ctrl+O` to cycle filters (`default`, `no-tools`, `user-only`, `labeled-only`, `all`), `Shift+L` to bookmark an entry with a label, and `Shift+T` to show or hide label timestamps.
- **`/fork`:** Pick an earlier user message on the active branch, copy the path up to it into a new session, and load that prompt into the editor.
- **`/clone`:** Duplicate the full active branch into a new session at the current point.
- **`--fork <id|prefix>`:** Fork an existing session from the CLI into the current project.

<p align="center"><img src="docs/images/tree-view.png" alt="Atomic interactive session tree view displaying branched turns, bookmarks, and filter options" width="600"></p>

### Compaction

When a session approaches the context limit, compaction clears the active context window without a model call by default. Atomic leaves a recovery pointer telling the agent where earlier history lives and what to recover first (`<keepContext>` spans, requests, and constraints) using `read` and `search`. Setting `compactionModel` (such as `morph/morph-compactor` or a [custom remote compactor](docs/compaction/custom-compactors.md#configure-morph-or-add-a-custom-compactor)) replaces the context with that model's summary instead.

Compaction works in two ways while preserving full history:

- **Manual:** Run `/compact [instructions]` (instructions guide what the agent recovers first).
- **Automatic:** Enabled by default on context overflow (compacts and retries once) or near the limit. Configure in `/settings` or `settings.json`.
- **Full history stays intact:** Use `/tree` to revisit earlier entries. See [Compaction](docs/compaction.md).

Extensions can hide or replace an earlier message for future model turns with `context_edit` without altering raw history or usage records:

```typescript
const assistantId = await sessionManager.appendMessage(partialAssistant);
// Omit from model context while keeping history.
await sessionManager.appendContextEdit(assistantId, null);
```

---

## Settings

Use `/settings` interactively, or edit JSON files directly in the following locations:

| Location | Scope |
| --- | --- |
| `~/.atomic/agent/settings.json` | Global (legacy `~/.pi/agent/settings.json` also works). |
| `.atomic/settings.json` | Project override (legacy `.pi/settings.json` also works after you trust the project). |

For every option and default, see [Settings](docs/settings.md).

### Model scoping with enabledModels

Set `enabledModels` in `settings.json` (or pass `--models <patterns>` on the CLI) to limit the models cycled with `Ctrl+P` and restrict which models subagents can choose:

- **Exact matches:** `provider/model-id` (for example `anthropic/claude-sonnet-4-6`) matches that model directly, case-insensitively.
- **Glob patterns:** Entries containing `*`, `?`, or `[...]` match against both `provider/id` and the bare model ID (for example `anthropic/claude-*` or `*:high`).
- **Fuzzy matching:** Entries without glob characters that don't match an exact ID fall back to substring matching across available models.
- **Thinking suffixes:** Append `:off`, `:minimal`, `:low`, `:medium`, `:high`, `:xhigh`, or `:max` (case-insensitive) to pin a thinking level for that entry.
- **Interactive behavior:** Saving selections in `/scoped-models` writes exact `provider/id` entries. Picking an out-of-scope model with `/model` automatically appends it to global `enabledModels`.

For full precedence, deduplication, and `fallbackModels` details, see [Settings](docs/settings.md).

### Telemetry and update checks

Atomic runs two independent startup network checks:

- **Update check:** Checks for a newer Atomic release. Disable it with `ATOMIC_SKIP_VERSION_CHECK=1` (legacy `PI_SKIP_VERSION_CHECK=1`).
- **Version-adoption telemetry:** Measures whether releases reach real interactive launches and which versions stay in use. Atomic sends one bodyless `GET` request to `https://atomic-version-adoption.bastani-atomic.workers.dev/v1/version-adoption?version=<version>` with the standard `atomic/<version> (<platform>; <runtime>; <arch>)` User-Agent (no UUID, cookie, auth header, or user data).
  - **When it fires:** Interactive mode only, on the first launch with fresh settings or the first launch after upgrading to a version with changelog entries. It doesn't fire on every launch, on npm install, on reinstalls that keep settings, or in `-p`/RPC modes.
  - **What is stored:** Only UTC date, version, and an aggregate count. Cloudflare, the hosting provider, processes transient connection metadata (IP, TLS) to serve the request.
  - **Consent:** Atomic sends the ping only if you share anonymous usage data in the first-run setup (`"enableAnalytics": true`). **Don't share** is the default. To override that choice, set `"enableInstallTelemetry"` to `true` or `false` in the global `settings.json`. `ATOMIC_TELEMETRY=0` (`PI_TELEMETRY=0`) disables the ping, and `ATOMIC_TELEMETRY=1`, `true`, or `yes` enables it. These settings do not change update checks.

Pass `--offline` or set `ATOMIC_OFFLINE=1` (`PI_OFFLINE=1`) to disable all startup network calls (update checks, package update checks, and version-adoption telemetry). Setting `ATOMIC_OFFLINE=0` or `false` keeps Atomic online.

---

## Context files

At startup, Atomic loads `AGENTS.override.md`, `AGENTS.md`, or `CLAUDE.md` in the following order:

1. `~/.atomic/agent/` (global; legacy `~/.pi/agent/` also works)
2. Parent directories walking down to the current directory
3. The current directory

Within a directory, `AGENTS.override.md` replaces `AGENTS.md` and `CLAUDE.md`. Files from different directories concatenate. Disable context-file loading with `--no-context-files` (`-nc`).

### System prompt

Replace the default system prompt with `.atomic/SYSTEM.md` (project) or `~/.atomic/agent/SYSTEM.md` (global). Append to it with `APPEND_SYSTEM.md` (legacy `.pi/` paths also work).

---

## Customization

Tailor Atomic with prompt templates, skills, extensions, themes, and shareable packages.

### Prompt templates

Save reusable Markdown prompts in `~/.atomic/agent/prompts/`, `.atomic/prompts/` (legacy `.pi/` paths work), or an [Atomic package](#atomic-packages). Expand them with `/<name>` using positional arguments (`$1`, `$2`, `$@`, `$ARGUMENTS`, or defaults such as `${1:-correctness}`):

```markdown
<!-- ~/.atomic/agent/prompts/review.md -->
Review this code for bugs, security issues, and performance problems.
Focus on: ${1:-correctness}
Additional context: $ARGUMENTS
```

For full syntax, see [Prompt templates](docs/prompt-templates.md).

### Skills

Skills are on-demand capability packages following the [Agent Skills standard](https://agentskills.io). Trigger a skill with `/skill:<name>` or let the agent load it automatically from its description. Every `SKILL.md` requires YAML frontmatter with `name` and a non-empty `description`:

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

Atomic discovers skills from `~/.atomic/agent/skills/`, `~/.agents/skills/`, `.atomic/skills/`, `.agents/skills/` (walking up from `cwd`), legacy `.pi/skills/`, and [Atomic packages](#atomic-packages). For authoring and precedence rules, see [Skills](docs/skills.md).

### Extensions

Extensions are TypeScript modules that register tools, commands, keybindings, event handlers, and custom TUI components. The following example registers a tool, a slash command, and a `tool_call` handler:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  atomic.registerTool({ name: "deploy", ... });
  atomic.registerCommand("stats", { ... });
  atomic.on("tool_call", async (event, ctx) => { ... });
}
```

The default export can be `async`; Atomic awaits it before continuing startup (for example, to fetch a remote model list before calling `atomic.registerProvider()`). You can name the factory parameter anything; older extensions and examples call it `pi`.

`turn_end` and `agent_before_settle` handlers can append structural entries and request a one-shot continuation. Always guard `continue: true` so it can't loop indefinitely; error and aborted turns always exit. See [Extension events](docs/extensions/events.md).

Place extensions in `~/.atomic/agent/extensions/`, `.atomic/extensions/` (legacy `.pi/` paths work), or an [Atomic package](#atomic-packages). See [Extensions](docs/extensions.md) and [Extension examples](examples/extensions/).

### Themes

Atomic includes six built-in themes: `dark`, `light`, `catppuccin-frappe`, `catppuccin-latte`, `catppuccin-macchiato`, and `catppuccin-mocha`. Active custom themes watch their file path and hot-reload automatically on save (including project, package, `--theme`, and renamed themes).

Place custom themes in `~/.atomic/agent/themes/`, `.atomic/themes/` (legacy `.pi/` paths work), or an [Atomic package](#atomic-packages). See [Themes](docs/themes.md).

### Atomic packages

Share extensions, skills, prompts, themes, subagent definitions, MCP servers, and storage adapters through npm or Git. Browse packages on [npmjs.com](https://www.npmjs.com/search?q=keywords%3Aatomic-package) or [Discord](https://discord.com/channels/1456806362351669492/1457744485428629628).

> **Warning:** Atomic packages run with full system access. Extensions execute arbitrary code, and skills can instruct the model to run commands. Review source code before installing third-party packages.

Use the following commands to install, update, list, configure, and remove packages:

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

Keep these details in mind when managing packages:

- Pass `-l` for project-local installs (`.atomic/git/` and `.atomic/npm/`; global Git installs live in `~/.atomic/agent/git/`).
- `atomic update --extensions` and `--all` skip pinned `@ref` Git packages. To move a package to another ref, run `atomic install git:HOST/ORG/REPO@REF`, replacing `HOST/ORG/REPO` with the package's Git path and `REF` with the branch, tag, or commit.
- Git packages install runtime dependencies automatically using `npm`, `bun`, or `pnpm` (you can wrap your package manager through `npmCommand` in `settings.json`).

Declare resources under the `atomic` key in `package.json` (the legacy `pi` key also works), or rely on convention directories (`extensions/`, `skills/`, `prompts/`, `themes/`):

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

For full packaging options and filters, see [Packages](docs/packages.md).

---

## Programmatic usage

Embed Atomic in TypeScript apps with the SDK or integrate from any language over RPC.

### SDK

The following example creates a session backed by a local SQLite database, sends a prompt, and disposes the session:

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

Explore the following SDK capabilities and guides:

- **Session storage:** Configure SQLite, JSONL, in-memory, and PostgreSQL 16+ (`@bastani/atomic-storage-postgres`) session storage with `createAgentSession()` or `createAgentSessionRuntime()`. See [SDK session storage](docs/sdk/storage.md) ([docs.bastani.ai/sdk/storage](https://docs.bastani.ai/sdk/storage)).
- **Structured decisions:** Make typed, schema-validated classifier or chat decisions without starting a session using `decide()` and `generateStructuredOutput()`. See [Structured decisions](docs/sdk/structured-decisions.md).
- **Multi-session runtimes and guides:** See [TypeScript SDK](docs/sdk.md), [SDK web server](docs/sdk/web-server.md), and [SDK examples](examples/sdk/).

### RPC mode

Start Atomic in JSON-RPC mode over stdin and stdout:

```bash
atomic --mode rpc
```

RPC uses strict LF-delimited JSONL framing. Split records on `\n` only, and avoid line readers such as Node `readline` that also split on Unicode line separators inside JSON payloads. See [RPC mode](docs/rpc.md).

---

## Philosophy

Atomic pairs a small, extensible core with bundled first-party integrations for common engineering workflows:

- **Extensible core:** Swap tools, UI components, providers, and procedures through [extensions](#extensions), [skills](#skills), and [Atomic packages](#atomic-packages).
- **Bundled integrations:** Subagents, MCP, web access, and Intercom ship as packaged extensions so they remain configurable and replaceable.
- **Explicit security:** Control trust per project with `/trust`, isolate execution in containers, or add custom confirmation hooks with extensions.
- **Composable task execution:** Combine codemode scripts, subagents, background tasks (`/tasks`), and file-based todos rather than locking into one rigid pipeline.

---

## CLI reference

Run Atomic with the following syntax:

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
  atomic usage [--json]            Show usage for signed-in accounts
  atomic mcp <command>             Configure MCP servers, check connections, and sign in
  atomic storage <command>         Check and set up session storage; export and import sessions; free disk space
  atomic intercom <command>        Show, restart, or upgrade this machine's Intercom broker
  atomic snapshots <command>       Save, restore, and roll back worktree snapshots
  atomic blueprint cache-key       Print cache keys and paths for a runner's cache action (actions/cache)
  atomic <command> --help          Show help for a command
```

For each subcommand's options and exit codes, see [CLI reference](docs/reference/cli.md#subcommands).

### Modes

The following flags select the execution mode:

| Flag | Description |
| --- | --- |
| *(default)* | Interactive fullscreen TUI. |
| `-p`, `--print` | Print the response and exit (puts piped stdin before the prompt text). |
| `--mode json` | Stream events as JSON lines ([JSON event stream](docs/json.md)). |
| `--mode rpc` | JSON-RPC over stdin and stdout ([RPC mode](docs/rpc.md)). |
| `--export <file> [output]` | Export a session to HTML. |

### Model options

The following flags control model selection, thinking level, and fallbacks:

| Option | Description |
| --- | --- |
| `--provider <name>` | Provider to search for `--model` (requires `--model`). |
| `--model <pattern>` | Model ID or pattern (supports `provider/id` and case-insensitive `:<thinking>`). |
| `--api-key <key>` | API key override. |
| `--thinking <level>` | Thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `--models <patterns>` | Comma-separated patterns for `Ctrl+P` cycling (globs and fuzzy matching). |
| `--fallback-models <models>` | Comma-separated `provider/model[:thinking]` IDs to fall back to in order for this run. |
| `--no-fallback` | Disable automatic model fallback for this run. |
| `--list-models [search]` | List available models. |

### Session and storage options

The following flags select, import, fork, or configure session storage:

| Option | Description |
| --- | --- |
| `-c`, `--continue` | Continue the most recent session. |
| `-r`, `--resume` | Browse and pick a past session. |
| `--session <id\|prefix>` | Open by exact ID or unique 8-hex UUID prefix. |
| `--import <file>` | Import a format-4 JSONL export into storage. |
| `--session-id <id>` | Open or create an exact project session ID. |
| `--fork <id\|prefix>` | Fork by exact ID or unique 8-hex UUID prefix. |
| `--session-dir <dir>` | Select a JSONL session storage and lookup directory. |
| `--session-store <path>` | Select a SQLite session database. |
| `--session-prefix <prefix>` | Table prefix for `--session-store` (default: empty). |
| `--storage <json>` | Shared storage selection JSON for this process (never saved). |
| `--storage-file <path>` | Read the `--storage` JSON selection from a file. |
| `--name <name>`, `-n <name>` | Set the session display name. |
| `--no-session` | Don't save a resumable session ([released history might use disk](docs/sessions.md)). |

### Tool options

The following flags filter active tools for a run:

| Option | Description |
| --- | --- |
| `--tools <list>`, `-t <list>` | Comma-separated allowlist of tool names or `*` patterns (built-in, extension, custom). Keeps MCP tools unless an entry starts with `mcp__`. Only `+name`/`-name` entries modify the default selection. Intercom follows the allowlist and exclusions. |
| `--exclude-tools <list>`, `-xt <list>` | Comma-separated denylist of tool names or `*` patterns, including MCP tools and Intercom. |
| `--no-builtin-tools`, `-nbt` | Disable built-in tools by default while keeping extension and custom tools enabled. It selects tools only; to skip loading the built-in extensions, use `--no-builtin-extensions`. |
| `--no-tools`, `-nt` | Disable every tool, including Intercom, even when `--tools` is also passed. |

Default built-in tools: `read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, `codemode`, plus `powershell` on native Windows when available. See [Built-in tools](docs/tools.md).

### Project trust options

The following flags override project trust for a single run:

| Option | Description |
| --- | --- |
| `--approve`, `-a` | Trust project-local resources for this run. |
| `--no-approve`, `-na` | Ignore project-local resources for this run. |

Project trust gates `.atomic`/`.pi` resources, project settings, project context files, and project `.agents/skills`. Manage saved decisions with `/trust`. See [Security](docs/security.md).

### Resource options

The following flags load or disable extensions, skills, templates, themes, and context files:

| Option | Description |
| --- | --- |
| `-e`, `--extension <source>` | Load an extension from a path, npm, or Git, or a built-in extension as `builtin:NAME` (repeatable). |
| `--no-extensions`, `-ne` | Load no extension from settings, packages, extensions folders, or legacy configuration. Built-in extensions and `-e` sources still load. |
| `--no-builtin-extensions` | Load none of the optional built-in extensions (subagents, MCP, web access, codemode, tool search, llama.cpp). Intercom, which is mandatory, and `-e builtin:NAME` sources still load. |
| `--no-mcp` | Disable built-in MCP support for this run. |
| `--skill <path>` | Load a skill (repeatable). |
| `--no-skills`, `-ns` | Disable skill discovery. |
| `--prompt-template <path>` | Load a prompt template (repeatable). |
| `--no-prompt-templates`, `-np` | Disable prompt template discovery. |
| `--theme <path>` | Load a theme (repeatable). |
| `--use-theme <name[/name]>` | Set the interactive theme for this run without saving it. |
| `--no-themes` | Disable theme discovery. |
| `--no-context-files`, `-nc` | Disable context-file loading. |

Combine `--no-*` with explicit flags to override `settings.json` (for example, `--no-extensions -e ./my-ext.ts`). Pass both `--no-extensions` and `--no-builtin-extensions` for a run with only the core tools, Intercom, and your `-e` sources.

### Other options

The following flags control system prompts, network access, diagnostics, and output:

| Option | Description |
| --- | --- |
| `--system-prompt <text>` | Replace the default system prompt (context files and skills still append). |
| `--append-system-prompt <text>` | Append text or file contents to the system prompt (repeatable). |
| `--offline` | Disable startup network operations (update checks, package updates, telemetry). |
| `--debug` | Turn on debug mode for this run (same as `ATOMIC_DEBUG=1`). |
| `--verbose` | Force verbose startup. |
| `--` | Stop option parsing; treat remaining arguments as prompts or `@file` inputs. |
| `-h`, `--help` | Show help. |
| `-v`, `--version` | Show version. |

### File arguments

Prefix files with `@` to attach them to the prompt:

```bash
atomic @prompt.md "Answer this"
atomic -p @screenshot.png "What's in this image?"
atomic @code.ts @test.ts "Review these files"
```

### Examples

The following commands show common interactive, print, model, and read-only invocations:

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

When both an `ATOMIC_*` variable and its legacy `PI_*` alias are set, the `ATOMIC_*` variable takes precedence. For the complete list, see [Environment variables](docs/environment-variables.md).

The following table lists the main runtime environment variables:

| Variable | Description |
| --- | --- |
| `AI_AGENT` | Set to `atomic` by CLI, RPC, binary entry points, and Atomic-owned child processes so tooling can identify them (the caller environment object isn't mutated). |
| `ATOMIC_CODING_AGENT_DIR` | Override config directory (default `~/.atomic/agent`; legacy `PI_CODING_AGENT_DIR`). |
| `ATOMIC_CODING_AGENT_SESSION_DIR` | Non-empty value selects a JSONL session directory (overridden by `--session-dir` and `--no-session`; no legacy `PI_*` alias). |
| `ATOMIC_STORAGE` | Shared storage selection JSON for sessions and Intercom. |
| `ATOMIC_SESSIONS_STORAGE` | Session-only storage selection JSON (conflicts with `ATOMIC_CODING_AGENT_SESSION_DIR`). |
| `ATOMIC_PACKAGE_DIR` | Override package directory (for Nix/Guix store paths; legacy `PI_PACKAGE_DIR`). |
| `ATOMIC_OFFLINE` | Set to `1`, `true`, or `yes` to disable startup network calls (`0`/`false` stays online; legacy `PI_OFFLINE`). |
| `ATOMIC_SKIP_VERSION_CHECK` | Skip the startup version check (legacy `PI_SKIP_VERSION_CHECK`). |
| `ATOMIC_SELF_UPDATE_COMMAND` | Custom command for `atomic update` self-updates (legacy `PI_SELF_UPDATE_COMMAND`). |
| `ATOMIC_TELEMETRY` | Override version-adoption pings (`1`/`true`/`yes` or `0`/`false`/`no`; legacy `PI_TELEMETRY`). |
| `ATOMIC_DEBUG` | Set to `1` to enable debug mode for this run (legacy `PI_DEBUG`). |
| `ATOMIC_REDUCED_MOTION` | Set to `1` to skip startup animations and use a static working indicator. |
| `ATOMIC_NO_PTY` | Set to `1` to disable PTY allocation for `bash` and `powershell` commands (legacy `PI_NO_PTY`). |
| `ATOMIC_CACHE_RETENTION` | Provider prompt-cache retention (`long` default, `short`, or `none`; legacy `PI_CACHE_RETENTION`). |
| `ATOMIC_OAUTH_CALLBACK_HOST` | Bind host for the local OAuth callback server during `/login` (default `127.0.0.1`; legacy `PI_OAUTH_CALLBACK_HOST`). |
| `ATOMIC_SHARE_VIEWER_URL` | Base URL for `/share` links (default `https://bastani.ai/session/`; legacy `PI_SHARE_VIEWER_URL`). |
| `ATOMIC_STDIN_TIMEOUT_MS` | Print-mode wait in milliseconds for piped stdin before starting (default `2000`; `0` waits until EOF; legacy `PI_STDIN_TIMEOUT_MS`). |
| `ATOMIC_TOOL_ABORT_GRACE_MS` | Grace period in milliseconds for an interrupted tool call before moving on (default `10000`). |
| `ATOMIC_HEAP_MB` | Node heap limit in MiB for the agent process (`0` keeps Node's default; legacy `PI_HEAP_MB`). |
| `NODE_COMPILE_CACHE` | Override Node's compile-cache directory (`NODE_DISABLE_COMPILE_CACHE=1` disables it). |
| `VISUAL`, `EDITOR` | External editor opened by `Ctrl+G`. |

Shell commands (`bash` and `powershell`) receive an execution-time session snapshot in `ATOMIC_SESSION_ID`, `ATOMIC_PROVIDER`, `ATOMIC_MODEL`, and `ATOMIC_REASONING_LEVEL` (with matching `PI_*` aliases). Session file paths aren't exposed, and other environment variables pass through unchanged.

---

<a id="troubleshooting"></a>

## Troubleshoot common issues

Use these checks to resolve common installation, authentication, and trust issues:

- **`atomic: command not found` after installing:** Open a new terminal or add the install directory printed by the installer to your `PATH`. See [Install Atomic](https://docs.bastani.ai/getting-started/installation).
- **No models available or authentication errors:** Run `atomic auth check --provider PROVIDER`, replacing `PROVIDER` with a provider ID such as `anthropic`, to verify credentials, or start `atomic` and run `/login`. See [Providers](docs/providers.md).
- **Project extensions, skills, or `.atomic/settings.json` aren't loading:** Run `/trust` inside the project or start with `atomic --approve` for a single run. See [Security](docs/security.md).
- **Working offline or behind a restricted network:** Pass `--offline` or set `ATOMIC_OFFLINE=1` to skip update checks and telemetry.

<a id="contributing-and-development"></a>

## Contribute and develop

See [CONTRIBUTING.md](https://github.com/bastani-inc/atomic/blob/main/CONTRIBUTING.md) and [Development and diagnostics](docs/development.md).

## License

MIT

## See also

The following packages publish alongside `@bastani/atomic`:

- [@bastani/atomic-ai](https://www.npmjs.com/package/@bastani/atomic-ai): Unified LLM client and provider catalog
- [@bastani/atomic-agent-core](https://www.npmjs.com/package/@bastani/atomic-agent-core): Agent loop with tool execution, streaming, and hooks
- [@bastani/atomic-tui](https://www.npmjs.com/package/@bastani/atomic-tui): Differential terminal UI library
- [@bastani/atomic-codemode](https://www.npmjs.com/package/@bastani/atomic-codemode): Sandboxed JavaScript execution for tool scripting
- [@bastani/atomic-schema](https://www.npmjs.com/package/@bastani/atomic-schema): TypeScript-first JSON Schema builder and validator
- [@bastani/atomic-telemetry](https://www.npmjs.com/package/@bastani/atomic-telemetry): Vendor-neutral telemetry contracts, metrics, and trace renderers ([docs](docs/libraries/telemetry.md))
- [@bastani/atomic-storage-postgres](https://www.npmjs.com/package/@bastani/atomic-storage-postgres): Optional PostgreSQL 16+ storage adapter ([docs](docs/libraries/storage-postgres.md))
