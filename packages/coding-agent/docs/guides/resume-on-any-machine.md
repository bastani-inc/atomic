---
title: "Resume sessions on any machine"
sidebarTitle: "Resume anywhere"
description: "Continue sessions on another machine using shared PostgreSQL storage, worktree snapshots, environment blueprints, and CI runner caches."
---

Use this guide if you share one PostgreSQL session database across many machines. It tells you how to start a session on one machine and continue it on a different machine. After you read this page, you can do these tasks:

- Join machines to shared PostgreSQL storage.
- Use it together with opt-in worktree snapshots.
- Configure environment blueprints.
- Make runner cache keys.

This page is about session resume on many machines, and about blueprints. For configuring PostgreSQL roles and TLS, see [PostgreSQL setup](/storage/postgres). For worktree snapshot setup, rollback, and fork workflows, see [Save and restore worktree snapshots](/worktree-snapshots).

## Before you begin

Before you prepare session resume on many machines, make sure that you have these items:

- Atomic 0.11.0 or later on each machine.
- A PostgreSQL 16 or newer database that each machine can connect to.
- Optional: a cloud object storage bucket or container, if you want worktree snapshots across machines with the same OS. This can be Azure Blob or ADLS Gen2, Amazon S3, or Google Cloud Storage.

## Join each machine

All machines must use the same shared [PostgreSQL](/storage/postgres) database, PostgreSQL 16 or newer.

<Steps>
  <Step title="Prepare the database one time">
    Create the owner and runtime roles. Then run `atomic storage migrate` as the owner role. Run it again after each Atomic upgrade. See [Set up the database](/storage/postgres#set-up-the-database).
  </Step>
  <Step title="Join every machine as the runtime role">
    Install the PostgreSQL adapter, save the password of the runtime role in a private file, join the database, and restart Intercom:

    ```bash
    atomic install npm:@bastani/atomic-storage-postgres
    (umask 077; printf 'Runtime password: '; read -rs password; printf '\n'; printf '%s' "$password" > ~/atomic-db-password)
    atomic storage join 'postgresql://atomic_runtime@db.example.com:5432/atomic' --password-file ~/atomic-db-password
    rm ~/atomic-db-password  # atomic storage join keeps its own copy
    atomic intercom restart
    atomic storage status
    ```
  </Step>
</Steps>

<Warning>
Never put a password in the database URL. Always give credentials with `--password-file`, `--token-file`, or `--auth`. See [Join a machine](/storage/postgres#join-a-machine). Atomic immediately refuses a URL that contains a password.
</Warning>

`atomic storage join` stores sessions in the shared database. As a result, all joined machines can resume them. A machine can set `sessions.storage` to `{}`, which keeps sessions local and shares only Intercom. Remove that setting, so that the sessions of that machine also go to the shared database. See [Sharing storage across hosts](/storage#sharing-storage-across-hosts).

You can move repository edits, build artifacts, and untracked files across machines with the same operating system. To do this, turn worktree snapshots on, and set `snapshots.storage` to shared cloud object storage. This can be Azure Blob Storage or ADLS Gen2, Amazon S3 or an S3-compatible store, or Google Cloud Storage. See [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

- Session storage keeps conversations and small pointers.
- Snapshot storage keeps prepared bases and chunked disk-image diffs.
- Snapshot data never goes into PostgreSQL or SQLite.

Worktree snapshots are off by default on new installs and after an upgrade from Atomic 0.10.x. They are effectively on only when you request them and configure a valid `snapshots.storage`. If not, Atomic writes no snapshot data, shows one plain notice, and resumes only the conversation.

Disk-image snapshots capture all data in the mounted worktree image, also untracked files, build artifacts, and submodules in the image. Atomic does not save running processes or files outside the image. It refuses a restore on a different operating system with `os-mismatch`. The session then continues with the conversation only. See [What is saved and what is left out](/worktree-snapshots#what-is-left-out).

## Resume a session

To resume a session, use `atomic --session SESSION_ID`, `atomic --resume`, or `/resume`. See [Resuming and deleting sessions](/sessions#resuming-and-deleting-sessions). When you resume, Atomic does these actions:

- **Conversation restore:** Reads the session history from shared PostgreSQL storage. It continues the conversation from its saved branch.
- **Disk-image blockdiff restore:** When worktree snapshots are effectively on, with a valid `snapshots.storage`, Atomic does these steps. See [Save and restore worktree snapshots](/worktree-snapshots).
  1. It verifies the OS and format compatibility, and checks the chain head.
  2. It makes sure that the verified prepared base is available.
  3. It assembles the 8 MiB diff chunks again, and applies them to a writable image.
  4. It mounts the image.

  Atomic keeps local images with unsaved edits (`kept`), unless you add `--force` to an explicit restore or rollback.
- **Sessions from before 0.11.0:** Open with the conversation only. Atomic never restores Git-patch `worktree_snapshot` entries from before 0.11.0.
  - After your first prompt, it replaces them slowly, in place, with tombstones. It never does this during startup.
  - It removes old unreferenced blobs in the background, after sessions stay unchanged for 24 hours after the cleanup marks them. On PostgreSQL, it uses the clock of the database server. On SQLite, it uses the clock of the machine.
- **Status and timing diagnostics:** To examine the requested and effective snapshot state, and the **Last resume** timing breakdown, run `atomic snapshots status`, or `/session snapshot` in interactive mode. To show timings on stderr, run `ATOMIC_TIMING=1 atomic --session SESSION_ID`.

If the recorded directory is missing, an interactive run lets you continue in the directory that you started from, or fork a new session there. See [Missing working directory](/sessions#resuming-and-deleting-sessions). If shared storage does not respond in 15 seconds, `atomic --session`, `--resume`, `--continue`, and `/resume` stop, and change nothing. Verify the connection with `atomic storage status`, and try again.

For SDK resume behavior with `createAgentSession({ sessionManager })`, see [Worktree snapshots in the SDK](/sdk#worktree-snapshots) and [SDK session storage](/sdk/storage).

### When the session is already open {#when-the-session-is-already-open}

A session runs in one process at a time. `atomic --session`, `--resume`, and `--continue` claim the session before they write to it or restore checkouts. If a different live process on the same agent directory already holds the session, resume makes no changes, and exits with code `75`:

```text
Error: Session SESSION_ID is already open in process PID on HOST. Nothing was changed. Close it there or wait for that process to exit, then resume again.
```

Interactive mode shows the same message before it starts. If many resumes start at the same time, one is successful, and the others exit with code `75`.

Atomic uses two separate coordination records:

- **Session claims (`~/.atomic/agent/session-claims/SESSION_ID.json`):** They prevent resumes at the same time across processes that share an agent directory.
  - Atomic automatically takes claims that dead processes left, for example after `SIGKILL`. It matches holders by PID. On Linux and Windows, it also matches them by process start time, so that reused PIDs never block a resume.
  - Claims refresh every 15 seconds. On a different host that shares the directory, they expire after 60 seconds without a refresh.
- **Open-session markers (SQL `session_open` or `AGENT_DIR/open-sessions/SESSION_ID/TOKEN.json`):** They track active sessions across all hosts that share a database.
  - As a result, a different host cannot delete an open session. One-way shared-history schema upgrades wait until older releases close.
  - Markers refresh every 15 seconds. They expire after 60 seconds for a different host.
  - Markers on the same host that have no process start timestamp, such as on macOS, expire after 24 hours without a refresh.

A process with a different agent directory can write to the same session in shared storage at the same time. Then the conflicting write stops with `Another process wrote to session SESSION_ID ...` and exit code `1`. To continue from the saved state, resume again.

## Resume subagents on another machine

New and forked (`context: "fork"`) subagents store their sessions in the shared database of the parent that started them. They can resume and export on a different machine.

When a background subagent resumes on a different machine, Atomic does these actions:

- It opens the session of the subagent from shared PostgreSQL storage.
- It describes the `.atomic/blueprint.yaml` context of the repository in place.
- When snapshots are on, with a valid `snapshots.storage`, it restores a disk-image worktree snapshot.

Two kinds of subagents stay on the machine that started them. They report that other machines cannot restore them:

- Subagents whose parent uses JSONL session files.
- File-backed subagents from earlier releases.

## Prepare the environment with a blueprint {#set-the-environment-up-with-a-blueprint}

A new checkout or base image can still need runtimes, dependencies, or environment variables. A *blueprint* defines how Atomic builds or updates the environment. Atomic uses the [blueprint](https://docs.devin.ai/onboard-devin/environment/blueprints) YAML format. It reads `.atomic/blueprint.yaml` instead of `.devin/blueprint.yaml`. Atomic never reads `.devin/` paths.

The following table shows the three blueprint scopes and their working directories:

| Blueprint | File | Working directory |
| --- | --- | --- |
| Global | `~/.atomic/agent/blueprint.yaml` | Your home directory |
| Repository | `.atomic/blueprint.yaml` at repository root | Repository root |
| Workspace | `DIR/.atomic/blueprint.yaml`, listed in `includes` of the repository blueprint | Workspace directory |

The following example shows a repository `.atomic/blueprint.yaml`:

```yaml
runs-on: [linux, macos, windows]
includes:
  - services/api
initialize:
  - name: Install Node.js
    uses: github.com/actions/setup-node@v4
    with:
      node-version: "24"
  - name: Install pnpm
    run: npm install -g pnpm
maintenance:
  - name: Install dependencies
    run: pnpm install
knowledge:
  - name: test
    contents: |
      Run the tests with `pnpm test`.
```

<Warning>
**Always set `runs-on` for macOS or Windows.** If a blueprint has no `runs-on`, Atomic uses only `["linux"]`. Then it silently skips the blueprint on macOS and Windows. Set `runs-on: [macos]`, `runs-on: [windows]`, or `runs-on: [linux, macos, windows]`. You can also define separate YAML documents for each operating system, with `---` between them.
</Warning>

The following table shows each blueprint section:

| Section | Purpose | When it runs |
| --- | --- | --- |
| `initialize` | Install tools, runtimes, and system packages | During a build |
| `maintenance` | Install or update project dependencies. Keep it fast and incremental, for example `npm install` instead of `npm ci` | During a build. Shown to the agent at session start. Never runs automatically at prompt time |
| `knowledge` | A list of `{ name, contents }` items. By convention, `lint`, `test`, and `build` | Never runs. Given to the agent as context |
| `post-build` | Verify the assembled environment. Only in the global blueprint | During a build, after all repositories |

Each section accepts one string (one `run` step) or a list of steps.

- A step is a bare string, `{ name?, run, env? }`, or `{ name?, uses, with?, env? }`. A step never has both `run` and `uses`.
- `with` applies only to `uses`. YAML scalars change to strings, `null` becomes `""`, and YAML arrays or objects become JSON strings.

`uses` accepts `github.com/OWNER/REPO[/SUBPATH]@REF` in `initialize` and `post-build`. Atomic refuses it in `maintenance`.

- The owner must start with an alphanumeric character, and use `[A-Za-z0-9-]`. The repository uses `[A-Za-z0-9._-]`.
- `REF` cannot start with `-`. It cannot contain whitespace, control characters, or `~^:?*[\`.
- Atomic automatically adds all data that an action writes to `GITHUB_ENV` or `GITHUB_PATH` to `$ENVRC`, for later steps and the session.
- Actions are cached in `~/.atomic/agent/blueprint-actions`. To get actions from a host that is not `https://github.com`, set `ATOMIC_BLUEPRINT_GITHUB_BASE_URL`.

<Accordion title="GitHub Actions compatibility details">
- **Supported action types:** Node.js actions for `node12`, `node16`, `node20`, or `node24`, and composite actions. Docker actions and unknown `runs.using` types fail the step.
- **Lifecycle hooks:** Node.js actions run `runs.pre` (they obey `runs.pre-if`) and `runs.main`. Atomic ignores `runs.post` and `runs.post-if`.
- **Nesting limit:** Composite actions can nest `uses` steps a maximum of **10** levels deep.
- **Expressions:** Composite actions support `contains`, `startsWith`, `endsWith`, `format`, `join`, `toJSON`, `fromJSON`, `always`, `success`, `failure`, and `cancelled`. They also support standard comparison and boolean operators. `hashFiles`, `secrets`, and `matrix` expressions fail the step.
- **Stubbed `github.*` context:** `github.workspace`, `github.action_path`, `github.action_repository`, and `github.action_ref` show the actual build directory and action. Other `github.*` fields use fixed stubs, such as `github.repository: "atomic/blueprint"`, `github.sha: "0000000000000000000000000000000000000000"`, `github.token: ""`, and `github.event: {}`.
</Accordion>

Important blueprint rules:

- **Platforms and validation.** `runs-on` accepts a string or a list, and matches without case sensitivity. `default` and `linux` are aliases. `macos` and `windows` are explicit.
  - A file can hold many YAML documents with `---` between them, if no two documents are for the same platform.
  - A machine runs only its matching document. But Atomic validates **all** documents in the file.
- **Shell.** `shell` accepts `"default"`, `"bash"`, or `"powershell"`, without case sensitivity.
  - `run` steps run in bash (Git Bash on Windows) with `set -e`.
  - `shell: powershell` runs PowerShell on Windows with `$ErrorActionPreference = 'Stop'`. On Linux and macOS, `run` steps always run in bash.
  - Commands must be non-interactive.
- **Environment.** A step `env:` applies only to that step, and overrides `$ENVRC`.
  - In bash, Atomic sources `$ENVRC` with `set -a`. As a result, Atomic exports plain `KEY=VALUE` lines in `$ENVRC` to later steps and to the bash tool of the resumed session. You do not need `export`. An example is `echo "API_URL=http://localhost:3000" >> "$ENVRC"`.
  - On Windows, Git Bash evaluates `$ENVRC`, and Atomic automatically changes `PATH` back. From PowerShell steps, write UTF-8 bash assignments with LF line endings and no BOM to `$env:ENVRC`.
  - `$ENVRC` starts empty on each build. For this reason, `maintenance` must not depend on values that `initialize` wrote during an earlier build.
- **Timeout.** Atomic stops all steps that run longer than 3 hours, and marks them as failed.
- **Includes.** The repository blueprint can list workspace directories, or `DIR/.atomic/blueprint.yaml` paths, in `includes`, without `..` or duplicates. Workspace blueprints cannot declare `includes`. Global blueprints ignore `includes`. Only global blueprints allow `post-build`.
- **Ignored keys.** Atomic ignores `clone` with a warning, because resume restores the recorded tree. `cache` causes a warning that points to `resume.cache`. Atomic silently ignores other unknown keys.

<Note>
The legacy `.atomic/setup` and `resume.setupCommand` are removed. Move setup commands into `maintenance` in `.atomic/blueprint.yaml` or `~/.atomic/agent/blueprint.yaml`.
</Note>

### How blueprint builds run

When resume restores a worktree, Atomic builds in this order:

1. The global `initialize` and `maintenance`.
2. The `initialize` and `maintenance` of each repository, followed by its included workspaces.
3. The global `post-build`.

Atomic never builds local checkouts that resume directly.

<Note>
**Project trust is necessary.** A restored worktree is a new directory. As a result, project trust starts unset, as for a new clone. Repository blueprints run only for trusted projects: saved trust, `--approve`, or `"defaultProjectTrust": "always"`.
- Untrusted worktrees skip project instructions, resources, and blueprint builds. The agent still gets `maintenance` and `knowledge`, marked as not run yet.
- The global blueprint runs only when a minimum of one restored worktree is trusted.
</Note>

Builds are differential. Atomic compares each workspace blueprint against the last successful build on this machine:

- Workspaces with no changes skip `initialize`, and run only `maintenance`.
- New or edited workspaces, and workspaces that failed before, run `initialize` and `maintenance`.
- A full build runs across all workspaces, also the global `initialize`. It runs when the global blueprint changes, or when the last full build is older than 7 days.

A step fails in these cases:

- Its command exits with a nonzero code, or causes a PowerShell error.
- It times out after 3 hours.
- It cannot start. Atomic tries temporarily busy executables again for a maximum of 2 seconds before it fails.

When a step fails, Atomic skips the remaining steps of that blueprint. Other repositories and workspaces continue their builds. A blueprint failure never blocks the session resume. The following table shows each blueprint build outcome:

| Outcome | Result | What you see |
| --- | --- | --- |
| Repository or workspace blueprint failed | Partial. Worktree files are complete and usable. | A warning that names the blueprint, the step that failed, and the log path |
| Global blueprint or `post-build` failed | Failed. Repository blueprints do not run. | A clear warning. The session still resumes |
| No blueprint, untrusted worktree, or no matching platform | Nothing ran | Nothing |

On Windows, Atomic can be unable to track a stopped step as a process group after its root command exited. Then Atomic shows a warning that child processes can still run. Look for leftover processes before you try again.

The blueprint build state is in `~/.atomic/agent/worktree-snapshots/`:

- `blueprint-logs/`: logs for each step, with the command, timestamps, duration, exit status, and output.
- `blueprint-builds/ledger.json`: the differential build ledger on this machine.
- `blueprint-builds/locks/ROOT_KEY.json`: the active build lock for each restored worktree.
- `blueprint-env/HASH.envrc`: the exported session environment written to `$ENVRC`.

To recover from a failed build, read the step log, correct the environment or blueprint, and resume again.

### Start the first turn while the build runs {#start-the-first-turn-while-the-build-runs}

`resume.waitForBlueprint` controls if Atomic waits for blueprint builds before it opens the session:

- `"prompt"` (default in interactive mode): opens the session after the build is complete.
- `"tools"` (default in `-p`, `--mode json`, `--mode rpc`, and SDK sessions): opens the session immediately after Atomic restores the files. As a result, the first model request starts while the build runs in the background.

In `"tools"` mode, Atomic tells the agent that the environment build is not complete.

- Atomic holds all tool calls and shell commands in the restored worktree until the build ends. This includes forks or changes into that worktree.
- The first waiting tool call gets the build result before its own output.
- Atomic delivers warnings one time, on stderr (`-p`) or in a `blueprint_build_finished` event (`--mode json` and `--mode rpc`).

When you interrupt a turn, the tool wait cancels, but the build does not stop. `atomic -p` and `--mode json` show their answer, and exit after the build is complete.

Stopped builds and builds at the same time:

- **Graceful stop (Ctrl-C, signals, or RPC stdin closing).** Atomic stops running build processes, and builds the worktree again on the next resume.
- **Abrupt kill (`SIGKILL`).** On Unix, the next resume cancels the interrupted build, and ends the confirmed recorded build processes. Then it builds the worktree again, with a warning that names the step logs. On Windows, step processes exit with Atomic. As a result, the next resume builds the same worktree again.
- **Resumes on one worktree at the same time.** Only one build runs for each worktree. When you go back to a session whose build still runs, you join it. A different Atomic process waits a maximum of 5 minutes, and then builds again with a warning. While it waits, it shows a stderr line or sends `blueprint_build_waiting`.
- **Blueprint ledger updates at the same time.** Builds on the same machine take turns to save their results. Atomic tells you when it waits for a different writer. If it can tell that the writer stopped, it continues, and does not wait for the lock to expire. Locks from older versions that do not identify a writer still expire after 15 seconds without a refresh.

To override the mode default, set `resume.waitForBlueprint` in settings:

```json
{ "resume": { "waitForBlueprint": "prompt" } }
```

An installed extension can refuse saved project trust. See [Project trust](/security#project-trust). Then resume always delays the blueprint build, as in `"tools"`, until trust is decided. Untrusted worktrees stay without a build.

<Accordion title="SDK and JSON/RPC events for background blueprint builds">
- **`blueprint_build_finished`** (SDK hook: `onBlueprintBuildFinished(listener)`): sent one time when a background build ends, with `{ type: "blueprint_build_finished", sessionId, roots, notices }`. Each notice is `{ type: "info" | "warning", message }`.
- **`blueprint_build_waiting`** (SDK hook: `onBlueprintBuildWaiting(listener)`): sent when a resume waits for the build of a different process on the same worktree, with `{ type: "blueprint_build_waiting", root, message }`.
- On the first subscription, both hooks send again the events from the current process that they did not announce yet. They return an unsubscribe function. To wait explicitly until the build is complete, use `blueprintBuildSettled(sessionId)` in the SDK.
</Accordion>

### What the agent sees

The first turn of a resumed session includes the `maintenance` steps and `knowledge` items of each applicable blueprint. Each item has its build status: ran in this build, not run yet, or partial with the step that failed and the log path.

- If dependencies change, the agent runs `maintenance` again itself.
- The default system prompt of Atomic also tells the agent to keep `.atomic/blueprint.yaml` current as the project setup changes. The agent does not change `~/.atomic/agent/blueprint.yaml` unless you ask.

### Caches for runners {#caches-for-runners}

Ephemeral runners start with an empty home directory on each job. To calculate cache keys, restore prefixes, and paths for CI cache actions such as `actions/cache`, run `atomic blueprint cache-key`. Atomic never uploads or downloads caches itself:

```bash
atomic blueprint cache-key [DIR] [--format text|json|github-output]
```

Atomic automatically finds package stores from the lockfiles at the repository root. It does not automatically find lockfiles in subdirectories of monorepos.

- It reads the project `resume.cache` from `.atomic/settings.json` without project trust. It validates paths and refuses credential locations, and it runs no project code.
- It hashes the root `.atomic/blueprint.yaml`.

<Accordion title="Auto-detected package stores (11 ecosystems)">
| Root files | Detected stores (Linux default) |
| --- | --- |
| `package-lock.json`, `npm-shrinkwrap.json` | `~/.npm` (`npm_config_cache`) |
| `pnpm-lock.yaml` | `~/.local/share/pnpm/store` (`npm_config_store_dir`, `PNPM_HOME`, `XDG_DATA_HOME`) |
| `yarn.lock` | `~/.cache/yarn` (`YARN_CACHE_FOLDER`); with `.yarnrc.yml`, `~/.yarn/berry/cache` (`YARN_GLOBAL_FOLDER`) |
| `bun.lock`, `bun.lockb` | `~/.bun/install/cache` (`BUN_INSTALL_CACHE_DIR`, `BUN_INSTALL`) |
| `Cargo.lock` | `~/.cargo/registry`, `~/.cargo/git` (`CARGO_HOME`) |
| `uv.lock` | `~/.cache/uv` (`UV_CACHE_DIR`) |
| `requirements.txt`, `Pipfile.lock` | `~/.cache/pip` (`PIP_CACHE_DIR`) |
| `poetry.lock` | `~/.cache/pypoetry` (`POETRY_CACHE_DIR`) |
| `go.sum` | `~/go/pkg/mod`, `~/.cache/go-build` (`GOMODCACHE`, `GOPATH`, `GOCACHE`) |
| `build.gradle(.kts)`, `settings.gradle(.kts)`, `gradle.lockfile`, Gradle wrapper | `~/.gradle/caches`, `~/.gradle/wrapper` (`GRADLE_USER_HOME`) |
| `pom.xml` | `~/.m2/repository` |

The environment variables in parentheses override each store path. `XDG_CACHE_HOME` moves the Linux `~/.cache` paths.

- On macOS, Yarn v1 uses `~/Library/Caches/Yarn`, pip uses `~/Library/Caches/pip`, and Poetry uses `~/Library/Caches/pypoetry`. The Go build cache uses `~/Library/Caches/go-build`, and pnpm uses `~/Library/pnpm/store`. The other stores use the same paths as on Linux: npm, uv, Bun, Cargo, Go modules, Gradle, and Maven.
- On Windows, paths use `%LOCALAPPDATA%`: `npm-cache`, `pnpm\store`, `Yarn\Cache`, `uv\cache`, `pip\Cache`, `pypoetry\Cache`, and `go-build` for `GOCACHE`.
</Accordion>

Declare more package stores in `resume.cache` in `.atomic/settings.json`. A project list replaces the global list. Blueprints themselves do not declare caches:

```json
{
  "resume": {
    "cache": [
      { "paths": ["/opt/tool-cache"] },
      { "paths": ["~/.cache/custom"], "keyFiles": ["Cargo.lock", "rust-toolchain.toml"] }
    ]
  }
}
```

Each entry has `paths`, an optional `"kind": "store"` (the default), and an optional `keyFiles`:

- Paths must be absolute, or start with `~/`, outside the worktree. They join the `stores` entry.
- `keyFiles` lists files, relative to the root, that Atomic hashes into the key. The default is the lockfiles and toolchain files that Atomic finds. `keyFiles` cannot be empty. With `[]`, Atomic ignores the entry and shows a warning. It cannot contain `..` or absolute or drive paths.
- Paths must be literal paths, without glob characters (`*`, `?`, `[`, `]`, `{`, `}`) or a leading `!`. Atomic skips entries that are not valid, and shows a warning.

The following table shows the cache entries that `atomic blueprint cache-key` writes:

| Entry | Paths | Key changes when |
| --- | --- | --- |
| `stores` | The package stores that Atomic finds, and the `resume.cache` store paths | Lockfiles, `keyFiles`, `resume.cache`, the root repository blueprint, the OS, or the architecture change |
| `atomic` | The compiled extension cache of Atomic | The Atomic version, the OS, or the architecture change |

Atomic does not write entries that have no paths.

<Accordion title="Excluded credential paths">
To protect secrets, `cache-key` does not include these paths:

- Store paths in the worktree.
- Credential locations. See [What is saved and what is left out](/worktree-snapshots#what-is-left-out).
- `AGENT_DIR/auth.json`.
- The home credential paths that follow, and each parent directory that contains one. For example, Atomic does not include `~/.cargo`, because it holds `~/.cargo/credentials`. It allows `~/.cargo/registry`.

`.aws`, `.azure`, `.cargo/credentials`, `.cargo/credentials.toml`, `.config/gcloud`, `.config/gh`, `.docker/config.json`, `.gem/credentials`, `.git-credentials`, `.gnupg`, `.gradle/gradle.properties`, `.kube`, `.m2/settings.xml`, `.netrc`, `.npmrc`, `.pypirc`, `.ssh`, `.terraform.d/credentials.tfrc.json`, and `.yarnrc.yml`.

The checks are not case-sensitive, and they work across symlinks. Atomic shows a warning on stderr for each path that it does not include.
</Accordion>

To write `ENTRY_NAME-key`, `ENTRY_NAME-restore-prefix`, and `ENTRY_NAME-paths` lines for `$GITHUB_OUTPUT`, use `--format github-output`. For a full GitHub Actions workflow, see [Caching between runs](/guides/team-setup#caching-between-runs).

## What can stop a resume

Before Atomic restores anything, it checks the necessary setup in one pass: the storage adapter, its credentials, and Git.

A session resume fails only in these cases:

- Atomic cannot read the session.
- The recorded directory of the session is missing in a non-interactive run.
- Shared storage times out.

Snapshot storage problems, OS mismatches (`os-mismatch`), and blueprint failures never block the conversation. Atomic reports one plain notice, and continues.

The following table shows frequent resume problems and how to correct them:

| Symptom | What to do |
| --- | --- |
| Session ID not found on this machine | If this machine keeps sessions locally, join the shared database with `atomic storage join`, and remove a `sessions.storage` override. If the machine already joined, examine the session ID, the database URL, and the table prefix. |
| Missing storage adapter, missing or unreadable credentials, or offline mode | Do each correction that the error lists: run `atomic install`, create the password or token file, or unset offline mode. |
| Git cannot start | Install Git on `PATH`, and try again. Session resumes still open with the conversation only. |
| Shared database not available, or timed out after 15 seconds | Examine the connection with `atomic storage status`, and resume again. |
| Snapshot storage unset or not available, or snapshot from a different OS (`os-mismatch`) | To verify `snapshots.storage` and the credentials, run `atomic snapshots status --check`. You can also wake the snapshot on a machine that runs the same operating system. |
| Local worktree image has unsaved edits (`kept`), or a restored base fails verification | To examine the chain, run `atomic snapshots status`. To discard unsaved edits, add `--force` to an explicit `atomic snapshots restore`. To keep local edits on a new chain, use `atomic snapshots fork --new-chain`. |

Secret values never show in error messages. Errors name only the file or the environment variable.

<Accordion title="SDK resume and blueprint error classes">
All resume and blueprint errors have a stable `code`, `hint`, `retryable`, and JSON-safe `fields`. `@bastani/atomic` exports them:

- **Resume and snapshot errors:** `ResumeNotFoundError` (`not-found`, reasons `local-storage-not-joined` / `shared-miss`), `ResumePreconditionError` (`preconditions-unmet`), `ResumeCatalogUnavailableError` (`catalog-unavailable`), `ResumeCatalogTimeoutError` (`catalog-timeout`), `GitUnavailableError`, `WorkspaceRestoreError`, and `SnapshotError` (with `isResume*Error` and `isSnapshotError` guards). See [Resuming on another machine](/sdk/reference#resuming-on-another-machine) and [Worktree snapshot errors](/worktree-snapshots/reference#errors).
- **Blueprint errors (`BlueprintError`):** A resume never throws a `BlueprintError`. Builds record failures in `BlueprintBuildOutcome.failures`, so that the session still resumes with warnings:
  - `BlueprintInvalidError` (`code: "blueprint-invalid"`): YAML that is not valid, or a rule violation (`reason`: `yaml-syntax`, `not-a-mapping`, `invalid-shell`, `invalid-field`, `uses-in-maintenance`, `run-and-uses`, `missing-run-or-uses`, `with-without-uses`, `invalid-uses-reference`, `duplicate-platform`, `nested-includes`, `include-parent-path`, `duplicate-include`, or `post-build-not-global`).
  - `BlueprintStepFailedError` (`code: "blueprint-step-failed"`): a step exited with a nonzero code, a signal stopped it, or it could not start (`exitStatus`, `signal`, `logPath`).
  - `BlueprintStepTimedOutError` (`code: "blueprint-step-timed-out"`): a step was longer than its 3-hour timeout (`timeoutMs`, `elapsedMs`, `phase`, `logPath`).
  - `BlueprintUsesUnsupportedError` (`code: "blueprint-uses-unsupported"`): a `uses` action could not run (`reason`: `docker-action`, `unknown-action-type`, `action-not-found`, `action-fetch-failed`, `action-metadata-invalid`, `node-unavailable`, `required-input-missing`, or `unsupported-expression`).
  - `BlueprintBuildFailedError` (`code: "blueprint-build-failed"`): a failure of the build infrastructure (`phase`: `read-blueprint`, `ledger`, `environment`, or `unknown`).
  - To match them, and send them across boundaries, use `isBlueprintError`, `isBlueprintInvalidError`, `isBlueprintStepFailedError`, `isBlueprintStepTimedOutError`, `isBlueprintUsesUnsupportedError`, `isBlueprintBuildFailedError`, `findBlueprintError`, `serializeBlueprintError`, and `rehydrateBlueprintError`.
</Accordion>

## Long paths on Windows {#long-paths-on-windows}

Sessions resume on Windows in the same way as on Linux and macOS. See [Windows setup](/windows).

Atomic stores blueprint state, snapshot base caches, and worktree images in `%USERPROFILE%\.atomic\agent`, unless `ATOMIC_CODING_AGENT_DIR`, `snapshots.imageDir`, or `snapshots.baseCacheDir` overrides it. If deep repository paths are near the Windows path limits, enable Git `core.longpaths`, and set `ATOMIC_CODING_AGENT_DIR` to a shorter folder:

```powershell
$env:ATOMIC_CODING_AGENT_DIR = "C:\atomic\agent"
```

## Next steps

- [Save and restore worktree snapshots](/worktree-snapshots): prepare base images, save, restore, roll back, and fork chains.
- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage): configure Azure Blob, Amazon S3, or Google Cloud Storage.
- [Set up teams and CI](/guides/team-setup): share Intercom, and configure GitHub Actions runner caches.
