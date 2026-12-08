---
title: "Reference index"
sidebarTitle: "Reference index"
description: "Find Atomic CLI flags, slash commands, settings, environment variables, keybindings, tools, sessions and worktree snapshots, customization schemas, and APIs."
---

For developers and operators using or extending Atomic, this reference index maps every CLI flag, slash command, setting, tool contract, storage option, and API signature. For step-by-step walkthroughs, see [Task guides](/guides) or [Build with Atomic](/build).

## Core reference

The following pages document daily CLI usage, interactive controls, built-in tools, and bundled integrations:

- [CLI reference](/reference/cli): commands, flags, model-matching rules, arguments, and exit codes.
- [Slash commands](/slash-commands): built-in and bundled extension slash commands, parsing rules, and subagent view routing.
- [Settings](/settings): `settings.json` fields with defaults, scopes, and constraints.
- [Environment variables](/environment-variables): Atomic variables, value-parsing rules, proxy variables, legacy Pi aliases, color controls, and shell session metadata.
- [Keybindings](/keybindings): default keyboard shortcuts, selector controls, reserved keys, and `keybindings.json` customization rules.
- [Built-in tools](/tools): default coding tools, path selectors, and [exact-text editing](/tools#edit).
- [Codemode](/codemode): sandbox globals, tool calls, branch storage, classifier and image models, and runtime limits.
- [MCP servers](/mcp-servers): Model Context Protocol (MCP) server configuration, tool exposure, resources, and authentication.
- [Web access](/web-access): `web_search`, `fetch_content`, `get_search_content`, `code_search`, slash commands, shortcuts, and `web-search.json`.
- [Background tasks reference](/background-tasks/reference): observation wait modes, heartbeat batching, Linux cgroup cleanup, and task error classes.

## Models, sessions, and storage

The following pages specify provider resolution, model configuration, sessions and worktree snapshots, session storage, and storage adapters:

- [Provider reference](/providers/reference): credential resolution order, normalized stop reasons, and cross-provider error handling.
- [Model configuration reference](/models/reference): supported APIs, value resolution, capabilities, overrides, fast variants, and API compatibility.
- [`models.json` field reference](/models-configuration): provider, model, override, and compatibility fields, including [remote compaction models](/models#remote-compaction-models).
- [Session format](/session-format): JSON Lines (JSONL) format, entry types, and the `SessionManager` API.
- [Compaction reference](/compaction/reference): parameters, compactor HTTP contract, saved boundaries, hooks, exports, branch summary format, settings, and historical formats.
- [Worktree snapshots reference](/worktree-snapshots/reference): CLI/SDK/RPC mapping, SDK snapshot and base functions, mount-helper protocol, `SnapshotError` codes, Manifest v3 and v4 storage layout, and garbage collection.
- [Worktree snapshots host integration](/worktree-snapshots/host-integration): `atomic snapshots host` commands, host SDK functions, sleep-and-wake state, and custom mount controllers.
- [Storage](/storage): session storage selection, shared databases across machines, `atomic storage` commands, [session export and import](/storage/export-import), and [storage errors](/storage/errors). For adapter details, see [SQLite](/storage/sqlite), [JSONL](/storage/jsonl), [PostgreSQL](/storage/postgres), [`@bastani/atomic-storage-postgres`](/libraries/storage-postgres), [PgBouncer](/storage/postgres/pgbouncer), [server tuning](/storage/postgres/tuning), [custom adapters](/storage/custom-adapters), and [SDK session storage](/sdk/storage).
- [Environment blueprints](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint): `.atomic/blueprint.yaml` and `atomic blueprint cache-key`.

## Customization reference

The following pages define file formats and configuration rules for extending Atomic:

- [Skill format](/skills/reference): `SKILL.md` frontmatter and validation rules.
- [Subagent reference](/subagents/reference): discovery, automatic model selection, fallback models, reasoning levels, and `config.json`.
- [Intercom reference](/intercom/reference): the `intercom` tool, delivery rules, groups, and settings.
- [Package reference](/packages/reference): package filtering, scope, and resource precedence.
- [Theme format](/themes/reference): theme file format, color tokens, and color values.

## API and protocol reference

The following pages document programmatic interfaces for embedding and extending Atomic:

- [Extension API reference](/extensions/api-reference): `ExtensionContext`, `ExtensionCommandContext`, and `ExtensionAPI` methods.
- [Extension events](/extensions/events): extension lifecycle events and their payloads.
- [Custom provider API](/custom-provider/api-reference): custom provider configuration and model definition options.
- [SDK API reference](/sdk/reference): options, loaders, return values, run modes, and exports.
- [SDK session storage](/sdk/storage): `sessionStore`, `storage`, `resolveSessionStore()`, `StorageProvider`, and `createAgentSessionRuntime()` session storage wiring.
- [Structured decisions](/sdk/structured-decisions): `decide()`, structured output tools, and provider limits.
- [Stream from a web server](/sdk/web-server): run Atomic sessions behind an HTTP endpoint and stream newline-delimited JSON to a browser.
- [RPC protocol](/rpc/protocol) and [RPC extension UI](/rpc/extension-ui): remote procedure call (RPC) commands, events, UI dialogs, types, and errors.
- [JSON event stream](/json): `--mode json` event output.
- [TUI API reference](/tui/reference): terminal user interface (TUI) component, focusable, input, and rendering interfaces.

## Platform setup

The following guides help you configure terminals, shells, operating systems, and multiplexers:

- [Configure your terminal](/terminal-setup): modified keys, `Shift+Enter`, mouse and clipboard behavior, inline images, hyperlinks, and status reporting.
- [Use your shell aliases, functions, and PATH](/shell-aliases): the data that Atomic loads from bash, zsh, and PowerShell startup files. Also how to turn it off, and how to correct a startup file that does not load.
- [Run Atomic on Windows](/windows): native PowerShell installation, Bash and PowerShell setup, terminal choices, and Windows or WSL troubleshooting.
- [Run Atomic in tmux](/tmux): extended keys, Escape timing, hyperlinks, clipboard copy, mouse scrolling, and image paste inside tmux.
- [Run Atomic in Herdr](/herdr): built-in Herdr status indicators, automatic session restore, troubleshooting, and privacy controls.

## Diagnostics and changelog

The following pages help you investigate issues and track releases:

- [Diagnostics and debugging](/development): debug mode, `/debug` snapshots, event-loop stall profiling, and document conversion diagnostics.
- [Changelog](/changelog): release history and upgrade notes.
