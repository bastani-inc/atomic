---
title: "Install and manage packages"
sidebarTitle: "Install and manage"
description: "Install, update, remove, and configure Atomic packages from npm, git, or local directories."
---

This guide is for developers installing, updating, removing, and configuring Atomic packages. Atomic packages bundle extensions, skills, [subagents](/packages/authoring#subagents), prompt templates, themes, Model Context Protocol (MCP) servers, and [storage adapters](/storage/custom-adapters#adapters-from-atomic-packages) for distribution over npm, Git, or local directories.

To publish your own package, see [Create and publish packages](/packages/authoring). For filter syntax, precedence, and cache paths, see [Package reference](/packages/reference).

<Columns cols={2}>
  <Card title="Create and publish packages" href="/packages/authoring">
    Declare package manifests, subagents, MCP servers, storage adapters, convention directories, and dependencies.
  </Card>
  <Card title="Package reference" href="/packages/reference">
    Find filter patterns, `autoload: false` overrides, resource precedence, deduplication, and cache paths.
  </Card>
  <Card title="Package CLI commands" href="/reference/cli#package-commands">
    Full reference for `install`, `remove`, `update`, `list`, and `config` flags.
  </Card>
  <Card title="SDK extensions" href="/sdk/reference#extensions">
    Load local packages and extensions programmatically with `DefaultResourceLoader`.
  </Card>
</Columns>

## Before you begin

Before installing packages, confirm the following:

- Atomic is installed and available on your `PATH`.
- `npm` (or your configured `npmCommand`, such as `pnpm` or `bun`) is installed for npm packages, and `git` is installed for Git repositories.
- To install project-local packages (`-l`), trust the project first with `/trust` or pass `--approve` (`-a`).

## Install, inspect, update, and remove packages

<Warning>
Atomic packages run with your full user permissions: extensions run arbitrary code and skills instruct the model. Review third-party source code before installing. See [Security](/security) for project trust rules.
</Warning>

Use the following commands to install packages globally (default) or into the current project (`-l` / `--local`):

```bash
atomic install npm:@acme/review-kit@1.0.0
atomic install git:github.com/acme/review-kit@v1
atomic install https://github.com/acme/review-kit
atomic install ./packages/review-kit
atomic install -l npm:@acme/review-kit
```

Inspect installed packages or remove a package with the following commands:

```bash
atomic list
atomic list --json
atomic remove npm:@acme/review-kit
```

`atomic uninstall` is an alias for `atomic remove`. Confirm that an install or removal succeeded by running `atomic list` and checking `User packages` or `Project packages`.

For scripts, `atomic list --json` shows `{ "packages": [...] }`. Each entry has `source`, `scope` (`"user"` or `"project"`), `filtered`, and `installedPath`. `installedPath` is `null` before the install. The output does not include untrusted project packages. See [List packages as JSON](/reference/cli#list-packages-as-json).

Update installed packages, the Atomic CLI, or cached model catalogs with `atomic update`:

```bash
atomic update --extensions
atomic update --all
atomic update npm:@acme/review-kit
atomic update --models
```

The preceding commands behave as follows:

- `atomic update --extensions` updates all unpinned npm packages and reconciles Git refs.
- `atomic update --all` updates the Atomic CLI, all packages, and Git refs.
- `atomic update PACKAGE_SOURCE` (or `atomic update --extension PACKAGE_SOURCE`) updates one package.
- `atomic update --models` refreshes authenticated provider model catalogs (15-second timeout).

Plain `atomic update` (or `atomic update --self` / `atomic update atomic`) updates only the Atomic CLI and reminds you to run `atomic update --extensions` for packages. Self-update also accepts `--force`, `--version RELEASE_TAG`, and `--prerelease` (for release-archive installs), verifies `atomic --version` on `PATH`, and runs `atomic intercom upgrade`. With `atomic update --all`, `--version` and `--prerelease` also apply to Atomic's own `@bastani/atomic-*` packages, such as `@bastani/atomic-storage-postgres`. They do not apply to these packages when they have a version, range, or tag other than `latest`. See [Installation](/getting-started/installation) for `selfUpdateCommand` / `ATOMIC_SELF_UPDATE_COMMAND` overrides and uninstall steps.

### Global and project scope

Package installs and removals follow these scope and trust rules:

- **Global compared with project scope:** `install` and `remove` edit `~/.atomic/agent/settings.json` (`%USERPROFILE%\.atomic\agent\settings.json` on Windows) by default (see [Settings](/settings)). Pass `-l` (`--local`) to edit `.atomic/settings.json` (Atomic also reads legacy `.pi/settings.json`). Missing project packages install automatically on startup after the project is trusted.
- **Project trust gate and exit codes:** In an untrusted project, `atomic install -l` and `atomic remove -l` exit with code `1` (`Project is not trusted. Use --approve to modify local package config.`) unless you trust the project first (see [Security](/security)) or pass `-a` (`--approve`). Both `-a` (`--approve`) and `-na` (`--no-approve`) work on `install`, `remove`, `update`, `list`, and `config`. Invalid or missing options or arguments exit with code `2` before Atomic reads or modifies any settings file. Running `atomic config` without a terminal also exits with code `2` (see [Package command exit codes](/reference/cli#package-command-exit-codes)).

### Update packages and work offline

Package updates and offline startups follow these rules:

- **Flag combinations:** `--all`, `--models`, and `--extension` are mutually exclusive and cannot be combined with positional sources. Pass `--extension` at most once.
- **Output and partial failures:** Atomic prints each updated npm version or Git commit (for example `npm:@acme/review-kit 1.2.0 -> 1.3.0`, tagged `(project)` for project scope) or prints `Packages are already up to date`. If some packages fail during a batch update, Atomic still prints the packages that succeeded before exiting non-zero.
- **Offline mode:** Pass `--offline` or set `ATOMIC_OFFLINE` to `1`, `true`, or `yes` (case-insensitive; Atomic also reads legacy `PI_OFFLINE`) to skip automatic startup installs and package updates.
- **Startup resilience:** An automatic startup install can fail, for example offline. Then Atomic shows a warning with the matching `atomic remove` command, and skips the resources of that package. It tries again on the next start or `/reload`. `atomic install` and `atomic update --extensions` still exit with a non-zero code.
  - Concurrent installs of one package run one after the other.
  - On retry, interrupted Git clones clone again.
  - `atomic remove` removes orphaned directories.

### Preview a package with `-e`

To try a package for one session without editing `settings.json`, pass it to `-e` (`--extension`):

```bash
atomic -e npm:@acme/review-kit
atomic -e git:github.com/acme/review-kit
```

`-e` installs remote sources into a private user-owned cache (see [Temporary package cache](/packages/reference#temporary-package-cache) for exact paths). Unpinned npm specs, and branch or tag Git refs, refresh on start and `/reload`. Offline or on an error, Atomic uses the cache. Exact `@1.2.3` npm pins and matching Git commit hashes skip network checks. Local `-e PACKAGE_DIR` paths can also load `PACKAGE_DIR/.atomic`, `PACKAGE_DIR/.pi`, and `PACKAGE_DIR/.agents/skills` after resolving trust for that directory.

## Package sources

Atomic supports three package source types: npm packages, Git repositories, and local paths.

### npm

Specify npm packages with optional exact versions, semver ranges, or dist-tags:

```text
npm:@scope/pkg@1.2.3
npm:@scope/pkg@^1.2.0
npm:pkg@next
npm:pkg
```

npm package installation follows these rules:

- **Install locations:** Global npm packages install under `~/.atomic/agent/npm/`. Atomic manages this folder, not your system global `npm -g` root. Atomic checks system global `npm`, `pnpm`, or `bun` roots only for legacy installs that are already there. Project installs (`-l`) install under `.atomic/npm/` (legacy `.pi/npm/` fallback).
- **Pinning, ranges, and dist-tags:** Exact semver versions (`npm:pkg@1.2.3`) stay pinned, so `atomic update --extensions` and `--all` skip them. Semver ranges (`^1.2.3`, `~1.2.3`) and dist-tags (`@next`) update when you run `atomic update --extensions` or `--all`. Dist-tags also check the registry on online startup and reinstall when the tag moves.
- **Custom package manager (`npmCommand`):** To use `pnpm`, `bun`, or a version manager such as `mise` or `asdf`, set `npmCommand` in `settings.json`:

```json
{
  "npmCommand": ["mise", "exec", "node@24", "--", "npm"]
}
```

Atomic finds `npm`, `pnpm`, and `bun`, also in wrapper commands. If a wrapper mentions more than one manager name, include `--`. If not, Atomic fails with `Ambiguous npmCommand package managers`. Atomic gives manager-specific flags, so that it does not install host peer dependencies:

- `npm`: `--legacy-peer-deps --no-audit --no-fund` (plus `--omit=dev` for Git package dependencies).
- `pnpm`: `--config.auto-install-peers=false --config.strict-peer-dependencies=false --config.strict-dep-builds=false` (plus `--prod` for Git dependencies).
- `bun`: `--omit=peer` (plus `--omit=dev` for Git dependencies).

### Git

Specify Git repositories with `git:` shorthand or full protocol URLs, optionally pinned to a branch, tag, or commit hash:

```text
git:github.com/acme/review-kit@v1
git:git@github.com:acme/review-kit@main
https://github.com/acme/review-kit@v1
https://github.com/acme/review-kit#v1
ssh://git@github.com/acme/review-kit@v1
```

Git package installation follows these rules:

- **URL syntax:** Bare protocol URLs (`https://`, `http://`, `ssh://`, and `git://`) work directly; shorthand (`github.com/acme/review-kit`, `git@github.com:acme/review-kit`) requires the `git:` prefix. Hosted URLs accept `#REF` alongside `@REF`. Repository paths must have at least two segments (`owner/repo`) and cannot contain traversal (`..`, `.`), backslashes, or null bytes. Case-only path collisions on case-insensitive filesystems stop with an error.
- **SSH and CI:** SSH uses your keys and `~/.ssh/config`. For non-interactive or CI runs, set `GIT_TERMINAL_PROMPT=0` and `GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ConnectTimeout=5"`.
- **Clone locations:** Repositories clone to `~/.atomic/agent/git/HOST/REPO_PATH` (global) or `.atomic/git/HOST/REPO_PATH` (project; legacy `.pi/git/` fallback).
- **Refs and updates:**
  - `@REF` and `#REF` accept a branch, tag, or commit hash.
  - Running `atomic update --extensions` or `--all` fetches a pinned ref (`git fetch origin -- REF`) and resets hard to `FETCH_HEAD`, advancing branches and reconciling tags or commits.
  - Unpinned checkouts track `@{upstream}` (when on `origin/`) or refresh `origin/HEAD`, and repair missing `dependencies` even when `HEAD` has not changed.
  - When `HEAD` changes, Atomic runs `git clean -fdx`. If `package.json` exists, it installs production dependencies. On Windows, locked files during cleanup cause a warning, and Atomic tries again on a later update.
  - To switch a pinned repository to another ref, rerun `atomic install` with the target ref (for example `atomic install git:github.com/acme/review-kit@v2`).

### Local paths

Install a local package file or directory by absolute or relative path:

```text
ABSOLUTE_PACKAGE_PATH
./RELATIVE_PACKAGE_PATH
```

Replace the following:

- `ABSOLUTE_PACKAGE_PATH`: the absolute path to a local package directory or extension file, for example `/opt/atomic/review-kit`.
- `RELATIVE_PACKAGE_PATH`: the path relative to your current directory, for example `packages/review-kit`.

Local paths load in place without copying. Running `atomic install /opt/atomic/review-kit` stores the path in `settings.json` relative to the settings directory (`~/.atomic/agent` or `.atomic`). A file loads as a single extension; a directory loads as a package. Running `atomic remove LOCAL_PATH` removes only the settings entry and never deletes local files.

## Enable and disable resources

Run `atomic config` to turn extensions, skills, prompt templates, and themes on or off interactively:

- Running `atomic config` opens global settings (`~/.atomic/agent/settings.json`). Press **Tab** to switch between global and project scope in trusted projects (**Tab** is disabled in untrusted projects). `atomic config` needs a terminal on stdin and stdout. Without one, it exits with code `2`. It names the settings keys to edit directly: `packages`, `extensions`, `skills`, `prompts`, and `themes`.
- Running `atomic config -l` (`--local`) opens project overrides (`.atomic/settings.json`) with inherited global entries dimmed. In an untrusted project, `atomic config -l` exits with code `1` (`Project is not trusted. Use --approve to modify local resource config.`) unless you pass `--approve`.
- Package **subagents, MCP servers, and storage adapters** do not appear in `atomic config`. Filter `agents` and `mcpServers` per package in `settings.json` (see [Package filtering](/packages/reference#package-filtering)), and select storage adapters with `storage.adapter`.
- Turn built-in extensions (`llama.cpp`, `codemode`, and `tool-search`) on or off with `builtin:EXTENSION_NAME` entries (see [Built-in extension resources](/extensions#built-in-extension-resources)).
- An interactive session can crash with an uncaught error whose stack crosses a loaded extension. Then Atomic names the extension in the exit output. To isolate the cause, it suggests `atomic config` or `atomic -ne`.

## Troubleshoot packages {#troubleshooting}

The following table lists common package management errors and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Project is not trusted. Use --approve to modify local package config.` | Running `install -l`, `remove -l`, or `config -l` in an untrusted project. | Run `/trust` inside Atomic for that directory, or pass `--approve` (`-a`) on the command. |
| `config opens an interactive picker, so it needs a terminal` | `atomic config` was run with piped or non-TTY stdin or stdout. | Run `atomic config` in an interactive terminal, or edit `packages`, `extensions`, `skills`, `prompts`, and `themes` directly in `settings.json`. |
| `Ambiguous npmCommand package managers` | Wrapper array in `npmCommand` contains more than one of `npm`, `pnpm`, or `bun`. | Place `--` immediately before the actual package manager command in `npmCommand`. |
| `atomic update` did not update installed packages | Plain `atomic update` updates only the Atomic CLI, or the package is pinned to an exact version (`@1.2.3`). | Run `atomic update --extensions` (or `--all`), and use a semver range or reinstall a newer version for exact pins. |
| Package fails to install on startup while offline | Network access is unavailable when resolving an uncached package. | Pass `--offline` (or set `ATOMIC_OFFLINE=1`) to skip startup network installs, or remove the entry with `atomic remove`. |

## Next steps

Continue working with packages in these guides:

- Learn how to bundle and publish your own resources in [Create and publish packages](/packages/authoring).
- Fine-tune which files load from each package in [Package reference](/packages/reference).
