---
title: "Create and publish packages"
sidebarTitle: "Create packages"
description: "Declare Atomic package manifests for extensions, skills, subagents, prompts, themes, MCP servers, and storage adapters."
---

This guide is for package authors. They bundle extensions, skills, prompt templates, themes, subagents, Model Context Protocol (MCP) servers, or storage adapters into a shareable npm, Git, or local Atomic package.

To install and update existing packages, see [Install and manage packages](/packages) and [Package CLI commands](/reference/cli#package-commands). For filtering and precedence rules, see [Package reference](/packages/reference).

## Before you begin

Before you create a package, confirm the following:

- You have a directory with a `package.json` file.
- You know which resource types you want to bundle (extensions, skills, prompts, themes, subagents, MCP servers, or storage adapters).

## Package manifest

Declare package resources under the `atomic` key in `package.json` (legacy `pi` is also supported) and add `"atomic-package"` to `keywords`:

```json
{
  "name": "acme-kit",
  "keywords": ["atomic-package"],
  "atomic": {
    "extensions": ["./extensions"],
    "skills": ["./skills"],
    "prompts": ["./prompts"],
    "themes": ["./themes"],
    "agents": ["./agents"]
  }
}
```

<Warning>
**Manifest and convention discovery:** For an unfiltered string package entry (`"npm:acme-kit"`), adding an `"atomic"` (or legacy `"pi"`) key stops auto-discovery of omitted convention directories. For example, declaring only `"mcpServers"` prevents `extensions/` from loading automatically. List every resource directory your package exposes.

`settings.json` can configure a **package filter object** (`{ "source": "...", ... }`). Then omitted manifest keys fall back to a scan of the convention directories of the package: `extensions/`, `skills/`, `prompts/`, and `themes/`. Omitted or empty (`[]`) manifest arrays under a configured filter or `autoload: false` also fall back.
</Warning>

Manifest arrays follow these rules:

- Every entry in `extensions`, `skills`, `prompts`, `themes`, `agents`, and `storageAdapters` must be a string (non-string arrays are ignored).
- In `extensions`, `skills`, `prompts`, `themes`, and `agents`, these rules apply:
  - Paths resolve relative to the package root.
  - Glob patterns skip dotfiles and dot-directories.
  - `!`, `+`, and `-` entries filter the files that plain entries in the same array match.
  - Plain globs do not obey `.gitignore`, `.ignore`, or `.fdignore`. Plain directory entries obey them.
- In `storageAdapters`, every entry is treated as a **literal relative path only**—globs and `!`, `+`, and `-` filters are not supported.

## Subagents

Ship [custom subagents](/subagents/authoring) through the `agents` array (relative `.md` files or directories searched recursively). Package subagents are manifest-only and are never auto-discovered from an `agents/` directory.

The following manifest bundles skills, subagents, and an MCP server together:

```json
{
  "name": "@acme/review-kit",
  "keywords": ["atomic-package"],
  "atomic": {
    "skills": ["./skills"],
    "agents": ["./agents"],
    "mcpServers": {
      "acme-search": {
        "url": "https://mcp.acme.dev",
        "headers": { "Authorization": "Bearer ${ACME_TOKEN}" }
      }
    }
  }
}
```

Save each subagent definition as a Markdown file inside `agents/`, for example `agents/reviewer.md`:

```markdown
---
name: reviewer
description: Review a diff for correctness and security bugs without editing
model: anthropic/claude-sonnet-5-5:high
fallbackModels: openai/gpt-6-sol:medium, anthropic/claude-haiku-5-5:low
tools: read, search, bash, mcp:acme-search
---

Review the change you are given without editing files. Cite each issue with
file:line evidence and stop after the diff and its call paths are covered.
```

The following table summarizes how package subagents are named, launched, and overridden:

| Aspect | Behavior |
| --- | --- |
| **Qualified name** | Runs as `NAMESPACE.AGENT_NAME`, where `NAMESPACE` is the lowercased `package.json` `name` with `@scope/` converted to `scope.` (`@acme/review-kit` + `reviewer` becomes `acme.review-kit.reviewer`; unnamed packages use their directory name). Atomic ignores frontmatter `package:` and skips subagent names with dots or packages without a valid namespace identifier with a diagnostic. |
| **Models and tools** | Attach [reasoning levels](/subagents/reference#reasoning-levels) to `model` and `fallbackModels`. Only fresh subagents use the [tool list](/subagents/authoring#tool-and-mcp-allowlists). Select a server with `mcp:SERVER` or one tool with `mcp:SERVER/TOOL`. Ship the server through [`mcpServers`](#mcp-servers). |
| **Launching** | From codemode, call `await tools.subagent({ agent: "acme.review-kit.reviewer", task })` without a per-call `model` so the agent's model pins apply. |
| **Overrides and trust** | User or project agents with matching `name:` and `package:` override the package agent. Builtins have no dots and cannot be replaced by packages. Project-installed package agents require [project trust](/security); `-e` package agents load for that run. |
| **Lifecycle and filtering** | Run `/reload` after install, update, or remove (running children keep their launch definition). Filter per package with `agents` in [`settings.json`](/packages/reference#package-filtering) (`atomic config` omits agents). `subagent` `update` and `delete` refuse package agents—edit the package or add an override instead. |

## MCP servers

Contribute [MCP servers](/mcp-servers) through `mcpServers` in the manifest (manifest-only, never convention-discovered). Point to a JSON file or declare servers inline.

To reference a separate JSON file, set `mcpServers` to a relative path:

```json
{
  "atomic": {
    "mcpServers": "./mcp.json"
  }
}
```

To declare servers inline in `package.json`, pass an object keyed by server name:

```json
{
  "atomic": {
    "mcpServers": {
      "acme-search": {
        "url": "https://mcp.acme.dev",
        "headers": { "Authorization": "Bearer ${ACME_TOKEN}" }
      },
      "acme-local": {
        "command": "node",
        "args": ["./dist/server.js"],
        "cwd": "."
      }
    }
  }
}
```

Package MCP servers follow these rules:

- A referenced JSON file accepts a top-level `"mcpServers"` or `"mcp-servers"` key.
- Contributed servers follow the standard `mcp.json` schema (URL environment interpolation, `exposure`, `toolExposure`, and positive `timeout` in seconds), and server names must match `^[A-Za-z0-9_-]+$`.
- Relative `cwd` values resolve against the package root when they do not start with `/`, `~`, or `$`. `"cwd": "."` points at the package root. Absolute, home-relative, and `$VAR` paths stay as written.
- Atomic rejects `type: "sse"` (use streamable HTTP) and disallows `auth.provider` in package manifests.
- Contributed servers have lowest precedence so user and project configs can override or disable them by name, and settings can filter them with `mcpServers` patterns. Project packages contribute servers only in trusted projects.
- For dynamically computed server configs, call [`atomic.registerMcpServer()`](/extensions/api-reference#atomic-registermcpserver-name-config) from an extension.
- An extension in the package can call the tools of the servers its package declares with [`atomic.callMcpTool()`](/extensions/api-reference#atomic-callmcptool-server-tool-args-options). Your `mcp.json` can define a server with the same name. Then that entry replaces it. The extension can call it only if the global `mcp.json` gives the package access with `extensionAccess`. See [Let an extension call a server you configured](/mcp-servers#let-an-extension-call-a-server-you-configured).

## Storage adapters

Expose [storage adapters](/storage/custom-adapters#selecting-an-adapter) through `storageAdapters` (manifest-only; literal relative file paths without globs or filter prefixes). Declare database drivers in `dependencies` and `@bastani/atomic` in `peerDependencies`:

```json
{
  "name": "@example/atomic-mydb",
  "dependencies": { "mydb-client": "1.0.0" },
  "peerDependencies": { "@bastani/atomic": "*" },
  "atomic": { "storageAdapters": ["./mydb-adapter.ts"] }
}
```

Storage adapter loading follows these rules:

- Select a package's default adapter by package name (`"storage": { "adapter": "@example/atomic-mydb" }`), which picks the first entry in `storageAdapters`.
- Select a specific adapter from a multi-adapter package with `PACKAGE/FILE_STEM`, where `FILE_STEM` is the filename without its extension (for example `"@example/atomic-mydb/mydb-adapter"`).
- Storage adapters load only from user-settings packages or **local** `--extension PACKAGE_DIR` / [`DefaultResourceLoader({ additionalExtensionPaths })`](/sdk/reference#extensions) directories (which take precedence over settings). Non-local `npm:` and `git:` `--extension` sources never register storage adapters, project-installed packages cannot supply them, and global npm lookup checks `~/.atomic/agent/npm/` only. See [Adapters from Atomic packages](/storage/custom-adapters#adapters-from-atomic-packages).

## Gallery metadata

When you publish a package for Atomic package gallery listings and previews, include these fields:

- `"atomic-package"` in `keywords`, and optionally legacy `"pi-package"`.
- Optional `video` (MP4). It plays automatically on hover in gallery cards, and has priority over `image`.
- Optional `image` (PNG, JPEG, GIF, or WebP).

```json
{
  "name": "acme-kit",
  "keywords": ["atomic-package", "pi-package"],
  "atomic": {
    "extensions": ["./extensions"],
    "video": "https://example.com/demo.mp4",
    "image": "https://example.com/screenshot.png"
  }
}
```

## Package structure

Atomic can discover resources automatically from standard folder names when no `atomic` manifest key is present.

### Convention directories

When `package.json` has no `atomic` (or legacy `pi`) key, Atomic auto-discovers the directories listed in the following table:

| Directory | Loaded files |
| --- | --- |
| `extensions/` | Top-level `.ts` and `.js` files, plus subdirectories containing `index.ts`, `index.js`, or a `package.json` with `atomic.extensions` (or legacy `pi.extensions`, whose entries resolve as literal relative paths without globs or filters). |
| `skills/` | Recursive `SKILL.md` folders and top-level `.md` files. |
| `prompts/` | `.md` files (scanned recursively in package convention directories, unlike `.atomic/prompts/` which is non-recursive). |
| `themes/` | `.json` files (scanned recursively in package convention directories, unlike `.atomic/themes/` which is non-recursive). |

Subagents, MCP servers, and storage adapters always require an explicit manifest entry.

<Note>
**Legacy package workflows:** Ship repeatable procedures as [skills](/skills). Atomic never runs legacy workflow files in packages. Ask Atomic to [convert them into skills](/orchestration/migrating-workflows), which leaves the package untouched.
</Note>

## Dependencies

Declare dependencies carefully so Atomic installs runtime packages cleanly without duplicating host modules:

- **Third-party runtime dependencies:** Declare them in `dependencies`. Atomic installs them automatically for npm and Git packages; local path packages manage their own `node_modules`.
- **Host-provided packages (`peerDependencies: "*"` only):** Never list Atomic host packages or TypeBox in `dependencies` (doing so duplicates host registries and triggers a startup warning). Declare them in `peerDependencies` with `"*"` and do not bundle them:
  - `@bastani/atomic`
  - `@bastani/atomic-ai`
  - `@bastani/atomic-agent-core`
  - `@bastani/atomic-tui`
  - `@bastani/atomic-codemode`
  - `@bastani/atomic-schema`
  - `@bastani/atomic-telemetry`
  - `typebox` and `@sinclair/typebox`
  - *(Legacy aliases `@earendil-works/pi-*`, `@mariozechner/pi-*`, and `@bastani/pi-ai` are also host-provided.)*
- **Depending on other Atomic packages:** Add them to both `dependencies` and `bundledDependencies`, then point at their resources under `node_modules/...` because each package resolves dependencies from its own directory:

```json
{
  "dependencies": {
    "acme-team-extensions": "^1.0.1"
  },
  "bundledDependencies": ["acme-team-extensions"],
  "atomic": {
    "extensions": [
      "extensions",
      "node_modules/acme-team-extensions/extensions"
    ],
    "skills": ["skills", "node_modules/acme-team-extensions/skills"]
  }
}
```

## Verify your package locally

Test your package in an isolated session before publishing:

```bash
atomic -e ./PACKAGE_DIR
```

Replace the following:

- `PACKAGE_DIR`: the relative path to your package directory, for example `acme-kit`.

Confirm that your extensions, skills, prompts, themes, subagents, or MCP servers load cleanly with no warnings at startup.

## Troubleshoot package authoring {#troubleshooting}

The following table lists common package authoring issues and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Convention folders (`extensions/`, `skills/`) stopped loading after adding `mcpServers` | Adding any `"atomic"` key disables convention auto-discovery for omitted resource types. | List every resource directory your package ships inside `"atomic"` in `package.json`. |
| Startup warning about duplicate host packages | `@bastani/atomic*` or `typebox` was placed in `dependencies` instead of `peerDependencies`. | Move host packages to `peerDependencies` with `"*"` and reinstall. |
| Package subagents or MCP servers are not discovered | Placed in `agents/` or `mcp.json` without a manifest entry. | Declare `"agents"` and `"mcpServers"` explicitly under `"atomic"` in `package.json`. |

## Next steps

Review [Package reference](/packages/reference) for resource filtering patterns and precedence rules, or see [Install and manage packages](/packages) to test installation flows.
