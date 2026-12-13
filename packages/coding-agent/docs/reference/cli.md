---
title: "CLI reference"
sidebarTitle: "CLI"
description: "Commands, flags, option-parsing rules, model matching, file arguments, subcommands, and exit codes for the atomic CLI."
---

Use this reference to find the syntax, options, output, and exit codes of the `atomic` command and its subcommands. To learn how to work in a session, see [Use interactive mode](/usage). To run Atomic from scripts and CI, see [Run non-interactively](/guides/non-interactive).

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
| [`atomic claude setup-token`](#claude-setup-token) | Print a one-year Claude subscription token without saving it |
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
- **Missing option values:** Passing a value-taking flag at the end of the command line without a value fails startup. These flags show an explicit missing-value error: `--mode`, `--name`, `--fallback-models`, `--use-theme`, `--session-dir`, `--session-store`, `--session-prefix`, `--storage`, and `--storage-file`. Other built-in flags that take a value, such as `--model` or `-t`, fail with `Error: Unknown option`.
- **Validation and help:** Invalid `--mode` values or invalid CLI storage flags print `Error: ...` and exit `1`. Invalid `--thinking` values print a warning and continue with the default thinking level. `atomic --help` loads extensions (including `-e` extensions) so extension-registered CLI flags appear in the help text.

## Modes

The following flags choose how Atomic runs:

| Flag | Description |
| --- | --- |
| *(default)* | Interactive mode (fullscreen TUI) when both stdin and stdout are a TTY |
| `-p`, `--print` | Print response and exit ([Run non-interactively](/guides/non-interactive)) |
| `--mode text\|json\|rpc` | Choose output or protocol mode (`json` streams JSON lines, see [JSON mode](/json); `rpc` runs stdin/stdout RPC, see [RPC mode](/rpc)). For TypeScript hosts, use the [SDK](/sdk) |
| `--export <in> [out]` | Export a session `.jsonl` file to HTML (defaults to `atomic-session-<stem>.html` in the current working directory), print `Exported to: <path>`, and exit `0` |

**`--mode text` and automatic print mode:** Passing `--mode text` alone in an interactive terminal still launches interactive mode; it selects plain-text output for print mode (or overrides an earlier `--mode json`). If stdin or stdout is not a TTY, Atomic automatically changes to print mode, also without `-p`. Examples are a pipe into `atomic`, or a redirect such as `atomic > out.txt`. Both print mode and `--mode json` automatically disable interactive question prompts (`ask_user_question`).

**Multiple prompts and piped stdin:** Many positional prompts, for example `atomic -p "step 1" "step 2"`, run one after the other in one session. Plain-text print mode writes only the answer to the last prompt to stdout. `--mode json` streams all turns.

In print mode, Atomic trims piped stdin. When the adjacent text has no whitespace boundary, Atomic puts a blank line (`\n\n`) between stdin and the CLI prompt text or `@file` blocks:

```bash
cat README.md | atomic -p "Summarize this text"
```

After piped input starts arriving, Atomic waits until EOF. If a pipe sends nothing within 2 seconds, a run with a prompt argument or `@file` starts without stdin and warns if bytes arrive later. A run with no prompt argument keeps waiting and notes that on stderr. Set `ATOMIC_STDIN_TIMEOUT_MS` to adjust the wait, or `0` to always wait for piped EOF.

**Structured-output termination:** A tool can be configured to return a final structured JSON result, such as `final_decision`. When that tool is complete during a print-mode turn, Atomic writes the JSON payload to stdout. It then exits immediately, without a new assistant turn. Ordinary tool results are not printed as the final response. See [Structured decisions](/sdk/structured-decisions).

**HTML export rendering (`--export`):** When the exported branch contains a single subagent launch, `atomic --export` renders it as an `Agent(...)` card showing its prompt, tool calls, and final answer. Parallel launches and other extension tools keep their normal export format.

For fullscreen interactive display settings, mouse selection, and exit behavior, see [Use interactive mode](/usage), [Interface and display settings](/settings#interface-and-display), and [Keybindings](/keybindings#navigation).

## Model options

For related tasks, see these pages:

- To configure provider sign-in and API keys, see [Model providers](/providers).
- To choose models each day, see [Choose a model](/models/choose-a-model).
- To add custom models and overrides, see [Configure custom models](/models).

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

- **`--model <pattern>`:** Checks exact `provider/id` or raw `id` before substring matching on model `id` and display `name` (preferring non-dated aliases over `-YYYYMMDD` snapshots, then lexicographically newest). Full text is matched before splitting `:<thinking>` so model IDs containing colons (such as `qwen/qwen3-coder:exacto`) resolve intact. `--provider <p>` or `<p>/<id>` can name a known provider whose catalog does not include `<id>`. Then Atomic shows a warning, and runs with a synthesized custom model that uses the defaults of that provider. If you give a `:<thinking>` suffix that is not `off`, Atomic enables reasoning. Explicit `--thinking` always overrides a `:<thinking>` suffix.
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

- **Prefix disambiguation:** An 8-hex prefix that you give to `--session` or `--fork` can match a regular session and internal subagent sessions launched at approximately the same time. Then Atomic prefers the sessions that are not internal.
- **Missing recorded directory:** The recorded working directory of a session can be gone when you resume it. In interactive mode, Atomic then asks if you want to continue in the current directory or fork into it. In non-interactive modes, it exits `1`.
- **`--fork` with `--session-id`:** To give an explicit ID to the forked session, use `--fork <src>` with `--session-id <new-id>`. If that ID already exists in the current directory, Atomic exits `1`. `--no-session` also accepts `--session-id`.
- **Flag conflicts:**
  - `--import` cannot combine with `--session`, `--fork`, `--session-id`, `--continue`, or `--resume` (it can combine with `--no-session` or `--session-dir`).
  - `--fork` cannot combine with `--session`, `--continue`, `--resume`, or `--no-session`.
  - `--session-id` cannot combine with `--session`, `--continue`, or `--resume`. IDs must start and end with an ASCII letter or digit and contain only ASCII letters, digits, `.`, `_`, or `-`.
  - `--session-store` cannot combine with `--session-dir` or `--no-session`; `--session-prefix` requires `--session-store`.
  - `--storage` cannot combine with `--storage-file`, and neither accepts `{ "dir": "..." }`.
  - `--storage` or `--storage-file` with a non-empty `ATOMIC_CODING_AGENT_SESSION_DIR` fails startup with an invalid storage configuration error and exit code `1`. Unset the variable, or give an explicit session flag. See [Storage and team variables](/environment-variables#storage-and-team-variables).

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

When you load an extension source outside the current project with `-e` or `--extension`, Atomic can ask a separate question. It asks if you trust the own `.atomic`, `.pi`, or `.agents` resources of that extension source. In non-interactive modes (`-p`, `--mode json`, `--mode rpc`), untrusted projects with local settings do not ask. Atomic writes a stderr warning that recommends `--approve` (`-a`), and skips project files. Manage saved trust decisions with `/trust`; see [Security](/security).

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

`--no-extensions` and `--no-builtin-extensions` are independent:

- **`--no-extensions`:** Keeps Atomic's own capabilities and loads no extension that you or a project installed (useful when ruling out a custom extension). Package-declared MCP servers do not start either, though the built-in MCP client still connects servers in your `mcp.json` files (add `--no-mcp` to stop them). Atomic still resolves configured packages for skills, prompt templates, and themes, which can install missing packages and run their npm install scripts.
- **`--no-builtin-extensions`:** Keeps your extensions and drops the optional built-ins. Together, both flags leave only the core tools and Intercom. Neither flag changes skills, prompt templates, themes, context files, or active tools (see [Tool options](#tool-options)).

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

`-e builtin:NAME` takes `codemode`, `intercom`, `llama.cpp`, `mcp`, `subagents`, `tool-search`, and `web-access`. `--no-mcp` still disables MCP, also when `-e builtin:mcp` names it.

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
| `installedPath` | The folder the package is installed in, or `null` when it is not installed yet. |

With no packages installed, `packages` is an empty array.

### Package command exit codes

The following table lists the exit codes of `install`, `remove`, `update`, `list`, and `config`:

| Exit | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | The command failed, or the project is not trusted for a project-local change. |
| `2` | An option or argument was invalid or missing, or `atomic config` has no terminal. Nothing was read or changed. |

### Update Atomic and packages

Run `atomic update` to update Atomic itself. It prints a reminder that it did not update any packages. Use `atomic --version` afterward to check which version new sessions use.

The following table lists what each form of `atomic update` updates:

| Command | What it updates |
| --- | --- |
| `atomic update` or `atomic update --self` | Atomic only. `atomic update self` and `atomic update atomic` also work. |
| `atomic update --extensions` | All installed packages. A Git package pinned to a branch, tag, or commit is updated to that reference, not to a different one. |
| `atomic update --all` | Atomic and all installed packages. |
| `atomic update <source>` or `atomic update --extension <source>` | One installed package. Use the source shown by `atomic list`. |
| `atomic update --models` | The list of models available from configured providers. It does not update Atomic or packages. |

`--all` and `--models` each select what to update on their own. Passing `--self` and `--extensions` together is the same as `--all`. Pass `--extension` only once.

When updating Atomic itself, add `--force` to reinstall even if you are already on the selected version. For [release archive installs](/getting-started/installation#update-a-release-archive-install), add `--version <release>` to switch to that exact version, including an older one, or `--prerelease` to include prereleases. Use only one of these two options. The release must have an archive for your platform. Exit and resume any open sessions to use the selected version.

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

In these cases, Atomic writes auth help to **stderr**, and exits `0`:

- You give `--help` or `-h` to `atomic auth` or an `auth` subcommand, before `--`, and not as the value of a flag that takes a value.
- You run bare `atomic auth` or `atomic auth help`.

An unknown subcommand exits `1`, and lists all five valid commands. Help never writes to stdout, so raw credential export stdout is always a credential or empty.

### `claude setup-token`

Run `atomic claude setup-token` in a private interactive terminal to request a [one-year Claude Code token](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token) for CI or scripts. You need an eligible Claude subscription.

1. Approve access in the browser. If it doesn't open, visit the URL in your terminal. If the browser can't connect back, paste the final redirect URL at the hidden prompt.
2. Copy the token from the last line into your secret manager. Expose it to Claude Code as `CLAUDE_CODE_OAUTH_TOKEN`.

The token grants inference access only. Atomic prints it once, refuses redirected input or output, and doesn't save it or change your existing login. Keep terminal recordings and scrollback private. To sign in to Atomic instead, run `atomic auth login anthropic`.

### `auth login` and `auth logout`

`atomic auth login <provider>` signs in to a provider in an interactive terminal and exits without starting a session. It opens the browser for account sign-in like `/login <provider>`, or prints instructions for another sign-in method when available. Providers without account sign-in prompt for an API key. See [Subscriptions](/providers#subscriptions) and [Credential resolution order](/providers/reference#resolution-order).

`atomic auth login` does not load extensions. For extension-registered providers (including bundled [`llama.cpp`](/llama-cpp)), sign in inside an interactive session with `/login <provider>`.

`<provider>` accepts a provider ID or display name such as `openai` or `OpenAI`. An ambiguous name is rejected with the matching IDs; an exact provider ID always matches. After sign-in, Atomic refreshes the model catalog of that provider, with a 15-second timeout. If the refresh fails, or you interrupt it with `Ctrl+C`, the sign-in stays saved. Atomic then tries the refresh again on the next start.

`atomic auth login` exits `1`, with or without a terminal, in these cases:

- You give `--api-key` for an OAuth-only provider.
- The provider has no sign-in to run, and you configure it outside Atomic. An example is `openai-images`, which reads `OPENAI_API_KEY`.

In other cases, without an interactive terminal, it exits `2`, and tells you what to do:

- For a provider with a known API key variable, it names the variable to set, such as `OPENAI_API_KEY` for `openai`. It also links to the [table of each provider's variable](/providers#environment-variables-or-auth-file).
- For a provider with no known API key variable, it tells you to run the command in a terminal. An example is `openai-codex`, which signs in only with an account.
- In a process that started before an update replaced the files of Atomic, it cannot find the variable. Then it links to that table.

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

- `--credentials` opts in to exporting the resolved credential. It needs `--provider` or an exact `--model` target. A fuzzy model match on a ready provider returns `invalid` (exit `2`). On a provider that is not ready, it stays `not_ready` (exit `1`). On a ready check, plain stdout contains only the credential and `--json` adds the `credentials` field. On a non-ready check, plain stdout stays empty while stderr reports the status, and `--json` omits `credentials`.
- Checks refresh expired OAuth credentials by default through Atomic's locked `auth.json` update path. For a read-only check, give `--no-refresh`. It never makes, locks, or changes `auth.json`. It still resolves primary/legacy paths and `!command` API keys, and treats a malformed `auth.json` as `invalid`. OAuth credential exports need a minimum of 30 minutes of remaining lifetime. Normal mode can refresh, but `--no-refresh` refuses tokens with a shorter lifetime.

### `auth print-api-key` and `auth print-bearer-token`

The credential print commands emit one configured credential for an external client such as a proxy or script. The credential goes to **stdout and nothing else**; warnings, refresh notices, and help go to stderr, so `KEY=$(atomic auth print-api-key --model gpt-5.5)` never captures diagnostics. Both commands follow these rules:

- `--model` is required for both commands. Pass `--provider` when several configured providers offer the same model. Any flag outside `--provider` and `--model` (plus `--min-expiry` on `print-bearer-token`) is a usage error rather than an ignored flag.
- `print-bearer-token` works only on OAuth providers and `print-api-key` only on API-key providers; requesting the wrong kind fails instead of falling back. When `--provider` is explicitly specified, requesting the wrong credential kind exits `4`; without `--provider`, it exits `2`.
- `--model` can match many eligible providers when you do not give `--provider`. Atomic resolves each candidate before it finds the ambiguity. As a result, an OAuth candidate can refresh and save a rotated token before Atomic exits `3`. Pass `--provider` when you want to avoid probing unrelated providers.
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

Configure and check MCP servers and sign in to OAuth servers without starting a session. These commands read `~/.atomic/agent/mcp.json` and, in trusted projects, `.atomic/mcp.json`. `list`, `login`, and `logout` also see the servers that installed packages declare, read-only, without installing a package or loading extensions. `atomic mcp` commands have no `--approve` flag. In an untrusted project, Atomic ignores `.atomic/mcp.json`, and shows a note. The note tells you to start `atomic` in the project to trust it.

The following table describes each subcommand:

| Command | Description |
| --- | --- |
| `add <server>` | Add or replace a server entry in `mcp.json`. `--` before `<command>` is optional (option parsing stops after `<server>` and `<command>`, forwarding later flags to the command). Mixing `--url` with a stdio command, or mixing HTTP-only and stdio-only options, exits `2` |
| `remove <server>` | Remove a server entry from `mcp.json`. For a server that a package declares, exits `1` and names the package to remove, or the `mcp.json` entry that would take its place |
| `list` | Connect to enabled servers, including those that installed packages declare, and print state, tools, and errors (exits `1` on config or connection failure) |
| `login <server>` | Sign in to an OAuth HTTP server through the browser (or paste the final redirect URL in an interactive terminal when the browser cannot reach the local callback port). Refuses servers backed by `auth.provider` (use `atomic auth login <provider>` instead) and rejects `-l`/`--local` if the server is defined globally |
| `logout <server>` | Delete the stored OAuth credentials first, then revoke the sign-in at the authorization server when it advertises token revocation (RFC 7009). Exits `0` after deletion; when the sign-in could not be revoked, prints why and how to end it on standard error (see [Sign out of an MCP server](/mcp-servers#sign-out-of-an-mcp-server)) |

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

`--help` or `-h` after `--`, for example `atomic mcp add srv -- cmd --help`, goes to the command. As the value of a flag that takes a value, it goes to that option. In these cases, Atomic does not show MCP help. See [MCP shell commands](/mcp-servers#shell-commands).

The following table lists the exit codes of the `atomic mcp` subcommands:

| Exit | Meaning |
| --- | --- |
| `0` | The command succeeded. |
| `1` | The command failed: a server did not connect or sign in, is not configured, or `mcp.json` could not be written. `list` also exits `1` when any enabled server fails or the configuration has an error. |
| `2` | The subcommand, an option, or an argument was invalid or missing, such as an unknown option, a malformed `KEY=VALUE`, an HTTP-only option on a stdio server, or a `--local` that does not match where the server is defined (`--local` for a global server, or none for a project server). Nothing was written. |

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

All `atomic storage` commands exit `2` on a usage mistake, after they show what is wrong. Examples are an unknown command or option, or a missing or malformed argument. A storage setting in the arguments that is not valid, such as a URL with a password in it, exits `1`, as other failures do.

The storage subcommands do the following:

- **`atomic storage status [--json]`:** Reports these items:
  - The storage layout in effect: `individual`, `team`, `ci`, or `custom`. See [Team and CI setup](/guides/team-setup).
  - The Intercom group for the current folder.
  - The selected storage of each domain, and its source: an environment variable, project settings, global settings, or the default.
  - Selections with a lower rank, adapter load status, and `SELECT 1` connectivity.

  It changes nothing. It exits `1` if a selection is invalid, an adapter fails to load, or a database does not answer.
  - **Search index and broker:** For SQLite or PostgreSQL sessions, prints a `search index:` coverage line (`searchIndex` on the sessions domain in `--json`, with `sessions`, `completeSessions`, `entries`, `indexedEntries`, `percent`, and `backgroundIndexing`: `running`, `paused`, or `idle`). Also reports the running Intercom broker, its multi-node state, and peer brokers live in the shared database.
  - **`--json` and parse errors:** Sets `profile` to `{ profile, sessions, intercom }` (or `null` with `profileError` when invalid) and `projectGroup` to the Intercom group. An unreadable or unparseable settings file exits `1` with an error and no JSON.
- **`atomic storage join <postgres-url> ...`:** Verifies the credential and connection (`SELECT 1` with a 15-second timeout) with `@bastani/atomic-storage-postgres`, for `postgres://` or `postgresql://` URLs. It writes only the global `storage` setting, and reports the environment variables or settings that override it. It makes no tables. If the adapter package is missing, it shows the install command. Give exactly one of these options:
  - `--password-file`: Atomic copies it to a `storage-token.<id>` file with mode `600`.
  - `--token-file`: Atomic refers to it in its location, and reads it again on each new connection.
  - `--auth azure|aws|gcp`.

  Atomic rejects passwords in the URL.
- **`atomic storage migrate ...`:** Creates or upgrades session and Intercom tables in the selected shared database (or `--db`). Run it as the database owner after joining or upgrading Atomic so runtime roles do not need schema-creation privileges (DDL).
  - `--password-file`, `--token-file`, `--auth`, and `--prefix` are rejected unless `--db` is also passed.
  - When no shared adapter storage is configured (or local SQLite/JSONL is selected), `migrate` exits `0` with a no-op message.
  - On PostgreSQL, when no explicit `schema` option is set, `migrate` does these steps:
    - It moves legacy tables from `public` into schema `atomic`. Older Atomic processes that still use `public` are refused until you upgrade them.
    - It rebuilds the session entry-links index concurrently, without blocking writes, with a 6-hour statement timeout.
    - It makes lazy fork/chat/Intercom tables, and tunes autovacuum and `lz4` compression.
    - It shows a warning if `pg_trgm` is not available.
    - It **exits `1`** if it finds stray Atomic tables in `public` after the move.
- **`atomic storage export <dir>` and `atomic storage import <dir>`:**
  - Export writes sessions to `<dir>/sessions/<sessionId>.jsonl`, compatible with `atomic --import`. It skips identical files, and deletes nothing.
  - `--limit <n>` needs a positive integer (`>= 1`), and exports the `n` most recently changed sessions.
  - `--since <time>` needs a date or timestamp that Atomic can parse, such as `2026-11-01` or `2026-11-01T09:30:00Z`.
  - Import validates all files in `<dir>/sessions` before it writes. Then it adds new sessions, and newer entries for existing sessions. Partial failures list what was written and what was not. As a result, you can run it again safely.
  - `--sessions` is an optional no-op compatibility flag (both commands always transfer sessions).
  - **Both** `export` and `import` refuse in-memory storage, and **both** refuse a selected shared PostgreSQL database unless you explicitly target it with `--storage <json>` or `--storage-file <path>`.
- **`atomic storage index [status] [--json] [--storage <json> | --storage-file <path>]`:** Shows how much of your history the [history search index](/sessions#history-search-index) covers, or indexes the rest. It uses the selected store, or the store that `--storage` or `--storage-file` names (local SQLite or shared PostgreSQL). Counts include only sessions with more than one entry, because a search reads a one-entry session directly. JSONL and in-memory storage keep no index, so both forms say so and exit `0`.
  - **`index status`:** Prints coverage (for example `Search index: 348 of 71,201 sessions complete, 2,060,590 of 19,036,033 entries indexed (10.8%).`) and whether an interactive session holds the indexing lease. `--json` prints `{"index": true, "sessions", "completeSessions", "entries", "indexedEntries", "percent", "backgroundIndexing"}`, where `backgroundIndexing` is `running`, `paused` (waiting for saves to slow down), `idle`, or `unknown` (custom store with no lease).
  - **`index` (catch-up run):** Indexes every uncovered session, most recently modified first, up to the last entry held when the command started, while sessions stay readable and writable. Interactive sessions index saves live; `-p`, RPC, and SDK sessions are indexed by background catch-up or this command.
  - **Progress, cancellation, and `--json`:** Progress writes to stderr at most every 10 seconds. `Ctrl+C` stops after the active write, keeps indexed data, and exits `130`. Unindexable sessions log to stderr and exit `1` after finishing the rest. `--json` prints `{"index": true, "indexedSessions", "indexedEntries", "stopped", "failedSessions", "coverage"}`.
- **`atomic storage cleanup [-n | --dry-run] [--trim-tool-output <days> [--yes]] [--json]`:** Returns free space inside the selected session store (or `--storage` / `--storage-file`) to disk, ending with `This operation has freed approximately <size> of disk space.` Sessions stay intact. For snapshot storage, use [`atomic snapshots cleanup`](#snapshots-commands).
  - **`--trim-tool-output <days>`:** Also trims tool results older than `<days>` days to their first and last parts, on SQLite and PostgreSQL. See [Trim old tool output](/storage#trim-old-tool-output). These rules apply:
    - It skips active sessions and live forks.
    - You cannot undo it.
    - On a terminal, it asks for confirmation. If not on a terminal, it needs `--yes`.
  - On SQLite, the first cleanup of an older store rewrites it one time with `VACUUM`, and changes it to incremental auto-vacuum mode. Before it starts, it tells you how long that can take. Atomic cannot open the store until it finishes. Later cleanups, and every cleanup of a store Atomic created, return free pages in small steps while sessions keep the store open.
  - On PostgreSQL it runs `VACUUM (ANALYZE, SKIP_LOCKED)` on Atomic's tables that your role can vacuum, and never `VACUUM FULL`.
  - **`--dry-run` (`-n`):** Reads the store without creating files and reports what cleanup would do, how much it would free, and whether planning detects a refusal.
  - **`--json`:** Prints one JSON object with `kind`, `method`, `dryRun`, and `exitCode`, plus `freedBytes` (real run) or `wouldFreeBytes` (dry run). For an existing SQLite store, a dry run reports one of these results:
    - `kind: "would-refuse"`, with `refusals` (`in-use`, `disk-short`, or `unsafe-folder`).
    - `kind: "planned"`, with empty `refusals`. Runtime conditions, such as a concurrent writer, can still refuse a real run.

    A missing store reports `kind: "missing"`.
  - **Exit codes:**
    - `0`: done, nothing to do, or a dry run.
    - `1`: did not finish. Examples are no more disk space with the rewrite undone, an external reader that holds old pages, or a busy store with `remainingBytes` reported.
    - `2`: invalid arguments.
    - `3`: refused with nothing changed. Examples are unsafe folder permissions, other Atomic processes that hold the store open, not sufficient free disk, a concurrent writer, or no file locks.

    See [Return free space to the disk](/storage#return-free-space-to-the-disk).

<Note>
**libSQL:** Atomic 0.10.11 and later do not support libSQL (`libsql://`, `https://`, `http://`, `wss://`, `ws://`, or `file:` URLs in `storage join`). Passing a libSQL URL to `storage join` exits `1`. See [Moving off libSQL](/storage#moving-off-libsql).
</Note>

### Intercom commands

The Intercom subcommands do the following:

- **`atomic intercom status [--json]`:** Shows this machine's Intercom broker status and multi-node routing state. With `--json`, it prints the same object as the `broker` field of `atomic storage status --json`, described in the following list:
  - `state` is `running`, `stopped`, `legacy`, or `unknown`.
  - A running broker adds `pid`, `sessions`, `matchesCurrent`, `multiNode`, and `multiNodeLine`, plus `source` (`env` or `settings`) and `protocol` (`min` and `max`) when the broker reports them. `multiNode` holds `status`, and `reason`, `adapter`, `prefix`, and `peers` when the broker reports them.
  - `state` is `stopped` when the broker socket does not exist or nothing listens on it.
  - `state` is `legacy` when something accepts the connection but sends no status report. Also, the `broker.pid` file of the broker does not name a process that has exited. A broker that an older Atomic started answers this way. `pid` is the process ID the file names, when it names one.
  - `state` is `unknown`, with the reason in `error`, in these cases:
    - The socket exists, but this account cannot open it (`EACCES` or `EPERM`).
    - Atomic cannot load its Intercom package.
    - The query fails.

    The command then exits `1`, and without `--json` it prints the reason as an error.
- **`atomic intercom restart`:** Stops the running broker, waits for it to exit, and waits for a reconnecting session to start a new broker. Without connected sessions, the next session that uses Intercom starts one.
- **`atomic intercom upgrade`:** Replaces an older Atomic version's broker when safe. With no connected sessions, it stops the broker so the next session starts the new version. With connected sessions, it leaves the broker running so the next session of this version hands it over smoothly. Exits `1` only if stopping the broker fails. Installers and `atomic update` run it automatically. See [Upgrading Atomic with sessions running](/intercom/operations#upgrading-atomic-with-sessions-running).

All Intercom subcommands exit `2` when the subcommand or one of its arguments is invalid. They exit `1` when the broker socket exists but this account cannot open it.

See [Joining a machine to a shared database](/storage#joining-a-machine-to-a-shared-database) and [Running Intercom across machines](/intercom/operations#running-intercom-across-machines).

## Snapshots commands

Session storage keeps conversations and small snapshot pointers. Snapshot storage keeps prepared repository bases, chunked disk-image diffs, manifests, and chain heads. Snapshot data never goes into session storage.

Snapshots are off by default on fresh installs and after upgrading from Atomic 0.10.x. They are effectively on only when you request them on, and valid `snapshots.storage` supports them. If not, Atomic writes no snapshot data. The session continues normally, with one plain notice.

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

In all `atomic snapshots` subcommands, `--worktree DIR` names the worktree folder, in place of the current directory. Relative paths in other options, such as `--credential-file`, `--image`, and `--into`, still resolve from the current directory.

### `atomic snapshots status`

Shows the snapshot state that you requested and the state that applies. Shows where each setting comes from. It also shows these items:

- `snapshots.storage`, and `snapshots.baseStorage` when it is set.
- The chain that applies, the image format, the local engine, and the file system check.
- The size limits (`imageSizeBytes`, `maxDiffBytes`) and the compression.
- The turn-end capture support (`Turn-end snapshots: on`, or `off` with the reason).
- The worktree state, a warning when the worktree is behind the head, the last snapshot, and the cache settings.

- **Text output examples:** Prints lines such as `Requested: on (global settings: PATH) · Storage: not configured · Snapshots: off, nothing is being saved`, `Storage: invalid (...)`, or `Storage: unreachable · Snapshots: not saving until the storage answers` (with `--check`).
- **`--json` schema:** Uses explicit `null` for absent values (never omitting keys). Reports these fields:
  - `on` (requested), `active` (effective), and `configError`.
  - `imageInOtherFolder` (`imagePath`, `imageDir`, `chain`, `message`), when the image comes from an image folder that is not `snapshots.imageDir`.
  - `notMounted` (`imagePath`, `chain`, `message`), when a local worktree image is not mounted. The text output then shows a `This folder:` line with `atomic snapshots restore --chain CHAIN_ID --into DIR`.
- **Quick-copy notes (Linux and macOS):** While snapshots are on and the image folder cannot make quick copies, Linux prints `Image folder: DIR (FS_TYPE) can't make quick copies, so there are no turn-end saves and a restore copies the whole image: about 51.5 s instead of 2.5 s for a 1 GB worktree with its base cached. Use XFS (reflink=1) or btrfs for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#reflink-folders`. macOS prints `Image folder: DIR (FS_TYPE) can't clone files (ERROR_CODE), so there are no turn-end saves: snapshots are saved when the session sleeps or closes. Use a folder on an APFS volume, such as the startup disk, for snapshots.imageDir: see https://docs.bastani.ai/worktree-snapshots#macos-turn-end-saves`.
- **Quick-copy JSON fields:** `--json` reports `quickCopy` (`true`, `false`, or `null` on Windows or with a mount helper) and `quickCopyNote` (that line, or `null`).
- **Leftover restore copies:** In a snapshot worktree, `status` detaches read-only copies that a stopped file restore left, as the next session does. It shows `Detached the read-only copy a stopped restore of files had left at "FOLDER".` If it could not detach safely, it tells you why, with a recovery or inspection command. `--json` lists `leftoverCopies` (`folder`, `detached`, and `problem`; `[]` when none).
- **Active check (`--check`):** Does these steps:
  - It writes one `.atomic-probe` object, and reads it back. It needs only read and write, never `list` or `delete`.
  - It makes, mounts, detaches, and deletes a small sparse test image in `snapshots.imageDir`. It skips this step with `snapshots.mountHelper`. Without `--json`, it writes `Checking that this machine can mount a worktree image in "DIR"...` to stderr. This step takes approximately 10 seconds on Windows.

  It deletes the test image only after it confirms the detach. If it cannot confirm, it fails, keeps the test folder, and shows the detach command.
- **Check output and exit codes:** Prints `Storage check:`, `Mount check:`, and `Check: ok` / `Check: failed` / `Check: storage ok; mounting not checked` (`mountCheck` in `--json`: `ok`, `ms`, `message`, `code`). On `storage-not-found`, `request-rejected`, or refused credentials, sets `active: false` and `configError`. Exits `0` without `--check` even when unconfigured; `status --check` exits `1` if snapshots are on without valid storage or if either check fails.

### `atomic snapshots on`, `off`, and `storage`

These subcommands save snapshot settings in global `~/.atomic/agent/settings.json` (or `.atomic/settings.json` with `--project`):

- **`on [--storage URL] [--project]`:** Writes `snapshots.on: true` and runs the storage and mount checks of `status --check`. If a check fails, the command shows a warning and exits `0`. If no storage URL is set anywhere, the command exits `1`. An environment variable or a trusted project can override the saved setting, or another snapshot setting can be invalid. In these cases, the command saves the setting and exits `0`. It shows `Saved snapshots on ...`, what overrides or blocks the setting, and the `status` line (such as `Snapshots: off (environment variable)`).
- **`off [--project]`:** Writes `snapshots.on: false`. If `ATOMIC_SNAPSHOTS` or trusted project settings still keep snapshots on here, prints `Saved snapshots off in global settings.` and names what overrides it.
- **`storage URL [--project]`:** Validates and saves `snapshots.storage` (`az://`, `abfss://`, `https://ACCOUNT.blob.core.windows.net/...`, `https://ACCOUNT.dfs.core.windows.net/...`, `s3://`, `gs://`, or `file://`), rejecting database URLs and embedded credentials. Notes if `ATOMIC_SNAPSHOTS_STORAGE` or trusted project settings override it.
- **Refusals:** Each command exits `1` without writing if `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` omits the target layer (`user` or `project`), or with `--project` in an untrusted project. The error gives the `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` value that adds the source and names the other settings file if writable.

### `atomic snapshots base create`

Prepares a content-addressed sparse repository base image, and uploads it as a compact no-base `.bdiff` under `bases/BASE_ID.json`. The maximum size is 1 TiB (`1099511627776` bytes). Larger images fail with `image-too-large`.

- **Inputs and reuse:** Builds from `--repo`, or packages `--source-image`. With `--repo`, these rules apply:
  - `--ref` is optional. It takes a branch, tag, or commit SHA.
  - `origin` does not include embedded credentials.
  - Atomic excludes OS volume metadata directories.
  - stderr shows each step, unless `--json` is set.

  A repeat run for the same repo, commit, branch, `--size`, `--env-hash`, OS, and arch returns the existing base. It does not hash or upload. It shows `reused base BASE_ID, prepared before from commit COMMIT (...)`, or `"reused": true` in `--json`. Client-side encryption always builds a new base; byte-identical images still reuse their stored base (re-uploading if missing). On Linux, new bases use 4 KiB sectors.
- **Without `--ref`:** Uses the default branch of the repository (`HEAD`), or the detached `HEAD` commit. Empty repos make an empty base. If `HEAD` points to a nonexistent branch, refuses with `io` and asks for `--ref` (naming an existing branch or tag when available). If the default branch disappears or rewinds mid-fetch, refuses with `io` (`retryable: true`); if it advances, uses the fetched commit.
- **`--rebuild`:** Builds a new base, and does not use the stored one again. It replaces the source record, so that later creates return the new base. It shows the replaced base, or `replacedBaseId` in `--json`. Existing worktrees keep the old base. If a concurrent `create` updates the source record first, that record stays and no replaced base prints. Requires `--repo` (fails with exit `2` without `--repo` or with `--source-image`).
- **Replace a pre-release 512-byte base with a 4 KiB base:** Without `--rebuild`, `create` reuses a stored 512-byte base. Re-run with `--rebuild` to replace it:

  ```bash
  atomic snapshots base create --repo URL_OR_PATH --ref REF --rebuild
  ```

  Replace `URL_OR_PATH` and `REF` with the repository and ref used to build the base. Confirm that output names the replaced base (`replacedBaseId` with `--json`).

### `atomic snapshots init`

Reflink-clones a verified prepared base into `snapshots.imageDir`, mounts it at `DIR`, and writes the local chain marker at generation `0`.

- **Folder state and `--force`:** `DIR` must be empty or absent (`target-not-empty` lists sample entries). If an image already exists for `DIR`, `init` keeps it and suggests `atomic snapshots restore --into DIR`. `--force` mounts over a non-empty folder and replaces an existing image with a fresh copy of the base (discarding unsaved changes). While a save, restore, rollback, or fork runs on `DIR`, `init` (even with `--force`) refuses with `busy`, naming the command and PID (`atomic, pid N`).
- **Running outside the folder:** On Linux and macOS, `init` refuses to mount over your shell's current directory and prints `cd PARENT_DIR && atomic snapshots init --base BASE_ID --worktree DIR` (enter `DIR` afterward). On Windows, printed commands use PowerShell syntax (`Set-Location -LiteralPath 'PARENT_DIR' -ErrorAction Stop; atomic snapshots ...`).
- **`--image PATH`:** Must sit inside `snapshots.imageDir` (or directly in the mount helper's images folder) with no symlink in the path or at `PATH`. Otherwise `init` refuses with `invalid-setting` before downloading or mounting and names the allowed folder.

### `atomic snapshots save`

Quiesces the worktree image, uploads a chunked `.bdiff` durably, and advances the fenced chain head (`G` to `G + 1`). Exits `0` only after objects, manifest, and head are durable.

- **Stacking and chunking:** Computes one `.bdiff` against the saved copy from the previous save and adds a layer to the head's stack. It starts a new single `.bdiff` against the prepared base in these cases:
  - The stack already has 4 layers.
  - The stack is larger than two times one base diff, or than `snapshots.maxDiffBytes`.
  - There is no prior copy: on Windows, with a mount helper, with an SDK mount controller, on the first save, or after a rollback. See [How saves stack](/worktree-snapshots#how-saves-stack).

  Uploads in `snapshots.chunkSizeBytes` buckets (8 MiB default, or 64 MiB for thinly scattered layers).
- **Chains, errors, and `--full`:**
  - Outside a snapshot worktree, it fails with `not-mounted`, and shows `base create` and `init` commands.
  - When the disk is full, it fails with `no-space`, and points to `atomic snapshots cleanup`.
  - Without a configured chain, it makes `chain-HEX` under `snapshots.imageDir`, and shows `atomic snapshots restore --chain chain-HEX --into <empty-folder>`.
  - Missing store heads refuse with `chain-conflict` (`head-missing`) until you give `--new-chain`. It never overwrites a live head.
  - `--full` diffs against the base to start a new stack, so that `cleanup` can reclaim older layers. It does not erase blocks itself. Free space stays until you trim it, for example with `sudo fstrim DIR` on Linux. Other chains keep their copies.
- **Platform mount behavior:**
  - **macOS (APFS) and Windows (VSS):** macOS APFS clones the mounted image; elevated Windows with VSS on a local drive-letter NTFS/ReFS/Dev Drive uses a shadow copy. Both keep the worktree mounted without blocking programs inside it.
  - **Linux without reflink (ext4, XFS `reflink=0`, tmpfs, no mount helper):** Detaches, saves, and remounts. While a process is in the worktree, it pauses the process for a maximum of 10 seconds to copy the image. It fails with `busy` only if the copy cannot finish in time, or does not have sufficient space. The failure lists `name (pid N)` and a `cd PARENT_DIR && ...` command.
  - **Detaching saves (Windows without VSS, non-APFS macOS, Linux fallback):**
    - On Linux and macOS, the underlying folder becomes read-only while it is detached. Stray writes move to a private `.DIR.written-while-detached-XXXXXX` sibling. Atomic shows a warning on stderr, and reports `writtenWhileDetached` in `--json`.
    - On Windows, PowerShell in the worktree is successful when no other program holds handles. `cmd.exe`, Git Bash, editors, or servers fail with `busy`. The error names the holders through Windows Restart Manager, or shows common holders.
- **`--force` and unmounted `--image PATH`:**
  - On Windows without VSS, or on non-APFS macOS, `--force` detaches anyway. Open handles break, and the saved image is crash-consistent. Atomic shows the cut-off `name (pid N)` programs on stderr, and `--json` sets `forcedWhileInUse`. `--force` has no effect on Linux.
  - A save of an unmounted raw image directly with `--image PATH`, without a mount helper, pauses nothing. Make sure that nothing writes to the image during the save. Atomic checks file stat metadata before and after the diff. If it changed, the save fails with `changed-during-save`.

### `atomic snapshots restore`

Does these steps:

1. Verifies OS and format compatibility. `os-mismatch` refuses cross-OS restores before it touches mounts.
2. Makes sure that the base is cached.
3. Assembles the layers of the generation again, and applies them onto a writable (`0600`) copy of the base.
4. Mounts the copy.

On the latest head, it needs no claim.

- **Chain, generation, and fork flags:** An explicit `--generation N` or `--snapshot SNAPSHOT_ID` older than the head refuses with `generation-not-head` without changing the chain (suggesting `fork --from-chain ... --generation N --into DIR` or `rollback --generation N`; hosts can use `atomic snapshots host restore`). Pass `--from-chain SRC_CHAIN_ID --new-chain` to fork on restore. With `--chain` or `--into` on an empty or unknown chain, it exits `1` with `no-chain`, and points to `list` and `snapshots.storage`. Without these flags, it shows `no snapshots found`, and exits `0`.
- **Busy folders, non-empty targets, and unsaved edits:** On Linux and macOS, refuses with `busy` when it must detach a mounted worktree that your shell is in. Windows PowerShell in the worktree is successful if no other program holds handles. Refuses with `target-not-empty` on non-empty folders and `mount-mismatch` on Windows when another worktree of the same chain is attached (use `fork` to attach both). Refuses to overwrite an existing image with unsaved edits or an unowned target without `--force` (suggesting `fork --new-chain` or `--force`). After mounting over your shell's folder on Linux or macOS, prints `cd 'DIR'`.
- **Unmounted local images:** The disk tools of Atomic can confirm that the own image of a worktree at the head generation is not mounted. An example is after a release save or a stopped save. The disk tools are the built-in Linux, macOS, and Windows tools, or an SDK `mountController` with `isMounted` or `mountedImagePath`.
  - Then `restore` remounts the image, and exits `0` (`status: "current"`, `mountedAgain: { unsavedChanges }` in `--json`). If the image was changed, it shows `Mounted DIR again; its unsaved changes are kept (...)`, as an opened session also does.
  - If the head advanced in a different location during that time, `restore` remounts the unmounted image with its unsaved changes. Then it refuses with `head-advanced`, so that `fork --new-chain` can save them.
- **SDK `mountController` without a file record:** Atomic can have no record of the files of a `mountController` worktree.
  - If the controller reports it mounted, or cannot tell, `restore` and `rollback` refuse with `chain-conflict`, and change nothing, until `--force`. This applies to all requested generations.
  - If the controller reports it unmounted, `restore` and `rollback` remount it the same way. If the `imageDigest` of the controller proves that it is untouched, they replace it.
  - Without a digest, both mount it again and refuse, with the reason, until `--force`.
- **`--image PATH` rules:**
  - `PATH` must be in `snapshots.imageDir`, or directly in the images folder of the mount helper. If not, Atomic fails with `invalid-setting` before it changes anything.
  - Atomic can use its own disk tools, without a mount helper or SDK `mountController`. Then `PATH` must also use the platform extension on `init`, `restore`, `rollback`, and `fork --into`. The extensions are `.img` on Linux, `.vhdx` on Windows, and `.sparseimage` on macOS. If not, Atomic fails with `invalid-setting`, and names the expected path.

### `atomic snapshots head` and `list`

- **`head [--worktree DIR]` exit-code contract:** Compares the local worktree against the stamp or file listing that the last `init`, restore, or save recorded. It does not compare file contents. It shows head metadata, including `attestation`, and does not upload.
  - It exits `0` only when it confirms that nothing changed: `head: nothing saved yet …` before the first save, or saved at head.
  - It exits `1` in all other cases: unsaved, behind head, unknown, or error. As a result, scripts can use it as a gate for machine release.

  `status` does not check worktree files; use `head`.
- **Unmounted, unknown, and mount-helper states:**
  - An out-of-band unmount of a mounted save can occur: `umount`, detach, restart, or crash. Then `head` shows `head: unknown (chain CHAIN_ID, store head gen N): The worktree image was unmounted since the last save …`, and exits `1`. In `--json`, it shows `omitted: [{ reason: "unverified", message }]` and `changedPaths: []`.
  - A release-save detach stays `0` while it is untouched, or `1` as `head: unsaved` if it was changed.
  - Folders without local records or without a snapshot chain print `head: unknown (...)` and exit `1` (`saved: false` and `error` in `--json`). In a mount-helper slot, `head` never reports saved (prints `head: unknown` at head or `head: unsaved` behind head, exiting `1`).
- **Clock caveat:** When there is no checkpoint copy to compare extent maps against, `head` trusts image file times. As a result, a write made while the system clock was set back can still report saved. `save` and session-end saves never use `head`. They compare content directly.
- **`list [--worktree DIR]`:** Shows all retained generations on the chain. For each generation, it shows the snapshot ID, the timestamp, the stored size of its last layer, and the base ID. The last layer is the `.bdiff` that the save wrote, without earlier layers.

### `atomic snapshots rollback`

Restores an earlier generation and publishes it as new head `head + 1` after mount succeeds without deleting prior generations.

- **Busy and unsaved-edit checks:**
  - On Linux and macOS, if your shell is in the mounted worktree, `rollback` refuses before it starts. It shows `busy` and `cd PARENT_DIR && atomic snapshots rollback ...`. Windows PowerShell in the worktree is successful if no other program holds handles.
  - To overwrite a local image with unsaved edits, you must give `--force`. Without it, `rollback` refuses with `chain-conflict`, and suggests `fork --new-chain` or `--force`. It names no `conflict`, unless a different writer moved the chain head. That case reports `head-advanced`.

### `atomic snapshots fork`

Creates generation 1 of a target chain from one of these sources:

- A stored generation (`--from-chain`). It first copies the base and chunks. It supports `--from-storage`, and an optional `--from-credential-file` when `--from-storage` is set.
- The current local image of a worktree, with unsaved edits (`--new-chain`). Outside the worktree, give `--worktree DIR` on macOS, Windows, or Linux without quick copies.

It refuses if the target chain already has a live head.

- **Recovery when `--into DIR` fails:** The chain can publish, but the mount or the write into `--into DIR` can fail. An example is a full disk, also for `restore --from-chain ... --new-chain`. Then `fork` exits `1`, and sets `error` in `--json`. It shows `cd PARENT_DIR && atomic snapshots restore --snapshots --chain NEW_CHAIN_ID --into DIR`, with absolute paths for your storage, credential, mount helper, and image flags.

### `atomic snapshots remove`

Deletes a chain's head and manifests from snapshot storage without deleting data objects (follow with `atomic snapshots cleanup`, whose exact command prints at the end).

- **Fenced deletion and interrupted runs:** Deletes the head only if it still matches the head read (`chain-conflict` if a save raced; removes nothing), then deletes every manifest naming that chain. If stopped partway, re-run with `--no-active-writers` to clear leftover headless manifests (required because a first save also writes its manifest before its head). On storage that cannot refuse a stale delete, requires `--no-active-writers` (`request-rejected` otherwise). A chain with no head and no manifests fails with `no-chain`.
- **Confirmation and `--dry-run`:** `--dry-run` reports the head, generations, manifests, estimated reclaimable bytes, and layers kept for other chains (`keptLayers` in `--json`). Removal cannot be undone: prompts on a terminal and requires `--yes` otherwise (exits `2` without it).
- **Active-worktree safety and signals:**
  - Without `--force`, it refuses with `busy` in these cases:
    - The current or `--worktree DIR` worktree saves to this chain in this storage.
    - The marker of the worktree names the chain, and Atomic cannot verify the storage.
  - In the second case, `--force` does not change the marker. If the next save of that worktree gets `head-missing`, run `save --new-chain` in it.
  - With `--force` on a confirmed active worktree, Atomic resets the marker of the worktree. As a result, its next save starts the chain again at generation 1.
  - `SIGTERM` or `SIGINT` before head deletion starts, also `Ctrl+C` at the prompt, removes nothing. It exits `143` or `130`. After head deletion starts, the removal finishes and reports normally.

### `atomic snapshots cleanup`

Frees space in snapshot storage (`snapshots.storage`) using two-pass mark-and-sweep; for session storage, use [`atomic storage cleanup`](#storage-commands).

- **Retention and kept layers:**
  - It keeps objects that live chain heads, retained generation histories, and `bases/` metadata refer to.
  - It prunes superseded manifests after the grace window. It also prunes unreferenced objects older than `--grace` seconds on the storage clock (default `3600`).
  - A `.bdiff` layer stays stored while a kept generation of a chain stacks on it. This is also true after its own generation is dropped (`snapshots.keepGenerations`).
  - The output shows the kept-layer count and distinct bytes. In `--json`, `keptLayers` is `{ rawBdiffSha256, storedBytes, keptBy: [{ chain, generation, snapshotId }] }`.
- **Grace window and `--no-active-writers`:** These cases need `--no-active-writers`. No setting or env var enables it.
  - `--grace` under `1800`, also `0`, except with `-n`/`--dry-run`.
  - A cleanup of a store without conditional delete: Amazon S3 general-purpose buckets, MinIO, or `fake-gcs-server`.

  A dry run ends with `A real run checks whether this storage needs --no-active-writers.` See [Stores that cannot refuse a stale delete](/worktree-snapshots/cloud-storage#stores-that-cant-refuse-a-stale-delete).
- **Exit codes `1` and `3`:** Without `-n` or `--dry-run`, a `--grace` under `1800` without `--no-active-writers` exits `1` and suggests `--grace 1800` (a dry run accepts short `--grace` values without `--no-active-writers`). A real run can be against a store without conditional delete, and without `--no-active-writers`. Then `cleanup` shows `Nothing was deleted.`, the reason, and the exact `--no-active-writers` command. Then it exits `3` (`conditional-delete-unsupported`). It also exits `3` if another cleanup holds the storage lock (`No snapshot data was deleted by this run: another cleanup holds the lock on URL. Run this command again after it finishes.`; `--json` reports `"status": "skipped"`, `"skipReason": "another-cleanup-running"`).

### Signals, session flags, and exit codes

- **Stopping a command:** `SIGTERM` or `SIGINT` stops an `atomic snapshots` command cleanly after its current step finishes. For multi-gigabyte diffs/uploads, this can take tens of seconds. The command releases a held checkpoint, reports code `aborted`, and exits `143` (`SIGTERM`) or `130` (`SIGINT`). A second signal stops within seconds with the same `aborted` report without releasing a mount-helper checkpoint.
- **Per-run session flags:** Give `--snapshots` or `--no-snapshots` on an `atomic` run. You can also give them on `status`, `save`, `restore`, `rollback`, or `head`, the subcommands that refuse while snapshots are off. Other subcommands work in both cases. Override storage, credentials, or chain per run with `ATOMIC_SNAPSHOTS_*`, and set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` on hosts to ignore all `settings.json` files.
- **Exit codes:**
  - `0`: success, also for dry runs.
  - `1`: the command failed (`Error: ...`), you declined the `remove` confirmation, or `head` is not saved.
  - `2`: usage mistake, with a one-line message.
  - `3`: `cleanup` deleted nothing, because saves or a different cleanup can be running.
- **`--json` error format:** Every outcome prints one JSON document on stdout, and every error reads `{"code": ..., "message": ..., "retryable": ...}`. `code` is one of these values:
  - A [`SnapshotError` code](/worktree-snapshots/reference#errors).
  - A storage error code, such as `conditional-delete-unsupported`. See [Troubleshoot storage errors](/worktree-snapshots/cloud-storage#troubleshoot-storage-errors).
  - `usage`, for a usage mistake.
  - `error`, for an unexpected failure without its own code.

  `retryable: true` means that a retry can be successful, for example for `busy`. Failed commands print `{"error": ERROR}`; save, restore, and rollback reports include the same object under `"error"` (for example `{"saved": false, ..., "error": ERROR}`).

### Host commands

Programs that run worktrees for others (such as a pool host with a mount helper) use `atomic snapshots host` commands; see [Host integration](/worktree-snapshots/host-integration):

- **`atomic snapshots host fork`:** Starts a worktree at generation `0` from a stored generation. It reads only from `--from-storage`, and publishes nothing. The next `host save` publishes generation `1` of the target chain. See [Fork a stored generation into a new worktree](/worktree-snapshots/host-integration#fork-a-stored-generation-into-a-new-worktree).
- **`atomic snapshots host fetch --output PATH`:** `PATH` must be outside `snapshots.baseCacheDir`. It cannot be in it, or go into it through a symlink. An absent `PATH` must not contain `snapshots.baseCacheDir`. If not, the command fails with `invalid-setting` before it downloads. An exact read-only copy already at `PATH` needs no cache and is kept.

See [Save and restore worktree snapshots](/worktree-snapshots), [Store snapshots in the cloud](/worktree-snapshots/cloud-storage), and [Worktree snapshots reference](/worktree-snapshots/reference).

## Blueprint commands

The following command prints runner cache keys and paths:

```bash
atomic blueprint cache-key [DIR] [--format text|json|github-output]  # Cache keys and paths for a runner's cache action
```

`atomic blueprint cache-key` prints cache entries for the repository at `DIR` (default: current directory). It reports these entries:

- `stores`: the package stores that Atomic finds from lockfiles, and the [`resume.cache`](/settings#resume) store paths. The lockfiles are for npm, pnpm, Yarn, Bun, Cargo, uv, pip, Poetry, Go, Gradle, and Maven.
- `atomic`: the extension transpile cache.

Each entry includes a key, restore prefix, and paths. `--format github-output` (or `--format=github-output`) outputs `<name>-key`, `<name>-restore-prefix`, and `<name>-paths` lines for `$GITHUB_OUTPUT`. Paths that might hold credentials are omitted with a stderr warning. Exits `2` on usage errors and `1` when cache keys cannot be computed. See [Caches for runners](/guides/resume-on-any-machine#caches-for-runners).

## Environment variables

See [Environment variables](/environment-variables) for the complete registry, exact boolean parsing rules, legacy `PI_*` aliases, color controls, and diagnostic knobs. The following variables matter most on the command line:

- **Config and storage:** `ATOMIC_CODING_AGENT_DIR`, `ATOMIC_CODING_AGENT_SESSION_DIR`, `ATOMIC_STORAGE`, `ATOMIC_SESSIONS_STORAGE`, `ATOMIC_SNAPSHOTS`, `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES`, `ATOMIC_SNAPSHOTS_STORAGE`, `ATOMIC_SNAPSHOTS_BASE_STORAGE`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_CHAIN`, `ATOMIC_SNAPSHOTS_MOUNT_HELPER`, `ATOMIC_PACKAGE_DIR`.
- **Network & updates:** `ATOMIC_OFFLINE`, `ATOMIC_SKIP_VERSION_CHECK`, `ATOMIC_SELF_UPDATE_COMMAND` ([Custom update command](#custom-update-command)), `ATOMIC_TELEMETRY`, `ATOMIC_CACHE_RETENTION` ([Prompt-cache retention](/environment-variables#prompt-cache-retention)).
- **Interactive & shell:** `NO_COLOR`, `FORCE_COLOR`, `ATOMIC_REDUCED_MOTION`, `ATOMIC_DEBUG`, `ATOMIC_NO_PTY`, `ATOMIC_STDIN_TIMEOUT_MS`, `VISUAL` / `EDITOR`, `AI_AGENT` (set to `atomic` on Atomic and its child processes).

Each `bash` and `powershell` tool call gets an execution-time snapshot of the active session. Atomic captures it when the command runs. As a result, resumed sessions, subagents, and model changes stay accurate. See [Background tasks reference](/background-tasks/reference) for observation wait limits. The following table lists the session variables:

| Atomic variable | Legacy alias | Value |
| --- | --- | --- |
| `ATOMIC_SESSION_ID` | `PI_SESSION_ID` | Active session ID |
| `ATOMIC_PROVIDER` | `PI_PROVIDER` | Active model provider; omitted when no model is selected |
| `ATOMIC_MODEL` | `PI_MODEL` | Active model ID; omitted when no model is selected |
| `ATOMIC_REASONING_LEVEL` | `PI_REASONING_LEVEL` | Active reasoning level |

Atomic clears those eight names plus the two retired session-file names before setting the current snapshot; see [Bash and PowerShell session environment](/environment-variables#bash-and-powershell-session-environment).
