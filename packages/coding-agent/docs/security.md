---
title: "Manage security and project trust"
sidebarTitle: "Security and project trust"
description: "Configure project trust, restrict tools, choose the variables shell commands get, understand local security boundaries, and safely export credentials."
---

Use this guide to do these tasks:

- Learn about the local trust boundary of Atomic.
- Configure project trust.
- Limit the enabled tools.
- Select the environment variables that shell commands get.
- Examine the built-in data and network guardrails.
- Export credentials safely for scripts.

To isolate Atomic in a container, a micro-VM, or a managed sandbox, see [Run Atomic in containers](/containerization).

Atomic is a local coding agent. It runs with the permissions of the OS user account that starts it. Files that this user can write are in the same local trust boundary.

## Project trust {#project-trust}

Project trust controls if Atomic loads project-local settings, instructions, resources, packages, and extensions before work starts. It is not a sandbox. It does not limit what tools can do after a session starts.

A folder has trust-gated inputs when Atomic finds one of these items from the current working directory:

- One of these 11 entries in `.atomic/` or the legacy `.pi/` in the current directory: `settings.json`, `extensions`, `skills`, `prompts`, `themes`, `workflows`, `agents`, `mcp.json`, `blueprint.yaml`, `SYSTEM.md`, or `APPEND_SYSTEM.md`. An empty `.atomic/` directory, or a directory with only state such as `.atomic/todos`, does not start project trust.
- Project instruction files in the current directory or a parent directory: `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, or `CLAUDE.MD`.
- `.agents/skills` in the current directory or a parent directory. `~/.agents/skills` in your home directory is always a trusted user resource. It never starts project trust.
- At the nearest parent project root, one of these items: an `.agents/` directory, `.atomic/agents`, `.pi/agents`, `.atomic/settings.json`, or `.pi/settings.json`. A parent project root is a parent directory that contains `.atomic/`, `.pi/`, or `.agents/`. For these checks, your home directory is never a parent project root.

### How decisions are stored and prompted

Atomic saves decisions in `~/.atomic/agent/trust.json`. Each key is a canonical directory path, and each value is `true` or `false`. Atomic examines `trust.json` from the current directory up. It uses the nearest saved decision before the global defaults. A saved `false` entry for the current folder or a parent folder makes the folder untrusted, also when the folder has no trust-gated files.

Atomic saves `trust.json` safely when many sessions run at the same time, and it follows symlinks. On Windows, saved paths match without case sensitivity, and a save removes duplicate entries with different case. If `trust.json` contains malformed JSON or values that are not valid, Atomic shows one warning. It then uses an empty file until the next save. If permissions prevent a read of the file, the save fails, and Atomic does not overwrite the file.

When no saved decision matches and the folder has trust-gated inputs, Atomic examines the global `defaultProjectTrust` in `~/.atomic/agent/settings.json`. Its values are `"ask"`, `"always"`, or `"never"`, and the default is `"ask"`. `defaultProjectTrust` is a global setting only. Atomic ignores it in a project `.atomic/settings.json`. If the global value is not valid or Atomic cannot read it, Atomic uses `"ask"`.

In an interactive session with `defaultProjectTrust: "ask"`, Atomic opens a trust prompt with five options. At the file system root, it has four options:

- **Trust**
- **Trust parent folder (`PARENT_PATH`)**
- **Trust (this session only)**
- **Do not trust**
- **Do not trust (this session only)** (selected by default)

**Trust parent folder** saves `true` for the parent directory. It also removes a saved entry for the current directory, so that the current directory gets the decision of the parent. `Esc` cancels the prompt. The folder is untrusted for this session only, and Atomic does not write to `trust.json`.

<Note>
Use `↑` or `↓`, and `Enter` to confirm. If you typed or pasted text before or while the prompt opened, `Enter` is not armed. Then `Enter` adds a newline to your draft, and it does not confirm trust by accident. To arm `Enter`, press `↑` or `↓` one time.

To save a permanent choice, run `/trust` at any time. Then **restart Atomic** to apply the choice. `/reload` does not evaluate a new `/trust` decision again. To clear a saved entry fully, remove its path from `~/.atomic/agent/trust.json`.
</Note>

You can start an interactive session in a clean folder. A clean folder has no trust-gated inputs at startup, and you did not use `--approve` or `--no-approve`. If you create trust-gated files during that session, such as `.atomic/settings.json` or `.atomic/extensions`, `/reload` automatically saves `true` for that folder in `trust.json`. This occurs only when no decision is saved yet.

### What project trust unlocks

When you trust a project, Atomic can load these project inputs:

- `.atomic/settings.json` (or legacy `.pi/settings.json`)
- `.atomic` and legacy `.pi` extensions, skills, prompt templates, themes, and system prompt files (`SYSTEM.md`, `APPEND_SYSTEM.md`)
- Project-local `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, and `CLAUDE.MD`, plus project `.agents/skills`
- Project subagent definitions and agent overrides (`.atomic/agents`, `.pi/agents`, and `.agents`)
- Earlier workflow files for [conversion to skills](/orchestration/migrating-workflows) when you ask for it. Atomic reads them as text only. It never runs, changes, or deletes them.
- The project Model Context Protocol (MCP) server configuration ([`.atomic/mcp.json`](/mcp-servers)). Project configurations and package manifests cannot use the saved provider credentials of Atomic through `auth.provider`. `!command` values run shell commands.
- Blueprint builds ([`.atomic/blueprint.yaml`](/guides/resume-on-any-machine#set-the-environment-up-with-a-blueprint)).
- [Packages](/packages) that the project configures, the automatic installation of missing project packages, and package-managed extensions. `atomic install -l` needs project trust or `--approve`.

When you do not trust a project, Atomic skips all of these project inputs. Global instructions, global skills, global settings, and explicit CLI resources stay available. Interactive sessions in an untrusted project show a warning. To enable project inputs, run `/trust` and restart Atomic.

### Folders, worktrees, non-interactive runs, and extension hooks

Project trust applies in the same way to folders, Git worktrees, subagents, extensions, and non-interactive runs:

- **Trust for each folder.** Trust belongs to the folder that a session works in, not to the directory that you started Atomic from. When you resume a session (`--resume`, `--continue`, `--session`, or `/resume`), Atomic uses the trust decision of that folder. If no decision is saved, it shows the prompt. Choices for one session last until Atomic exits, and Atomic never writes them to `trust.json`.
- **Git worktrees.** A worktree outside its main repository folder has its own trust decision, because it can hold the `.atomic` files of a different branch. To trust sibling worktrees in one parent directory, select **Trust parent folder** at the prompt or in `/trust`.
- **Subagents in other folders.** The trust of a subagent comes from the folder that it works in, and a subagent never shows a prompt:
  - In the folder of the session that started it, and in its subfolders, a subagent keeps the trust of the session. The exception is a subfolder that is saved as **Do not trust**.
  - A session can be trusted only because its folder had no trust-gated inputs, also with `--approve` in such a folder. Then a subfolder with trust-gated inputs is trusted only with a saved **Trust** or `defaultProjectTrust: "always"`.
  - In all other folders, a subagent is trusted only when one of these conditions is true:
    - The folder has a saved **Trust**.
    - The folder has no trust-gated inputs.
    - `defaultProjectTrust` is `"always"`.
  - A subagent can work in a worktree that its start created (`worktree: true` or a named worktree). Then the subagent gets the trust of the folder that the worktree came from. The location of the worktree on disk does not change this.
  - The result of a subagent tells you when Atomic skipped the project resources of a folder. A subagent of an untrusted session is never trusted.
- **Extension `project_trust` hooks.** Global extensions and explicit CLI `-e` extensions can decide project trust through the [`project_trust`](/extensions/events#project_trust) hook. The hook runs before Atomic examines `trust.json` or shows the prompt.
  - The first handler that returns `{ trusted: "yes" }` or `{ trusted: "no" }` decides. With `remember: true`, Atomic also saves the decision to `trust.json`.
  - `{ trusted: "undecided" }` gives the decision to later handlers and to the built-in rules.
  - Hooks do not run when `--approve` or `--no-approve` overrides trust. See `project-trust.ts` in [Extension examples](/extensions/examples#events-and-gates).
- **External `-e` directories.** A directory that you give to `-e EXTENSION_PATH` can contain resources in its own `.atomic`, legacy `.pi`, or `.agents/skills`. Before Atomic loads them, it examines `trust.json` for the canonical path of that directory, because those extensions run with your user permissions. `--approve` (`-a`) or `--no-approve` (`-na`) also overrides trust for those directories.
- **Non-interactive runs.** Print mode (`-p`), `--mode json`, and `--mode rpc` (remote procedure call (RPC)) never open a trust prompt. With no saved decision, `defaultProjectTrust: "ask"` and `"never"` keep the project untrusted and skip project resources. `"always"` trusts the project. To override trust for one run, use `--approve` (`-a`) or `--no-approve` (`-na`).

## No built-in sandbox {#no-built-in-sandbox}

<Warning>
Atomic does not include a built-in sandbox. Built-in tools read, write, and edit files, and run shell commands, with the permissions of the OS user that runs Atomic. Extensions run as TypeScript modules with the same permissions. When you need a security boundary, use OS isolation, a container, or a virtual machine (VM).
</Warning>

Project trust only prevents an untrusted repository from a change to settings, or from extensions that run, before you approve it. It does not make untrusted code, prompts, or model output safe. Prompt injection from repository files, comments, docs, context files, or command output is a risk for all local coding agents.

When shell tools are enabled, commands from the model run through the configured shell with your user permissions. Atomic has no allowlist or denylist for commands. Be careful with shells, interpreters, package managers, `curl`, `git`, `sudo`, `env`, `xargs`, and all other programs that can run any command.

To limit the tools that a session makes available, use one of these controls:

- **CLI flags:**
  - `--tools` (`-t`): set an allowlist, or apply `+name` and `-name` modifiers.
  - `--exclude-tools` (`-xt`): remove specific tools.
  - `--no-builtin-tools` (`-nbt`): do not include the default coding tools.
  - `--no-tools` (`-nt`): disable all tools, also extension tools such as `intercom`.
- **Extension flags:**
  - `--no-extensions` (`-ne`) disables extensions from settings, packages, extension folders, and legacy configuration. It also stops MCP servers that packages declare.
  - Atomic still resolves the packages in your settings for skills, prompt templates, and themes. This can install missing packages and run their npm install scripts. Atomic also still loads its built-in extensions, which include the MCP client for the servers in your `mcp.json` files. To disable those connections, add `--no-mcp`.
  - To also remove the optional built-in extensions, add `--no-builtin-extensions`. The mandatory Intercom extension loads with both flags. See [Resource options](/reference/cli#resource-options).
- **Settings:** Configure `defaultTools` in [Settings](/settings#tools), globally or in a trusted project.
- **SDK:** When you create a session, use `tools`, `excludedTools`, or `noTools`. See [SDK tools reference](/sdk/reference#tools).

On native Windows, Atomic enables the [`powershell` tool](/windows#powershell-tool) together with `bash` when PowerShell is installed. If you exclude only `bash`, `powershell` stays enabled. To disable all shell execution, exclude both:

```bash
atomic --exclude-tools bash,powershell
```

If you need a command allowlist or file system isolation, use a container, VM, remote sandbox, restricted OS account, or extension gate. Extensions can examine and block tool calls in [`tool_call` hooks](/extensions/events#tool_call). See `permission-gate.ts` and `protected-paths.ts` in [Extension examples](/extensions/examples#events-and-gates).

## Choose which variables shell commands get {#shell-environment}

By default, shell commands get the environment of Atomic, which includes API keys such as `OPENAI_API_KEY`. This applies to commands from the `bash` and `powershell` tools of the model, and to your `!` and `!!` commands. The `shellEnvironmentPolicy` setting makes that environment smaller. It works like `shell_environment_policy` in Codex.

Whatever the policy says, a command never gets the credentials that Atomic keeps in its own environment for itself:

- **The processes of Atomic:** the values that Atomic uses to start its interactive engine and its Intercom broker.
- **Storage:** `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `ATOMIC_SNAPSHOTS_CREDENTIAL_FILE`, `ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE`, and all variables that the `secrets` of a [storage selection](/storage) read with `{ "env": "NAME" }`.
- **MCP sign-in:** all variables that the `oauth.clientSecret` of an MCP server reads.
- **Anthropic workload identity:** `ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_IDENTITY_TOKEN_FILE`, and `ANTHROPIC_SERVICE_ACCOUNT_ID`.

All other programs that Atomic starts also do not get these credentials. Examples are `git`, `rg`, `fd`, local MCP servers, your editor, and commands that extensions run through Atomic.

- A value that the own `env` of an MCP server sets still goes to that server. The `environmentPolicy` in `mcp.json` can limit what local servers get. See [Choose which variables local servers get](/mcp-servers#choose-which-variables-local-servers-get).
- The processes of Atomic, such as its interactive engine, keep the credentials, because they open the same session storage.
- An extension can start a program directly with the `child_process` module of Node. Then the program gets the full environment of Atomic, unless the extension removes the credentials itself.

Your own tools can also use some credentials, such as `OPENAI_API_KEY`, `AWS_WEB_IDENTITY_TOKEN_FILE`, or `GOOGLE_APPLICATION_CREDENTIALS`. Commands such as `aws` and `gcloud` read them. For this reason, the policy decides for these credentials.

### Keep API keys and tokens out of commands

To remove all variables whose name contains `KEY`, `SECRET`, or `TOKEN` (not case-sensitive) from shell commands, set `ignoreDefaultExcludes` to `false`:

1. Open `~/.atomic/agent/settings.json`, or the `.atomic/settings.json` of a trusted project. Add this setting:

   ```json
   {
     "shellEnvironmentPolicy": {
       "ignoreDefaultExcludes": false
     }
   }
   ```

2. In Atomic, run `/reload`.
3. Run `!printenv OPENAI_API_KEY`. Make sure that it shows nothing and exits with status 1.

The patterns also match names such as `MONKEY` or `GH_TOKEN`. Atomic adds the variables in `set` after it removes variables. As a result, a variable that you set there goes to commands, also when its name matches.

### Build the environment from a short list

The following setting starts from the core variables of the platform, such as `PATH`, `HOME`, `USER`, `SHELL`, and `TMPDIR`. It removes `AWS_*`, and it sets one variable:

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

Atomic builds the environment of each command in this order:

1. Start from `inherit`. `"all"` (the default) keeps all variables, `"core"` keeps the core variables of the platform, and `"none"` keeps no variables.
2. If `ignoreDefaultExcludes` is `false`, remove names that match `*KEY*`, `*SECRET*`, or `*TOKEN*`. The default is `true`, which keeps them.
3. Remove names that match a pattern in `exclude`.
4. Add the variables in `set`. They replace variables with the same name.
5. If `includeOnly` has patterns, keep only the names that match one of them.
6. Remove the own credentials of Atomic, which [Choose which variables shell commands get](#shell-environment) lists.

Patterns match full names, and they are not case-sensitive. `*` matches zero or more characters, and `?` matches one character.

- The policy applies to all variables that a command can get. This includes the variables from your [shell startup files](/shell-aliases), and the variables that the model gives with a command.
- After the policy, Atomic adds its session variables, such as `ATOMIC_SESSION_ID`.
- On Windows, a command whose environment has no `PATHEXT` gets `.COM;.EXE;.BAT;.CMD`.

The policy controls only the variables that a command starts with. Atomic does not remove credentials from the output of a command. A command can still read the files that your account can read, such as `~/.atomic/agent/auth.json`. To keep credentials away from commands, run Atomic in an isolated environment. See [Run untrusted or unattended work](#run-untrusted-or-unattended-work).

## Built-in data and network protections

By default, Atomic applies these local guardrails:

- **Private networks blocked on URL reads (server-side request forgery (SSRF) protection).** `read` blocks `localhost`, `.localhost`, private IP ranges, cloud metadata endpoints, and redirects to them. See [Documents and URLs](/tools#documents-and-urls). Set `ATOMIC_ALLOW_PRIVATE_URL_READS=1` only when a workflow must read private URLs. See [Environment variables](/environment-variables). The bundled `@bastani/web-access` also keeps local or intranet hosts and URLs with credentials out of remote fallbacks. See [Web access](/web-access).
- **Opt-in browser cookies.** The Gemini Web cookie lookup is off by default. It starts only when you set `allowBrowserCookies: true` in `~/.atomic/web-search.json`, or `ATOMIC_ALLOW_BROWSER_COOKIES=1`. See [Web access](/web-access).
- **Worktree snapshot boundaries and credentials.** [Worktree snapshots](/worktree-snapshots) are off by default. When you turn them on with external storage, they capture the full disk image of the mounted worktree:
  - **Secret hygiene:** Keep secrets and cloud credentials outside the mounted worktree directory. Never put credentials or Shared Access Signature (SAS) tokens in `settings.json` or in storage URLs. On hosted machines, set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` to ignore project and user `settings.json` files.
  - **Storage write trust:** Write access to a snapshot storage location gives full control of its snapshots. For example, it can roll a new machine back to an earlier generation. Give write access only to the machines that save there. Use read-only credentials for `snapshots.baseStorage`.
  - **Client-side AES-256-GCM encryption:** When encryption is on, Atomic encrypts data chunks, manifests, and base descriptors in snapshot storage. It refuses plaintext base descriptors, with no fallback. Chain heads stay plaintext. As a result, storage readers can see these items:
    - The head metadata: `generation`, an opaque `writerId` with no hostname or username, IDs, hashes, and timestamps.
    - Object keys, sizes, timestamps, and the chain structure.

    Encryption applies only to stored objects. It does not apply to the local worktree, mounted images, the prepared-base cache, or the local read-through cache. For this reason, also protect local disk storage. See [What is saved and what is left out](/worktree-snapshots#what-is-left-out), [Trust model for storage write access](/worktree-snapshots/cloud-storage#trust-model-for-storage-write-access), and [What stays visible with client-side encryption](/worktree-snapshots/cloud-storage#what-stays-visible-with-client-side-encryption).
- **Session storage credentials and process overrides.** Shared session storage refuses credentials in URLs. It saves static tokens in mode-`600` files. Storage overrides for a process (`--storage`, `--storage-file`, `ATOMIC_STORAGE`, `ATOMIC_SESSIONS_STORAGE`) come from the host that starts Atomic, and project trust does not apply to them. See [Selecting storage per process](/storage#selecting-storage-per-process).
- **Credentials in provider errors.**
  - When a model request fails, Atomic removes credentials from the error. It does this before it shows or saves the error, or sends it to RPC clients, SDK listeners, and extension events. It removes these items:
    - The API key and the credential headers of the request.
    - The `user:password@` of a base URL.
    - Strings that look like credentials, such as `Bearer` tokens.

    Extensions that listen to `provider_stream_event` still get each raw stream chunk as the provider sent it.
  - Atomic removes credentials of 4 to 7 characters only where they are separate words, not in longer words such as `claude-latest`. It does not remove values shorter than 4 characters, so that it does not hide unrelated text. Sessions that earlier versions saved keep their stored error text. A session that runs during an in-place update keeps the earlier behavior until it restarts.
- **Session sharing and debug dumps.** `/share` uploads a private GitHub gist. It removes worktree snapshots and large tool-output blobs, and it keeps the remainder of the transcript. See [Exporting and sharing sessions](/usage#exporting-and-sharing-sessions). `/debug` writes all current session messages to `~/.atomic/agent/atomic-debug.log`, with no redaction. See [Diagnostics and debugging](/development#debugging).

## Run untrusted or unattended work

For untrusted repositories, generated code that nobody examined, or unattended automation, run Atomic in an isolated environment. Give it only the files and credentials that the task needs.

For frequent isolation setups, see [Run Atomic in containers](/containerization):

- Run the full `atomic` process in Docker or NVIDIA OpenShell.
- Run Atomic on the host, and send the built-in file and shell tools to a Gondolin micro-VM.
- Mount only the workspace paths that the agent needs. Do not mount the host `~/.atomic` or `~/.atomic/agent`, unless the container must use host sessions, settings, and credentials.
- Give only the minimum necessary API keys or short-lived tokens. When the task does not need outbound network access, limit it.
- Examine diffs and outputs before you copy files back to trusted systems.

If you bind-mount a host directory with read and write access, writes in the container or VM change the host files directly. To protect host checkouts from writes that you do not want, use read-only mounts, or copy files in and out.

## Credential export {#credential-export}

`atomic auth print-api-key`, `atomic auth print-bearer-token`, and `atomic auth check --credentials` write a resolved credential to stdout. As a result, external tools can use your Atomic authentication, and they do not read `auth.json`. `atomic auth check` without `--credentials` shows only the status. It never shows a secret.

The following commands export a short-lived OAuth bearer token and an API key into shell variables:

```bash
TOKEN=$(
  atomic auth print-bearer-token \
    --provider openai-codex --model gpt-6.2-sol --min-expiry 45m
)
KEY=$(atomic auth check --provider openai --credentials)
```

<Warning>
After a credential goes to stdout, it is usual text in your shell or pipeline.

- Use `print-bearer-token`, which gives a short-lived OAuth token, instead of a long-lived API key.
- Never run a credential export in a script that logs stdout.
- When the command exits with code `9` (partial write), discard the bytes that you received.
</Warning>

Know these security guarantees when you add credential export to automation:

- **Stdout has secrets only on an explicit export.** Warnings, refresh notices, and help text go to stderr. When a raw export fails, stdout stays empty. The exception is exit code `9`, for a partial stream write.
- **Specify `--provider` to prevent ambiguity.** `print-api-key` and `print-bearer-token` need `--model`. Without `--provider`, Atomic uses fuzzy matching. Before it fails as ambiguous (exit code `3`), it can examine many configured candidates and refresh OAuth tokens that are near their expiry. `auth check --credentials` needs `--provider` or an exact `--model`.
- **No file output and no log leaks.** There is no `--output` flag or clipboard flag. Atomic never writes exported credentials to debug logs, session transcripts, error messages, or RPC responses.
- **Read-only checks.** For a read-only check that never changes `auth.json`, add `--no-refresh` to `atomic auth check`.

For all flag rules (`--min-expiry`, `--no-refresh`, `--json`) and the complete exit-code tables (`0`–`9`), see [CLI credential commands](/reference/cli#credential-commands).

## Troubleshoot trust and credentials

The following table shows frequent trust and credential-export problems, and how to correct them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Project settings or extensions still do not load after `/trust` | `/reload` does not evaluate a new `/trust` decision again. | Restart Atomic in that project directory. |
| `Enter` on the trust prompt adds a newline, and does not confirm | When you type or paste before or while the prompt opens, `Enter` is not armed. This prevents an approval by accident. | Press `↑` or `↓` one time to arm `Enter`. Then select your choice. |
| A non-interactive `-p` run skips `.atomic/settings.json` | Non-interactive runs never show the trust prompt, and by default they skip untrusted projects. | Use `--approve` (`-a`) for one run, save a decision with `/trust`, or set the global `defaultProjectTrust: "always"`. |
| `atomic auth print-bearer-token` exits with code `3` | `--model` matched more than one configured provider. | Add `--provider PROVIDER` to `--model`. |
| Credential export exits with code `9` | The write of the credential to stdout stopped before it was complete. | Discard all bytes that you received on stdout, and try again. |

## Report security issues

To report a security issue, obey the repository [Security Policy](https://github.com/bastani-inc/atomic/blob/main/SECURITY.md). Do not open a public GitHub issue for a report about a security problem.

These items are outside the security boundary:

- Expected local-agent behavior.
- The lack of a built-in sandbox.
- Prompt injection from untrusted content.
- The behavior of extensions or skills that a user installed.

The exception is a report that shows a bypass of a privilege boundary. Another exception is a report that shows how Atomic gives the local user new access.

## Next steps

<Columns cols={2}>
  <Card title="Run Atomic in containers" href="/containerization">
    Isolate Atomic or its file and shell tools with Docker, Gondolin micro-VMs, or NVIDIA OpenShell.
  </Card>
  <Card title="CLI credential commands" href="/reference/cli#credential-commands">
    The complete flag rules and exit codes for `atomic auth` export and readiness checks.
  </Card>
  <Card title="Worktree snapshots" href="/worktree-snapshots">
    Learn what disk-image snapshots include, the storage access boundaries, and client-side encryption.
  </Card>
  <Card title="Extension examples" href="/extensions/examples#events-and-gates">
    Build custom `project_trust` and `tool_call` gates for local workflows with more limits.
  </Card>
</Columns>
