---
title: "MCP servers"
sidebarTitle: "MCP servers"
description: "Configure stdio and streamable HTTP MCP servers, control tool exposure, read resources, and authenticate with OAuth or provider logins."
---

This guide and reference is for developers who connect external tools or data sources to Atomic. It tells you how to do these tasks:

- Configure [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers over standard input/output (stdio) or streamable HTTP.
- Control tool exposure.
- Read MCP resources.
- Authenticate with OAuth or provider logins.

The npm and standalone binary installations both include built-in MCP support. You do not need an extra extension. To call MCP tools in JavaScript scripts, see [Codemode](/codemode).

## Quick setup

Do these steps to add a local stdio server, and to make sure that Atomic connects to it:

<Steps>
  <Step title="Add a local stdio server">
    Run this command. It needs Node.js and `npx` on `PATH`:

    ```bash
    atomic mcp add filesystem -- \
      npx -y @modelcontextprotocol/server-filesystem .
    ```
  </Step>
  <Step title="Confirm the connection">
    List the configured MCP servers. Make sure that `filesystem` shows as connected, with its tools:

    ```bash
    atomic mcp list
    ```
  </Step>
  <Step title="Start Atomic">
    Start `atomic`, and run `/mcp` to examine connections and manage servers interactively.
  </Step>
</Steps>

To add a remote streamable HTTP server that authenticates with a bearer token from an environment variable, run this command:

```bash
atomic mcp add SERVER_NAME --url SERVER_URL --bearer-token-env-var TOKEN_ENV_VAR
```

Replace the following:

- `SERVER_NAME`: a short name for the server, such as `docs`.
- `SERVER_URL`: the streamable HTTP endpoint of the server, such as `https://example.com/mcp`.
- `TOKEN_ENV_VAR`: the environment variable that holds your bearer token, such as `DOCS_TOKEN`.

By default, CLI commands write the global configuration. To write `.atomic/mcp.json` in the current project, add `--local` or `-l`. Then start Atomic, and give [project trust](/security) before you use project servers. After you edit configuration files outside a session, run `/reload` or restart Atomic.

## Configure servers

Atomic reads global servers from `~/.atomic/agent/mcp.json`, and project servers from `.atomic/mcp.json`. `ATOMIC_CODING_AGENT_DIR` changes the location of the global file. Project configuration loads only after you give [project trust](/security). Both files use a top-level `mcpServers` object. Keep personal servers and credentials in `~/.atomic/agent/mcp.json`.

### Server names and overrides

Server names can contain letters, digits, `_`, and `-`. Do not use reserved JavaScript property names, such as `__proto__`, `constructor`, and `prototype`. `/mcp` refuses them when it updates settings. Names that are different only in `-` and `_` share the same tool namespace. Project overrides find global servers by the exact key name:

- A full project entry replaces a global entry with the exact same key name.
- A project entry without `command`, `url`, or `type` is a lightweight override. It can set only `enabled`, `exposure`, and `toolExposure` on a global server with the exact same key name. The global server keeps its `env`, `headers`, `auth`, and `oauth`. An entry can add a different field, such as `timeout` or `description`, or refer to a server that is not in `~/.atomic/agent/mcp.json`. Then Atomic reports a configuration error, and skips the entry.
- If `~/.atomic/agent/mcp.json` defines `dev-docs`, a project entry named `dev_docs` does not match as an override. If you define it as a full server, it fails as a namespace conflict. Atomic reports and skips entries that are not valid. It does not block other servers.

For example, to disable a global server in one project, add this entry to `.atomic/mcp.json`:

```json
{
  "mcpServers": {
    "internal-tools": { "enabled": false }
  }
}
```

### Stdio servers

Configure `command`, `args`, `env`, and `cwd`. `command` must be one executable, not a shell command string.

- A `command` with a path runs as written.
- For a bare command name, Atomic searches the absolute directories on `PATH` from `env`. On Windows, it first searches `cwd` when `cwd` is outside the project folder. The project folder counts only if `PATH` lists it.
- On Windows, variables in `env`, such as `PATH`, replace inherited variables without case sensitivity. This applies when Atomic finds `command`, and in the started server.
- A missing executable fails with `spawn COMMAND ENOENT`.
- Relative `cwd` values resolve against the session directory.

### Choose which variables local servers get

A stdio server gets your environment, as the shell that started Atomic has it. This includes API keys and tokens, such as `GITHUB_TOKEN`. Atomic always removes its own credentials:

- Its storage and snapshot credentials.
- Its engine and Intercom values.
- Anthropic workload identity.
- The variables that the `secrets` of a storage selection, or the `oauth.clientSecret` of a server, read.

The own `env` of the server applies after the inherited environment.

To give less, set the top-level `environmentPolicy` in `mcp.json`. It has the same fields as the [`shellEnvironmentPolicy` setting](/security#shell-environment). It applies to all stdio servers, also servers from packages and extensions. The following setting gives only the core variables of the platform, and the own `env` of each server. The core variables are `PATH`, `HOME`, `USER`, `SHELL`, `LANG`, `TMPDIR`, and similar variables, or their Windows equivalents:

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

A server that reads other variables from your environment must get them again. Use one of these methods:

- Set them in its `env`, for example `"AWS_PROFILE": "${AWS_PROFILE}"`.
- Keep `inherit` at `"all"`, and list all variables to give in `includeOnly`. `includeOnly` keeps only the names that match its patterns.

The `environmentPolicy` of a project can only make the global policy smaller. `.atomic/mcp.json` comes from the repository, and a different person possibly wrote it. For this reason, it cannot let a server get a variable that your global `~/.atomic/agent/mcp.json` excludes. Atomic applies the global `environmentPolicy` first, and the project policy second. As a result, a server gets a variable only when both policies permit it. The `set` of a project can still add fixed values.

These policies control only inherited environment variables. Atomic applies the own `env` block of a server after them, against your full environment. As a result, a server in a trusted project can still give a variable explicitly, for example `"GITHUB_TOKEN": "${GITHUB_TOKEN}"`. For example, use this global `~/.atomic/agent/mcp.json`:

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

Then a stdio server in that project gets `PATH`, but not `GITHUB_TOKEN`, because the global policy already removed it. The server gets `GITHUB_TOKEN` only if its own `env` sets it.

Atomic starts no stdio servers while it cannot know the policy of one of the files. This occurs when the `environmentPolicy` has the wrong shape, or when Atomic cannot read the file, parse it, or find a JSON object in it.

- A file whose only problem is its `mcpServers` list still applies its `environmentPolicy`.
- In all cases, `/mcp` names the file and the problem.
- A file in a folder that Atomic is not allowed to open counts as unreadable. Atomic skips a missing file.

After you change `mcp.json`, run `/reload`.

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

The interpolation rules are different for each configuration field. The following table shows the supported syntax and the escape rules for each group of fields:

| Fields | Supported syntax | Escaping and caveats |
| --- | --- | --- |
| `url` | `${NAME}`, `$env:NAME` | Resolved in memory before URL validation. Atomic does not write the configuration files again. Does not support unbraced `$NAME`, `!command`, or `$$` escapes. |
| `env`, `headers`, `oauth.clientSecret` | `${NAME}`, unbraced `$NAME`, full-value `!command` (such as `"!echo Bearer $(gh auth token)"`) | Escape a literal `$` as `$$`, and a literal leading `!` as `$!`. Unbraced `$NAME` interpolates automatically. As a result, secrets that contain `$word` expand or fail, unless you escape them as `$$word`. On failure, Atomic never shows `!command` text. `${NAME}` reports the name of the unset variable. Unbraced `$NAME` reports the name only when it looks like a POSIX variable name, so that literal parts of secrets do not leak. |
| `command`, `args`, `cwd` | Leading `~`, `~/`, and on Windows `~\` | Expands to your home directory. Does not interpolate environment variables or `!command`. |
| `oauth.clientId`, `oauth.scope`, `oauth.callbackUrl`, `oauth.authServerMetadataUrl` | Literal strings only | No environment variable, `!command`, or `~` expansion. |

<Warning>
Use `!command` only in MCP configuration that you trust. Each `!command` runs without a cache on each connect or refresh. A `!command` in `headers` also runs again after the server answers `401`. It has a 10-second timeout and a 1 MiB stdout limit. Atomic discards stderr.
</Warning>

#### Rotate a header credential

Atomic reads `${NAME}` and `$NAME` in `headers` again for each request to a streamable HTTP server. As a result, a bearer token that expires can rotate without a new connection. Update the environment variable, and the next request sends the new value.

- An extension that registers the server can set the variable itself, for example `process.env.DOCS_TOKEN = token`. It does not have to call `registerMcpServer()` again.
- If the variable becomes unset during the session, Atomic continues to send the last value that it read until the server connects again. A new connection fails while the variable is unset.
- `!command` values run when the server connects, not for each request.

A server can set `Authorization` in its `headers`, or use `auth.provider`. When such a server answers `401`, Atomic does these steps:

1. It reads the variables again.
2. If that changes no header, it runs the `!command` values in `headers` again. It does this one time for all the requests that the server refused at that time. A command that fails keeps its last value.
3. If a header changed, Atomic sends the request one more time.
4. If no header changed, or the server also refuses the new header, the request fails with `MCP server requires authentication`. With `auth.provider`, Atomic asks for the provider login.

Atomic tries a request again a maximum of one time after a `401`. It keeps old and new header values out of error messages and `mcp.log`.

<Warning>
Environment variables go to all processes that Atomic starts, also commands that the agent runs with the `bash` tool. As a result, the model can read a token in an environment variable, for example with `printenv`. To keep a token out of child environments, let a `!command` print it, such as `"Authorization": "!echo Bearer $(my-token-helper)"`. Atomic runs the command when it connects and after a `401`, and keeps its output in memory.
</Warning>

### Shared transport fields

These optional fields apply to stdio servers and to streamable HTTP servers:

- `timeout`: the inactivity timeout for each request, in seconds (default `60`). Server progress notifications reset this timer. It is not a deadline for the full execution.
- `enabled`: set it to `false` to keep a server configured, but not connected.
- `exposure` and `toolExposure`: control how tools go to the model.
- `description`: a short summary for the system prompt of the model, tool search, and `describeNamespace()`. Without it, Atomic uses the first line of the instructions of the server after it connects.
- `type`: optional. `command` selects stdio, and `url` selects streamable HTTP. When `type` is present, it must be `stdio`, `http`, or `streamable-http`. Atomic does not support legacy Server-Sent Events (SSE) endpoints. Use the streamable HTTP endpoint of the server, usually `/mcp` instead of `/sse`.

### Servers from packages and extensions

Installed [packages](/packages/authoring#mcp-servers) and [extensions](/extensions/api-reference#atomic-registermcpserver-name-config) can add MCP servers with the same configuration shape. Atomic checks each added server as it checks `mcp.json`. When it refuses one, it reports a configuration error, and does not start it. Servers in configuration files have priority over servers from packages or extensions with the same normalized name. Project packages load only after you give project trust.

An extension can call a tool of a server that it registered, or that its package declares, with [`atomic.callMcpTool()`](/extensions/api-reference#atomic-callmcptool-server-tool-args-options). The call uses the connection of the session, with the own headers or OAuth sign-in of the server. An extension never calls a server that you configured in `mcp.json` in this way, unless you give access. This also applies when your server replaces the server of a package with the same name.

### Let an extension call a server you configured

By default, no extension can call a server that `mcp.json` defines, because the entry holds your own configuration and credentials. To let one extension package call specific servers, add `extensionAccess` to the global `~/.atomic/agent/mcp.json`. It maps a package to the servers that the package can call. Write the package exactly as `atomic list` shows it in `User packages`. This is its entry in `packages` of your user settings, with a version or ref if it has one. For example, for a package that you installed with `atomic install npm:@example/docs-tools`:

```json
{
  "extensionAccess": { "npm:@example/docs-tools": ["docs"] },
  "mcpServers": {
    "docs": { "url": "https://docs.example.com/mcp" }
  }
}
```

A grant names the source that the package was installed from, not the `name` in its `package.json`. All packages can claim a name. These limits prevent a repository from giving access to your servers:

- Only a package that your user settings install can get access. Atomic refuses a package that the settings of a project install, also from the same source.
- Only an entry of the global `mcp.json` can be granted. When the `.atomic/mcp.json` of a trusted project defines its own server with that name, Atomic refuses the call. A project override that only enables or disables the server, or changes its exposure, keeps your entry. The grant then still applies.
- Project `.atomic/mcp.json` files cannot set `extensionAccess`.

The way the model uses the servers does not change. `atomic mcp list` and the page of the server in `/mcp` show the `packages` entries that each server is granted to. The message of a refused call gives the exact `extensionAccess` entry to add.

`/mcp` shows the source of each server.

- Changes to the enabled state and the exposure of servers in configuration files are saved to `mcp.json`. Atomic keeps the formatting and unrelated settings. When a full entry goes back to the defaults `enabled: true` or `exposure: "codemode"`, Atomic removes those default keys on disk. Project overrides keep explicit keys.
- In a trusted project, **Enable in this project** and **Disable in this project** create or update a project override for a user-level server. `atomic mcp list` shows the override.
- Changes to servers that extensions add apply only to the current session.

## Manage servers

To open the interactive server manager, run `/mcp` in Atomic. It shows the connection state, tool count, exposure, and source, also while startup connections are not complete.

Select a server to do these actions:

- Examine tools and details.
- Sign in or sign out.
- Connect again.
- Enable or disable it.
- Change the exposure. The `/mcp` exposure picker offers `codemode`, `deferred`, and `direct`. To set `hidden`, edit `mcp.json`.

Servers that need attention are first. Enable, disable, and connect-again actions run in the background, and the manager updates live. Press `↑` and `↓` to move, `Enter` to open, and `Esc` to go back. To filter long lists, type.

The following table shows all `/mcp` slash commands:

| Command | Action |
| --- | --- |
| `/mcp` | Opens the manager in the terminal user interface (TUI), or shows the status outside the TUI. |
| `/mcp login [SERVER_NAME]` | Signs in with OAuth. |
| `/mcp logout [SERVER_NAME]` | Revokes the OAuth sign-in at the authorization server when it offers revocation. Then it removes the stored credentials. See [Sign out of an MCP server](#sign-out-of-an-mcp-server). |
| `/mcp reconnect [SERVER_NAME]` | Connects a server again, and refreshes its tools. |

Tab completion suggests subcommands and applicable server names. When you do not give `SERVER_NAME`, Atomic automatically selects the only applicable server, or asks you to select one. `/mcp login` needs an interactive UI. Before unattended runs, run `atomic mcp login` in your shell.

### Connection lifecycle, retries, and resume

Atomic manages MCP connections at startup, during temporary failures, when a server is replaced, and on session resume:

- **Background startup:** Enabled servers connect in the background at startup. The first prompt waits a maximum of 10 seconds for servers with `direct` tools. Codemode, `tool_search`, and resource calls wait for the servers that they need.
- **Automatic retries and session recovery:**
  - Streamable HTTP connections try temporary failures again two times, after 250 ms and 1,000 ms. Temporary failures are `408`, `429`, `5xx` except `501`, network errors, and temporary OAuth failures.
  - Read-only resource calls try again one time, after 250 ms.
  - Tool calls never try again automatically. The exception is one retry after a `401`, when a new resolution of the headers changed them. See [Rotate a header credential](#rotate-a-header-credential).
  - Dropped connections connect again on the next call. Expired HTTP sessions initialize again one time, automatically. Tool list changes that the server announces apply automatically.
- **Replaced servers:**
  - An extension can register a server again with the same name. Then Atomic closes the old connection, and hides its tools until the new server connects and lists its tools. Calls that start after the replacement never go to the old server. They run on the new server after it connects, or they fail with a report that the server is starting.
  - Tools that the server lists again with the same exposure keep their earlier activation. This also applies during a run, so disabled tools stay off. Atomic does not enable again the tools whose exposure changed.
  - Removed tools disappear. New tools activate normally. Tools also get their earlier activation back after temporary unlisted states, `/mcp` disable and enable cycles, or `/mcp reconnect`.
- **Session resume:** MCP tools that the session used before stay available, and keep their summaries, while servers connect again. This applies while the server stays defined in the same scope. It must keep the same command and `cwd`, or the same URL scheme, host, port, and path. Argument and query changes do not cancel this.
  - Calls wait for the new connection, and run only if the tool still exists.
  - On the next turn, Atomic updates the tools of servers that fail to connect again, that need a sign-in, or that removed the tools.

### Shell commands

`list`, `login`, and `logout` see the servers that a session starts with: the servers of `mcp.json`, and the servers that installed packages declare. `add` and `remove` change only `mcp.json`. The commands do not run extensions. For this reason, they do not see servers that an extension registers while a session runs. See [MCP CLI commands](/reference/cli#mcp-commands).

This usage syntax shows all `atomic mcp` subcommands. It agrees with `atomic mcp --help`:

```bash
atomic mcp add SERVER_NAME [options] -- COMMAND [ARGS...]
atomic mcp add SERVER_NAME [options] --url SERVER_URL
atomic mcp remove SERVER_NAME [-l]
atomic mcp list [--json]
atomic mcp login SERVER_NAME [-l] [--timeout SECONDS]
atomic mcp logout SERVER_NAME [-l]
```

Use these options with `atomic mcp`:

- `add` replaces an existing entry with the same name. To edit `.atomic/mcp.json`, add `--local` (`-l`) to `add` and `remove`. With `-l`, `login` and `logout` need a server that the project defines. Without `-l`, they search both files.
- Transport options:
  - For stdio servers, use `--env KEY=VALUE` (repeatable) and `--cwd DIR`.
  - For HTTP servers, use `--header KEY=VALUE` (repeatable), `--bearer-token-env-var VAR_NAME`, `--oauth-client-id CLIENT_ID`, `--oauth-client-secret CLIENT_SECRET`, `--oauth-callback-port PORT`, `--oauth-client-name CLIENT_NAME`, or `--oauth-scope SCOPES`.
  - Both transports accept `--exposure MODE`, `--tool-exposure TOOL=MODE` (repeatable), and `--description DESCRIPTION`.
- For options that have no CLI flags, edit `mcp.json` directly. These are `timeout`, `enabled`, `autoEnableCodemode`, `auth.provider`, `oauth.callbackUrl`, `oauth.authServerMetadataUrl`, and, only in the global `mcp.json`, `extensionAccess`.
  - `--help` or `-h` after `--`, for example `atomic mcp add srv -- cmd --help`, or as a flag value, goes to the command. It does not show MCP help.
  - For the full usage, run `atomic mcp --help`.
- `list` connects to enabled servers, and reports the state, tools, and errors. It exits with `1` on a configuration that is not valid, or when an enabled server is disconnected.
  - A server that a package declares shows `package` as its scope, and a `from package` line with the entry of the package in `packages`.
  - `list` reads the packages that are already installed. It never installs a missing package.
  - Atomic skips an untrusted `.atomic/mcp.json` with a note. This does not make `list` exit with a nonzero code.
  - For output that programs can read, add `--json`.
  - Servers that offer resources show `offers resources` instead of counts (`resources: true` in `--json` output). To list resources when you need them, use the resource tools that follow.
- By default, `login` times out after 300 seconds. `--timeout` limits the full sign-in flow, also the authorization-server requests. It does not change MCP request timeouts.
  - Running sessions get new credentials on their next turn.
  - For a server that a package declares, `login` asks for the `oauth.scope` of the package manifest, as a sign-in in a session does.
- `remove` refuses a server that a package declares, because `mcp.json` does not hold it. To stop the use of such a server, do one of these steps:
  - Remove its package with `atomic remove PACKAGE_SOURCE`. For a project package, add `-l`.
  - Add a server with the same name to `mcp.json`. It replaces the server of the package.

## Find and call tools

MCP tools register as `mcp__SERVER__TOOL`, with punctuation replaced by `_`. Atomic shortens names longer than 64 characters, or names that collide after normalization. The shortened names have a maximum of 64 characters, with an 8-hex SHA-256 hash suffix (`_xxxxxxxx`). Always use the names that discovery returns. Do not make them manually.

### Control tool exposure

The following table shows each exposure mode, and how it shows MCP tools to the model:

| Exposure | Behavior |
| --- | --- |
| `codemode` (default) | [Codemode](/codemode) scripts can call the tools. Atomic does not declare them directly to the model, or list them in the inline catalog of codemode. To find them, use `await searchTools()`, `await describeTool()`, or `ALL_TOOLS`. |
| `deferred` | Not declared until [`tool_search`](/tools#tool_search) activates the matching tools for the next model turn. |
| `direct` | Declared as a built-in tool. Codemode can also call the tools. |
| `hidden` | Not declared to the model. Codemode and `tool_search` cannot get to the tools. An extension that has permission to call the server can still call these tools with [`atomic.callMcpTool()`](/extensions/api-reference#atomic-callmcptool-server-tool-args-options). |

Atomic accepts `codemode-deferred` as an alias for `codemode`.

- Atomic automatically activates `codemode` for codemode servers, and `tool_search` for deferred servers. In subagents, `autoEnableCodemode` is always `false`.
- An explicit `-codemode` in `defaultTools` or `--tools` has priority, so MCP keeps codemode off. If `defaultTools` only does not include `codemode`, MCP can still activate it.
- To disable automatic codemode activation without a change to the usual defaults, set `"autoEnableCodemode": false` next to `mcpServers`. A project setting overrides the global setting in `~/.atomic/agent/mcp.json`.

`toolExposure` overrides the exposure for individual tools.

- Keys match the original tool name of the server, before Atomic adds the `mcp__SERVER__` prefix. The match is case-sensitive.
- `*` is the only wildcard. `?`, `[...]`, and regex syntax match literally.
- Exact matches have priority. Then wildcard patterns apply in JSON key order. The first match applies.

The following example makes one GitHub MCP tool directly available, puts read tools in codemode, and hides tools that delete data:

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

You can get to `codemode` and `deferred` tools through both discovery mechanisms. Atomic adds a short summary of the connected servers to the system prompt of the model. The summary has a maximum of 250 characters for each server, and 4,096 characters in total. Scripts can read the full server instructions and tool lists with `await describeNamespace("mcp__github")`.

`--tools` keeps MCP tools, unless an entry starts with `mcp__`.

- For example, with `atomic --tools read,codemode`, codemode scripts can still call `codemode` and `deferred` MCP tools that are not hidden. Unmatched `direct` tools stay registered, but inactive.
- To load unmatched tools that are not direct, include `tool_search`. You can also filter explicitly with patterns, such as `atomic --tools read,codemode,'mcp__docs__*'`.
- `--exclude-tools` accepts the same `*` patterns. It also applies to MCP resource tools.

To disable built-in MCP support for one run, use `--no-mcp`. Then no built-in servers connect, no MCP tools load, and `/mcp` does not register. A custom replacement extension is not affected.

- `--no-extensions` keeps built-in MCP support. Servers from your `mcp.json` files still connect. Packages that the flag excludes add no servers.
- `--no-builtin-extensions` also removes built-in MCP support, unless `-e builtin:mcp` names it.

For output, codemode scripts get the complete MCP result, with no truncation: `content`, `structuredContent`, and `isError`, with `_meta` removed. For direct model calls, Atomic truncates text of more than 20 KiB (20,480 bytes) in the middle. It keeps the start and the end, and saves the full text to a temporary file. The result shows the path of the file. All MCP calls use the tool pipeline of Atomic, also permission hooks.

## Use resources

When a connected server offers resources, Atomic registers three tools:

- `list_mcp_resources`: lists resources. To get one page from one server, give `server`, and `cursor` for the next page. Without `server`, it automatically reads all pages of all servers. `cursor` without `server` fails with an error.
- `list_mcp_resource_templates`: lists URI templates, with the same `server` and `cursor` pagination rules.
- `read_mcp_resource`: reads a resource by `server` and `uri`. Text, images, and binary blobs with text MIME types (`text/*`, `application/json`, `*+json`, `*+xml`) go directly to the model. Atomic saves other binary content to a temporary file.

These tools apply to enabled resource servers that are not hidden. They use the same 20 KiB text truncation for direct calls. They get the widest exposure of those servers (`direct` > `codemode` > `deferred` > `hidden`). Resource links in tool results identify the server and `read_mcp_resource`.

Atomic does not include MCP Apps resources (`ui://` URIs or `text/html;profile=mcp-app`), because Atomic does not show interactive web UIs in the terminal.

## Authentication

OAuth applies to HTTP servers that do not set an `Authorization` header or `auth.provider`.

Do these steps to sign in to an MCP server that OAuth protects:

<Steps>
  <Step title="Configure the server URL">
    Add the `url` of the server in `mcp.json` or with `atomic mcp add`. If you use a pre-registered client, also add the optional `oauth` settings.
  </Step>
  <Step title="Start sign-in">
    Run `/mcp login SERVER_NAME` in Atomic, or select **Sign in** in `/mcp`. Before unattended runs, run `atomic mcp login SERVER_NAME` in your shell. Atomic opens the authorization page in your browser, and shows a URL that you can click.
  </Step>
  <Step title="Complete browser or headless redirect">
    Approve the access in your browser. If your browser runs on a different machine, paste the full redirected URL into the sign-in prompt. To cancel at any step, press `Esc`. Atomic exchanges the code, saves the token, and connects the server again.
  </Step>
  <Step title="Confirm the connection">
    Run `/mcp` in Atomic, or `atomic mcp list` in your shell. Make sure that the server reports as connected.
  </Step>
</Steps>

Atomic does these actions for OAuth:

- It registers dynamic OAuth clients as `atomic`.
- It stores tokens in `~/.atomic/agent/mcp-auth.json`.
- It refreshes tokens 30 seconds before they expire, with a refresh lock across processes.
- It connects the server again after sign-in.

To sign out, see [Sign out of an MCP server](#sign-out-of-an-mcp-server).

Each saved sign-in records its source: the issuer of the authorization server, its token endpoint, and the protected resource that it was granted for. Atomic sends the saved client registration and refresh token only to that token endpoint.

The key of the credentials is the normalized server name (`-` replaced with `_`) and the normalized URL. Two entries for the same URL with different normalized names sign in independently. Entries with the same normalized name and URL across the global and project `mcp.json` files share one sign-in.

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
- `EXAMPLE_SECRET`: the environment variable that contains your OAuth client secret.

Configure the pre-registered OAuth fields in these ways:

- `clientSecret`: optional. It supports `${NAME}`, `$NAME`, and `!command` expansion. Escape a literal `$` as `$$`.
  - The authorization server can take the client secret in an HTTP `Basic` header (`client_secret_basic`). Then Atomic form-encodes `clientId` and `clientSecret` before it joins them, as [RFC 6749 §2.3.1](https://www.rfc-editor.org/rfc/rfc6749#section-2.3.1) requires.
  - A value can hold a character that the encoding changes, such as `:`, `+`, `&`, `=`, `/`, or a space. If the server then answers `invalid_client`, Atomic sends that request one more time, with the values as you set them. This is for servers that do not decode them.
- `callbackPort`: an integer from `1` to `65535`. Atomic uses `http://127.0.0.1:PORT/callback`.
- `callbackUrl`: a different registered redirect URI. It must be HTTP on `localhost`, `127.0.0.1`, or `[::1]`, with no `?` query string or `#` fragment. If `callbackUrl` has no port, Atomic adds `callbackPort`, or selects a free port. If both have ports, they must match.
- `oauth.clientName`: use it when a server needs a specific name for dynamic client registration. After you change it, sign out before you sign in again.
- `oauth.scope`: use it when a server does not announce the necessary scopes. Later scope requests merge with it.

### Sign out of an MCP server

A sign-out also revokes the sign-in at the authorization server, when that server offers token revocation (RFC 7009). Then the refresh token stops working there. The access token also stops working when the server revokes access tokens.

To sign out of an MCP server, do these steps:

1. Run `/mcp logout SERVER_NAME` in Atomic, select **Sign out** for the server in `/mcp`, or run `atomic mcp logout SERVER_NAME` in your shell.
2. Read the message. Atomic deletes the stored credentials. Then it revokes the refresh token, and then the access token. It revokes them only under these conditions:
   - At the authorization server that issued them.
   - At the revocation endpoint that the own metadata of that server names. When the server publishes no metadata, Atomic uses the endpoint that its metadata named when you signed in.
   - With the OAuth client that they were issued to.

   A successful sign-out shows this message:

   ```text
   Signed out of MCP server "example" and revoked its sign-in at https://auth.example.com.
   ```

Atomic deletes the stored credentials in all cases. When it cannot revoke the sign-in, the message tells you why. Then the sign-in can stay valid at the authorization server until it expires:

| Message says | What happened | What you can do |
| --- | --- | --- |
| `doesn't offer token revocation` | The authorization server's metadata advertises no `revocation_endpoint`. | Revoke Atomic's access in your account settings at the authorization server. |
| `revoked its refresh token` and `may keep working until it expires` | The authorization server revoked the refresh token but does not revoke access tokens, so the last access token might work until it expires. | Wait for the access token to expire, or revoke Atomic's access in your account settings at the authorization server. |
| `didn't revoke the sign-in (REASON)` | The revocation request failed, for example with an HTTP error, a timeout, or a redirect, which Atomic does not follow. | Revoke Atomic's access in your account settings at the authorization server. |
| `now names another token endpoint (NEW)` | The authorization server's metadata no longer names the token endpoint that issued the sign-in, so Atomic sent the tokens nowhere. | Revoke Atomic's access in your account settings at the authorization server. |
| `can't confirm that the OAuth client set for this server is the one the sign-in was issued to` | The server is set up with `oauth.clientId`, and it now names another client than the one the sign-in was issued to, so Atomic sent the tokens nowhere. A sign-in that registered its own client is revoked with that client, whatever `oauth.clientId` says now. | Revoke Atomic's access in your account settings at the authorization server. |
| `An older version of Atomic saved this sign-in` | The sign-in does not record which authorization server issued it, so Atomic sent it nowhere. | Revoke Atomic's access in your account settings with the server's provider. |

Atomic deletes the stored credentials before the first revocation request. As a result, nothing stays stored on this machine when you stop a sign-out, for example with `Ctrl+C`, or when a revocation endpoint never answers. Each revocation request stops after 15 seconds.

- `atomic mcp logout` exits with `0` after Atomic deletes the stored credentials. It shows these warnings on standard error.
- A metadata document that you set in `oauth.authServerMetadataUrl` after you signed in does not decide where Atomic revokes the sign-in. This also applies after Atomic used it for a refresh.

Make sure that `atomic mcp list` shows the server as `needs sign-in`.

### Sign in again after the authorization server changes

Atomic asks you to sign in to an MCP server again when it cannot send your saved sign-in safely. The message tells you why. In these cases, Atomic removes the saved client registration and tokens, and sends them to no location:

- The MCP server names a different authorization server, token endpoint, or protected resource than the one that issued your saved sign-in. The message names the old and the new server:

  ```text
  Sign in to MCP server "example" again: its OAuth authorization server changed from https://auth.example.com to https://login.example.net, and Atomic removed the saved sign-in without sending it there. Run `/mcp login example`
  ```

- An older version of Atomic saved the sign-in, so the sign-in does not record the authorization server that issued it. Atomic asks one time for each server, when the saved access token needs a refresh:

  ```text
  Sign in to MCP server "example" again: Atomic now remembers which authorization server issued each sign-in, and this one was saved by an older version. Run `/mcp login example`
  ```

`/mcp`, `atomic mcp list`, and `atomic mcp login` show the same reason until you sign in again.

To sign in to the new authorization server, do these steps:

1. If the message names a new authorization server, make sure that you trust it. For example, make sure that the provider of the MCP server documents it. If you do not trust it, do not sign in. Speak to the owner of the MCP server.
2. Run `/mcp login SERVER_NAME` in Atomic, or `atomic mcp login SERVER_NAME` in your shell. Atomic opens the sign-in page of the new server in your browser.
3. Approve the access in your browser.

Make sure that `atomic mcp list` reports the server as connected. The new sign-in records its authorization server. As a result, later refreshes need no other sign-in, until the server names a different one.

A client ID and secret that you set in `oauth` go to the authorization server that the MCP server names when you sign in. To always use one authorization server, set `oauth.authServerMetadataUrl`, as the next section shows.

### Override OAuth authorization server discovery

If an MCP server announces the wrong authorization server, or no authorization server, set `oauth.authServerMetadataUrl` to a trusted OAuth 2.0 or OpenID Connect metadata document:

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

Atomic uses that document instead of discovery, and trusts its configured issuer. Set it only to a metadata URL that you trust. The URL must use HTTPS. The exception is HTTP on `localhost`, `127.0.0.1`, or `[::1]`.

### OAuth security and redirect rules

Atomic applies these OAuth protections:

- Treat authorization and redirect URLs as sensitive. Authorization-server metadata and token requests time out after 15 seconds.
- When you paste a redirect URL manually, do not change its scheme, host, port, and path. Atomic refuses URLs that do not match the redirect URI of the active sign-in, also when the authorization code and state are valid.
- Before Atomic exchanges the code, it refuses authorization responses whose `iss` parameter names a different issuer. When the server announces support for the issuer parameter, Atomic needs `iss`.
- Atomic refuses authorization server metadata whose `issuer` is different from the issuer that Atomic found it from.
- Atomic sends a saved client registration or refresh token only to the token endpoint that issued it. It sends the authorization code of a sign-in only to the token endpoint that the sign-in started with.
  - The authorization server, its token endpoint, or the protected resource can change. Or a saved sign-in can have no record of its source. Then Atomic removes the sign-in without sending it, and asks you to sign in again. See [Sign in again after the authorization server changes](#sign-in-again-after-the-authorization-server-changes).
- Each sign-in finds the authorization server again. As a result, you sign in where the MCP server points now.
- Token, revocation, and registration requests never follow redirects.
  - If a token endpoint answers with a redirect, the refresh or sign-in fails. Your saved tokens stay. The error names only the origin that the redirect pointed to.
  - Authorization metadata follows redirects only in the origin that Atomic requested it from.
- Authorization server issuers, metadata documents, and authorization, token, and registration endpoints must use HTTPS. The exception is HTTP on `localhost`, `127.0.0.1`, or `[::1]`.
- An empty refresh token never overwrites a stored refresh token. A missing or null `expires_in` does not make the access token expire immediately.

### Authenticate with a provider login

An HTTP server can use an active Atomic provider login token instead of MCP OAuth.

The following example uses your `openrouter` provider token for an MCP gateway:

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

Atomic reads the active provider token on each request. It never copies it into `mcp-auth.json`. If the token is missing or the server refuses it, run `/login PROVIDER`, and try again. `atomic mcp list` also sends and refreshes provider logins. To manage them from the shell, use `atomic auth login PROVIDER` and `atomic auth logout PROVIDER`.

Provider-token authentication applies three safeguards:

- Atomic accepts it only from the user-level `~/.atomic/agent/mcp.json` and from extension registrations. It never accepts it from a project `.atomic/mcp.json` or from package manifests.
- It needs HTTPS. The exception is HTTP on `localhost`, `127.0.0.1`, or `[::1]`.
- It sends tokens only to the configured origin. It follows a maximum of 10 redirects in the same origin, and refuses redirects to a different origin.

## Use MCP from the SDK

By default, `createAgentSession()` enables built-in MCP support. It loads servers from `mcp.json`, installed packages, and extensions.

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

Know these SDK behaviors:

- **Tool filtering:** When `tools` is an allowlist that is not empty and has no `mcp__*` entry, MCP tools stay registered for `codemode` and `tool_search`. When you add an `mcp__*` entry, MCP tools change to explicit allowlisting. See [SDK tools](/sdk/reference#tools).
- **Dynamic registration:** When your program calculates a server URL or port at runtime, call [`atomic.registerMcpServer()`](/extensions/api-reference#atomic-registermcpserver-name-config) in an inline extension factory.
- **Custom resource loaders:** To supply servers under your own trust policy, write `getMcpServerContributions()` on a custom `ResourceLoader`. See [ResourceLoader](/sdk/reference#resourceloader).

## Supported capabilities and limits

Built-in MCP support has this scope and these limits:

- **Configuration sources:** Atomic reads only `~/.atomic/agent/mcp.json`, a trusted `.atomic/mcp.json`, and servers from packages or extensions. It does not import configuration files of external MCP clients, or third-party credential stores.
- **Transports and message limit:** Supports stdio and streamable HTTP, with a maximum of 16 MiB for each MCP message or SSE event. Atomic does not support legacy SSE endpoints.
- **Protocol features:** Atomic announces MCP `roots` (the working directory of the session). It manages server `ping`, `notifications/tools/list_changed`, `notifications/message`, and progress notifications. Atomic does not support MCP prompts, sampling, elicitation, or MCP Apps (`ui://`) rendering.

## Troubleshoot MCP servers {#troubleshooting}

Use these checks when an MCP server does not connect, or when tools do not show:

- **Examine the connection state and logs:** Run `/mcp` or `atomic mcp list` to see connection errors, available tools, and the last part of the stderr of a failed stdio server.
  - `~/.atomic/agent/mcp.log` records the `notifications/message` log notifications that servers send, and CLI provider-token warnings.
  - It truncates entries at 64 KiB, and rotates to `mcp.log.1` at 5 MiB.
  - It does not log connection handshakes or raw JSON-RPC frames.
- **Reload after configuration edits:** After you edit `mcp.json`, run `/reload` or restart Atomic. To connect again and refresh tools, run `/mcp reconnect SERVER_NAME`.
- **Missing tools:** Examine the server-level `exposure` and the `toolExposure` of each tool. The model cannot call `hidden` tools. `codemode` and `deferred` tools need codemode or `tool_search` enabled.
- **OAuth redirect failures:** Make sure that `callbackPort` and `callbackUrl` match the registered redirect URI, with no query string or fragment. Over SSH, paste the complete redirected URL into the sign-in prompt.
- **Temporary outage of the authorization server:** Stored tokens do not change, and Atomic tries again automatically. After the authorization server recovers, run `/mcp reconnect SERVER_NAME`. Atomic asks you to sign in again only when the server refuses or revokes the credentials.
- **Issuer mismatch:** Before you try again, verify the metadata of the authorization server and the callback configuration. Do not skip issuer validation.
- **`Sign in to MCP server "NAME" again`:** The MCP server names a different authorization server than the one that issued your sign-in, or an older version of Atomic saved the sign-in. See [Sign in again after the authorization server changes](#sign-in-again-after-the-authorization-server-changes).
- **`Refusing to use OAuth endpoint`:** The authorization server uses HTTP on a host that is not this machine. Ask the owner of the server for an HTTPS endpoint, or set `oauth.authServerMetadataUrl` to an HTTPS metadata document.
- **Slow tool calls:** Increase `timeout`, in seconds. Server progress notifications reset this inactivity timer.

## Related docs

<Columns cols={2}>
  <Card title="Codemode" href="/codemode">
    Find and call `codemode` and `deferred` MCP tools from JavaScript scripts.
  </Card>
  <Card title="CLI MCP commands" href="/reference/cli#mcp-commands">
    The reference for `atomic mcp` subcommands and `--no-mcp`.
  </Card>
  <Card title="Extensions API" href="/extensions/api-reference#atomic-registermcpserver-name-config">
    Register dynamic MCP servers at runtime with `atomic.registerMcpServer()`.
  </Card>
  <Card title="Subagent allowlists" href="/subagents/authoring#tool-and-mcp-allowlists">
    Select tools for fresh subagents with `mcp:SERVER` or `mcp:SERVER/TOOL`.
  </Card>
</Columns>
