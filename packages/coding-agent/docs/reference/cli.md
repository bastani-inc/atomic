---
title: "CLI reference"
sidebarTitle: "CLI"
description: "Commands, flags, option-parsing rules, model matching, file arguments, subcommands, and exit codes for the atomic CLI."
---

Use this reference to look up the syntax, options, output, and exit codes of the `atomic` command and its subcommands. To learn how to work in a session, see [Use interactive mode](/usage). To run Atomic from scripts and CI, see [Run non-interactively](/guides/non-interactive).

Start a session with the following syntax:

```bash
atomic [options] [--] [@files...] [messages...]
```

## Subcommands

A subcommand does one job and exits without starting a session. For worktree snapshots, see [Snapshots commands](#snapshots-commands). The following table lists the subcommands that `atomic --help` shows, in the same order:

| Command | What it does |
| --- | --- |
| [`atomic install <source> [-l]`](#package-commands) | Install a package (`-l`: this project only) |
| [`atomic remove <source> [-l]`](#package-commands) | Remove a package (`uninstall` is an alias) |
| [`atomic update [source] [--all]`](#update-atomic-and-packages) | Update the CLI, a package, or everything (`--all`) |
| [`atomic list`](#package-commands) | List installed packages |
| [`atomic config [-l]`](#package-commands) | Turn extensions, skills, prompts, and themes on or off |
| [`atomic auth <command>`](#credential-commands) | Sign in or out, check a provider, or print a credential |
| [`atomic usage [--json]`](#subscription-usage) | Show usage for signed-in accounts |
| [`atomic mcp <command>`](#mcp-commands) | Configure MCP servers, check connections, and sign in |
| [`atomic storage <command>`](#storage-commands) | Check and set up session storage; export and import sessions; free disk space |
| [`atomic intercom <command>`](#intercom-commands) | Show, restart, or upgrade this machine's Intercom broker |
| [`atomic snapshots <command>`](#snapshots-commands) | Save, restore, and roll back worktree snapshots |
| [`atomic blueprint cache-key`](#blueprint-commands) | Print cache keys and paths for a runner's cache action (actions/cache) |

Run `atomic <command> --help` to print a subcommand's full syntax and options.

## Option parsing rules

Atomic parses the command line by the following rules:

- **Space-separated values:** Built-in CLI options require space-separated values (`--model gpt-4o`). Passing `--flag=value` (such as `--model=gpt-4o` or `--mode=json`) is not supported for built-in flags and fails with `Error: Unknown option`. Only extension-registered flags, `atomic auth print-bearer-token --min-expiry=...`, and `atomic blueprint cache-key --format=...` accept `=`.
- **End-of-options terminator (`--`):** Use `--` when positional prompt text begins with `-`, `--`, or `@`. Every argument after `--` is treated as literal message text rather than an option or `@file` argument:

  ```bash
  atomic --print -- "- leading-dash prompt"
  ```

- **Unknown flags:** Unknown `--flags` are forwarded to loaded extensions; if no extension registers them, startup fails with `Error: Unknown option: --<name>`. Unknown single-dash options (such as `-x`) always fail immediately with `Error: Unknown option: -x` and are never forwarded to extensions.
- **Missing option values:** Passing a value-taking flag at the end of the command line without a value fails startup. `--mode`, `--name`, `--fallback-models`, `--use-theme`, `--session-dir`, `--session-store`, `--session-prefix`, `--storage`, and `--storage-file` print an explicit missing-value error; other value-taking built-in flags (such as `--model` or `-t`) fail with `Error: Unknown option`.
- **Validation and help:** Invalid `--mode` values or invalid CLI storage flags print `Error: ...` and exit `1`. Invalid `--thinking` values print a warning and continue with the default thinking level. `atomic --help` loads extensions (including `-e` extensions) so extension-registered CLI flags appear in the help text.

## Modes

The following flags choose how Atomic runs:

| Flag | Description |
| --- | --- |
| *(default)* | Interactive mode (fullscreen TUI) when both stdin and stdout are a TTY |
| `-p`, `--print` | Print response and exit ([Run non-interactively](/guides/non-interactive)) |
| `--mode text\|json\|rpc` | Choose output or protocol mode (`json` streams JSON lines, see [JSON mode](/json); `rpc` runs stdin/stdout RPC, see [RPC mode](/rpc)). For TypeScript hosts, use the [SDK](/sdk) |
| `--export <in> [out]` | Export a session `.jsonl` file to HTML (defaults to `atomic-session-<stem>.html` in the current working directory), print `Exported to: <path>`, and exit `0` |

**`--mode text` and automatic print mode:** Passing `--mode text` alone in an interactive terminal still launches interactive mode; it selects plain-text output for print mode (or overrides an earlier `--mode json`). Conversely, if stdin or stdout is not a TTY (such as piping into `atomic` or redirecting `atomic > out.txt`), Atomic automatically switches to print mode even without `-p`. Both print mode and `--mode json` automatically disable interactive question prompts (`ask_user_question`).

**Multiple prompts and piped stdin:** Passing multiple positional prompts (for example `atomic -p "step 1" "step 2"`) runs them sequentially in one session; plain-text print mode prints only the final prompt's answer to stdout, while `--mode json` streams every turn. In print mode, Atomic trims piped stdin and separates it from CLI prompt text or `@file` blocks with a blank line (`\n\n`) when adjacent text has no whitespace boundary:

```bash
cat README.md | atomic -p "Summarize this text"
```

After piped input starts arriving, Atomic waits until EOF. If a pipe sends nothing within 2 seconds, a run with a prompt argument or `@file` starts without stdin and warns if bytes arrive later. A run with no prompt argument keeps waiting and notes that on stderr. Set `ATOMIC_STDIN_TIMEOUT_MS` to adjust the wait, or `0` to always wait for piped EOF.

**Structured-output termination:** When a tool configured to return a final structured JSON result completes during a print-mode turn (such as `final_decision`), Atomic exits immediately without another assistant turn and writes the JSON payload to stdout. Ordinary tool results are not printed as the final response. See [Structured decisions](/sdk/structured-decisions).

**HTML export rendering (`--export`):** When the exported branch contains a single subagent launch, `atomic --export` renders it as an `Agent(...)` card showing its prompt, tool calls, and final answer. Parallel launches and other extension tools keep their normal export format.

For fullscreen interactive display settings, mouse selection, and exit behavior, see [Use interactive mode](/usage), [Interface and display settings](/settings#interface-and-display), and [Keybindings](/keybindings#navigation).

## Model options

Set up provider sign-in and API keys in [Model providers](/providers), choose models daily in [Choose a model](/models/choose-a-model), or add custom models and overrides in [Configure custom models](/models).

The following flags choose the model and thinking level for a run:

| Option | Description |
| --- | --- |
| `--provider <name>` | Provider to search for `--model`, such as `anthropic`, `openai`, or `google`; requires `--model` |
| `--model <pattern>` | Model pattern or ID; supports `provider/id` and optional `:<thinking>` |
| `--api-key <key>` | API key overriding environment variables for this run. Requires a model named with `--model`, `--provider` and `--model`, or `--models` (otherwise startup fails). Does not disambiguate providers that share a model |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; model capability mapping still governs availability |
| `--models <patterns>` | Comma-separated patterns for scoped model cycling (`Ctrl+P`) and initial model scope |
| `--fallback-models <models>` | Comma-separated fallback models tried in order after retryable failures; replaces [`fallbackModels`](/settings#fallbackmodels) for this run |
| `--no-fallback` | Never fall back to another model in this run; cannot be combined with `--fallback-models` |
| `--list-models [search]` | List authenticated/available models sorted by provider then model ID as tab-separated columns (`model`, `level`, `context`, `max-out`, `images`) and exit. `level` shows the default startup thinking level (blank for non-reasoning models). Optional `[search]` fuzzy-matches provider, model ID, and display name |

### How `--model`, `--models`, and `--fallback-models` match models

These three flags use different matching and credential rules:

| Behavior | `--model` | `--models` | `--fallback-models` |
| --- | --- | --- | --- |
| Glob wildcards (`*`, `?`, `[`) | No (characters are literal) | Yes (case-insensitive against `provider/id` and bare `id`) | No (characters are literal) |
| Exact and fuzzy substring match | Yes (case-insensitive) | Yes (case-insensitive, after exact and glob) | Yes (case-insensitive) |
| Searches unauthenticated models | Yes (so `--api-key` works) | No (authenticated models only) | No (authenticated models only) |
| `:<thinking>` suffix | Strict, case-insensitive (invalid suffix fails) | Lenient on fuzzy matches, case-insensitive (invalid suffix warns and uses default) | Strict, case-insensitive (invalid suffix warns and skips entry) |
| Ambiguous bare model ID | Prefers an authenticated provider (unless `--api-key` is passed); asks for `--provider` if still ambiguous | Adds every matching authenticated provider | Prefers the active or default provider; warns if still ambiguous |
| Unknown model on a known provider | Synthesizes a custom model from that provider's defaults with a warning | Warns and skips the pattern | Warns and skips the entry |

Key details for each flag:

- **`--model <pattern>`:** Checks exact `provider/id` or raw `id` before substring matching on model `id` and display `name` (preferring non-dated aliases over `-YYYYMMDD` snapshots, then lexicographically newest). Full text is matched before splitting `:<thinking>` so model IDs containing colons (such as `qwen/qwen3-coder:exacto`) resolve intact. If `--provider <p>` or `<p>/<id>` names a known provider whose catalog omits `<id>`, Atomic warns and runs with a synthesized custom model inheriting that provider's defaults (enabling reasoning when a non-`off` `:<thinking>` suffix is given). Explicit `--thinking` always overrides a `:<thinking>` suffix.
- **`--models <patterns>`:** Evaluates each comma-separated pattern in order: exact literal match, then glob match (`*`, `?`, `[`), then fuzzy substring match. Duplicate matches keep the first pattern's thinking level. On a new session without `--model`, Atomic starts on your saved default model if it is inside the scope, otherwise on the first scoped model. For how model scoping also affects `/model`, `/scoped-models`, and subagents, see [`enabledModels`](/settings#enabledmodels).
- **`--fallback-models <models>`:** Accepts `provider/model[:thinking]`, bare IDs, or fuzzy matches, and requires configured credentials for each entry.

**Fallback precedence and stderr output:** A model selected with `--model` runs strictly as named and falls back only to `--fallback-models`, ignoring global and project `fallbackModels` settings. In interactive mode this holds for the whole process, even after `/model`, `Ctrl+P`, `/new`, or `/resume`. Start Atomic without `--model` to use settings fallbacks. Child subagents running on the main session's model inherit the same fallback chain.

In print mode, all fallback notices go to **stderr** (keeping stdout clean for scripts): `Model fallback: <model> failed, continuing on <fallback>: <reason>` when switching, and `Model: ran on <fallback>, not the requested <model>.` after a fallback answer finishes. Failed runs write `Model <model> failed: <reason>` to stderr.

## Session options

The following flags choose which session to open and where sessions are stored:

| Option | Description |
| --- | --- |
| `-c`, `--continue` | Continue in the current directory, preferring a session with messages, a name, or a summary over a newer empty session, or start a new session if none exists |
| `-r`, `--resume` | Browse and select a session (cancelling prints `No session selected` and exits `0`; renaming is available in interactive `/resume`, not in `atomic -r`). Needs a terminal: without one, it exits `2` and suggests `--continue` or `--session` |
| `--session <id\|prefix>` | Open by exact ID or unique 8-hex UUID prefix in its working directory. If it matches only another directory, Atomic offers to fork it here. Exits `75` if another live process holds the session open ([When the session is already open](/guides/resume-on-any-machine#when-the-session-is-already-open)) |
| `--import <file>` | Import an exported JSONL session into session storage |
| `--session-id <id>` | Use an exact project session ID; warns and creates it when missing |
| `--fork <id\|prefix>` | Fork an exact ID or unique 8-hex UUID prefix into a new session in the current directory |
| `--session-dir <dir>` | Select JSONL session storage and lookup directory |
| `--session-store <path>` | Select a SQLite session database; relative paths resolve from the working directory |
| `--session-prefix <prefix>` | Use a non-default table prefix with `--session-store` |
| `--name <name>`, `-n <name>` | Set the session display name (rejects empty or whitespace-only values) |
| `--no-session` | Run without saving a resumable session |
| `--storage <json>` | Select shared storage for this process in the JSON form of the `storage` setting; never saved ([Selecting storage per process](/storage#selecting-storage-per-process)) |
| `--storage-file <path>` | Read the `--storage` selection from a JSON file |

Atomic resolves session flags by the following rules:

- **Prefix disambiguation:** When an 8-hex prefix passed to `--session` or `--fork` matches both a regular session and internal subagent sessions launched around the same time, Atomic prefers non-internal sessions.
- **Missing recorded directory:** Resuming a session whose recorded working directory no longer exists prompts in interactive mode to continue in the current directory or fork into it, and exits `1` in non-interactive modes.
- **`--fork` with `--session-id`:** `--fork <src>` can be combined with `--session-id <new-id>` to assign an explicit ID to the forked session (exiting `1` if that ID already exists in the current directory). `--no-session` also accepts `--session-id`.
- **Flag conflicts:**
  - `--import` cannot combine with `--session`, `--fork`, `--session-id`, `--continue`, or `--resume` (it can combine with `--no-session` or `--session-dir`).
  - `--fork` cannot combine with `--session`, `--continue`, `--resume`, or `--no-session`.
  - `--session-id` cannot combine with `--session`, `--continue`, or `--resume`. IDs must start and end with an ASCII letter or digit and contain only ASCII letters, digits, `.`, `_`, or `-`.
  - `--session-store` cannot combine with `--session-dir` or `--no-session`; `--session-prefix` requires `--session-store`.
  - `--storage` cannot combine with `--storage-file`, and neither accepts `{ "dir": "..." }`.
  - Combining `--storage` or `--storage-file` with a non-empty `ATOMIC_CODING_AGENT_SESSION_DIR` fails startup with an invalid storage configuration error and exit code `1` (unset the variable or pass an explicit session flag; see [Storage and team variables](/environment-variables#storage-and-team-variables)).

See [Which selection wins](/storage#which-selection-wins) for full storage precedence rules.

## Tool options

The following flags choose which tools the model can call:

| Option | Description |
| --- | --- |
| `--tools <list>`, `-t <list>` | Allowlist tool names or `*` patterns, or modify defaults with only `+name`/`-name` entries; an allowlist keeps MCP tools unless an entry starts with `mcp__` |
| `--exclude-tools <list>`, `-xt <list>` | Exclude tool names or `*` patterns, including MCP tools and Intercom |
| `--no-builtin-tools`, `-nbt` | Disable built-in coding tools while keeping extension and custom tools enabled; it selects tools and loads every extension as usual |
| `--no-tools`, `-nt` | Disable every tool, including Intercom, even when `--tools` is passed |

Default built-in coding tools: `read`, `bash`, `kill`, `edit`, `write`, `find`, `search`, `ask_user_question`, `todo`, `codemode`, plus `powershell` on native Windows when a PowerShell executable is available. `ls` remains available but is off by default.

**Pattern matching rules:** Pattern matching in `--tools` and `--exclude-tools` is **case-sensitive** and supports **only `*` wildcards** (`?` and `[...]` are literal). Modifier entries (`+name`/`-name`) accept exact names only (no `*`) and cannot mix with plain allowlist entries; use `--exclude-tools` for pattern exclusions.

`defaultTools` selects initial coding tools without narrowing extension or custom tools. `--tools` sets an explicit allowlist, and `--exclude-tools` subtracts from it. `--no-builtin-tools` suppresses coding defaults when no allowlist is given. Intercom stays loaded with `--no-extensions` and `--no-builtin-extensions`, but its tool follows allowlists, exclusions, and `--no-tools` like other extension tools. To skip loading the built-in extensions themselves, such as `codemode`, use `--no-builtin-extensions` (see [Resource options](#resource-options)).

To remove [codemode](/tools#codemode) or add [tool search](/tools#tool_search) alongside defaults, pass `atomic --tools -codemode,+tool_search` for one run or set `"defaultTools": ["-codemode", "+tool_search"]`. On `/reload`, CLI modifiers still apply on top of the reloaded `defaultTools` setting. Modifiers do not narrow extension tools or filter MCP exposure, and `--no-tools` disables every tool.

### MCP tools

`--tools read,codemode` keeps non-hidden MCP tools with `codemode` or `deferred` exposure callable from codemode scripts. MCP tools unmatched by the allowlist are not declared directly, regardless of exposure. Unmatched direct-exposure tools stay registered but inactive. Only an enabled `tool_search` can load unmatched non-direct tools.

An entry starting with `mcp__` filters MCP tools too. For example, `atomic --tools read,codemode,'mcp__docs__*'` keeps only tools from the `docs` server. MCP resource tools count as MCP tools, and exclusions apply to both server and resource tools. Use `--no-mcp` to disable built-in MCP connections and resources.

## Project trust options

The following flags decide, for one run, whether Atomic uses this project's files:

| Option | Description |
| --- | --- |
| `--approve`, `-a` | Trust project-local files and resources for this run |
| `--no-approve`, `-na` | Ignore project-local files and resources for this run |

If both `--approve` and `--no-approve` are passed, the last flag wins. Project trust gates `.atomic` and legacy `.pi` project resources, project package settings, project-local context files, and `.agents` resources discovered from the project tree.

Loading an extension source outside the current project with `-e` or `--extension` can trigger a separate prompt to trust that extension source's own `.atomic`, `.pi`, or `.agents` resources. In non-interactive modes (`-p`, `--mode json`, `--mode rpc`), untrusted projects with local settings do not prompt; Atomic writes a stderr warning advising `--approve` (`-a`) and skips project files. Manage saved trust decisions with `/trust`; see [Security](/security).

## Resource options

The following flags load or skip extensions, skills, prompt templates, themes, and context files:

| Option | Description |
| --- | --- |
| `-e`, `--extension <source>` | Load an extension from a path, npm, or git, or a built-in extension as `builtin:NAME`; repeatable |
| `--no-extensions`, `-ne` | Load no extension from settings, packages, extensions folders, or legacy `.pi` configuration; built-in extensions and `-e` sources still load |
| `--no-builtin-extensions` | Load none of the optional built-in extensions (`subagents`, `mcp`, `web-access`, `codemode`, `tool-search`, `llama.cpp`); Intercom, which is mandatory, and `-e builtin:NAME` sources still load |
| `--no-mcp` | Disable built-in MCP support for this run, even when explicitly enabled; replacement extensions are unaffected |
| `--skill <path>` | Load a skill; repeatable |
| `--no-skills`, `-ns` | Disable skill discovery |
| `--prompt-template <path>` | Load a prompt template; repeatable |
| `--no-prompt-templates`, `-np` | Disable prompt template discovery |
| `--theme <path>` | Load a theme; repeatable |
| `--no-themes` | Disable theme discovery |
| `--no-context-files`, `-nc` | Disable context-file discovery and loading |

`--no-extensions` and `--no-builtin-extensions` are independent. `--no-extensions` keeps Atomic's own capabilities and loads no extension that you or a project installed, for example to rule out a custom extension when you troubleshoot. The MCP servers that packages declare don't start either, but the built-in MCP client still connects the servers in your `mcp.json` files; add `--no-mcp` to stop them. Atomic still resolves the packages in your settings for their skills, prompt templates, and themes, and resolving a package that isn't installed yet can install it, which can run its npm install scripts. `--no-builtin-extensions` keeps your extensions and drops the optional built-ins. Together they leave only the core tools and Intercom. Neither flag changes skills, prompt templates, themes, or context files, and neither changes which tools are active; for that, see [Tool options](#tool-options).

Combine `--no-*` with explicit flags to load only what you specify, ignoring settings. To load your extension alongside Atomic's built-in extensions, run:

```bash
atomic --no-extensions -e ./my-extension.ts
```

To load your extension and no optional built-in extension, add `--no-builtin-extensions`:

```bash
atomic --no-extensions --no-builtin-extensions -e ./my-extension.ts
```

To add back one built-in extension, name it with `-e`. For example, the following command loads the subagents package and no other optional built-in extension:

```bash
atomic --no-builtin-extensions -e builtin:subagents
```

`-e builtin:NAME` takes `codemode`, `intercom`, `llama.cpp`, `mcp`, `subagents`, `tool-search`, and `web-access`. `--no-mcp` still turns off MCP even when `-e builtin:mcp` names it.

## Other options

The following flags change the system prompt, theme, network use, and diagnostics:

| Option | Description |
| --- | --- |
| `--system-prompt <text\|path>` | Replace the default prompt with literal text or the contents of an existing file (context files and skills still append; overrides `SYSTEM.md`) |
| `--append-system-prompt <text\|path>` | Append literal text or file contents to the system prompt; repeatable. Replaces any discovered `APPEND_SYSTEM.md` file |
| `--use-theme <name[/name]>` | Set the interactive theme for this run without saving it ([Themes](/themes#initial-theme)) |
| `--offline` | Disable automatic network activity, including update checks, package updates, telemetry, and model catalog refreshes |
| `--debug` | Turn on [debug mode](/development#debugging) for this run, the same as `ATOMIC_DEBUG=1` |
| `--verbose` | Force verbose startup |
| `-h`, `--help` | Show help (loads extensions, including `-e`, so extension CLI flags appear) |
| `-v`, `--version` | Show version |

## File arguments

Prefix files with `@` to include them in the initial message:

```bash
atomic @prompt.md "Answer this"
atomic -p @screenshot.png "What's in this image?"
atomic @code.ts @test.ts "Review these files"
```

`@file` paths expand `~`, resolve relative to the current working directory, skip empty (0-byte) files silently, and exit `1` if missing or unreadable. UTF-8 text files (BOM stripped) are wrapped in `<file name="/abs/path">...</file>` blocks, and supported image files are attached as images. `@file` arguments are not allowed in `--mode rpc` (exits `1`).

## Examples

The following commands show common ways to start Atomic:

```bash
# Interactive with initial prompt
atomic "List all .ts files in src/"

# Non-interactive print mode
atomic -p "Summarize this codebase"

# Non-interactive with piped stdin
cat README.md | atomic -p "Summarize this text"

# Different model with explicit provider
atomic --provider openai --model gpt-4o "Help me refactor"

# Model with provider prefix
atomic --model openai/gpt-4o "Help me refactor"

# Model with thinking level shorthand (case-insensitive)
atomic --model sonnet:high "Solve this complex problem"

# Limit model cycling with globs
atomic --models "claude-*,gpt-4o"

# Read-only mode
atomic --tools read,search,find,ls -p "Review the code"
```

## Package commands

Use these commands to manage [Atomic packages](/packages), such as extensions and skills. To remove Atomic itself, see [Uninstall](/getting-started/installation#uninstall). The package commands have the following syntax:

```bash
atomic install <source>          # Install a package
atomic remove <source>           # Remove a package (uninstall is an alias)
atomic list [--json]             # List installed packages
atomic config                    # Choose which resources to use
```

Use `--local` (`-l`) with `install` or `remove` to change only this project's packages, or with `config` to open project settings first. Package commands ask whether to trust an untrusted project's settings when run in an interactive terminal and the project has settings that require trust. Pass `--approve` (`-a`) to trust them for the command or `--no-approve` (`-na`) to ignore them. `install --local`, `remove --local`, and `config --local` exit `1` if the project is not trusted. `atomic config` opens an interactive picker, so it needs a terminal: without one, it exits `2` and names the settings to edit instead.

### List packages as JSON

`atomic list --json` prints the installed packages as one JSON object, user packages first, then project packages. A project's packages appear only when the project is trusted, as in the text listing. For example:

```json
{
  "packages": [
    {
      "source": "npm:@scope/atomic-tools",
      "scope": "user",
      "filtered": false,
      "installedPath": "/home/user/.atomic/agent/npm/node_modules/@scope/atomic-tools"
    },
    {
      "source": "git:github.com/org/repo@v1",
      "scope": "project",
      "filtered": true,
      "installedPath": null
    }
  ]
}
```

The following table describes each field of a package:

| Field | Description |
| --- | --- |
| `source` | The source as your settings list it, the same text `atomic remove` and `atomic update` take. |
| `scope` | `user` for `~/.atomic/agent/settings.json`, or `project` for `.atomic/settings.json`. |
| `filtered` | `true` when the settings entry is an object that picks which of the package's resources load; `false` otherwise. |
| `installedPath` | The folder the package is installed in, or `null` when it isn't installed yet. |

With no packages installed, `packages` is an empty array.

### Package command exit codes

The following table lists the exit codes of `install`, `remove`, `update`, `list`, and `config`:

| Exit | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | The command failed, or the project isn't trusted for a project-local change. |
| `2` | An option or argument was invalid or missing, or `atomic config` has no terminal. Nothing was read or changed. |

### Update Atomic and packages

Run `atomic update` to update Atomic itself. It prints a reminder that it didn't update any packages. Use `atomic --version` afterward to check which version new sessions use.

The following table lists what each form of `atomic update` updates:

| Command | What it updates |
| --- | --- |
| `atomic update` or `atomic update --self` | Atomic only. `atomic update self` and `atomic update atomic` also work. |
| `atomic update --extensions` | All installed packages. A Git package pinned to a branch, tag, or commit is updated to that reference, not to a different one. |
| `atomic update --all` | Atomic and all installed packages. |
| `atomic update <source>` or `atomic update --extension <source>` | One installed package. Use the source shown by `atomic list`. |
| `atomic update --models` | The list of models available from configured providers. It doesn't update Atomic or packages. |

`--all` and `--models` each select what to update on their own. Passing `--self` and `--extensions` together is the same as `--all`. Pass `--extension` only once.

When updating Atomic itself, add `--force` to reinstall even if you're already on the selected version. For [release archive installs](/getting-started/installation#update-a-release-archive-install), add `--version <release>` to switch to that exact version, including an older one, or `--prerelease` to include prereleases. Use only one of these two options. The release must have an archive for your platform. Exit and resume any open sessions to use the selected version.

On Windows, `atomic update` supports release archive, npm, and pnpm installs. For other Windows installs, use the tool that installed Atomic or [configure a custom update command](#custom-update-command). If the update warns about Intercom, see [Updating while Intercom is running](/getting-started/installation#updating-while-intercom-is-running).

`atomic update --models` has 15 seconds to refresh the lists. If it asks you to sign in again, run `atomic auth login <provider>` with the provider name from the warning and retry. Atomic continues refreshing other providers when one sign-in expires. Other failures, such as a network error, return a nonzero exit status.

### Custom update command

If a wrapper or another package manager provides Atomic, set `ATOMIC_SELF_UPDATE_COMMAND` so `atomic update` runs its update command:

```bash
export ATOMIC_SELF_UPDATE_COMMAND="mise use -g npm:{packageName}@{version}"
```

`atomic update` runs this command only when a newer release exists, replacing `{packageName}`, `{version}`, and `{installSpec}` (`{packageName}@{version}`) with that release. It bypasses install-method detection, so it works for installs Atomic cannot update itself.

The environment value is split on spaces; `PI_SELF_UPDATE_COMMAND` works as a legacy alias. For arguments that contain spaces, set the global `selfUpdateCommand` array in `~/.atomic/agent/settings.json` instead (for example `["nix", "profile", "upgrade", "atomic"]`). Project settings are ignored for this key.

After the command finishes, Atomic checks the version on disk or from `atomic --version` on `PATH`. A wrapper that installs each version into a new directory still reports success. A command that exits `0` without installing the new version prints a warning instead.

## Credential commands

The `atomic auth` subcommands have the following syntax:

```bash
atomic auth login <provider> [--api-key] [--no-browser]
atomic auth logout <provider>
atomic auth check [--provider <p>] [--model <model>] [--json] [--credentials] [--no-refresh]
atomic auth print-api-key --model <model> [--provider <p>]
atomic auth print-bearer-token --model <model> [--provider <p>] [--min-expiry <dur>]
```

Passing `--help` or `-h` to `atomic auth` or any `auth` subcommand (before `--` and not as the value of a value-taking flag), or running bare `atomic auth` / `atomic auth help`, prints auth help to **stderr** and exits `0`. Any unknown subcommand exits `1` and lists all five valid commands. Help never writes to stdout, so raw credential export stdout is always a credential or empty.

### `auth login` and `auth logout`

`atomic auth login <provider>` signs in to a provider in an interactive terminal and exits without starting a session. It opens the browser for account sign-in like `/login <provider>`, or prints instructions for another sign-in method when available. Providers without account sign-in prompt for an API key. See [Subscriptions](/providers#subscriptions) and [Credential resolution order](/providers/reference#resolution-order).

`atomic auth login` does not load extensions. For extension-registered providers (including bundled [`llama.cpp`](/llama-cpp)), sign in inside an interactive session with `/login <provider>`.

`<provider>` accepts a provider ID or display name such as `openai` or `OpenAI`. An ambiguous name is rejected with the matching IDs; an exact provider ID always matches. After sign-in, Atomic refreshes that provider's model catalog (15-second timeout; if it fails or is interrupted with `Ctrl+C`, the sign-in stays saved and Atomic retries the refresh on next start). `atomic auth login` exits `1`, with or without a terminal, when `--api-key` is passed for an OAuth-only provider, or when the provider has no sign-in to run and is configured outside Atomic, such as `openai-images`, which reads `OPENAI_API_KEY`. Otherwise, without an interactive terminal it exits `2` and says what to do instead:

- For a provider with a known API key variable, it names the variable to set, such as `OPENAI_API_KEY` for `openai`, and links to the [table of each provider's variable](/providers#environment-variables-or-auth-file).
- For a provider with no known API key variable, such as `openai-codex`, which signs in only with an account, it tells you to run the command in a terminal.
- In a process that started before an update replaced Atomic's files, it can't look up the variable, so it links to that table instead.

The following flags change how `atomic auth login` signs in:

| Option | Description |
| --- | --- |
| `--api-key` | Save an API key instead of signing in with an account; input is not echoed |
| `--no-browser` | Skip opening a browser and use another sign-in method such as a device code, for example over SSH. Prompts if several methods exist. Cannot be combined with `--api-key` |

`atomic auth logout <provider>` removes credentials saved by `atomic auth login` or `/login` while leaving environment variables and `models.json` unchanged. For built-in or `models.json` providers, it exits `0` even when nothing is stored. Extensions are not loaded; remove an extension provider's credentials by its provider ID (after none remain stored, that ID exits `1` as an unknown provider).

### `auth check`

`atomic auth check` verifies the effective credential for a provider or model before starting a session ([Verify readiness before a session](/providers#verify-readiness-before-a-session)). Pass at least one of `--provider` or `--model`. It prints `ready`, `not_ready`, or `invalid` to stdout and exits `0`, `1`, or `2`. By default, checks never print credential material.

With `--json`, the check prints one of the following objects:

| Status | JSON fields |
| --- | --- |
| `ready` | `{"status": "ready", "provider": "<id>", "authType": "api_key" \| "oauth"}` (adds `"credentials": "<value>"` only when `--credentials` is passed) |
| `not_ready` | `{"status": "not_ready", "provider": "<id>", "reason": "<reason>"}` |
| `invalid` | `{"status": "invalid", "provider": "<id>", "reason": "invalid_state"}` (`provider` is omitted if resolution failed before identifying a provider) |

The `reason` field takes one of the following values:

- `provider_not_found`: The requested provider is not registered.
- `credentials_not_configured`: No stored, environment, or config credential exists for the provider.
- `credential_expired`: A stored OAuth token is expired and `--no-refresh` was passed.
- `credential_not_available`: OAuth refresh or token derivation failed.
- `invalid_state`: Malformed `auth.json`, broken `models.json`, fuzzy model export rejection, or invalid CLI arguments.

Credential export and read-only checks follow these rules:

- `--credentials` opts in to exporting the resolved credential. It requires `--provider` or an exact `--model` target: a fuzzy model match on a ready provider returns `invalid` (exit `2`), while on a non-ready provider it stays `not_ready` (exit `1`). On a ready check, plain stdout contains only the credential and `--json` adds the `credentials` field. On a non-ready check, plain stdout stays empty while stderr reports the status, and `--json` omits `credentials`.
- Checks refresh expired OAuth credentials by default through Atomic's locked `auth.json` update path. Pass `--no-refresh` for a read-only check that never creates, locks, or modifies `auth.json` (still resolving primary/legacy paths and `!command` API keys, while treating malformed `auth.json` as `invalid`). OAuth credential exports require at least 30 minutes of remaining lifetime; normal mode can refresh, while `--no-refresh` refuses shorter-lived tokens.

### `auth print-api-key` and `auth print-bearer-token`

The credential print commands emit one configured credential for an external client such as a proxy or script. The credential goes to **stdout and nothing else**; warnings, refresh notices, and help go to stderr, so `KEY=$(atomic auth print-api-key --model gpt-5.5)` never captures diagnostics. Both commands follow these rules:

- `--model` is required for both commands. Pass `--provider` when several configured providers offer the same model. Any flag outside `--provider` and `--model` (plus `--min-expiry` on `print-bearer-token`) is a usage error rather than an ignored flag.
- `print-bearer-token` works only on OAuth providers and `print-api-key` only on API-key providers; requesting the wrong kind fails instead of falling back. When `--provider` is explicitly specified, requesting the wrong credential kind exits `4`; without `--provider`, it exits `2`.
- When `--model` matches several eligible providers without `--provider`, Atomic resolves each candidate before detecting ambiguity, so an OAuth candidate might refresh and persist a rotated token before exiting `3`. Pass `--provider` when you want to avoid probing unrelated providers.
- A bearer token with less than `--min-expiry` remaining (default `30m`, accepting `ms`, `s`, `m`, or `h`) is refreshed first. Both `--min-expiry 30m` and `--min-expiry=30m` work. Passing `--min-expiry` to `print-api-key` is a usage error, even after `--`.

### Credential exit codes

The following table lists the exit codes of `print-api-key`, `print-bearer-token`, and `auth check --credentials` writes:

| Exit | Meaning |
| --- | --- |
| `0` | Credential written to stdout with one trailing newline |
| `1` | Usage error |
| `2` | No usable credential configured for that model or provider (including wrong kind when `--provider` is omitted) |
| `3` | Several configured providers match; pass `--provider` |
| `4` | That credential kind is unsupported for the explicitly specified `--provider` |
| `5` | OAuth refresh failed before local persistence (stored credentials change only if the provider completes that refresh later) |
| `6` | The provider cannot mint a token that lives as long as `--min-expiry` |
| `7` | The provider's OAuth credential could not be used; stored state is not guaranteed unchanged |
| `8` | The credential could not be written; nothing was emitted |
| `9` | Only part of the credential was written; discard the output |

The following table lists the exit codes of `atomic auth check`:

| Exit | Meaning |
| --- | --- |
| `0` | `ready` |
| `1` | `not_ready`, including a fuzzy `--model` with `--credentials` when its resolved provider is not ready |
| `2` | `invalid`, including check usage errors or a fuzzy `--model` with `--credentials` when its resolved provider is otherwise ready |
| `8` | With `--credentials`, the credential could not be written; nothing was emitted |
| `9` | With `--credentials`, only part of the credential was written; discard the output |

<Warning>
**Exit code `9` (partial credential output):** Raw credential exports leave stdout empty on every nonzero exit *except* exit `9`. Exit `9` means the output stream failed partway through writing the secret—always discard stdout when a command exits `9`. After the full credential reaches stdout, the exit code stays `0` even if draining fails later, with a diagnostic on stderr.
</Warning>

`auth check --credentials --json` can write a credential-free JSON status object on a nonzero check result. Review [Credential export security](/security#credential-export) before wiring credential export into scripts.

## Subscription usage

Run `atomic usage` for a readable report or `atomic usage --json` for the same report as one JSON object. Neither starts a chat. Both list every configured account (including pay-per-token API keys, GitHub Copilot tokens, Kimi For Coding keys, Z.AI keys, and Sign in with ChatGPT accounts). Add `--offline` to read the latest saved figures and remembered ChatGPT limit states without contacting providers.

Each account has `availability` (`"available"` or `"unavailable"`), `status` (`"ready"`, `"unavailable"`, or `"failed"`), and optional `observedAt`, `limitReached`, and `usageUrl` fields. See [Check subscription usage](/guides/subscription-usage) for supported providers and a full JSON example.

## MCP commands

The `atomic mcp` subcommands have the following syntax:

```bash
atomic mcp add <server> [options] [--] <command> [args...]
atomic mcp add <server> [options] --url <url>
atomic mcp remove <server> [-l|--local]
atomic mcp list [--json]
atomic mcp login <server> [-l|--local] [--timeout <seconds>]
atomic mcp logout <server> [-l|--local]
```

Configure and check MCP servers and sign in to OAuth servers without starting a session. These commands read `~/.atomic/agent/mcp.json` and, in trusted projects, `.atomic/mcp.json`. `list`, `login`, and `logout` also see the servers that installed packages declare, read-only, without installing a package or loading extensions. `atomic mcp` commands have no `--approve` flag; in an untrusted project, `.atomic/mcp.json` is ignored with a note advising you to start `atomic` in the project to trust it.

The following table describes each subcommand:

| Command | Description |
| --- | --- |
| `add <server>` | Add or replace a server entry in `mcp.json`. `--` before `<command>` is optional (option parsing stops after `<server>` and `<command>`, forwarding later flags to the command). Mixing `--url` with a stdio command, or mixing HTTP-only and stdio-only options, exits `2` |
| `remove <server>` | Remove a server entry from `mcp.json`. For a server that a package declares, exits `1` and names the package to remove, or the `mcp.json` entry that would take its place |
| `list` | Connect to enabled servers, including those that installed packages declare, and print state, tools, and errors (exits `1` on config or connection failure) |
| `login <server>` | Sign in to an OAuth HTTP server through the browser (or paste the final redirect URL in an interactive terminal when the browser cannot reach the local callback port). Refuses servers backed by `auth.provider` (use `atomic auth login <provider>` instead) and rejects `-l`/`--local` if the server is defined globally |
| `logout <server>` | Revoke the server's OAuth sign-in at its authorization server when that server advertises token revocation (RFC 7009), then delete the stored credentials. Exits `0` after they're deleted; when the sign-in couldn't be revoked, prints why and how to end it on standard error (see [Sign out of an MCP server](/mcp-servers#sign-out-of-an-mcp-server)) |

The following table lists the options and the subcommands that take them:

| Option | Commands | Description |
| --- | --- | --- |
| `-l`, `--local` | `add`, `remove`, `login`, `logout` | Target `.atomic/mcp.json` in the current project instead of `~/.atomic/agent/mcp.json` |
| `--url <url>` | `add` | Streamable HTTP server URL (instead of a stdio command) |
| `--env <KEY=VALUE>` | `add` | Environment variable for a stdio server; repeatable |
| `--cwd <dir>` | `add` | Working directory for a stdio server |
| `--header <KEY=VALUE>` | `add` | HTTP request header; repeatable |
| `--bearer-token-env-var <NAME>` | `add` | Send `Authorization: Bearer ${NAME}` |
| `--oauth-client-id <id>` | `add` | Pre-registered OAuth client ID |
| `--oauth-client-secret <secret>` | `add` | OAuth client secret (accepts `${NAME}` or `!command`) |
| `--oauth-callback-port <port>` | `add` | Fixed local OAuth callback port |
| `--oauth-client-name <name>` | `add` | Client name sent during dynamic OAuth registration |
| `--oauth-scope <scopes>` | `add` | OAuth scopes to request at sign-in, separated by spaces (`oauth.scope`) |
| `--exposure <mode>` | `add` | Tool exposure: `codemode` (default), `deferred`, `direct`, or `hidden` |
| `--tool-exposure <TOOL=MODE>` | `add` | Exposure of one tool, or of the tools that a name with `*` matches (`toolExposure`); repeatable |
| `--description <text>` | `add` | Short server description shown in the system prompt |
| `--json` | `list` | Print the server report as JSON |
| `--timeout <seconds>` | `login` | Total sign-in timeout in seconds (default `300`) |

Passing `--help` or `-h` after `--` (for example `atomic mcp add srv -- cmd --help`) or as the value of a value-taking flag passes through to the command or option instead of printing MCP help. See [MCP shell commands](/mcp-servers#shell-commands).

The following table lists the exit codes of the `atomic mcp` subcommands:

| Exit | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | The command failed: a server didn't connect or sign in, isn't configured, or `mcp.json` couldn't be written. `list` also exits `1` when any enabled server fails or the configuration has an error. |
| `2` | The subcommand, an option, or an argument was invalid or missing, such as an unknown option, a malformed `KEY=VALUE`, an HTTP-only option on a stdio server, or a `--local` that doesn't match where the server is defined (`--local` for a global server, or none for a project server). Nothing was written. |

## Storage and Intercom commands

The storage and Intercom subcommands have the following syntax:

```bash
atomic storage status [--json]                                       # Layout, then selection, source, adapter, and connection per domain
atomic storage join <postgres-url> --password-file <path>|--token-file <path>|--auth azure|aws|gcp [--prefix <prefix>]
atomic storage migrate [--db <url> [--password-file <path> | --token-file <path> | --auth azure|aws|gcp]] [--prefix <prefix>]
atomic storage export <dir> [--sessions] [--limit <n>] [--since <time>] [--storage <json> | --storage-file <path>]
atomic storage import <dir> [--sessions] [--storage <json> | --storage-file <path>]
atomic storage index [status] [--json] [--storage <json> | --storage-file <path>]  # History search index coverage
atomic storage cleanup [-n | --dry-run] [--trim-tool-output <days> [--yes]] [--json] [--storage <json> | --storage-file <path>]  # Return free space in the store to the disk
atomic intercom status [--json]                                      # This machine's Intercom broker and multi-node state
atomic intercom restart                                              # Replace the broker so it reads the current selection
atomic intercom upgrade                                              # Replace a broker an older Atomic started, when safe
```

### Storage commands

Every `atomic storage` command exits `2` on a usage mistake, such as an unknown command or option, or a missing or malformed argument, after it prints what is wrong. A storage setting in the arguments that is not valid, such as a URL with a password in it, exits `1`, as other failures do.

The storage subcommands do the following:

- **`atomic storage status [--json]`:** Reports the storage layout in effect (`individual`, `team`, `ci`, or `custom`; see [Team and CI setup](/guides/team-setup)), the Intercom group of sessions started in the current folder, and the selected storage for sessions and Intercom, where each selection came from (environment variable, project settings, global settings, or default), any outranked selections, whether each adapter loads, and whether each database answers `SELECT 1`. For sessions on SQLite or PostgreSQL, a `search index:` line shows how much of your history the [history search index](/sessions#history-search-index) covers and whether a session is catching up the rest (with `--json`, `searchIndex` on the sessions entry of `domains`, with `sessions`, `completeSessions`, `entries`, `indexedEntries`, `percent`, and `backgroundIndexing`: `running`, `paused`, or `idle`). Also shows the running Intercom broker, its multi-node state, and peer brokers live in the shared database. Modifies nothing and exits `1` if a selection is invalid, an adapter fails to load, or a database does not answer. With `--json`, `profile` is `{ profile, sessions, intercom }`, or `null` with the reason in `profileError` when a storage selection is invalid, and `projectGroup` names the Intercom group. A settings file that can't be read or parsed stops the command before it reports anything: it prints the error, with no JSON, and exits `1`.
- **`atomic storage join <postgres-url> ...`:** Verifies the credential and connection (`SELECT 1` with a 15-second timeout) using `@bastani/atomic-storage-postgres` (for `postgres://` or `postgresql://` URLs), writes only the global `storage` setting, and reports any environment variables or settings that override it. Creates no tables and prints the install command if the adapter package is missing. Pass exactly one of `--password-file` (copied to a mode `600` `storage-token.<id>` file), `--token-file` (referenced in place and re-read on every new connection), or `--auth azure|aws|gcp`. Passwords in the URL are rejected.
- **`atomic storage migrate ...`:** Creates or upgrades session and Intercom tables in the selected shared database (or `--db`). Run it as the database owner after joining or upgrading Atomic so runtime roles do not need schema-creation privileges (DDL).
  - `--password-file`, `--token-file`, `--auth`, and `--prefix` are rejected unless `--db` is also passed.
  - When no shared adapter storage is configured (or local SQLite/JSONL is selected), `migrate` exits `0` with a no-op message.
  - On PostgreSQL (when no explicit `schema` option is set), `migrate` moves legacy tables from `public` into schema `atomic` (older Atomic processes still using `public` are refused until upgraded), rebuilds the session entry-links index concurrently without blocking writes (6-hour statement timeout), creates lazy fork/chat/Intercom tables, tunes autovacuum and `lz4` compression, warns if `pg_trgm` is unavailable, and **exits `1`** if stray Atomic tables are found in `public` after the move.
- **`atomic storage export <dir>` and `atomic storage import <dir>`:** Export writes sessions to `<dir>/sessions/<sessionId>.jsonl` (compatible with `atomic --import`), skipping identical files and deleting nothing; `--limit <n>` requires a positive integer (`>= 1`) and exports the `n` most recently modified sessions, while `--since <time>` requires a parseable date or timestamp (such as `2026-11-01` or `2026-11-01T09:30:00Z`). Import validates every file in `<dir>/sessions` before writing, then adds new sessions and newer entries for existing sessions; partial failures list what was and was not written so you can rerun safely.
  - `--sessions` is an optional no-op compatibility flag (both commands always transfer sessions).
  - **Both** `export` and `import` refuse in-memory storage, and **both** refuse a selected shared PostgreSQL database unless you explicitly target it with `--storage <json>` or `--storage-file <path>`.
- **`atomic storage index [status] [--json] [--storage <json> | --storage-file <path>]`:** Shows how much of your history the [history search index](/sessions#history-search-index) covers, or indexes the rest, in the selected store or the one that `--storage` or `--storage-file` names (local SQLite or shared PostgreSQL). Counts include only sessions with more than one entry, because a search reads a one-entry session directly. JSONL and in-memory storage keep no index, so both forms say so and exit `0`.
  - `atomic storage index status` prints the coverage, for example `Search index: 348 of 71,201 sessions complete, 2,060,590 of 19,036,033 entries indexed (10.8%).`, and whether an interactive Atomic session holds the store's lease to index the rest right now. With `--json` it prints `{"index": true, "sessions", "completeSessions", "entries", "indexedEntries", "percent", "backgroundIndexing"}`, where `backgroundIndexing` is `running`, `paused` (the session that catches up waits for its own saves to stop, as it does while it runs many subagents), or `idle` (`unknown` for a custom store whose index keeps no lease).
  - `atomic storage index` indexes every session the index does not cover yet, the most recently modified first, then prints what it indexed and the coverage. It indexes each session up to the last entry the session held when the command started, then exits; entries saved while it runs are indexed by interactive sessions, or by the next run. Progress goes to stderr after a write, at most once every 10 seconds. Sessions stay readable and writable while it runs. Ctrl+C stops it after the write in progress and exits `130`; what it indexed stays, and the next run goes on from there. Interactive sessions index what they save as they save it; sessions run with `atomic -p`, RPC or the SDK are indexed by an interactive session's catch-up, or by this command. It exits `1` when a session could not be indexed (it names the session on stderr and goes on with the others). With `--json` it prints `{"index": true, "indexedSessions", "indexedEntries", "stopped", "failedSessions", "coverage"}`.
- **`atomic storage cleanup [-n | --dry-run] [--trim-tool-output <days> [--yes]] [--json]`:** Returns the free space inside the selected session store, or the one `--storage` or `--storage-file` names, to the disk, and ends with `This operation has freed approximately <size> of disk space.` Sessions stay as they were. It frees the session store only; to free snapshot storage, use [`atomic snapshots cleanup`](#snapshots-commands). `--trim-tool-output <days>`: also shorten tool results older than `<days>` days to their first and last part; skips sessions in use and anything a live fork reads; can't be undone. It asks first on a terminal; elsewhere it needs `--yes`. SQLite and PostgreSQL stores (see [Trim old tool output](/storage#trim-old-tool-output)).
  - On SQLite, the first cleanup of an older store rewrites it once with `VACUUM` and switches it to incremental auto-vacuum mode; it says how long that may take before it starts, and Atomic can't open the store until it finishes. Later cleanups, and every cleanup of a store Atomic created, return free pages in small steps while sessions keep the store open.
  - On PostgreSQL it runs `VACUUM (ANALYZE, SKIP_LOCKED)` on Atomic's tables that your role may vacuum, and never `VACUUM FULL`.
  - `--dry-run` (or `-n`) reports what the cleanup would do, how much it would free, and whether running it now would be refused; it only reads the store and creates no file. `--json` prints the report as one JSON object with `kind`, `method`, `dryRun` and `exitCode`, plus `freedBytes` after a cleanup or `wouldFreeBytes` after a dry run. For an existing SQLite store, a dry run's `kind` is `would-refuse` when planning finds something that would refuse the cleanup now, and `refusals` lists each such reason as the cleanup would report it: `in-use`, `disk-short` or `unsafe-folder`. Otherwise `kind` is `planned` and `refusals` is empty. These are the checks planning can make; a cleanup can still be refused or stop for reasons that only show while it runs, such as another process writing to the store. A store that doesn't exist yet reports `kind` `missing`.
  - Exit codes: `0` done, nothing to do, or a dry run; `1` it didn't finish (the rewrite ran out of disk and was undone, a reader outside Atomic still holds the old pages, or other sessions kept the store busy and the report's `remainingBytes` says what is left); `2` invalid arguments; `3` refused with nothing changed (another account could change the store's folder or one above it, other Atomic processes have the store open, too little free disk, another process is writing, or no file locks). See [Return free space to the disk](/storage#return-free-space-to-the-disk).

<Note>
**libSQL:** Atomic 0.10.11 and later don't support libSQL (`libsql://`, `https://`, `http://`, `wss://`, `ws://`, or `file:` URLs in `storage join`). Passing a libSQL URL to `storage join` exits `1`. See [Moving off libSQL](/storage#moving-off-libsql).
</Note>

### Intercom commands

The Intercom subcommands do the following:

- **`atomic intercom status [--json]`:** Shows this machine's Intercom broker status and multi-node routing state. With `--json`, it prints the same object as the `broker` field of `atomic storage status --json`, described in the following list:
  - `state` is `running`, `stopped`, `legacy`, or `unknown`.
  - A running broker adds `pid`, `sessions`, `matchesCurrent`, `multiNode`, and `multiNodeLine`, plus `source` (`env` or `settings`) and `protocol` (`min` and `max`) when the broker reports them. `multiNode` holds `status`, and `reason`, `adapter`, `prefix`, and `peers` when the broker reports them.
  - `state` is `stopped` when the broker socket doesn't exist or nothing listens on it.
  - `state` is `legacy` when something accepts the connection but sends no status report, and the broker's `broker.pid` file doesn't name a process that has exited. A broker that an older Atomic started answers this way. `pid` is the process ID the file names, when it names one.
  - `state` is `unknown`, with the reason in `error`, when the socket exists but this account may not open it (`EACCES` or `EPERM`), when Atomic can't load its Intercom package, or when the query fails. The command then exits `1`, and without `--json` it prints the reason as an error.
- **`atomic intercom restart`:** Stops the running broker, waits for it to exit, and waits for a reconnecting session to start a new broker. Without connected sessions, the next session that uses Intercom starts one.
- **`atomic intercom upgrade`:** Replaces an older Atomic version's broker when safe. With no connected sessions, it stops the broker so the next session starts the new version. With connected sessions, it leaves the broker running so the next session of this version hands it over smoothly. Exits `1` only if stopping the broker fails. Installers and `atomic update` run it automatically. See [Upgrading Atomic with sessions running](/intercom/operations#upgrading-atomic-with-sessions-running).

Every Intercom subcommand exits `2` when the subcommand or one of its arguments is invalid, and `1` when the broker socket exists but this account may not open it.

See [Joining a machine to a shared database](/storage#joining-a-machine-to-a-shared-database) and [Running Intercom across machines](/intercom/operations#running-intercom-across-machines).

## Snapshots commands

Session storage keeps conversations and small snapshot pointers. Snapshot storage keeps prepared repository bases, chunked disk-image diffs, manifests, and chain heads. Snapshot data never goes into session storage.

Snapshots are off by default on fresh installs and after upgrading from Atomic 0.10.x. They are effectively on only when requested on and backed by valid `snapshots.storage`; otherwise no snapshot data is written anywhere and the session continues normally with one plain notice.

The following syntax covers every `atomic snapshots` subcommand:

```bash
atomic snapshots status [--check] [--json] [--worktree DIR] [--snapshots | --no-snapshots] [--storage URL] [--base-storage URL] [--chain CHAIN_ID] [--credential-file PATH] [--base-credential-file PATH] [--mount-helper PATH]
atomic snapshots on [--storage URL] [--project]
atomic snapshots off [--project]
atomic snapshots storage URL [--project]
atomic snapshots base create [--repo URL_OR_PATH] [--ref REF] [--source-image PATH] [--size BYTES] [--env-hash HASH] [--rebuild] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots init --base BASE_ID [--worktree DIR] [--chain CHAIN_ID] [--image PATH] [--force] [--mount-helper PATH] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots save [--worktree DIR] [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--new-chain] [--full] [--force] [--base BASE_ID] [--image PATH] [--base-image PATH] [--mount-helper PATH] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots restore [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--generation N | --snapshot SNAPSHOT_ID] [--force] [--mount-helper PATH] [--from-chain CHAIN_ID --new-chain] [--into DIR] [--image PATH] [--verify-base] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots head [--worktree DIR] [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots list [--worktree DIR] [--chain CHAIN_ID] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots rollback (--generation N | --snapshot SNAPSHOT_ID) [--worktree DIR] [--snapshots | --no-snapshots] [--chain CHAIN_ID] [--force] [--mount-helper PATH] [--into DIR] [--image PATH] [--verify-base] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--json]
atomic snapshots fork (--from-chain SRC_CHAIN_ID [--generation N | --snapshot SNAPSHOT_ID] | --new-chain) [--worktree DIR] [--chain TARGET_CHAIN_ID] [--from-storage URL] [--from-credential-file PATH] [--mount-helper PATH] [--storage URL] [--base-storage URL] [--credential-file PATH] [--base-credential-file PATH] [--into DIR] [--image PATH] [--verify-base] [--json]
atomic snapshots remove --chain CHAIN_ID [--dry-run] [--yes] [--force] [--no-active-writers] [--worktree DIR] [--storage URL] [--credential-file PATH] [--json]
atomic snapshots cleanup [-n | --dry-run] [--grace SECONDS] [--no-active-writers] [--storage URL] [--credential-file PATH] [--json]
```

Each subcommand behaves as follows. `--worktree DIR` names the worktree folder in place of the current directory; relative paths in other options, such as `--credential-file`, `--image`, and `--into`, still name files in the current directory:

- **`atomic snapshots status`:** Prints requested and effective snapshot state (for example, `Requested: on (global settings: PATH) · Storage: not configured · Snapshots: off, nothing is being saved`, `Requested: off (snapshots.enabled from Atomic 0.10 is ignored) · Snapshots: off` for a leftover 0.10.x key, `Storage: invalid (...)` for a bad URL, or `Storage: unreachable · Snapshots: not saving until the storage answers` when `--check` can't reach the storage), configuration layer provenance, `snapshots.storage` and optional `snapshots.baseStorage`, effective chain, image format, local engine and filesystem probe, size limits (`imageSizeBytes`, `maxDiffBytes`), compression, turn-end capture support (`Turn-end snapshots: on`, or `off` with the reason), whether the current folder is a snapshot worktree, behind-head warnings, removed pre-0.11 setting notices (including `snapshots.enabled`), last snapshot, and cache settings. `--json` uses a stable schema with explicit `null` for absent values (never omitting keys), reporting `on` (requested), `active` (effective), and `configError` when misconfigured, and `imageInOtherFolder` (`imagePath`, `imageDir`, `chain`, `message`) when the folder holds a worktree image from another image folder than `snapshots.imageDir`, and `notMounted` (`imagePath`, `chain`, `message`) when the folder is a worktree set up here whose image isn't mounted there, as after a save that released it or was stopped while the image was detached; the text output then prints a `This folder:` line saying so, with the `atomic snapshots restore --chain CHAIN_ID --into DIR` command that mounts it again. On Linux, while snapshots are on and the image folder can't make quick (reflink) copies, it prints one line with the cost and the fix: `Image folder: DIR (FS_TYPE) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders`. On macOS, while snapshots are on and the image folder can't clone files, it prints `Image folder: DIR (FS_TYPE) can't clone files (ERROR_CODE), so there are no turn-end saves: snapshots are saved when the session sleeps or closes. Use a folder on an APFS volume, such as the startup disk, for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#macos-turn-end-saves`, where `ERROR_CODE` is the error the test clone failed with, such as `ENOTSUP`. `--json` reports `quickCopy` (`true`, `false`, or `null` where it doesn't apply: Windows, or a mount helper) and `quickCopyNote` (that line, or `null`). In a snapshot worktree, `status` also detaches the read-only copies of saved versions that a killed restore of files left attached, as the next session there does, and prints a line for each: `Detached the read-only copy a stopped restore of files had left at "FOLDER".`, or, for one it can't detach safely, why, and either the command that detaches it (the restore's own copy, when detaching failed) or the command that shows what is attached there (anything else, which Atomic leaves alone). `--json` lists them as `leftoverCopies` (`folder`, `detached`, and `problem` when it's still attached; `[]` when there are none). Pass `--check` to write and read back one fixed `.atomic-probe` object under the prefix (requires only read and write permissions, never `list` or `delete`), and to make, mount, detach, and delete a small sparse test disk image in `snapshots.imageDir` (not run when `snapshots.mountHelper` is set); it prints `Checking that this machine can mount a worktree image in "DIR"...` to stderr as that starts (not with `--json`), since it takes about 10 seconds on Windows. It deletes the test image only after it's confirmed detached (no folder shows it and no device holds it attached); otherwise the check fails, leaves the test folder as it is, and gives the command that detaches it. It prints a `Storage check:` line, a `Mount check:` line, and then `Check: ok` only when both passed, `Check: failed`, or `Check: storage ok; mounting not checked`; `--json` reports the mount check as `mountCheck` (`ok` is `true`, `false`, or `null` when not run, with `ms`, `message`, and `code` when it failed). If the probe finds a missing bucket/container (`storage-not-found`), rejected request (`request-rejected`), or refused credentials, `status --check` sets `active: false`, reports `configError`, and prints that nothing is being saved. `status` exits `0` when reporting an unconfigured state; `status --check` exits `1` if snapshots are turned on without valid storage, if the probe fails, or if the mount check fails.
- **`atomic snapshots on [--storage URL] [--project]`:** Writes `snapshots.on: true` (and removes any leftover 0.10.x `snapshots.enabled` key) in global settings or `.atomic/settings.json` with `--project`, then runs a write check and the same mount check as `status --check`, and warns if storage isn't reachable or writable or if this machine can't mount worktree images (exit `0` either way). Refuses with exit `1` if no snapshot storage URL is configured on any surface. If `ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_STORAGE`, or (for global settings) the trusted project's settings override what it saved, it still saves it and exits `0`, but prints `Saved snapshots on in global settings (storage: URL).` followed by what applies here and how to use your setting, for example `ATOMIC_SNAPSHOTS=0 in this shell keeps snapshots off here; unset it to use the setting.` When another snapshot setting is invalid, it still saves, prints `Saved snapshots on …`, warns with that setting's error that nothing is saved until it's fixed, and exits `0`. When nothing is being saved, it ends with the line `status` starts with, such as `Snapshots: off (environment variable)`.
- **`atomic snapshots off [--project]`:** Writes `snapshots.on: false` (and removes any leftover 0.10.x `snapshots.enabled` key) in global or project settings. If `ATOMIC_SNAPSHOTS` or the trusted project's settings keep snapshots on here, it prints `Saved snapshots off in global settings.` and names which one, the same way `on` does.
- **`atomic snapshots storage URL [--project]`:** Validates and saves `snapshots.storage` (`az://`, `abfss://`, `https://ACCOUNT.blob.core.windows.net/...`, `https://ACCOUNT.dfs.core.windows.net/...`, `s3://`, `gs://`, or `file://`). Rejects database URLs and URLs carrying credentials. If `ATOMIC_SNAPSHOTS_STORAGE` or the trusted project's settings set another storage here, it says so after the saved line.
- **When `on`, `off`, and `storage` refuse:** Each refuses with exit `1` and changes nothing when `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` leaves out the file it writes (`user` for global settings, `project` with `--project`), or with `--project` in a project you haven't trusted. The error gives the `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` value that adds the missing source, and the other settings file when that one can be changed.
- **`atomic snapshots base create`:** Prepares a repository base image (capped at 1 TiB, `1099511627776` bytes; larger images fail with `image-too-large`). `create` builds (or packages `--source-image`) a content-addressed sparse base image and uploads it as a compact no-base `.bdiff` under `bases/BASE_ID.json`; `--ref` accepts a branch, tag, or commit SHA, `origin` is recorded without embedded credentials (so `git fetch` uses your normal Git credential helper), OS volume metadata directories are excluded automatically, and each step is shown on stderr as it starts (not with `--json`). A second `create` for the same repository, commit, branch, `--size`, `--env-hash`, operating system, and architecture returns the base the first one made and prints `reused base BASE_ID, prepared before from commit COMMIT (...)` instead of `created base BASE_ID (...)`; `--json` reports `"reused": true`. It still checks out the repository to learn the commit, but hashes and uploads nothing. Under client-side encryption, every `create` makes a new base. A `create` whose image is byte-identical to a stored base also reuses that base (re-uploading its base object if it's missing). On Linux a new base image has 4 KiB sectors, so its base ID differs from the one a pre-release build made from the same inputs.
  - **Without `--ref`:** `create` checks out the repository's default branch (its HEAD), or the commit a detached HEAD names, even one no branch or tag holds. A repository with no commits gives an empty base. If HEAD names a branch the repository doesn't have (a bare repository whose HEAD is `master` but that holds only `main`), `create` refuses with `io` and asks for `--ref`, naming a branch or tag that checks out a commit when it has one. If the default branch is deleted or moved while Atomic fetches it, so that the commit it named can no longer be fetched, `create` refuses with `io`, `retryable: true`; run it again. A default branch that only gains commits meanwhile is checked out as the fetch finds it.
  - **`--rebuild`:** Builds a new base instead of returning the stored one, and records it for the source in place of the earlier record, so later creates return the new base. It prints the base it replaced (`replacedBaseId` with `--json`), and worktrees made from that base keep using it. If another create records a base for the source while the rebuild runs, that record stays, later creates return its base, and the rebuild prints no replaced base. `--rebuild` needs `--repo`, because Atomic looks up only a repository base by its source: with `--source-image`, or without `--repo`, it's a usage error (exit `2`).
  - **A 4 KiB base for a source a pre-release build prepared:** A `create` without `--rebuild` returns the stored base as it is, with 512-byte sectors if a pre-release build made it. To replace it, run the command you prepared it with again, adding `--rebuild`:

    ```bash
    atomic snapshots base create --repo URL_OR_PATH --ref REF --rebuild
    ```

    Replace `URL_OR_PATH` and `REF` with the repository and the ref you prepared the base from. Confirm that the output names the base it replaced (`replacedBaseId` with `--json`).
- **`atomic snapshots init --base BASE_ID --worktree DIR`:** Reflink-clones a verified prepared base into `snapshots.imageDir`, mounts it at `DIR` (which must be empty or not exist yet; a non-empty folder refuses with `target-not-empty` naming sample entries), and writes the local chain marker at generation `0`. If the worktree already has an image, `init` keeps it and says how to mount it (`atomic snapshots restore --into DIR`); `--force` mounts over a non-empty folder and replaces an existing image with a fresh copy of the base, losing whatever that image held that no snapshot saved. While a save, restore, rollback, or fork of `DIR` is running, `init` (with or without `--force`) refuses with `busy`, naming the running command and its process (`atomic, pid N`), and changes nothing. On Linux and macOS, `init` refuses to mount over the folder your shell is in and prints the exact `cd PARENT_DIR && atomic snapshots init --base BASE_ID --worktree DIR` command to run from outside (then `cd DIR` afterward, so your shell doesn't stay pinned to the covered directory underneath). On Windows, every command Atomic prints uses PowerShell syntax (`Set-Location -LiteralPath 'PARENT_DIR' -ErrorAction Stop; atomic snapshots ...`). `--image PATH` places the image at `PATH`, which must be inside `snapshots.imageDir` (with a mount helper, directly in its images folder instead) and go through no link (a linked folder there, or a link at `PATH`): any other path refuses with `invalid-setting` before anything is downloaded or mounted, and the message names the folder to choose a path in, or the `snapshots.imageDir` that would hold `PATH`.
- **`atomic snapshots save [--worktree DIR] [--force]`:** Quiesces the worktree disk image, computes one `.bdiff` of the blocks written since the last save, against the copy of the image the worktree kept from that save, and publishes it as one more layer on the head's stack; when the stack already has 4 layers, its layers would hold more than twice one `.bdiff` against the prepared base or more than `snapshots.maxDiffBytes`, or the worktree kept no copy (as on Windows, with a mount helper or an SDK mount controller, on the first save, and after a rollback), it computes one `.bdiff` against the prepared base instead (see [How saves stack](/worktree-snapshots#how-saves-stack)). It uploads the `.bdiff` durably in logical-bucket chunks (`snapshots.chunkSizeBytes`, 8 MiB by default, or 64 MiB for a layer on the last save whose writes are scattered thinly across the image) and advances the fenced chain head (`G` to `G + 1`). Running `save` in a folder that isn't a snapshot worktree fails with `not-mounted` (`DIR isn't a snapshot worktree, so there is nothing to save...`) and prints the `base create` and `init` commands to make one; when the disk holding `file://` snapshot storage or the image folder is full, `save` fails with `no-space` naming the full disk and how to reclaim stopped chunks with `atomic snapshots cleanup`. Pass `--worktree DIR` to save a worktree without making it your shell's current directory. On macOS with the image folder on APFS, `save` clones the mounted image and diffs the clone, so the worktree stays mounted and shells, editors, and dev servers inside it don't block the save (see [Turn-end saves on macOS](/worktree-snapshots#macos-turn-end-saves)). On Windows, when Atomic runs elevated, the Volume Shadow Copy service isn't disabled, and the image is on a local NTFS, ReFS or Dev Drive volume with a drive letter, `save` saves from a shadow copy of the drive that holds the image, so the worktree stays mounted and programs inside it don't block the save. On Windows without a shadow copy, macOS image folders that can't clone files, and Linux directories without reflink support (such as ext4, XFS `reflink=0`, or tmpfs, without a `mountHelper`), saving detaches the mounted image, saves, and mounts it again (meanwhile the folder under the image is read-only on Linux and macOS, and anything written into it anyway is kept in a new `.DIR.written-while-detached-XXXXXX` folder next to it that only you can open, not in the worktree, and reported with a warning on stderr and as `writtenWhileDetached` in `--json`). On Linux, when your shell or another program is inside the worktree, `save` instead pauses the worktree for at most 10 seconds to copy its image and saves from the copy, failing with `busy` (naming blocking programs as `name (pid N)` and, when your shell is inside, printing `cd PARENT_DIR && atomic snapshots save ... --worktree DIR`) only when the copy can't finish in time or has no room. On macOS when the image folder can't clone files, any shell (including the shell you ran `save` from), editor, or dev server open inside the worktree blocks `save` with `busy` (naming the blocking programs as `name (pid N)`). When a Windows save detaches the worktree, running `save` from a PowerShell prompt inside the worktree succeeds when no other program holds an open file or directory handle inside it (Atomic moves its own process off the volume and PowerShell doesn't pin a Win32 handle on it), while `cmd.exe`, Git Bash, editors, or dev servers holding handles inside the worktree block `save` with `busy` (naming programs with open files or executables inside the worktree as `name (pid N)` through Windows Restart Manager, or printing a hint naming common folder-only holders when Restart Manager can't see them). Passing `--force` on Windows without a shadow copy, or on macOS when the image folder can't clone files, detaches anyway (programs using the folder then keep dead handles and fail reads/writes until restarted, the saved image is crash-consistent, and `save --force` prints any identified cut-off programs (`name (pid N)`) on stderr and records `forcedWhileInUse` in `--json`; `--force` has no effect on Linux). If no chain is configured, mints a random per-worktree chain ID (`chain-HEX`) stored under `snapshots.imageDir` and prints the restore command (`atomic snapshots restore --chain chain-HEX --into <empty-folder>`). When saving an unmounted raw image directly with `--image PATH` and no mount helper, Atomic doesn't pause anything; ensure nothing writes to the image during the save (Atomic checks file stat metadata before and after diffing and fails with `changed-during-save` if it changed). If the head is missing from storage, refuses with `chain-conflict` (`head-missing`) until you pass `--new-chain` (never overwrites an existing live head). Pass `--full` to store everything that changed since the base, not only what changed since the last save: with Atomic's own mount on Linux and macOS, where a save usually adds a layer, it starts the chain's stack over, even when nothing changed since the last save, so `atomic snapshots cleanup` can then drop older saves that hold data you've since deleted. `--full` erases nothing itself, and it stores the image as it is: a deleted file's blocks stay in the image until the file system trims its free space (`sudo fstrim DIR` on Linux), and other kept generations and chains keep their own copies. Exits `0` only after objects, manifest, and head are durable.
- **`atomic snapshots restore`:** Verifies OS and format compatibility (`os-mismatch` refuses cross-OS restores before touching mounts), ensures the cached base, reassembles each of the generation's layers from its chunks, applies the layers in order onto a writable (`0600`) copy of the base, and mounts. Claim-free on the latest head. A `--generation N` or `--snapshot SNAPSHOT_ID` older than the head is refused with `generation-not-head` and the chain isn't changed (a host's `atomic snapshots host restore` may publish it instead); the message gives `atomic snapshots fork --from-chain CHAIN_ID --generation N --into DIR` to look at that generation (or keep working from it on a new chain) and `atomic snapshots rollback --generation N --worktree DIR` to move the chain back on purpose. On Linux and macOS, refuses up front with `busy` and `cd PARENT_DIR && atomic snapshots restore ... --into DIR` when detaching a mounted worktree your shell is inside; on Windows, running from a PowerShell prompt inside the worktree succeeds when no other program holds handles inside it, while other holders still block detach with `busy`. Refuses with `target-not-empty` over a non-empty folder; refuses on Windows with `mount-mismatch` if another worktree of the same chain is still attached on the same host (close the session using the other worktree so its save detaches it, or use `atomic snapshots fork` to attach both at once); and refuses to overwrite an existing local image that has unsaved edits or belongs to an unowned target unless you pass `--force` (otherwise suggests `atomic snapshots fork --new-chain --worktree DIR` or `atomic snapshots restore --chain CHAIN_ID --into DIR --force`). When that image is the worktree's own and isn't mounted (as after a save stopped while it had the image detached) and another worktree or machine has saved a newer generation since, `restore` mounts the image again with its unsaved changes before it refuses with `head-advanced`, so `fork --new-chain` can then save them. After mounting over your current folder on Linux or macOS, prints `cd 'DIR'` so you re-enter the mounted image before editing. Pass `--from-chain SRC_CHAIN_ID --new-chain` to fork on restore. When `--chain` or `--into` is given and the chain has no snapshots in the storage (an empty chain or a mistyped ID), `restore` creates nothing and exits `1` with `no-chain`, naming the chain and the storage and pointing to `atomic snapshots list --chain CHAIN_ID` and `snapshots.storage`; without either, it prints `no snapshots found` and exits `0`. A restore into a worktree folder whose own image, at the generation the chain's head records, isn't mounted there (after a save that released it, or one stopped while it had the image detached) mounts that image again and exits `0` when Atomic's disk tools can tell it wasn't mounted (its own tools on Linux, macOS, and Windows, or an SDK `mountController` with `isMounted` or `mountedImagePath`), printing `Mounted DIR again; its unsaved changes are kept (...)` when files changed since that generation; `--json` reports `status: "current"` with `mountedAgain: { unsavedChanges }`. A session opened in such a folder mounts its image again the same way and shows that line once when it opens. Only `--force` replaces those changes with the head. A worktree that an SDK `mountController` mounted, when Atomic has no record of its files to compare with, can't be told apart from one with unsaved edits: while that controller says it is mounted, or can't say, `restore` and `rollback` into it refuse with `chain-conflict` and change nothing, whichever generation they ask for, and `--force` restores over it. One the controller reports unmounted is mounted again as above, or replaced when the controller's content digest (`imageDigest`) shows it untouched; with no digest, `restore` and `rollback` mount it again and refuse, saying why, until `--force`. As with `init`, `--image PATH` on `restore`, `rollback`, or `fork --into` must be inside `snapshots.imageDir` (with a mount helper, directly in its images folder); a path outside it refuses with `invalid-setting` before anything changes (a fork publishes no chain). When Atomic's own disk tools attach the image (no `snapshots.mountHelper` and no SDK `mountController`), `PATH` must also end in this machine's image extension, `.img` on Linux, `.vhdx` on Windows, or `.sparseimage` on macOS, since Windows mounts an image by its extension and `hdiutil` adds `.sparseimage` to any other name; another extension refuses with `invalid-setting` naming the path to use, on `init` too.
- **`atomic snapshots head [--worktree DIR]`:** Checks whether the local worktree matches the store head and prints head metadata (including opaque `attestation`) without uploading. Its exit code is a contract a script or host can check before it lets a worktree go, such as before releasing a machine: `0` only when Atomic compared the worktree with what it recorded when `init`, a restore, or a save last set it up here and found nothing changed, and `1` in every other case. Atomic compares what it recorded (the image file's stamp, or failing that the worktree's file listing), not the files' contents. Before the first save, it says the worktree still holds the base `init` set it up from (`head: nothing saved yet …`, exit `0`), or that files changed since (`head: unsaved (chain CHAIN_ID, nothing saved yet) …`, exit `1`). After a save it exits `0` when saved, and `1` when unsaved, behind the stored head, or on error. When a worktree was saved while mounted and later unmounted outside a release save (by `umount`, detaching, a restart, or a crash), unmounting rewrites part of the image so its stamp moves; `head` prints `head: unknown (chain CHAIN_ID, store head gen N): The worktree image was unmounted since the last save …` with the command to mount and save it, sets `omitted: [{ reason: "unverified", message }]` with `changedPaths: []` in `--json`, and exits `1` (a worktree detached by a release save still exits `0` while its image is untouched, and exits `1` as `head: unsaved` if its detached image changes). In a folder that `init`, a restore, or a save didn't set up here, it prints `head: unknown (chain CHAIN_ID, …): Atomic has no record of this folder's files …` and exits `1`. With no snapshot chain, it prints `head: unknown (no snapshot chain): ` and the reason, such as `This checkout has no snapshot chain yet. Pass --chain <id> …` or that snapshots are off, and exits `1`; `--json` prints the same report as the SDK's `snapshotHead`, with `saved: false` and the reason in `error`. `status` doesn't check the worktree's files; use `head` for that. In a mount helper's slot, whose files Atomic keeps no record of, it never says saved: when the slot's local state names the stored head, or there is none, it prints `head: unknown (chain CHAIN_ID, …)` with the stored head and exits `1`; when that state names an earlier generation, it prints `head: unsaved …` as for any worktree behind the head. Elsewhere, when no checkpoint copy exists to compare extent maps against, `head` is a quick status read that trusts the image file's times, so after a write made while the system clock was set back it can still report saved; `save`, and the save a session ends with, never rely on `head` and compare the worktree's content themselves.
- **`atomic snapshots list [--worktree DIR]`:** Prints every retained generation on the chain alongside its snapshot ID, timestamp, the stored size of its last layer (for a generation a save made, the `.bdiff` that save wrote; the earlier layers it's made of aren't counted), and base ID.
- **`atomic snapshots rollback (--generation N | --snapshot SNAPSHOT_ID) [--worktree DIR]`:** Restores an earlier generation and publishes it as new head `head + 1` after mount succeeds without deleting prior generations. On Linux and macOS, refuses up front with `busy` and `cd PARENT_DIR && atomic snapshots rollback ... --worktree DIR` (or `--into DIR`) when your shell is inside a mounted worktree being detached; on Windows, running from a PowerShell prompt inside the worktree succeeds when no other program holds handles inside it, while other holders still block detach with `busy`. Requires `--force` to overwrite an existing local image with unsaved edits: without it, rollback refuses with `chain-conflict` and suggests `atomic snapshots fork --new-chain --worktree DIR` to keep those edits on a new chain, or the same rollback with `--force` to discard them. That refusal names no `conflict` unless another worktree or machine moved the chain on since this worktree's generation (`head-advanced`).
- **Stopping a command:** `SIGTERM` or `SIGINT` stops any `atomic snapshots` command cleanly. It releases a checkpoint it holds, reports code `aborted`, and exits `143` (`SIGTERM`) or `130` (`SIGINT`). It stops when the step it is in ends: on a large save, the diff or upload that is running, which can take tens of seconds for gigabytes of changes. A second signal stops it within seconds, without waiting for the step, with the same `aborted` report but without releasing a checkpoint; the mount helper keeps that copy until it lets it go.
- **`atomic snapshots fork (--from-chain SRC_CHAIN_ID | --new-chain)`:** Creates generation 1 of a target chain from a stored generation (copying base and chunks first, supporting cross-prefix forks with `--from-storage` and optional `--from-credential-file`, which requires `--from-storage`) or from a worktree's current local image, unsaved edits included (`--new-chain`; pass `--worktree DIR` to run it from outside the worktree, which macOS and Windows need and Linux needs where the image folder can't make a quick copy, because the fork detaches the worktree, saves it, and mounts it again, as `save` does). Refuses if the target chain already has a live head. When its files can't be put in `--into DIR`, for example because the disk is full (or when `restore --from-chain SRC_CHAIN_ID --new-chain` can't put them in its folder), it exits `1` after publishing the chain, says why, and prints the command that finishes it: `cd PARENT_DIR && atomic snapshots restore --snapshots --chain NEW_CHAIN_ID --into DIR`, with the storage, credential, mount helper, and image options you passed, each path spelled from the root so the command selects the same files from the folder it runs in; with `--json`, the fork report carries an `error`.
- **`atomic snapshots remove --chain CHAIN_ID`:** Removes a chain from snapshot storage: its head, deleted only if it is still the head the command read (on a terminal, the head it showed you), so a save that lands in between makes it fail with `chain-conflict` and remove nothing; then every manifest that names the chain, since `cleanup` keeps manifests whose chain has no head. If it stops partway, running it again with `--no-active-writers` deletes what is left: manifests without a head may also belong to a save that is starting the chain, so that cleanup runs only while nothing saves. It deletes no stored objects itself; afterwards `atomic snapshots cleanup` deletes the ones no other chain, history or prepared base uses, and the output ends with that command, keeping your `--storage` and `--credential-file`. `--dry-run` shows the head, the generations, the manifests, about how many bytes `cleanup` would then free, and how many of the chain's layers stay because another chain (a fork, say) stacks on them (`keptLayers` in `--json`). Removing can't be undone: on a terminal it asks first, and elsewhere it needs `--yes` (without it, it exits `2`). It refuses with `busy` the chain the worktree at the current folder (or `--worktree DIR`) saves to in this storage (the same URL, or the folder the removal deletes in, also through a link), unless you pass `--force`; that worktree's next save then starts the chain afresh at generation 1. It also refuses, unless you pass `--force`, when that worktree's marker names the chain but Atomic can't tell whether in this storage: the marker doesn't record its storage (it was written before markers did) and the chain doesn't list the worktree's generation (a rerun after an interrupted removal has no list to check), or Atomic can't read the storage URL the marker records or check its folder. With `--force` it then leaves the marker as it is; if that worktree's next save stops with `head-missing`, run `atomic snapshots save --new-chain` in it. On storage that can't refuse deleting a head that a save just changed, it refuses with `request-rejected` unless you pass `--no-active-writers`, an assertion that nothing saves to that storage meanwhile. A chain with no head and no manifests fails with `no-chain`. `SIGTERM` or `SIGINT` before the removal starts deleting, including while it asks (Ctrl+C at the question counts as `SIGINT`), removes nothing, says so, and exits `143` or `130`; once it has started deleting the head, it finishes and reports the removal.
- **`atomic snapshots cleanup [-n | --dry-run] [--grace SECONDS] [--no-active-writers]`:** Frees space in snapshot storage (`snapshots.storage`); to return the free space inside the session store to the disk, use [`atomic storage cleanup`](#storage-commands). It deletes the stored objects that no chain head, kept generation, or prepared base uses any more, in two passes (mark and sweep). It keeps every object referenced by live chain heads, retained generation histories, and published `bases/` metadata records; prunes superseded manifests past the grace window (when their chain's live head is newer) and unreferenced data objects older than `--grace` seconds on the storage service's clock (default `3600`). A generation's image can be its base with several `.bdiff` layers applied in order, one per save; a layer stays stored while any kept generation of any chain stacks on it, even after the generation that wrote it is dropped (`snapshots.keepGenerations`). The output says how many layers of the dropped generations stay stored for that reason, and their distinct stored bytes (counting chunks shared across layers once); `--json` lists them as `keptLayers`, each once, as `{ rawBdiffSha256, storedBytes, keptBy: [{ chain, generation, snapshotId }] }` with the kept generations that name it. Passing `--grace` under `1800` seconds (including `0`, except with `-n` or `--dry-run`) or cleaning up a store that can't refuse a stale delete (such as Amazon S3 general-purpose buckets, MinIO, and `fake-gcs-server`, which otherwise fail with `conditional-delete-unsupported` and delete nothing) requires `--no-active-writers`—an assertion that no machine is saving snapshots to that storage during cleanup (no setting or environment variable turns it on). When the store can't refuse a stale delete, `cleanup` prints `Nothing was deleted.`, the reason, and the exact `atomic snapshots cleanup ... --no-active-writers` command repeating your options, then exits `3` (a safe refusal, not a failure). It also exits `3` when another cleanup holds the lock on the same storage: it deletes no snapshot data and prints `No snapshot data was deleted by this run: another cleanup holds the lock on URL. Run this command again after it finishes.` (with `--json`, `"status": "skipped"` and `"skipReason": "another-cleanup-running"`). A `--grace` under `1800` seconds without `--no-active-writers` exits `1` and names `--grace 1800` and the same command. A dry run ends with `A real run checks whether this storage needs --no-active-writers.` See [Stores that can't refuse a stale delete](/worktree-snapshots/cloud-storage#stores-that-cant-refuse-a-stale-delete).
- **Per-run session flags and exit codes:** Pass `--snapshots` or `--no-snapshots` on any `atomic` run to turn snapshots on or off without editing `settings.json`. To set storage, credentials, or the chain for one run, use the `ATOMIC_SNAPSHOTS_*` environment variables, such as `ATOMIC_SNAPSHOTS_STORAGE`. Set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` on hosts to ignore project and global `settings.json` files completely. Usage mistakes print one line and exit `2`; command failures print `Error: ...` and exit `1` (`remove` also exits `1` when you answer no to its question, and `head` when it doesn't find the worktree saved); `cleanup` exits `3` when it deleted nothing because saves or another cleanup might be running. With `--json`, every outcome is one JSON document on stdout, and every error reads `{"code": ..., "message": ..., "retryable": ...}`. Its code is one of the [`SnapshotError` codes](/worktree-snapshots/reference#errors), a storage error's own code (see [Troubleshoot storage errors](/worktree-snapshots/cloud-storage#troubleshoot-storage-errors), such as `conditional-delete-unsupported` from `cleanup`), `usage` for a usage mistake, or `error` for an unexpected failure that has no code of its own: `"retryable"` is `true` when running the command again may succeed, as for `busy` while another command holds the worktree. A failed command prints `{"error": ERROR}`; a save, restore, or rollback that reports its outcome prints its report with the same error object under `"error"`, such as `{"saved": false, ..., "error": ERROR}`. `--snapshots` and `--no-snapshots` turn snapshots on or off for one `status`, `save`, `restore`, `rollback`, or `head` command, the commands that refuse while snapshots are off; the other commands work either way.

Programs that run worktrees for others, such as a pool host with a mount helper, use `atomic snapshots host` commands instead; see [Host integration](/worktree-snapshots/host-integration). `atomic snapshots host fork --from-chain CHAIN_ID --from-storage URL --into DIR` starts a worktree at generation 0 from a stored generation of another chain, read only from `--from-storage`, and publishes nothing: the worktree's next `host save` publishes generation 1 of the chain it names (see [Fork a stored generation into a new worktree](/worktree-snapshots/host-integration#fork-a-stored-generation-into-a-new-worktree)). `atomic snapshots host fetch --output PATH` must name a path outside the base cache folder (`snapshots.baseCacheDir`), where Atomic keeps and replaces its own copies of bases; a `PATH` in it, by its path or through a link, is refused with `invalid-setting` before the base image is downloaded. When nothing is at `PATH` yet, a base cache folder inside it (such as `PATH/cache`), by its path or through a link, is refused with `invalid-setting` too, before Atomic makes a folder or downloads the base image. An exact read-only copy of the base already at `PATH` needs no cache and is kept.

See [Save and restore worktree snapshots](/worktree-snapshots), [Store snapshots in the cloud](/worktree-snapshots/cloud-storage), and [Worktree snapshots reference](/worktree-snapshots/reference).

## Blueprint commands

The following command prints runner cache keys and paths:

```bash
atomic blueprint cache-key [DIR] [--format text|json|github-output]  # Cache keys and paths for a runner's cache action
```

`atomic blueprint cache-key` prints cache entries for the repository at `DIR` (default: current directory). It reports `stores` (lockfile-detected package stores for npm, pnpm, Yarn, Bun, Cargo, uv, pip, Poetry, Go, Gradle, and Maven, plus [`resume.cache`](/settings#resume) store paths) and `atomic` (extension transpile cache).

Each entry includes a key, restore prefix, and paths. `--format github-output` (or `--format=github-output`) outputs `<name>-key`, `<name>-restore-prefix`, and `<name>-paths` lines for `$GITHUB_OUTPUT`. Paths that might hold credentials are omitted with a stderr warning. Exits `2` on usage errors and `1` when cache keys can't be computed. See [Caches for runners](/guides/resume-on-any-machine#caches-for-runners).

## Environment variables

See [Environment variables](/environment-variables) for the complete registry, exact boolean parsing rules, legacy `PI_*` aliases, color controls, and diagnostic knobs. The following variables matter most on the command line:

- **Config and storage:** `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_CODING_AGENT_SESSION_DIR`, `ATOMIC_STORAGE`, `ATOMIC_SESSIONS_STORAGE`, `ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_BASE_STORAGE`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_CHAIN`, `ATOMIC_SNAPSHOTS_MOUNT_HELPER`, `ATOMIC_PACKAGE_DIR`.
- **Network & updates:** `ATOMIC_OFFLINE`, `ATOMIC_SKIP_VERSION_CHECK`, `ATOMIC_SELF_UPDATE_COMMAND` ([Custom update command](#custom-update-command)), `ATOMIC_TELEMETRY`, `ATOMIC_CACHE_RETENTION` ([Prompt-cache retention](/environment-variables#prompt-cache-retention)).
- **Interactive & shell:** `NO_COLOR`, `FORCE_COLOR`, `ATOMIC_REDUCED_MOTION`, `ATOMIC_DEBUG`, `ATOMIC_NO_PTY`, `ATOMIC_STDIN_TIMEOUT_MS`, `VISUAL` / `EDITOR`, `AI_AGENT` (set to `atomic` on Atomic and its child processes).

Every `bash` and `powershell` tool call receives an execution-time snapshot of the active session (captured when the command runs, so resumed sessions, subagents, and model changes stay accurate). See [Background tasks reference](/background-tasks/reference) for observation wait limits. The following table lists the session variables:

| Atomic variable | Legacy alias | Value |
| --- | --- | --- |
| `ATOMIC_SESSION_ID` | `PI_SESSION_ID` | Active session ID |
| `ATOMIC_PROVIDER` | `PI_PROVIDER` | Active model provider; omitted when no model is selected |
| `ATOMIC_MODEL` | `PI_MODEL` | Active model ID; omitted when no model is selected |
| `ATOMIC_REASONING_LEVEL` | `PI_REASONING_LEVEL` | Active reasoning level |

Atomic clears those eight names plus the two retired session-file names before setting the current snapshot; see [Bash and PowerShell session environment](/environment-variables#bash-and-powershell-session-environment).
