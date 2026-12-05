---
title: "Configure Atomic"
sidebarTitle: "Configure Atomic"
description: "Locate Atomic's configuration files, set global defaults in settings.json, and override settings per project."
---

This guide shows where Atomic stores configuration files, how to create a global `~/.atomic/agent/settings.json`, and how trusted project overrides in `.atomic/settings.json` merge over your global defaults. For the complete list of keys and defaults, see [Settings reference](/settings).

You can edit either settings file by hand or run `/settings` inside an interactive session to change common options. Both files use strict JSON (no `//` comments and no trailing commas).

## Before you begin

Complete [Install Atomic](/getting-started/installation) and [Authenticate a provider](/getting-started/authentication).

## Decide where each setting belongs

Use the following table to locate the right configuration file, command, or flag:

| What you want to configure | Where to put it | Guide |
| --- | --- | --- |
| Subscriptions, API keys, and cloud credentials | `/login`, `~/.atomic/agent/auth.json`, or provider environment variables | [Model providers](/providers) |
| Everyday model selection, thinking defaults, and fallbacks | `/model`, `/scoped-models`, or `settings.json` | [Choose a model](/models/choose-a-model) |
| Custom models, local servers, proxies, overrides, and remote compactors | `~/.atomic/agent/models.json` | [Configure custom models](/models) |
| Persistent preferences, tools, compaction, retries, and themes | `~/.atomic/agent/settings.json` and `.atomic/settings.json` | [Settings reference](/settings) |
| Local SQLite, JSONL, or shared PostgreSQL session storage | `storage` or `sessions.storage`, or `atomic storage join` | [Session storage](/storage) |
| Worktree snapshots | `snapshots` in `settings.json` | [Worktree snapshots](/worktree-snapshots) |
| Keyboard shortcuts | `~/.atomic/agent/keybindings.json` | [Keybindings](/keybindings) |
| One-run overrides for a single command | CLI flags (`--model`, `--models`, `--tools`, `--storage`) | [CLI reference](/reference/cli) |
| Process, CI, terminal, and diagnostic overrides | `ATOMIC_*` environment variables | [Environment variables](/environment-variables) |

<Note>
Building extensions or embedding Atomic in TypeScript? Extensions can register custom provider APIs and OAuth flows ([Build custom providers](/custom-provider)), and TypeScript hosts can pass settings and session storage programmatically ([Use the TypeScript SDK](/sdk) and [SDK session storage](/sdk/storage)).
</Note>

## Configuration files and directories

Atomic reads configuration from two scopes: global files in your home directory and optional project files inside a trusted repository.

### Global files (`~/.atomic/`)

Set `ATOMIC_CODING_AGENT_DIR` to relocate `~/.atomic/agent/`. On Windows, the default global config folder is `%USERPROFILE%\.atomic\agent\`. When a file doesn't exist in `~/.atomic/agent/`, Atomic checks legacy `~/.pi/agent/` where supported. The following table lists Atomic's global files and directories:

| Path | Purpose |
| --- | --- |
| `~/.atomic/agent/settings.json` | Global preferences, defaults, tools, session storage, snapshots, compaction, and packages ([Settings reference](/settings)) |
| `~/.atomic/agent/auth.json` | Saved OAuth tokens and API keys from `/login` and `atomic auth login` ([Model providers](/providers)) |
| `~/.atomic/agent/models.json` | Custom chat, classifier, and compactor models, proxies, and overrides ([Configure custom models](/models)) |
| `~/.atomic/agent/models-store.json` | Cached provider model catalogs refreshed in the background |
| `~/.atomic/agent/keybindings.json` | Custom keyboard shortcuts ([Keybindings](/keybindings)) |
| `~/.atomic/agent/mcp.json` | Global MCP server configurations ([MCP servers](/mcp-servers)) |
| `~/.atomic/agent/trust.json` | Saved per-project trust decisions ([Project trust](/security#project-trust)) |
| `~/.atomic/agent/SYSTEM.md`, `APPEND_SYSTEM.md` | Global system prompt replacement or standing instructions ([Add project instructions](/getting-started/project-instructions)) |
| `~/.atomic/agent/blueprint.yaml` | Global environment setup blueprint for restored worktrees ([Resume on any machine](/guides/resume-on-any-machine)) |
| `~/.atomic/agent/extensions/`, `skills/`, `prompts/`, `themes/` | User-level extensions, skills, prompt templates, and themes |
| `~/.atomic/agent/sessions/` | Opt-in JSONL session files when JSONL session storage is selected ([JSONL storage](/storage/jsonl)) |
| `~/.atomic/agent/snapshot-bases/` | Verified read-only (`0444`) prepared base disk images and stat stamps (`snapshots.baseCacheDir`) |
| `~/.atomic/agent/snapshot-images/` | Active sparse worktree disk images and local chain and restore markers (`snapshots.imageDir`) |
| `~/.atomic/agent/snapshot-cache/` | Verified local read-through cache for cloud snapshot storage ([Store snapshots in the cloud](/worktree-snapshots/cloud-storage)) |
| `~/.atomic/agent/worktree-snapshots/` | Environment blueprint build logs, differential build ledger, and exported `$ENVRC` files ([Resume on any machine](/guides/resume-on-any-machine)) |
| `~/.atomic/agent/bin/`, `cache/` | Managed helper binaries (`fd`, `rg`) and extension compile cache |
| `~/.atomic/agent/atomic-debug.log` | Debug event log and `/debug` dumps ([Diagnostics and debugging](/development#debugging)) |
| `~/.atomic/workflows/journal.sqlite` | Default local SQLite database for session conversations ([SQLite storage](/storage/sqlite)); snapshot data lives in `snapshots.storage` |
| `~/.atomic/web-search.json` | Web-access search provider settings and shortcuts ([Web access](/web-access)) |

### Project files (`.atomic/` and repository root)

Atomic checks `.atomic/` first, then legacy `.pi/` at lower precedence. The following table lists Atomic's project-level files and whether they require project trust:

| Path | Requires trust | Purpose |
| --- | --- | --- |
| `.atomic/settings.json` | Yes | Project-specific setting overrides |
| `.atomic/mcp.json` | Yes | Project MCP servers ([MCP servers](/mcp-servers)) |
| `.atomic/blueprint.yaml` | Yes | Repository setup blueprint for cross-machine resume ([Resume on any machine](/guides/resume-on-any-machine)) |
| `.atomic/SYSTEM.md`, `APPEND_SYSTEM.md` | Yes | Project system prompt replacement or appendix ([Add project instructions](/getting-started/project-instructions)) |
| `.atomic/extensions/`, `skills/`, `prompts/`, `themes/`, `agents/` | Yes | Project-local extensions, skills, templates, themes, and custom subagents (legacy `.atomic/workflows/` is also trust-gated) |
| `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md` | Yes | Project instructions at the repo root or subdirectories ([Add project instructions](/getting-started/project-instructions)) |
| `.atomic/todos/` | No | File-based task items managed by the built-in `todo` tool ([Built-in tools](/tools)) |

## Create a global settings file {#example}

Add `"$schema"` for editor validation and autocomplete, then set your defaults in `~/.atomic/agent/settings.json`:

```json
{
  "$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/settings.schema.json",
  "defaultProvider": "anthropic",
  "defaultModel": "claude-sonnet-4-6",
  "defaultThinkingLevel": "medium",
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3
  },
  "httpIdleTimeoutMs": 600000,
  "enabledModels": ["claude-*", "gpt-5*"],
  "warnings": {
    "anthropicExtraUsage": true
  },
  "packages": ["npm:@example/atomic-tools"]
}
```

In this example, `enabledModels` limits startup fallback, `Ctrl+P` cycling, `/model`, and child subagents to authenticated models matching `"claude-*"` or `"gpt-5*"`. Omit it or set `[]` to allow all authenticated models. See [Model scope (`enabledModels`)](/settings#enabledmodels).

Run `/reload` inside an open session (or restart Atomic) to apply manual edits to `settings.json`.

## Override settings per project {#project-overrides}

<Warning>
Project settings in `.atomic/settings.json` (and legacy `.pi/settings.json`) load only after you trust the project. Interactive sessions prompt once; non-interactive runs skip untrusted project settings unless you pass `--approve` (`-a`) or set global `defaultProjectTrust` to `"always"`. See [Project trust](/security#project-trust).
</Warning>

When a project is trusted, `.atomic/settings.json` merges over `~/.atomic/agent/settings.json` using these rules:

- **Nested objects merge recursively:** Override a single nested key (such as `compaction.reserveTokens`) without repeating its siblings.
- **`storage` and `sessions.storage` replace as whole objects:** Setting either key in a project file replaces the global object instead of merging fields.
- **Resource arrays combine across scopes:** `packages`, `extensions`, `skills`, `prompts`, and `themes` combine entries from global and project settings. When both scopes name the same package, the project entry wins. Use `!pattern` or `-exact` exclusions to hide a resource. Setting `"packages": []` in `.atomic/settings.json` clears only a legacy `.pi/settings.json` in the same project, not your global `~/.atomic/agent/settings.json`.
- **Other arrays and scalars replace global values:** Keys such as `enabledModels`, `fallbackModels`, `npmCommand`, `resume.cache`, and scalar settings replace the global value. Setting `"enabledModels": []` in a project file clears a global model scope for that project.
- **`defaultTools` supports additive modifiers:** A project `defaultTools` array containing only `+tool` or `-tool` entries layers onto global `defaultTools`. Any plain tool name or `[]` replaces the global list.
- **Global-only keys ignore project values:** Security-sensitive and host-level keys such as `defaultProjectTrust`, `httpProxy`, and `debug` are read only from global settings (see [Settings reference](/settings) for every global-only key). Project `storage` applies only to sessions—not Intercom multi-node routing—and `atomic update` reads `npmCommand` only from global settings.

### Example: adjust tools and skills for one repository

To enable `tool_search`, disable `codemode`, and hide a global skill inside one repository, add `.atomic/settings.json`:

```json
{
  "defaultTools": ["+tool_search", "-codemode"],
  "skills": ["!legacy-deploy"]
}
```

### Example: override one nested compaction field

Global `~/.atomic/agent/settings.json`:

```json
{
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384
  }
}
```

Project `.atomic/settings.json`:

```json
{
  "compaction": {
    "reserveTokens": 8192
  }
}
```

Resulting settings for the project:

```json
{
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 8192
  }
}
```

## Troubleshoot configuration

Check these causes if a setting doesn't take effect:

- **Settings file rejected at startup:** Check for trailing commas or `//` comments—`settings.json` must be strict JSON. Add `"$schema"` at the top so your editor flags syntax and key errors immediately.
- **Project `.atomic/settings.json` doesn't apply:** Confirm the project is trusted (`/trust` in interactive mode, or `--approve` in print mode), and check that the setting isn't global-only in [Settings reference](/settings).
- **Unexpected session storage behavior after setting project `storage`:** Remember that `storage` and `sessions.storage` replace as whole objects rather than merging field by field, and project `storage` doesn't change Intercom's multi-node routing. Run `atomic storage status` to inspect which selection won.

## Next steps

<Columns cols={2}>
  <Card title="Settings reference" href="/settings">
    Every supported key, type, default, and global-only rule.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Switch models daily, scope cycling, and configure fallbacks.
  </Card>
  <Card title="Session storage" href="/storage">
    Choose between local SQLite, JSONL, and shared PostgreSQL for conversations.
  </Card>
  <Card title="CLI reference" href="/reference/cli">
    Override configuration for a single run with CLI flags.
  </Card>
</Columns>
