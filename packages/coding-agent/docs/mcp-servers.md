---
title: "MCP servers"
sidebarTitle: "MCP servers"
description: "Configure stdio and streamable HTTP MCP servers, control tool exposure, read resources, and authenticate with OAuth or provider logins."
---

For developers connecting external tools or data sources to Atomic, this guide and reference explains how to configure [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers over standard input/output (stdio) or streamable HTTP, control tool exposure, read MCP resources, and authenticate with OAuth or provider logins. Built-in MCP support ships in both npm and standalone binary installations with no extra extension needed. For calling MCP tools inside JavaScript scripts, see [Codemode](/codemode).

## Quick setup

Follow these steps to add a local stdio server and confirm Atomic connects to it:

<Steps>
  <Step title="Add a local stdio server">
    Run the following command (requires Node.js and `npx` on `PATH`):

    ```bash
    atomic mcp add filesystem -- \
      npx -y @modelcontextprotocol/server-filesystem .
    ```
  </Step>
  <Step title="Confirm the connection">
    List configured MCP servers and confirm that `filesystem` appears as connected with its tools:

    ```bash
    atomic mcp list
    ```
  </Step>
  <Step title="Start Atomic">
    Launch `atomic` and run `/mcp` to inspect connections and manage servers interactively.
  </Step>
</Steps>

Run the following command to add a remote streamable HTTP server authenticated with a bearer token from an environment variable:

```bash
atomic mcp add SERVER_NAME --url SERVER_URL --bearer-token-env-var TOKEN_ENV_VAR
```

Replace the following:

- `SERVER_NAME`: a short name for the server, such as `docs`.
- `SERVER_URL`: the server's streamable HTTP endpoint, such as `https://example.com/mcp`.
- `TOKEN_ENV_VAR`: the environment variable holding your bearer token, such as `DOCS_TOKEN`.

CLI commands write global configuration by default. To write `.atomic/mcp.json` in the current project instead, pass `--local` or `-l`, then start Atomic and grant [project trust](/security) before using project servers. After you edit configuration files outside a session, run `/reload` or restart Atomic.

## Configure servers

Atomic reads global servers from `~/.atomic/agent/mcp.json` (relocated by `ATOMIC_CODING_AGENT_DIR`) and project servers from `.atomic/mcp.json`. Project configuration loads only after you grant [project trust](/security). Both files use a top-level `mcpServers` object. Keep personal servers and credentials in `~/.atomic/agent/mcp.json`.

### Server names and overrides

Server names can contain letters, digits, `_`, and `-`. Avoid reserved JavaScript property names such as `__proto__`, `constructor`, and `prototype`, which `/mcp` rejects when updating settings. Names that differ only in `-` versus `_` share the same tool namespace, while project overrides look up global servers by exact key name:

- A full project entry replaces a global entry with the exact same key name.
- A project entry without `command`, `url`, or `type` acts as a lightweight override that can set only `enabled`, `exposure`, and `toolExposure` on a global server with the exact same key name while keeping `env`, `headers`, `auth`, and `oauth`. Adding any other field (such as `timeout` or `description`) or referencing a server absent from `~/.atomic/agent/mcp.json` reports a configuration error and skips the entry.
- If `~/.atomic/agent/mcp.json` defines `dev-docs`, a project entry named `dev_docs` doesn't match as an override and fails as a namespace conflict if defined as a full server. Atomic reports and skips invalid entries without blocking other servers.

For example, to turn off a global server in one project, add the following to `.atomic/mcp.json`:

```json
{
  "mcpServers": {
    "internal-tools": { "enabled": false }
  }
}
```

### Stdio servers

Configure `command`, `args`, `env`, and `cwd`. `command` must be one executable, not a shell command string. A `command` with a path runs as written; Atomic searches a bare command name in the absolute directories on `PATH` from `env` (and on Windows first in `cwd` when `cwd` is outside the project folder; the project folder counts only if `PATH` lists it). On Windows, variables in `env` (such as `PATH`) replace inherited variables case-insensitively both when locating `command` and inside the spawned server. A missing executable fails with `spawn <command> ENOENT`. Relative `cwd` values resolve against the session directory.

### Choose which variables local servers get

A stdio server inherits your environment, as the shell you started Atomic from has it, including API keys and tokens such as `GITHUB_TOKEN`. Atomic's own credentials are always left out: its storage and snapshot credentials, its engine and Intercom values, Anthropic workload identity, and the variables a storage selection's `secrets` or a server's `oauth.clientSecret` read. The server's own `env` goes on top of what it inherits.

To pass less, set the top-level `environmentPolicy` in `mcp.json`. It takes the same fields as the [`shellEnvironmentPolicy` setting](/security#shell-environment) and applies to every stdio server, including servers from packages and extensions. The following setting passes only the platform's core variables (`PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `TMPDIR`, and the like, or their Windows counterparts) plus each server's own `env`:

```json
{
  "environmentPolicy": { "inherit": "core" },
  "mcpServers": {
    "github": {
      "command": "github-mcp-server",
      "args": ["stdio"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
    }
  }
}
```

A server that reads other variables from your environment needs them back: set them in its `env` (for example `"AWS_PROFILE": "${AWS_PROFILE}"`), or keep `inherit` at `"all"` and list every variable to pass in `includeOnly`, which keeps only names that match its patterns.

A project's `environmentPolicy` can only narrow the global one. The project's file comes with the repository, which someone else may have written, so its policy can't let a server inherit a variable your own `~/.atomic/agent/mcp.json` keeps out. Atomic applies the global `environmentPolicy` first and the project's second, to what the global one passed, so a server inherits a variable only when both policies let it through. A project's `set` can still add fixed values. The policies cover only what a server inherits. A server's own `env` is added afterwards and reads your whole environment, so a server in a trusted project can still set a variable explicitly, such as `"GITHUB_TOKEN": "${GITHUB_TOKEN}"`. For example, with this global `~/.atomic/agent/mcp.json`:

```json
{
  "environmentPolicy": { "exclude": ["*TOKEN*"] }
}
```

and this project `.atomic/mcp.json`:

```json
{
  "environmentPolicy": { "includeOnly": ["PATH", "GITHUB_TOKEN"] }
}
```

a stdio server in that project inherits `PATH` but not `GITHUB_TOKEN`, because the global policy has already removed it. The server gets `GITHUB_TOKEN` only if its own `env` sets it.

Atomic starts no stdio servers while either file's policy can't be known (its `environmentPolicy` has the wrong shape, or Atomic can't read the file, parse it, or find a JSON object in it), but a file whose only problem is its `mcpServers` list still applies its `environmentPolicy`. Either way `/mcp` names the file and the problem. A file in a folder Atomic isn't allowed to open counts as unreadable, and a missing file is skipped. Run `/reload` after changing `mcp.json`.

### Streamable HTTP servers

Configure `url`, optional `headers`, and optional `oauth` or `auth`.

The following example connects a streamable HTTP server with a bearer token read from `DOCS_TOKEN`:

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "description": "Search and read the product documentation"
    }
  }
}
```

### Variable and command expansion

Interpolation rules differ by configuration field. The following table lists the supported syntax and escaping rules for each group of fields:

| Fields | Supported syntax | Escaping and caveats |
| --- | --- | --- |
| `url` | `${NAME}`, `$env:NAME` | Resolved in memory before URL validation without rewriting config files. Doesn't support unbraced `$NAME`, `!command`, or `$$` escaping. |
| `env`, `headers`, `oauth.clientSecret` | `${NAME}`, unbraced `$NAME`, whole-value `!command` (such as `"!echo Bearer $(gh auth token)"`) | Escape literal `$` as `$$` and literal leading `!` as `$!`. Because unbraced `$NAME` interpolates automatically, secrets containing `$word` expand or fail unless escaped as `$$word`. On failure, Atomic never echoes `!command` text; `${NAME}` reports the unset variable name, while unbraced `$NAME` reports the name only when it looks like a POSIX variable name so literal secret fragments don't leak. |
| `command`, `args`, `cwd` | Leading `~`, `~/`, and (on Windows) `~\` | Expands to your home directory. Doesn't interpolate environment variables or `!command`. |
| `oauth.clientId`, `oauth.scope`, `oauth.callbackUrl`, `oauth.authServerMetadataUrl` | Literal strings only | No environment variable, `!command`, or `~` expansion. |

<Warning>
Only use `!command` in MCP configuration you trust. Each `!command` runs uncached on every connect or refresh, and a `!command` in `headers` also runs again after the server answers `401`, with a 10-second timeout, a 1 MiB stdout cap, and stderr discarded.
</Warning>

#### Rotate a header credential

Atomic reads `${NAME}` and `$NAME` in `headers` again for every request to a streamable HTTP server, so an expiring bearer token can rotate without reconnecting: update the environment variable, and the next request sends the new value. An extension that registers the server can set the variable itself (for example `process.env.DOCS_TOKEN = token`) instead of calling `registerMcpServer()` again. If the variable is unset during the session, Atomic keeps sending the last value it read until the server reconnects; connecting again fails while the variable is unset. `!command` values run when the server connects, not for every request.

When a server whose `headers` set `Authorization` (or that uses `auth.provider`) answers `401`, Atomic reads the variables again first. If that changes no header, it runs the `!command` values in `headers` again, once for all the requests rejected at that time; a failing command keeps its last value. If a header changed, Atomic sends the request once more. Otherwise, or when the server rejects the new header too, the request fails with `MCP server requires authentication` (or asks for the provider login with `auth.provider`). Atomic retries a request at most once after a `401` and keeps old and new header values out of error messages and `mcp.log`.

<Warning>
Environment variables reach every process Atomic starts, including commands the agent runs with the `bash` tool, so the model can read a token kept in an environment variable (for example with `printenv`). To keep a token out of child environments, have a `!command` print it—such as `"Authorization": "!echo Bearer $(my-token-helper)"`: Atomic runs the command when connecting and after a `401`, and keeps its output in memory.
</Warning>

### Shared transport fields

The following optional fields apply to both stdio and streamable HTTP servers:

- `timeout`: per-request inactivity timeout in seconds (default `60`). Server progress notifications reset this timer; it isn't a total execution deadline.
- `enabled`: set to `false` to keep a server configured without connecting to it.
- `exposure` and `toolExposure`: control how tools reach the model.
- `description`: a short summary for the model's system prompt, tool search, and `describeNamespace()`. If omitted, Atomic uses the first line of the server's instructions after connecting.
- `type`: optional (`command` selects stdio and `url` selects streamable HTTP). When present, must be `stdio`, `http`, or `streamable-http`. Legacy Server-Sent Events (SSE) endpoints aren't supported; point to the server's streamable HTTP endpoint (typically `/mcp` rather than `/sse`).

### Servers from packages and extensions

Installed [packages](/packages/authoring#mcp-servers) and [extensions](/extensions/api-reference#atomic-registermcpserver-name-config) can contribute MCP servers using the same configuration shape. Atomic checks each contributed server as it checks `mcp.json`, and reports one it refuses as a configuration error instead of starting it. File-configured servers take precedence over package or extension contributions with the same normalized name. Project packages load only after you grant project trust.

An extension can call a tool of a server it registered, or that its package declares, with [`atomic.callMcpTool()`](/extensions/api-reference#atomic-callmcptool-server-tool-args-options). The call goes through the session's connection, with the server's own headers or OAuth sign-in. A server you configured in `mcp.json` is never called this way unless you grant access, even when it takes the place of a package's server of the same name.

### Let an extension call a server you configured

By default, no extension can call a server defined in `mcp.json`, because the entry holds your own configuration and credentials. To let one extension package call specific servers, add `extensionAccess` to the global `~/.atomic/agent/mcp.json`. It maps a package to the servers that package may call. Write the package exactly as `atomic list` shows it under `User packages`, which is its entry in `packages` of your user settings, including any version or ref. For a package you installed with `atomic install npm:@example/docs-tools`:

```json
{
  "extensionAccess": { "npm:@example/docs-tools": ["docs"] },
  "mcpServers": {
    "docs": { "url": "https://docs.example.com/mcp" }
  }
}
```

A grant names where the package was installed from, not the `name` in its `package.json`, which any package can claim. These limits keep a repository from granting access to your servers:

- Only a package that your user settings install can be granted access. A package that a project's settings install is refused, even from the same source.
- Only an entry of the global `mcp.json` can be granted. When a trusted project's `.atomic/mcp.json` defines its own server of that name, the call is refused. A project override that only turns the server on or off, or changes its exposure, keeps your entry, and the grant still applies.
- Project `.atomic/mcp.json` files can't set `extensionAccess`.

The model's use of the servers doesn't change. `atomic mcp list` and the server's page in `/mcp` show the `packages` entries each server is granted to. A refused call's message gives the exact `extensionAccess` entry to add.

`/mcp` shows each server's source. Enabled-state and exposure changes to file-configured servers save back to `mcp.json` while preserving formatting and unrelated settings (setting a full entry back to the defaults `enabled: true` or `exposure: "codemode"` omits those default keys on disk, while project overrides keep explicit keys). In a trusted project, **Enable in this project** and **Disable in this project** create or update a project override for a user-level server, and `atomic mcp list` displays the override. Changes to extension-contributed servers apply to the current session only.

## Manage servers

Run `/mcp` inside Atomic to open the interactive server manager showing connection state, tool count, exposure, and source, even while startup connections are still pending.

Select a server to inspect tools and details, sign in or sign out, reconnect, enable or disable it, or change exposure (the `/mcp` exposure picker offers `codemode`, `deferred`, and `direct`; set `hidden` in `mcp.json`). Servers needing attention appear first. Enable, disable, and reconnect run in the background while the manager updates live. Press `↑` and `↓` to move, `Enter` to open, `Esc` to go back, and type to filter long lists.

The following table lists every `/mcp` slash command:

| Command | Action |
| --- | --- |
| `/mcp` | Opens the manager in the terminal user interface (TUI), or prints status outside the TUI. |
| `/mcp login [server]` | Signs in with OAuth. |
| `/mcp logout [server]` | Revokes the OAuth sign-in at the authorization server when it offers revocation, then removes the stored credentials. See [Sign out of an MCP server](#sign-out-of-an-mcp-server). |
| `/mcp reconnect [server]` | Reconnects a server and refreshes its tools. |

Tab completion suggests subcommands and eligible server names. When you omit `<server>`, Atomic selects the only eligible server automatically or prompts you to choose. `/mcp login` requires an interactive UI; run `atomic mcp login` in your shell before unattended runs.

### Connection lifecycle, retries, and resume

Atomic manages MCP connections across startup, transient failures, server replacement, and session resume as follows:

- **Background startup:** Enabled servers connect in the background at startup. The first prompt waits up to 10 seconds for servers with `direct` tools, while codemode, `tool_search`, and resource calls wait for the servers they need.
- **Automatic retries and session recovery:** Streamable HTTP connections retry transient failures (`408`, `429`, `5xx` except `501`, network errors, and transient OAuth failures) twice after 250 ms and 1,000 ms. Read-only resource calls retry once after 250 ms; tool calls never retry automatically, except once after a `401` when resolving headers again changed them (see [Rotate a header credential](#rotate-a-header-credential)). Dropped connections reconnect on the next call, expired HTTP sessions re-initialize once automatically, and server-announced tool list changes apply automatically.
- **Replaced servers:** When an extension registers a server again under the same name, Atomic closes the old connection and hides its tools until the new server lists its tools. Calls started after replacement never reach the old server: they run on the new one after it connects, or fail saying the server is still starting. Each tool listed again with the same exposure keeps its prior activation, even mid-run, so a tool you turned off stays off; a tool listed again with another exposure isn't turned back on. Tools the new server no longer lists are removed, and newly added tools activate like other new tools. Tools also regain their prior activation when a server stops listing a tool and lists it again, when `/mcp` disables and re-enables a server, or when `/mcp reconnect` restores a server that failed to connect (for example after a resume).
- **Session resume:** Previously used MCP tools stay available and keep their summaries while servers reconnect, as long as the server stays defined in the same scope with the same command and `cwd` (or the same URL scheme, host, port, and path; argument and query changes don't invalidate it). Calls wait for reconnect and run only if the tool still exists. Tools from servers that fail to reconnect, require sign-in, or removed them update on the next turn.

### Shell commands

`list`, `login`, and `logout` see the servers a session starts with: those of `mcp.json`, and those that installed packages declare. `add` and `remove` change only `mcp.json`. The commands don't run extensions, so they don't see servers that an extension registers while a session runs (see [MCP CLI commands](/reference/cli#mcp-commands)).

The following usage syntax covers all `atomic mcp` subcommands (matching `atomic mcp --help`):

```bash
atomic mcp add <server> [options] -- <command> [args...]
atomic mcp add <server> [options] --url <url>
atomic mcp remove <server> [-l]
atomic mcp list [--json]
atomic mcp login <server> [-l] [--timeout <seconds>]
atomic mcp logout <server> [-l]
```

Use the following options with `atomic mcp`:

- `add` replaces an existing entry with the same name. `add` and `remove` accept `--local` (`-l`) to edit `.atomic/mcp.json`; `login` and `logout` accept `-l` to require a project-defined server (otherwise they search both files).
- For stdio servers, pass repeatable `--env <KEY=VALUE>` and `--cwd <dir>`. For HTTP servers, pass repeatable `--header <KEY=VALUE>`, `--bearer-token-env-var <NAME>`, and `--oauth-client-id <id>`, `--oauth-client-secret <secret>`, `--oauth-callback-port <port>`, `--oauth-client-name <name>`, or `--oauth-scope <scopes>`. Both transports accept `--exposure <mode>`, repeatable `--tool-exposure <TOOL=MODE>`, and `--description <text>`.
- Edit `mcp.json` directly for options without CLI flags (`timeout`, `enabled`, `autoEnableCodemode`, `auth.provider`, `oauth.callbackUrl`, `oauth.authServerMetadataUrl`, and, in the global `mcp.json` only, `extensionAccess`). Passing `--help` or `-h` after `--` (for example `atomic mcp add srv -- cmd --help`) or as a flag value passes through instead of printing MCP help. Run `atomic mcp --help` for full usage.
- `list` connects to enabled servers and reports state, tools, and errors, exiting `1` on invalid config or any disconnected enabled server. A server that a package declares shows `package` as its scope and a `from package` line with the package's entry in `packages`. `list` reads the packages already installed and never installs a missing one. An untrusted `.atomic/mcp.json` is skipped with a note without causing `list` to exit nonzero. Pass `--json` for machine-readable output. Resource-capable servers show `offers resources` rather than counts (`resources: true` in `--json` output); use the following resource tools to list resources on demand.
- `login` times out after 300 seconds by default (`--timeout` caps the entire sign-in flow, including authorization-server requests, not MCP request timeouts). Running sessions pick up fresh credentials on their next turn. For a server that a package declares, `login` asks for the `oauth.scope` that the package's manifest sets, as a session's sign-in does.
- `remove` refuses a server that a package declares, because `mcp.json` doesn't hold it. To stop using such a server, remove its package with `atomic remove <source>` (add `-l` for a project package), or add a server of the same name to `mcp.json`, which takes its place.

## Find and call tools

MCP tools register as `mcp__<server>__<tool>` with punctuation replaced by `_`. Atomic shortens names longer than 64 characters, or names that collide after normalization, to at most 64 characters with an 8-hex SHA-256 hash suffix (`_xxxxxxxx`). Always use the names returned by discovery instead of constructing them by hand.

### Control tool exposure

The following table lists each exposure mode and how it presents MCP tools to the model:

| Exposure | Behavior |
| --- | --- |
| `codemode` (default) | Callable from [codemode](/codemode) scripts, but not declared directly to the model or listed in codemode's inline catalog. Discover with `await searchTools()`, `await describeTool()`, or `ALL_TOOLS`. |
| `deferred` | Not declared until [`tool_search`](/tools#tool_search) activates matching tools for the next model turn. |
| `direct` | Declared like a built-in tool and also callable from codemode. |
| `hidden` | Not declared to the model and not reachable from codemode or `tool_search`. An extension allowed to call the server can still call these tools with [`atomic.callMcpTool()`](/extensions/api-reference#atomic-callmcptool-server-tool-args-options). |

Atomic accepts `codemode-deferred` as an alias for `codemode`. Atomic activates `codemode` for codemode servers and `tool_search` for deferred servers automatically (in subagents, `autoEnableCodemode` is always `false`). An explicit `-codemode` in `defaultTools` or `--tools` takes precedence so MCP leaves codemode off (merely omitting `codemode` from `defaultTools` doesn't block MCP activation). To turn off automatic codemode activation without changing ordinary defaults, set `"autoEnableCodemode": false` beside `mcpServers`; a project setting overrides the global setting in `~/.atomic/agent/mcp.json`.

`toolExposure` overrides exposure for individual tools. Keys match the original server tool name (case-sensitive) before `mcp__<server>__` prefixing. `*` is the only wildcard (`?`, `[...]`, and regex syntax match literally). Exact matches win first, followed by wildcard patterns in JSON key order (first match wins).

The following example exposes one GitHub MCP tool directly, puts read tools in codemode, and hides destructive tools:

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "exposure": "deferred",
      "toolExposure": {
        "search_code": "direct",
        "get_*": "codemode",
        "delete_*": "hidden"
      }
    }
  }
}
```

Both `codemode` and `deferred` tools can be reached through either discovery mechanism. Atomic adds a short summary of connected servers to the model's system prompt (capped at 250 characters per server and 4,096 characters total). Scripts can read full server instructions and tool lists with `await describeNamespace("mcp__github")`.

`--tools` keeps MCP tools unless an entry starts with `mcp__`. For example, `atomic --tools read,codemode` still lets codemode scripts call non-hidden `codemode` and `deferred` MCP tools, while unmatched `direct` tools stay registered but inactive. Include `tool_search` to load unmatched non-direct tools, or filter explicitly with patterns such as `atomic --tools read,codemode,'mcp__docs__*'`. `--exclude-tools` accepts the same `*` patterns and applies to MCP resource tools as well.

To disable built-in MCP support for one run, pass `--no-mcp`: no built-in servers connect, no MCP tools load, and `/mcp` doesn't register (a custom replacement extension is unaffected). `--no-extensions` keeps built-in MCP support: servers from your `mcp.json` files still connect, while packages that the flag leaves out contribute no servers. `--no-builtin-extensions` leaves built-in MCP support out too, unless `-e builtin:mcp` names it.

For output handling, codemode scripts receive the complete untruncated MCP result (`content`, `structuredContent`, and `isError`, with `_meta` stripped). For direct model calls, Atomic middle-truncates text over 20 KiB (20,480 bytes), keeping the start and end and saving the full text to a temporary file whose path appears in the result. Every MCP call passes through Atomic's tool pipeline, including permission hooks.

## Use resources

When a connected server offers resources, Atomic registers three tools:

- `list_mcp_resources`: lists resources. Pass `server` to fetch one page from a single server (and `cursor` for the next page); omit `server` to paginate through every page of every server automatically. Passing `cursor` without `server` fails with an error.
- `list_mcp_resource_templates`: lists URI templates, using the same `server` and `cursor` pagination rules.
- `read_mcp_resource`: reads a resource by `server` and `uri`. Text, images, and binary blobs with text MIME types (`text/*`, `application/json`, `*+json`, `*+xml`) reach the model directly; other binary content saves to a temporary file.

These tools cover enabled, non-hidden resource servers, apply the same 20 KiB direct-call text truncation, and inherit the widest exposure among those servers (`direct` > `codemode` > `deferred` > `hidden`). Resource links inside tool results identify the server and `read_mcp_resource`.

Atomic omits MCP Apps resources (`ui://` URIs or `text/html;profile=mcp-app`) because Atomic doesn't render interactive web UIs inside the terminal.

## Authentication

OAuth applies to HTTP servers that don't set an `Authorization` header or `auth.provider`.

Follow these steps to sign in to an OAuth-protected MCP server:

<Steps>
  <Step title="Configure the server URL">
    Add the server's `url` (and optional `oauth` settings if using a pre-registered client) in `mcp.json` or with `atomic mcp add`.
  </Step>
  <Step title="Start sign-in">
    Run `/mcp login <server>` inside Atomic (or choose **Sign in** in `/mcp`), or run `atomic mcp login <server>` in your shell before unattended runs. Atomic opens the authorization page in your browser and prints a clickable URL.
  </Step>
  <Step title="Complete browser or headless redirect">
    Approve access in your browser. If your browser runs on another machine, paste the full redirected URL into the waiting sign-in prompt (press `Esc` to cancel at any step). Atomic exchanges the code, saves the token, and reconnects the server.
  </Step>
  <Step title="Confirm the connection">
    Run `/mcp` inside Atomic or `atomic mcp list` in your shell and confirm that the server reports as connected.
  </Step>
</Steps>

Atomic registers dynamic OAuth clients as `atomic`, stores tokens in `~/.atomic/agent/mcp-auth.json`, refreshes tokens proactively 30 seconds before expiry (with cross-process refresh locking), and reconnects the server after sign-in. To sign out, see [Sign out of an MCP server](#sign-out-of-an-mcp-server).

Each saved sign-in records where it comes from: the issuer of the authorization server, its token endpoint, and the protected resource it was granted for. Atomic sends the saved client registration and refresh token only to that token endpoint.

Credentials are keyed by the normalized server name (`-` replaced with `_`) and normalized URL. Two entries for the same URL under different normalized names sign in independently; entries with the same normalized name and URL across global and project `mcp.json` files share one sign-in.

The following example configures a pre-registered OAuth client:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": {
        "clientId": "CLIENT_ID",
        "clientSecret": "${EXAMPLE_SECRET}",
        "callbackPort": 8765,
        "scope": "read write"
      }
    }
  }
}
```

Replace the following:

- `CLIENT_ID`: your registered OAuth client ID.
- `EXAMPLE_SECRET`: the environment variable containing your OAuth client secret.

Configure pre-registered OAuth fields as follows:

- `clientSecret`: optional; supports `${NAME}`, `$NAME`, and `!command` expansion (escape literal `$` as `$$`). When the authorization server takes the client secret in an HTTP `Basic` header (`client_secret_basic`), Atomic form-encodes `clientId` and `clientSecret` before joining them, as [RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1) requires. If either value holds a character the encoding changes, such as `:`, `+`, `&`, `=`, `/`, or a space, and the server answers `invalid_client`, Atomic sends that request once more with the values as you set them, for servers that don't decode them.
- `callbackPort`: integer `1`–`65535`; uses `http://127.0.0.1:<port>/callback`.
- `callbackUrl`: specifies another registered redirect URI (HTTP on `localhost`, `127.0.0.1`, or `[::1]`, with no `?` query string or `#` fragment). If `callbackUrl` omits a port, Atomic adds `callbackPort` or picks a free port; if both specify ports, they must match.
- `oauth.clientName`: use when a server requires a specific dynamic client registration name (sign out before signing in again after changing it).
- `oauth.scope`: use when a server doesn't advertise required scopes; later scope requests merge with it.

### Sign out of an MCP server

Signing out also revokes the sign-in at the authorization server when that server offers token revocation (RFC 7009), so the refresh token stops working there, and the access token too when the server revokes access tokens.

To sign out of an MCP server:

1. Run `/mcp logout <server>` inside Atomic, choose **Sign out** for the server in `/mcp`, or run `atomic mcp logout <server>` in your shell.
2. Read the message. Atomic deletes the stored credentials, and then revokes the refresh token and then the access token. It revokes them only at the authorization server that issued them, at the revocation endpoint that server's own metadata names (or, when it publishes no metadata, the one its metadata named when you signed in), and only with the OAuth client they were issued to:

   ```text
   Signed out of MCP server "example" and revoked its sign-in at https://auth.example.com.
   ```

Atomic deletes the stored credentials in every case. When it can't revoke the sign-in, the message says why and the sign-in may stay valid at the authorization server until it expires:

| Message says | What happened | What you can do |
| --- | --- | --- |
| `doesn't offer token revocation` | The authorization server's metadata advertises no `revocation_endpoint`. | Revoke Atomic's access in your account settings at the authorization server. |
| `revoked its refresh token` and `may keep working until it expires` | The authorization server revoked the refresh token but doesn't revoke access tokens, so the last access token may work until it expires. | Wait for the access token to expire, or revoke Atomic's access in your account settings at the authorization server. |
| `didn't revoke the sign-in (REASON)` | The revocation request failed, for example with an HTTP error, a timeout, or a redirect, which Atomic doesn't follow. | Revoke Atomic's access in your account settings at the authorization server. |
| `now names another token endpoint (NEW)` | The authorization server's metadata no longer names the token endpoint that issued the sign-in, so Atomic sent the tokens nowhere. | Revoke Atomic's access in your account settings at the authorization server. |
| `can't confirm that the OAuth client set for this server is the one the sign-in was issued to` | The server is set up with `oauth.clientId`, and it now names another client than the one the sign-in was issued to, so Atomic sent the tokens nowhere. A sign-in that registered its own client is revoked with that client, whatever `oauth.clientId` says now. | Revoke Atomic's access in your account settings at the authorization server. |
| `An older version of Atomic saved this sign-in` | The sign-in doesn't record which authorization server issued it, so Atomic sent it nowhere. | Revoke Atomic's access in your account settings with the server's provider. |

Because the stored credentials are gone before the first revocation request, stopping a sign-out (for example with `Ctrl+C`) or a revocation endpoint that never answers leaves nothing stored on this machine; each revocation request gives up after 15 seconds. `atomic mcp logout` exits `0` once the stored credentials are deleted and prints these warnings on standard error. A metadata document that you set in `oauth.authServerMetadataUrl` after you signed in has no say in where the sign-in is revoked, even after it was used for a refresh. Confirm that `atomic mcp list` shows the server as `needs sign-in`.

### Sign in again after the authorization server changes

Atomic asks you to sign in to an MCP server again when it can't send your saved sign-in safely, and the message says why. Atomic removes the saved client registration and tokens without sending them anywhere in these cases:

- The MCP server names a different authorization server, token endpoint, or protected resource than the one that issued your saved sign-in. The message names the old and the new server:

  ```text
  Sign in to MCP server "example" again: its OAuth authorization server changed from https://auth.example.com to https://login.example.net, and Atomic removed the saved sign-in without sending it there. Run `/mcp login example`
  ```

- An older version of Atomic saved the sign-in, so it doesn't record which authorization server issued it. Atomic asks once per server, when the saved access token needs a refresh:

  ```text
  Sign in to MCP server "example" again: Atomic now remembers which authorization server issued each sign-in, and this one was saved by an older version. Run `/mcp login example`
  ```

`/mcp`, `atomic mcp list`, and `atomic mcp login` show the same reason until you sign in again.

To sign in to the new authorization server:

1. If the message names a new authorization server, check that you trust it, for example that the MCP server's provider documents it. If you don't trust it, don't sign in, and contact the MCP server's owner.
2. Run `/mcp login <server>` inside Atomic, or `atomic mcp login <server>` in your shell. Atomic opens the new server's sign-in page in your browser.
3. Approve access in your browser.

Confirm that `atomic mcp list` reports the server as connected. The new sign-in records its authorization server, so later refreshes need no other sign-in until the server names another one.

A client ID and secret that you set in `oauth` go to the authorization server that the MCP server names when you sign in. To always use one authorization server, set `oauth.authServerMetadataUrl` as the next section shows.

### Override OAuth authorization server discovery

If an MCP server advertises the wrong authorization server or none at all, set `oauth.authServerMetadataUrl` to a trusted OAuth 2.0 or OpenID Connect metadata document:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": {
        "authServerMetadataUrl": "https://example.okta.com/.well-known/openid-configuration"
      }
    }
  }
}
```

Atomic uses that document instead of running discovery and trusts its configured issuer. Point it only at a metadata URL you trust; it must use HTTPS (except HTTP on `localhost`, `127.0.0.1`, or `[::1]`).

### OAuth security and redirect rules

Atomic enforces the following OAuth protections:

- Treat authorization and redirect URLs as sensitive. Authorization-server metadata and token requests time out after 15 seconds.
- When pasting a redirect URL manually, keep its scheme, host, port, and path unchanged—Atomic rejects URLs that don't match the active sign-in's redirect URI even when the authorization code and state are valid.
- Atomic rejects authorization responses whose `iss` parameter names another issuer before exchanging the code, and requires `iss` whenever the server advertises issuer-parameter support.
- Atomic rejects authorization server metadata whose `issuer` differs from the issuer that Atomic discovered it from.
- Atomic sends a saved client registration or refresh token only to the token endpoint that issued it, and the authorization code of a sign-in only to the token endpoint the sign-in started with. If the authorization server, its token endpoint, or the protected resource changes, or a saved sign-in doesn't record where it comes from, Atomic removes it unsent and asks you to sign in again; see [Sign in again after the authorization server changes](#sign-in-again-after-the-authorization-server-changes).
- Each sign-in discovers the authorization server again, so you sign in where the MCP server points now.
- Token, revocation, and registration requests never follow redirects. If a token endpoint answers with a redirect, the refresh or sign-in fails, your saved tokens stay, and the error names only the origin the redirect pointed to. Authorization metadata follows redirects only within the origin Atomic requested it from.
- Authorization server issuers, metadata documents, and authorization, token, and registration endpoints must use HTTPS, except HTTP on `localhost`, `127.0.0.1`, or `[::1]`.
- An empty refresh token never overwrites a stored refresh token, and a missing or null `expires_in` doesn't expire the access token immediately.

### Authenticate with a provider login

An HTTP server can reuse an active Atomic provider login token instead of MCP OAuth.

The following example reuses your `openrouter` provider token for an MCP gateway:

```json
{
  "mcpServers": {
    "gateway": {
      "url": "https://gateway.example/mcp",
      "auth": { "provider": "openrouter" }
    }
  }
}
```

Atomic reads the active provider token on every request and never copies it into `mcp-auth.json`. If the token is missing or rejected, run `/login PROVIDER` and retry. `atomic mcp list` also sends and refreshes provider logins; use `atomic auth login PROVIDER` and `atomic auth logout PROVIDER` to manage them from the shell.

Provider-token authentication enforces three safeguards:

- Accepted only from user-level `~/.atomic/agent/mcp.json` and extension registrations—never from project `.atomic/mcp.json` or package manifests.
- Requires HTTPS, except HTTP on `localhost`, `127.0.0.1`, or `[::1]`.
- Sends tokens only to the configured origin (following up to 10 same-origin redirects and rejecting cross-origin redirects).

## Use MCP from the SDK

`createAgentSession()` enables built-in MCP support by default and loads servers from `mcp.json`, installed packages, and extensions.

The following example shows how to disable MCP, filter MCP tools, or register a dynamic server at runtime:

```typescript
import { createAgentSession, DefaultResourceLoader } from "@bastani/atomic";

// Disable built-in MCP support completely
const noMcp = await createAgentSession({
  builtins: { mcp: false },
});

// Allow only specific MCP tools, or exclude a server's tools
const filtered = await createAgentSession({
  tools: ["read", "codemode", "mcp__docs__*"],
  excludedTools: ["mcp__docs__delete_*"],
});

// Register an MCP server at runtime through an inline extension factory
const loader = new DefaultResourceLoader({
  extensionFactories: [
    (atomic) => {
      atomic.registerMcpServer("local-service", {
        url: "http://127.0.0.1:4321/mcp",
        exposure: "direct",
      });
    },
  ],
});
await loader.reload();

const { session } = await createAgentSession({ resourceLoader: loader });
```

Keep the following SDK behaviors in mind:

- **Tool filtering:** When `tools` is a non-empty allowlist with no `mcp__*` entry, MCP tools stay registered for `codemode` and `tool_search`. Adding any `mcp__*` entry switches MCP tools to explicit allowlisting. See [SDK tools](/sdk/reference#tools).
- **Dynamic registration:** Call [`atomic.registerMcpServer()`](/extensions/api-reference#atomic-registermcpserver-name-config) inside an inline extension factory when a server URL or port is computed at runtime.
- **Custom resource loaders:** Implement `getMcpServerContributions()` on a custom `ResourceLoader` to supply servers under your own trust policy. See [ResourceLoader](/sdk/reference#resourceloader).

## Supported capabilities and limits

Built-in MCP support covers the following scope and limits:

- **Configuration sources:** Atomic reads only `~/.atomic/agent/mcp.json`, trusted `.atomic/mcp.json`, and package or extension contributions. External MCP client config files and third-party credential stores aren't imported.
- **Transports and message limit:** Supports stdio and streamable HTTP with a 16 MiB maximum per MCP message or SSE event. Legacy SSE endpoints aren't supported.
- **Protocol features:** Atomic advertises MCP `roots` (the session working directory) and handles server `ping`, `notifications/tools/list_changed`, `notifications/message`, and progress notifications. MCP prompts, sampling, elicitation, and MCP Apps (`ui://`) rendering aren't supported.

## Troubleshooting

Use the following checks when an MCP server fails to connect or tools don't appear:

- **Inspect connection state and logs:** Run `/mcp` or `atomic mcp list` to view connection errors, available tools, and the tail of a failed stdio server's stderr. `~/.atomic/agent/mcp.log` records server-sent `notifications/message` log notifications (and CLI provider-token warnings), truncating entries at 64 KiB and rotating to `mcp.log.1` at 5 MiB—it doesn't log connection handshakes or raw JSON-RPC frames.
- **Reload after config edits:** Run `/reload` or restart Atomic after editing `mcp.json`. Run `/mcp reconnect <server>` to reconnect and refresh tools.
- **Missing tools:** Check both server-level `exposure` and per-tool `toolExposure`. The model can't call `hidden` tools; `codemode` and `deferred` tools need codemode or `tool_search` enabled.
- **OAuth redirect failures:** Verify `callbackPort` and `callbackUrl` match the registered redirect URI with no query string or fragment. Over SSH, paste the complete redirected URL into the waiting sign-in prompt.
- **Temporary authorization server outage:** Stored tokens stay intact and Atomic retries automatically; run `/mcp reconnect <server>` after the authorization server recovers. Atomic prompts you to sign in again only when the server rejects or revokes credentials.
- **Issuer mismatch:** Verify the authorization server's metadata and callback configuration before retrying instead of bypassing issuer validation.
- **`Sign in to MCP server "NAME" again`:** The MCP server names another authorization server than the one that issued your sign-in, or an older version of Atomic saved the sign-in. See [Sign in again after the authorization server changes](#sign-in-again-after-the-authorization-server-changes).
- **`Refusing to use OAuth endpoint`:** The authorization server uses HTTP on a host other than this machine. Ask the server's owner for an HTTPS endpoint, or set `oauth.authServerMetadataUrl` to an HTTPS metadata document.
- **Slow tool calls:** Increase `timeout` (in seconds). Server progress notifications reset this inactivity timer.

## Related docs

<Columns cols={2}>
  <Card title="Codemode" href="/codemode">
    Discover and call `codemode` and `deferred` MCP tools from JavaScript scripts.
  </Card>
  <Card title="CLI MCP commands" href="/reference/cli#mcp-commands">
    Reference for `atomic mcp` subcommands and `--no-mcp`.
  </Card>
  <Card title="Extensions API" href="/extensions/api-reference#atomic-registermcpserver-name-config">
    Register dynamic MCP servers at runtime with `atomic.registerMcpServer()`.
  </Card>
  <Card title="Subagent allowlists" href="/subagents/authoring#tool-and-mcp-allowlists">
    Grant `mcp:<server>` and `mcp:<server>/<tool>` access in custom subagents.
  </Card>
</Columns>
