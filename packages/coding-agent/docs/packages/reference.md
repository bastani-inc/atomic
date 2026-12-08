---
title: "Package reference"
sidebarTitle: "Packages"
description: "Reference for package resource filtering patterns, glob and exact matching, autoload overrides, precedence, deduplication, and cache paths."
---

Use this reference to check these items:

- Exact package resource filtering rules, and `autoload: false` delta overrides.
- Scope deduplication, and temporary cache locations.
- The eight-level resource precedence order of Atomic, with Model Context Protocol (MCP) server filters.

To install and manage packages, see [Install and manage packages](/packages) and [Package CLI commands](/reference/cli#package-commands). To publish a package, see [Create and publish packages](/packages/authoring).

## Package filtering

Use the object form in [`settings.json`](/settings) to filter which resources load from a package:

```json
{
  "packages": [
    "npm:acme-simple",
    {
      "source": "npm:@acme/review-kit",
      "extensions": ["extensions/*.ts", "!extensions/legacy.ts"],
      "skills": [],
      "prompts": ["prompts/review.md"],
      "themes": ["+themes/legacy.json"],
      "agents": ["agents/reviewer.md"],
      "mcpServers": ["acme-*", "!acme-legacy"]
    }
  ]
}
```

Package filters interact with the package manifest as follows:

- The package manifest can define a non-empty array for a resource type. Then filters run only over the files that that manifest entry enables. They cannot force-include files that the manifest excluded.
- A package filter object can be configured in `settings.json`. Then some resource types fall back to a scan of the convention directories of the package: `extensions/`, `skills/`, `prompts/`, and `themes/`. These are the resource types that the `atomic` manifest of the package omits, or sets to `[]` under an active filter or `autoload: false`.

### Pattern syntax

The following table lists every filter entry form supported inside a package object:

| Entry | Mode | Meaning |
| --- | --- | --- |
| *(key omitted)* | Default | Loads all resources of this type exposed by the package. |
| `[]` | Empty | Loads no resources of this type. |
| `pattern` (plain) | Glob | Restricts to entries matching at least one plain pattern, or enables matching items under `autoload: false`. |
| `!pattern` | Glob | Excludes matching entries. |
| `+path` / `+name` | Exact match | Force-includes an exact relative path, full path, or MCP server name. |
| `-path` / `-name` | Exact match | Force-excludes an exact relative path, full path, or MCP server name. |

### Glob and exact matching rules

Glob and exact patterns match package resources differently:

- **Glob patterns (plain and `!pattern`):** Case-sensitive and always use POSIX `/` separators (`*` matches within one path segment, `**` crosses segments, and `?` matches one character):
  - For file resources (`extensions`, `skills`, `prompts`, `themes`, and `agents`), globs test three values. These are the relative path from the package root (or settings directory), the bare filename (`basename`), and the full path.
  - For `SKILL.md` files, globs also test the skill's parent directory (relative path, directory basename, and full path). `"!release-check"` excludes `skills/release-check/SKILL.md`.
  - For `mcpServers`, globs test the server name from the manifest.
- **Exact patterns (`+path` and `-path`):** Strip leading `./` or `.\`, expand `~` in top-level settings arrays, and normalize slashes to `/`:
  - For file resources, exact patterns match **only** the exact relative path or exact full path. For `SKILL.md` files, they also match the exact parent directory path. As a result, `"-skills/release-check"` excludes `skills/release-check/SKILL.md`.
  - Exact patterns do not match bare filenames. `"-legacy.json"` will not exclude `themes/legacy.json`; write `"-themes/legacy.json"` or `"!legacy.json"` instead.
  - For `mcpServers`, `+name` and `-name` match exact server names.

### Evaluation order

In **normal mode** (`autoload` omitted or `true`), operator type decides precedence regardless of array order:

1. **Plain include globs:** If plain patterns exist, keep only the files that match one or more of them. If not, start with all resources collected from the package.
2. **`!pattern` glob excludes:** Remove matching entries.
3. **`+path` / `+name` exact force-includes:** Re-add matching entries (overrides plain filters and `!pattern`).
4. **`-path` / `-name` exact force-excludes:** Remove matching entries last (`-` always beats `+`).

With **`"autoload": false`**, evaluation changes to **array order (last match wins)** across all four forms. Plain globs and `+path` / `+name` enable matching items. `!pattern` and `-path` / `-name` disable them. Delta behavior depends on whether the package also appears in global settings:

- On a **project** entry that matches a **global** package, `"autoload": false` uses the global package installation on disk again. It does not install again into `.atomic/npm` or `.atomic/git`. It starts from the inherited global selection, and applies each entry in array order as a delta override.
- On a **standalone** package (not present in global settings), `"autoload": false` starts empty and loads only resources enabled by matching entries in array order.

This project `settings.json` snippet disables one global extension, and enables one project helper from the same package:

```json
{
  "packages": [
    {
      "source": "npm:@acme/review-kit",
      "autoload": false,
      "extensions": ["-extensions/heavy.ts", "+extensions/project-helper.ts"]
    }
  ]
}
```

### Top-level settings arrays

Top-level `extensions`, `skills`, `prompts`, and `themes` arrays in `settings.json` mix additive file or directory paths with `!`, `+`, and `-` filter patterns. The patterns apply to those paths, and to auto-discovered resources in the same scope:

- Patterns expand `~` to your home directory (for example `"!~/skills/legacy-*"` or `"-~/skills/legacy"`).
- Turn built-in extensions (`builtin:codemode`, `builtin:tool-search`, and `builtin:llama.cpp`) on or off in top-level `extensions` with `"-builtin:<name>"` or `"+builtin:<name>"`. Global `extensions` evaluates `builtin:<name>` overrides by operator precedence (`!` < `+` < `-`). Project `extensions` evaluates override entries (`!`, `+`, and `-`) in array order (last match wins).
- Package [subagents](/packages/authoring#subagents) have no top-level settings array—filter them per package with `agents`.
- `mcpServers` filters match server names rather than file paths.

<Note>
A plain glob contains `*` or `?`, without `!`, `+`, or `-`. A plain glob in a top-level `extensions`, `skills`, `prompts`, or `themes` array does not discover files from disk. It filters only the other plain paths in that same array. It does not filter auto-discovered directories. Auto-discovered directories evaluate only `!`, `+`, and `-` overrides.
</Note>

## Scope and deduplication

Atomic resolves overlapping global and project package declarations as follows:

- **Project overrides global:** When the same package is in global and project settings, the project entry wins. The exception is when `"autoload": false` is set on the project entry. Then it applies delta overrides on top of the inherited global selection.
- **Listing packages:** `atomic list` displays `User packages` and `Project packages` separately and marks object-form entries with `(filtered)`. `--json` shows `{ "packages": [...] }` with `source`, `scope`, `filtered`, and `installedPath`. `installedPath` is `null` before the install. User packages come first, then trusted project packages. See [List packages as JSON](/reference/cli#list-packages-as-json).
- **Package identity:** Atomic deduplicates packages by these keys:
  - `npm`: the npm package name.
  - `git`: the normalized repository URL without `@ref` / `#ref`.
  - `local`: the resolved canonical path. As a result, `./review-kit` and `/opt/atomic/review-kit` match as the same package when you run from `/opt/atomic`.
- **Subagent collisions:** When multiple packages define the same full subagent name, `-e` packages take precedence over project-installed packages, which take precedence over globally installed packages.

### Temporary package cache

Remote packages passed with `-e` (`--extension`) install into a private user-owned cache directory chosen in the following order:

1. `$XDG_RUNTIME_DIR/atomic/extensions` (POSIX, when `$XDG_RUNTIME_DIR` is a private directory owned by your account).
2. `<agentDir>/cache/tmp/extensions`.
3. `<tmpdir>/atomic-<owner>/extensions` (where `<owner>` is your uid or sanitized account name).
4. A fresh owner-only temporary directory reused for the current process if the preceding paths cannot be trusted.

Atomic refuses symlinked, shared, or other-user-owned cache directories. Unpinned npm specs, and branch or tag Git refs, refresh on start and `/reload`. Offline or on an error, Atomic uses cached copies. Exact `@1.2.3` npm pins and checked-out Git commit hashes skip network refresh. A commit hash has 7 to 64 hex characters, and matches `HEAD`.

### Resource precedence order

When multiple sources declare a skill, prompt template, or theme with the same name, Atomic keeps the first match in this order:

1. Packages passed with `-e` / `--extension`.
2. Project `settings.json` top-level resource arrays (`skills`, `prompts`, and `themes`).
3. Project auto-discovered directories (`.atomic/`, then legacy `.pi/`, plus `.agents/skills/` for skills).
4. Global `settings.json` top-level resource arrays.
5. Global auto-discovered directories (`~/.atomic/agent/`, then legacy `~/.pi/agent/`, plus `~/.agents/skills/` for skills).
6. Configured packages (project packages, then global packages).
7. Bundled packages (`@bastani/subagents`, `@bastani/intercom`).
8. Explicit CLI flags (`--skill`, `--prompt-template`, and `--theme`).

Note these special cases:

- Explicit CLI flags (`--skill`, `--prompt-template`, and `--theme`) apply last. A CLI path can override an existing or bundled resource with the same name. For this, give `--no-skills` (`-ns`), `--no-prompt-templates` (`-np`), or `--no-themes`.
- For prompt templates, an inherited legacy `.pi` template yields to a bundled template with the same name.
- For extensions, `-e` flags load before configured and auto-discovered extensions.
