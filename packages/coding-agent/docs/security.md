---
title: "Manage security and project trust"
sidebarTitle: "Security and project trust"
description: "Configure project trust, restrict tools, choose the variables shell commands get, understand local security boundaries, and safely export credentials."
---

Use this guide to understand Atomic's local trust boundary, configure project trust, restrict enabled tools, choose which environment variables shell commands get, review built-in data and network guardrails, and export credentials safely for scripts. To isolate Atomic inside a container, micro-VM, or managed sandbox, see [Run Atomic in containers](/containerization).

Atomic is a local coding agent. It runs with the permissions of the OS user account that starts it and treats files writable by that user as inside the same local trust boundary.

## Project trust {#project-trust}

Project trust controls whether Atomic loads project-local settings, instructions, resources, packages, and extensions before work begins. It isn't a sandbox and doesn't limit what tools can do after a session starts.

Atomic treats a folder as having trust-gated inputs when it finds any of the following from the current working directory:

- Any of these 11 entries inside `.atomic/` or legacy `.pi/` in the current directory: `settings.json`, `extensions`, `skills`, `prompts`, `themes`, `workflows`, `agents`, `mcp.json`, `blueprint.yaml`, `SYSTEM.md`, or `APPEND_SYSTEM.md`. An empty `.atomic/` directory, or one containing only state such as `.atomic/todos`, doesn't trigger project trust.
- Project instruction files in the current directory or an ancestor directory: `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD`.
- `.agents/skills` in the current directory or an ancestor directory. `~/.agents/skills` in your home directory is always treated as a trusted user resource and never triggers project trust.
- At the nearest ancestor project root (any ancestor containing `.atomic/`, `.pi/`, or `.agents/`), any `.agents/` directory, `.atomic/agents`, `.pi/agents`, `.atomic/settings.json`, or `.pi/settings.json`. Your home directory is never treated as an ancestor project root for these checks.

### How decisions are stored and prompted

Saved decisions live in `~/.atomic/agent/trust.json`, keyed by canonical directory path mapped to `true` or `false`. Atomic checks `trust.json` from the current directory upward and applies the closest saved decision ahead of global defaults. A saved `false` entry for the current folder or an ancestor still marks the folder untrusted even when no trust-gated files are present.

Atomic saves `trust.json` safely across concurrent sessions and follows symlinks. On Windows, saved paths match case-insensitively and saving removes duplicate entries with different casing. If `trust.json` contains malformed JSON or invalid values, Atomic warns once and treats it as empty until the next save. If permissions prevent reading the file, saving fails instead of overwriting it.

When no saved decision matches and the folder has trust-gated inputs, Atomic checks global `defaultProjectTrust` in `~/.atomic/agent/settings.json` (`"ask"`, `"always"`, or `"never"`; default `"ask"`). `defaultProjectTrust` is global-only: Atomic ignores it in project `.atomic/settings.json` and falls back to `"ask"` if the global value is invalid or unreadable.

In an interactive session with `defaultProjectTrust: "ask"`, Atomic opens a trust prompt with five options (four at the filesystem root):

- **Trust**
- **Trust parent folder (`<path>`)**
- **Trust (this session only)**
- **Do not trust**
- **Do not trust (this session only)** (selected by default)

Choosing **Trust parent folder** saves `true` for the parent directory and removes any saved entry for the current directory so it inherits from the parent. Pressing `Esc` cancels the prompt and leaves the folder untrusted for this session only without writing to `trust.json`.

<Note>
Use `↑`/`↓` and `Enter` to confirm. If you typed or pasted text before or while the prompt opened, `Enter` is disarmed so it adds a newline to your draft instead of confirming trust by accident—press `↑` or `↓` once to arm `Enter`.

Run `/trust` at any time to save a persistent choice, then **restart Atomic** for the choice to take effect (`/reload` doesn't re-evaluate a newly saved `/trust` decision). To clear a saved entry completely, remove its path from `~/.atomic/agent/trust.json`.
</Note>

If you start an interactive session in a clean folder (no trust-gated inputs at startup and neither `--approve` nor `--no-approve`) and create trust-gated files such as `.atomic/settings.json` or `.atomic/extensions` during that session, running `/reload` automatically saves `true` for that folder in `trust.json` when no decision is saved yet.

### What project trust unlocks

Trusting a project lets Atomic load the following project inputs:

- `.atomic/settings.json` (or legacy `.pi/settings.json`)
- `.atomic` and legacy `.pi` extensions, skills, prompt templates, themes, and system prompt files (`SYSTEM.md`, `APPEND_SYSTEM.md`)
- Project-local `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, and `CLAUDE.MD`, plus project `.agents/skills`
- Project subagent definitions and agent overrides (`.atomic/agents`, `.pi/agents`, and `.agents`)
- Earlier workflow files for on-demand [conversion to skills](/orchestration/migrating-workflows) (read as text only, never run, modified, or deleted)
- Project Model Context Protocol (MCP) server config ([`.atomic/mcp.json`](/mcp-servers); reusing Atomic's saved provider credentials through `auth.provider` is forbidden in project configs and package manifests, while `!command` values run shell commands) and blueprint builds ([`.atomic/blueprint.yaml`](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint))
- Project-configured [packages](/packages) (`atomic install -l` requires project trust or `--approve`), automatic installation of missing project packages, and package-managed extensions

Declining trust skips all of these project inputs while keeping global instructions, global skills, global settings, and explicit CLI resources available. Interactive sessions in an untrusted project display a warning; run `/trust` and restart Atomic to enable project inputs.

### Folders, worktrees, non-interactive runs, and extension hooks

Project trust applies consistently across folders, Git worktrees, subagents, extensions, and non-interactive runs:

- **Per-folder trust.** Trust belongs to the folder a session works in, not the directory you launched Atomic from. Resuming a session (`--resume`, `--continue`, `--session`, or `/resume`) applies that folder's trust decision and prompts if none is saved. Session-only choices last until Atomic exits and never write to `trust.json`.
- **Git worktrees.** A worktree outside its main repository folder has its own trust decision because it can hold a different branch's `.atomic` files. Choose **Trust parent folder** (at the prompt or in `/trust`) to trust sibling worktrees under one parent directory.
- **Subagents in other folders.** A subagent's trust follows the folder it works in, and it never prompts:
  - Inside the launching session's folder and subfolders, it keeps the session's trust unless a subfolder is saved as **Do not trust**.
  - If the launching session was trusted only because its folder had no trust-gated inputs (including with `--approve` in such a folder), a subfolder with trust-gated inputs is trusted only with a saved **Trust** or `defaultProjectTrust: "always"`.
  - In any other folder, a subagent is trusted only when that folder has a saved **Trust**, has no trust-gated inputs, or `defaultProjectTrust` is `"always"`.
  - A subagent in a worktree created by its launch (`worktree: true` or a named worktree) inherits the trust of the folder the worktree was created from, regardless of where the worktree lives on disk.
  - A subagent's result reports when a folder's project resources were skipped, and a subagent of an untrusted session is never trusted.
- **Extension `project_trust` hooks.** Global and explicit CLI `-e` extensions can decide project trust through the [`project_trust`](/extensions/events#project_trust) hook before Atomic checks `trust.json` or prompts you. The first handler returning `{ trusted: "yes" }` or `{ trusted: "no" }` wins (and saves to `trust.json` when `remember: true`), while `{ trusted: "undecided" }` passes to later handlers and built-in rules. Hooks don't run when `--approve` or `--no-approve` overrides trust (see `project-trust.ts` in [Extension examples](/extensions/examples#events-and-gates)).
- **External `-e` directories.** If a directory passed to `-e <path>` contains resources under its own `.atomic`, legacy `.pi`, or `.agents/skills`, Atomic checks `trust.json` for that directory's canonical path before loading them because those extensions run with your user permissions. Passing `--approve` (`-a`) or `--no-approve` (`-na`) also overrides trust for those directories.
- **Non-interactive runs.** Print mode (`-p`), `--mode json`, and `--mode rpc` (remote procedure call (RPC)) never open a trust prompt. Without a saved decision, `defaultProjectTrust: "ask"` and `"never"` leave the project untrusted and skip project resources, while `"always"` trusts the project. Pass `--approve` (`-a`) or `--no-approve` (`-na`) to override trust for one run.

## No built-in sandbox {#no-built-in-sandbox}

<Warning>
Atomic doesn't include a built-in sandbox. Built-in tools read, write, and edit files and run shell commands with the permissions of the OS user running Atomic, and extensions run as TypeScript modules with the same permissions. Use OS isolation, a container, or a virtual machine (VM) whenever you need a security boundary.
</Warning>

Project trust only prevents an untrusted repository from changing settings or running extensions before you approve it. It doesn't make untrusted code, prompts, or model output safe. Prompt injection from repository files, comments, docs, context files, or command output is an inherent risk for any local coding agent.

When shell tools are enabled, model-supplied commands run through the configured shell with your user permissions, and Atomic provides no command-level allowlist or denylist. Be careful with shells, interpreters, package managers, `curl`, `git`, `sudo`, `env`, `xargs`, and any other program that can run arbitrary commands.

To narrow which tools a session exposes, use one of these controls:

- **CLI flags:** Pass `--tools` (`-t`) to set an allowlist or apply `+name`/`-name` modifiers, `--exclude-tools` (`-xt`) to remove specific tools, `--no-builtin-tools` (`-nbt`) to omit default coding tools, or `--no-tools` (`-nt`) to disable every tool (including extension tools such as `intercom`).
- **Extension flags:** Pass `--no-extensions` (`-ne`) to load no extension from settings, packages, extensions folders, or legacy configuration, and to start none of the MCP servers that packages declare. Atomic still resolves the packages in your settings for their skills, prompt templates, and themes, and resolving a package that isn't installed yet can install it, which can run its npm install scripts. Atomic's own built-in extensions still load, including the MCP client, which still connects the servers in your `mcp.json` files; add `--no-mcp` to stop those connections. Add `--no-builtin-extensions` to leave out the optional built-in extensions as well; the mandatory Intercom extension loads with either flag (see [Resource options](/reference/cli#resource-options)).
- **Settings:** Configure `defaultTools` in [Settings](/settings#tools) globally or in a trusted project.
- **SDK:** Pass `tools`, `excludedTools`, or `noTools` when creating a session (see [SDK tools reference](/sdk/reference#tools)).

On native Windows, Atomic enables the [`powershell` tool](/windows#powershell-tool) alongside `bash` whenever PowerShell is installed. Excluding `bash` alone leaves `powershell` enabled; exclude both to disable all shell execution:

```bash
atomic --exclude-tools bash,powershell
```

Use a container, VM, remote sandbox, restricted OS account, or custom extension gate when you need command allowlisting or filesystem isolation. Extensions can inspect and block tool calls in [`tool_call` hooks](/extensions/events#tool_call); see `permission-gate.ts` and `protected-paths.ts` in [Extension examples](/extensions/examples#events-and-gates).

## Choose which variables shell commands get {#shell-environment}

Shell commands from the model's `bash` and `powershell` tools and your `!` and `!!` commands get Atomic's environment by default, including API keys such as `OPENAI_API_KEY`. The `shellEnvironmentPolicy` setting narrows that environment. It works like Codex's `shell_environment_policy`.

Whatever the policy says, a command never gets the credentials Atomic keeps in its own environment for itself:

- **Atomic's own processes:** the values Atomic uses to start its interactive engine and its Intercom broker.
- **Storage:** `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, and every variable that a [storage selection's](/storage) `secrets` read with `{ "env": "NAME" }`.
- **MCP sign-in:** every variable an MCP server's `oauth.clientSecret` reads.
- **Anthropic workload identity:** `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, and `ANTHROPIC_SERVICE_ACCOUNT_ID`.

The same credentials stay out of every other program Atomic starts: tools such as `git`, `rg`, and `fd`, MCP servers that Atomic starts as local processes, your editor, and commands an extension runs through Atomic. A value that an MCP server's own `env` sets still reaches that server, and `mcp.json`'s `environmentPolicy` can narrow what local servers inherit (see [Choose which variables local servers get](/mcp-servers#choose-which-variables-local-servers-get)). Atomic's own processes, such as its interactive engine, keep them, because they open the same session storage. An extension that starts a program with Node's `child_process` directly passes Atomic's whole environment unless the extension removes them itself.

Credentials that your own tools also use, such as `OPENAI_API_KEY`, `AWS_WEB_IDENTITY_TOKEN_FILE`, or `GOOGLE_APPLICATION_CREDENTIALS`, are left to the policy, because commands such as `aws` and `gcloud` read them too.

### Keep API keys and tokens out of commands

To drop every variable whose name contains `KEY`, `SECRET`, or `TOKEN` (ignoring case) from shell commands, set `ignoreDefaultExcludes` to `false`:

1. Open `~/.atomic/agent/settings.json`, or a trusted project's `.atomic/settings.json`, and add the following setting:

   ```json
   {
     "shellEnvironmentPolicy": {
       "ignoreDefaultExcludes": false
     }
   }
   ```

2. In Atomic, run `/reload`.
3. Run `!printenv OPENAI_API_KEY` and confirm that it prints nothing and exits with status 1.

The patterns also match names such as `MONKEY` or `GH_TOKEN`. Variables in `set` are added after the drops, so a variable you set there reaches commands even when its name matches.

### Build the environment from a short list

The following setting starts from the platform's core variables (`PATH`, `HOME`, `USER`, `SHELL`, `TMPDIR`, and similar), drops `AWS_*`, and sets one variable:

```json
{
  "shellEnvironmentPolicy": {
    "inherit": "core",
    "exclude": ["AWS_*"],
    "set": { "CI": "1" }
  }
}
```

The following setting keeps only `PATH`, `HOME`, and names that start with `NODE_`:

```json
{
  "shellEnvironmentPolicy": {
    "includeOnly": ["PATH", "HOME", "NODE_*"]
  }
}
```

### How Atomic builds a command's environment

Atomic builds each command's environment in this order:

1. Start from `inherit`: `"all"` (the default) keeps every variable, `"core"` keeps the platform's core variables, and `"none"` keeps nothing.
2. If `ignoreDefaultExcludes` is `false`, drop names that match `*KEY*`, `*SECRET*`, or `*TOKEN*`. The default is `true`, which keeps them.
3. Drop names that match a pattern in `exclude`.
4. Add the variables in `set`, replacing any with the same name.
5. If `includeOnly` has patterns, keep only the names that match one.
6. Drop Atomic's own credentials, listed in [Choose which variables shell commands get](#shell-environment).

Patterns match whole names, ignoring case: `*` matches any run of characters and `?` matches one character. The policy applies to everything a command would get, including the variables from your [shell startup files](/shell-aliases) and the variables the model passes with a command. After the policy, Atomic adds its session variables, such as `ATOMIC_SESSION_ID`. On Windows, a command whose environment has no `PATHEXT` gets `.COM;.EXE;.BAT;.CMD`.

The policy controls only the variables a command starts with. Atomic doesn't remove credentials from what a command prints, and a command can still read files your account can read, such as `~/.atomic/agent/auth.json`. To keep credentials away from commands, run Atomic in an isolated environment (see [Run untrusted or unattended work](#run-untrusted-or-unattended-work)).

## Built-in data and network protections

Atomic enforces several local guardrails by default:

- **Private-network blocking on URL reads (server-side request forgery (SSRF) protection).** `read` blocks `localhost`, `.localhost`, private IP ranges, cloud metadata endpoints, and redirects to them (see [Documents and URLs](/tools#documents-and-urls)). Set `ATOMIC_ALLOW_PRIVATE_URL_READS=1` only when a workflow must read private URLs (see [Environment variables](/environment-variables)). Bundled `@bastani/web-access` also keeps local or intranet hosts and credentialed URLs out of remote fallbacks (see [Web access](/web-access)).
- **Opt-in browser cookies.** Gemini Web cookie lookup is off by default and activates only when you set `allowBrowserCookies: true` in `~/.atomic/web-search.json` or `ATOMIC_ALLOW_BROWSER_COOKIES=1` (see [Web access](/web-access)).
- **Worktree snapshot boundaries and credentials.** [Worktree snapshots](/worktree-snapshots) are off by default and capture the entire mounted worktree disk image when turned on with external storage. Keep secrets and cloud credentials outside the mounted worktree directory, never place credentials or Shared Access Signature (SAS) tokens in `settings.json` or storage URLs, set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` on hosted machines to ignore project and user `settings.json` files, and optionally turn on client-side AES-256-GCM encryption. Write access to a snapshot storage location gives full control of its snapshots, including rolling a fresh machine back to an earlier generation; grant write access only to machines that save there and use read-only credentials for `snapshots.baseStorage`. With client-side encryption on, data chunks, manifests, and base descriptors are encrypted in snapshot storage (plaintext base descriptors are rejected with no fallback), while chain heads stay plaintext—leaving head metadata (`generation`, opaque `writerId` with no hostname or username, IDs, hashes, and timestamps), object keys, object sizes and timestamps, and the chain and generation structure visible to anyone who can read storage. Client-side encryption applies to stored snapshot objects only, not the local worktree, mounted images, prepared-base cache, or local read-through cache, so protect the machine's local storage (see [What is saved and what is left out](/worktree-snapshots#what-is-left-out), [Trust model for storage write access](/worktree-snapshots/cloud-storage#trust-model-for-storage-write-access), and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption)).
- **Session storage credentials and process overrides.** Shared session storage rejects credentials embedded in URLs and saves static tokens in mode-`600` files. Process-level storage overrides (`--storage`, `--storage-file`, `ATOMIC_STORAGE`, `ATOMIC_SESSIONS_STORAGE`) come from the launching host and bypass project trust (see [Selecting storage per process](/storage#selecting-storage-per-process)).
- **Credentials in provider errors.** When a model request fails, Atomic removes the request's API key and credential headers, a base URL's `user:password@`, and other text shaped like a credential, such as a `Bearer` token, from the error before Atomic displays it, saves it in the session, or sends it to RPC clients, SDK listeners, and extension events. Extensions that listen to `provider_stream_event` still get each raw stream chunk as the provider sent it. A credential of 4 to 7 characters is removed only where it stands alone, not inside a longer word such as `claude-latest`, and one shorter than 4 characters isn't removed, because masking it would also hide unrelated text. Sessions saved by earlier versions keep the error text they stored, and a session that was already running when you updated Atomic in place keeps the earlier behavior until you restart it.
- **Session sharing and debug dumps.** `/share` uploads a private GitHub gist and strips worktree snapshots and large tool-output blobs while keeping the rest of the transcript (see [Exporting and sharing sessions](/usage#exporting-and-sharing-sessions)). `/debug` writes all current session messages unredacted to `~/.atomic/agent/atomic-debug.log` (see [Diagnostics and debugging](/development#debugging)).

## Run untrusted or unattended work

For untrusted repositories, unreviewed generated code, or unattended automation, run Atomic inside an isolated environment with only the files and credentials needed for the task.

See [Run Atomic in containers](/containerization) for common isolation setups:

- Run the whole `atomic` process inside Docker or NVIDIA OpenShell.
- Run Atomic on the host while routing built-in file and shell tools into a Gondolin micro-VM.
- Mount only the workspace paths the agent needs, and avoid mounting host `~/.atomic` or `~/.atomic/agent` unless the container should access host sessions, settings, and credentials.
- Pass only the minimum required API keys or short-lived tokens, and restrict outbound network access when the task doesn't need it.
- Review diffs and outputs before copying files back to trusted systems.

If you bind-mount a host directory read/write, writes inside the container or VM modify host files directly. Use read-only mounts or copy files in and out when you need to protect host checkouts from unintended writes.

## Credential export {#credential-export}

`atomic auth print-api-key`, `atomic auth print-bearer-token`, and `atomic auth check --credentials` print a resolved credential to stdout so external tools can reuse your Atomic authentication without reading `auth.json`. Plain `atomic auth check` (without `--credentials`) stays status-only and never prints a secret.

The following commands export a short-lived OAuth bearer token and an API key into shell variables:

```bash
TOKEN=$(
  atomic auth print-bearer-token \
    --provider openai-codex --model gpt-6.2-sol --min-expiry 45m
)
KEY=$(atomic auth check --provider openai --credentials)
```

<Warning>
After a credential reaches stdout, it is ordinary text in your shell or pipeline. Prefer `print-bearer-token` (which emits a short-lived OAuth token) over a long-lived API key, never run credential export inside a script that logs stdout, and discard received bytes whenever the command exits with code `9` (partial write).
</Warning>

Keep these security guarantees in mind when wiring credential export into automation:

- **Stdout carries secrets only on explicit export.** Warnings, refresh notices, and help text go to stderr. Failed raw exports leave stdout empty (except exit code `9` for a partial stream write).
- **Specify `--provider` to avoid ambiguity.** `print-api-key` and `print-bearer-token` require `--model`; omitting `--provider` falls back to fuzzy matching and can inspect (and refresh an expiring OAuth token on) multiple configured candidates before failing as ambiguous (exit code `3`). `auth check --credentials` requires `--provider` or an exact `--model`.
- **No file sinks or log leakage.** There is no `--output` or clipboard flag, and Atomic never writes exported credentials to debug logs, session transcripts, error messages, or RPC responses.
- **Read-only probes.** Pass `--no-refresh` to `atomic auth check` when you want a read-only check that never modifies `auth.json`.

See [CLI credential commands](/reference/cli#credential-commands) for all flag rules (`--min-expiry`, `--no-refresh`, `--json`) and complete exit-code tables (`0`–`9`).

## Troubleshoot trust and credentials

The following table lists common trust and credential-export issues and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Project settings or extensions still don't load after running `/trust` | `/reload` doesn't re-evaluate a newly saved `/trust` decision. | Restart Atomic in that project directory. |
| Pressing `Enter` on the trust prompt adds a newline instead of confirming | Typing or pasting before or while the prompt opens disarms `Enter` to prevent accidental approval. | Press `↑` or `↓` once to arm `Enter`, then select your choice. |
| Non-interactive `-p` run skips `.atomic/settings.json` | Non-interactive runs never prompt for trust and skip untrusted projects by default. | Pass `--approve` (`-a`) for one run, save a decision with `/trust`, or set global `defaultProjectTrust: "always"`. |
| `atomic auth print-bearer-token` exits with code `3` | `--model` matched more than one configured provider. | Pass `--provider PROVIDER` alongside `--model`. |
| Credential export exits with code `9` | Writing the credential to stdout failed partway through. | Discard whatever bytes were received on stdout and retry. |

## Report security issues

Follow the repository [Security Policy](https://github.com/bastani-inc/atomic/blob/main/SECURITY.md) to report a security issue. Don't open a public GitHub issue for security-sensitive reports.

Expected local-agent behavior, the lack of a built-in sandbox, prompt injection from untrusted content, and behavior of user-installed extensions or skills are outside the security boundary unless a report demonstrates a privilege-boundary bypass or shows how Atomic grants access the local user didn't already have.

## Next steps

<Columns cols={2}>
  <Card title="Run Atomic in containers" href="/containerization">
    Isolate Atomic or its file and shell tools with Docker, Gondolin micro-VMs, or NVIDIA OpenShell.
  </Card>
  <Card title="CLI credential commands" href="/reference/cli#credential-commands">
    Complete flag rules and exit codes for `atomic auth` export and readiness checks.
  </Card>
  <Card title="Worktree snapshots" href="/worktree-snapshots">
    Review what disk-image snapshots include, storage access boundaries, and client-side encryption.
  </Card>
  <Card title="Extension examples" href="/extensions/examples#events-and-gates">
    Build custom `project_trust` and `tool_call` gates for stricter local workflows.
  </Card>
</Columns>
