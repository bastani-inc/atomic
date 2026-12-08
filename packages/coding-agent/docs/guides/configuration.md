---
title: "Configure Atomic"
sidebarTitle: "Configure Atomic"
description: "Locate Atomic's configuration files, set global defaults in settings.json, and override settings per project."
---

Use this guide to find the configuration files of Atomic and to make a global `~/.atomic/agent/settings.json` file. The guide also explains how the overrides in `.atomic/settings.json` of a trusted project merge over your global defaults. For the complete list of keys and defaults, see the [Settings reference](/settings).

You can edit the settings files manually. To change frequent options, you can also run `/settings` in an interactive session. Both files use strict JSON: no `//` comments and no trailing commas.

## Before you begin

Complete [Install Atomic](/getting-started/installation) and [Authenticate a provider](/getting-started/authentication).

## Decide where each setting belongs

Use the following table to find the correct configuration file, command, or flag:

| What you want to configure | Where to put it | Guide |
| --- | --- | --- |
| Subscriptions, API keys, and cloud credentials | `/login`, `~/.atomic/agent/auth.json`, or provider environment variables | [Model providers](/providers) |
| Daily model selection, thinking defaults, and fallbacks | `/model`, `/scoped-models`, or `settings.json` | [Choose a model](/models/choose-a-model) |
| Custom models, local servers, proxies, overrides, and remote compactors | `~/.atomic/agent/models.json` | [Configure custom models](/models) |
| Persistent preferences, tools, compaction, retries, and themes | `~/.atomic/agent/settings.json` and `.atomic/settings.json` | [Settings reference](/settings) |
| Local SQLite, JSONL, or shared PostgreSQL session storage | `storage` or `sessions.storage`, or `atomic storage join` | [Session storage](/storage) |
| Worktree snapshots | `snapshots` in `settings.json` | [Worktree snapshots](/worktree-snapshots) |
| Keyboard shortcuts | `~/.atomic/agent/keybindings.json` | [Keybindings](/keybindings) |
| Overrides for one command | CLI flags (`--model`, `--models`, `--tools`, `--storage`) | [CLI reference](/reference/cli) |
| Process, CI, terminal, and diagnostic overrides | `ATOMIC_*` environment variables | [Environment variables](/environment-variables) |

<Note>
**Extensions and TypeScript hosts:** Extensions can register custom provider APIs and OAuth flows. For more information, see [Build custom providers](/custom-provider). TypeScript hosts can give settings and session storage in code. For more information, see [Use the TypeScript SDK](/sdk) and [SDK session storage](/sdk/storage).
</Note>

## Configuration files and directories

Atomic reads configuration from two scopes: global files in your home directory, and optional project files in a trusted repository.

### Global files (`~/.atomic/`)

To use a different location for `~/.atomic/agent/`, set `ATOMIC_CODING_AGENT_DIR`. On Windows, the default global configuration folder is `%USERPROFILE%\.atomic\agent\`. When a file does not exist in `~/.atomic/agent/`, Atomic examines the legacy folder `~/.pi/agent/` where it supports this folder. The following table shows the global files and directories of Atomic:

| Path | Purpose |
| --- | --- |
| `~/.atomic/agent/settings.json` | Global preferences, defaults, tools, session storage, snapshots, compaction, and packages ([Settings reference](/settings)). |
| `~/.atomic/agent/auth.json` | Saved OAuth tokens and API keys from `/login` and `atomic auth login` ([Model providers](/providers)). |
| `~/.atomic/agent/models.json` | Custom chat, classifier, and compactor models, proxies, and overrides ([Configure custom models](/models)). |
| `~/.atomic/agent/models-store.json` | Cached provider model catalogs. Atomic refreshes them in the background. |
| `~/.atomic/agent/keybindings.json` | Custom keyboard shortcuts ([Keybindings](/keybindings)). |
| `~/.atomic/agent/mcp.json` | Global MCP server configurations ([MCP servers](/mcp-servers)). |
| `~/.atomic/agent/trust.json` | Saved trust decisions for each project ([Project trust](/security#project-trust)). |
| `~/.atomic/agent/SYSTEM.md`, `APPEND_SYSTEM.md` | Global replacement of the system prompt, or global standing instructions ([Add project instructions](/getting-started/project-instructions)). |
| `~/.atomic/agent/blueprint.yaml` | Global environment setup blueprint for restored worktrees ([Resume on any machine](/guides/resume-on-any-machine)). |
| `~/.atomic/agent/extensions/`, `skills/`, `prompts/`, `themes/` | Extensions, skills, prompt templates, and themes at the user level. |
| `~/.atomic/agent/sessions/` | JSONL session files, when you select JSONL session storage ([JSONL storage](/storage/jsonl)). |
| `~/.atomic/agent/snapshot-bases/` | Verified read-only (`0444`) prepared base disk images and stat stamps (`snapshots.baseCacheDir`). |
| `~/.atomic/agent/snapshot-images/` | Active sparse worktree disk images, and local chain and restore markers (`snapshots.imageDir`). |
| `~/.atomic/agent/snapshot-cache/` | Verified local read-through cache for cloud snapshot storage ([Store snapshots in the cloud](/worktree-snapshots/cloud-storage)). |
| `~/.atomic/agent/worktree-snapshots/` | Build logs of the environment blueprint, the differential build ledger, and exported `$ENVRC` files ([Resume on any machine](/guides/resume-on-any-machine)). |
| `~/.atomic/agent/bin/`, `cache/` | Managed helper binaries (`fd`, `rg`) and the extension compile cache. |
| `~/.atomic/agent/atomic-debug.log` | Debug event log and `/debug` dumps ([Diagnostics and debugging](/development#debugging)). |
| `~/.atomic/workflows/journal.sqlite` | The default local SQLite database for session conversations ([SQLite storage](/storage/sqlite)). Snapshot data is in `snapshots.storage`. |
| `~/.atomic/web-search.json` | Search provider settings and shortcuts for web access ([Web access](/web-access)). |

### Project files (`.atomic/` and repository root)

Atomic examines `.atomic/` first. Then it examines the legacy folder `.pi/`, which has a lower precedence. The following table shows the project files of Atomic, and if they need project trust:

| Path | Needs trust | Purpose |
| --- | --- | --- |
| `.atomic/settings.json` | Yes | Setting overrides for the project. |
| `.atomic/mcp.json` | Yes | Project MCP servers ([MCP servers](/mcp-servers)). |
| `.atomic/blueprint.yaml` | Yes | Repository setup blueprint for resume on a different machine ([Resume on any machine](/guides/resume-on-any-machine)). |
| `.atomic/SYSTEM.md`, `APPEND_SYSTEM.md` | Yes | Project replacement of the system prompt, or an appendix to it ([Add project instructions](/getting-started/project-instructions)). |
| `.atomic/extensions/`, `skills/`, `prompts/`, `themes/`, `agents/` | Yes | Project extensions, skills, templates, themes, and custom subagents. The legacy `.atomic/workflows/` folder also needs trust. |
| `AGENTS.override.md`, `AGENTS.md`, `CLAUDE.md` | Yes | Project instructions at the repository root or in subdirectories ([Add project instructions](/getting-started/project-instructions)). |
| `.atomic/todos/` | No | File-based task items that the built-in `todo` tool manages ([Built-in tools](/tools)). |

## Create a global settings file {#example}

Make the file `~/.atomic/agent/settings.json`. Add `"$schema"` for validation and autocomplete in your editor. Then set your defaults:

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

In this example, `enabledModels` limits the models that Atomic uses for startup fallback, `Ctrl+P` cycling, `/model`, and child subagents. Only authenticated models that match `"claude-*"` or `"gpt-5*"` are available. To allow all authenticated models, remove the key or set it to `[]`. For more information, see [Model scope (`enabledModels`)](/settings#enabledmodels).

To apply manual edits to `settings.json`, run `/reload` in an open session. You can also restart Atomic.

## Override settings per project {#project-overrides}

<Warning>
Project settings in `.atomic/settings.json` and the legacy `.pi/settings.json` load only after you trust the project. Interactive sessions ask you one time. Non-interactive runs skip untrusted project settings. To load them in a non-interactive run, add `--approve` (`-a`), or set the global `defaultProjectTrust` to `"always"`. For more information, see [Project trust](/security#project-trust).
</Warning>

When a project is trusted, `.atomic/settings.json` merges over `~/.atomic/agent/settings.json`. The merge obeys these rules:

- **Nested objects merge recursively:** You can override one nested key, such as `compaction.reserveTokens`. You do not have to repeat the other keys of that object.
- **`storage` and `sessions.storage` replace the full object:** If a project file sets one of these keys, the project object replaces the global object. Atomic does not merge their fields.
- **Resource arrays combine across scopes:** `packages`, `extensions`, `skills`, `prompts`, and `themes` combine the entries from the global and the project settings.
  - When both scopes name the same package, the project entry has priority.
  - To hide a resource, use a `!pattern` or `-exact` exclusion.
  - `"packages": []` in `.atomic/settings.json` clears only a legacy `.pi/settings.json` in the same project. It does not clear your global `~/.atomic/agent/settings.json`.
- **Other arrays and scalars replace the global values:** Examples are `enabledModels`, `fallbackModels`, `npmCommand`, `resume.cache`, and all scalar settings. For example, `"enabledModels": []` in a project file clears a global model scope for that project.
- **`defaultTools` supports additive modifiers:** A project `defaultTools` array with only `+tool` or `-tool` entries changes the global `defaultTools` list. A plain tool name, or `[]`, replaces the global list.
- **Atomic ignores project values for global-only keys:** Atomic reads keys that are sensitive for security or that apply to the host only from the global settings. Examples are `defaultProjectTrust`, `httpProxy`, and `debug`. For all global-only keys, see the [Settings reference](/settings).
  - The project `storage` key applies only to sessions. It does not apply to Intercom multi-node routing.
  - `atomic update` reads `npmCommand` only from the global settings.

### Example: change tools and skills for one repository {#example-adjust-tools-and-skills-for-one-repository}

This example `.atomic/settings.json` enables `tool_search`, disables `codemode`, and hides a global skill in one repository:

```json
{
  "defaultTools": ["+tool_search", "-codemode"],
  "skills": ["!legacy-deploy"]
}
```

### Example: override one nested compaction field

The global `~/.atomic/agent/settings.json` contains these settings:

```json
{
  "theme": "dark",
  "compaction": {
    "enabled": true,
    "reserveTokens": 16384
  }
}
```

The project `.atomic/settings.json` contains this override:

```json
{
  "compaction": {
    "reserveTokens": 8192
  }
}
```

These are the settings that apply in the project:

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

If a setting does not apply, examine these causes:

- **Atomic refuses the settings file at startup:** Examine the file for trailing commas or `//` comments. `settings.json` must be strict JSON. Add `"$schema"` at the top, so that your editor shows syntax and key errors immediately.
- **The project `.atomic/settings.json` does not apply:** Make sure that the project is trusted. Use `/trust` in interactive mode, or `--approve` in print mode. Also make sure that the setting is not global-only in the [Settings reference](/settings).
- **Session storage does not behave as you expect after you set the project `storage`:** `storage` and `sessions.storage` replace the full object, and Atomic does not merge their fields. Also, the project `storage` does not change the multi-node routing of Intercom. To see which selection applies, run `atomic storage status`.

## Next steps

<Columns cols={2}>
  <Card title="Settings reference" href="/settings">
    All supported keys, types, defaults, and global-only rules.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Change models daily, set the model scope for cycling, and configure fallbacks.
  </Card>
  <Card title="Session storage" href="/storage">
    Select local SQLite, JSONL, or shared PostgreSQL for conversations.
  </Card>
  <Card title="CLI reference" href="/reference/cli">
    Override the configuration for one run with CLI flags.
  </Card>
</Columns>
