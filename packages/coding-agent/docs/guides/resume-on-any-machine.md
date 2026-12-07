---
title: "Resume sessions on any machine"
sidebarTitle: "Resume anywhere"
description: "Continue sessions on another machine using shared PostgreSQL storage, worktree snapshots, environment blueprints, and CI runner caches."
---

Use this guide if you share one PostgreSQL session database across several machines and want to start a session on one machine and continue it on another. By the end of this page, you can join machines to shared PostgreSQL storage, pair it with opt-in worktree snapshots, configure environment blueprints, and generate runner cache keys.

This page focuses on multi-machine session resume and blueprints. For configuring PostgreSQL roles and TLS, see [PostgreSQL setup](/storage/postgres). For worktree snapshot setup, rollback, and fork workflows, see [Save and restore worktree snapshots](/worktree-snapshots).

## Before you begin

Before setting up multi-machine session resume, confirm that you have:

- Atomic 0.11.0 or later installed on every machine.
- A PostgreSQL 16 or newer database reachable from each machine.
- Optional: a cloud object storage bucket or container (Azure Blob or ADLS Gen2, Amazon S3, or Google Cloud Storage) if you want worktree snapshots across machines on the same OS.

## Join each machine

Every machine must use the same shared [PostgreSQL](/storage/postgres) database (PostgreSQL 16 or newer).

<Steps>
  <Step title="Set up the database once">
    Create the owner and runtime roles, then run `atomic storage migrate` as the owner role (and re-run it after each Atomic upgrade). See [Set up the database](/storage/postgres#set-up-the-database).
  </Step>
  <Step title="Join every machine as the runtime role">
    Install the PostgreSQL adapter, save the runtime role's password in a private file, join the database, and restart Intercom:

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
Never put a password in the database URL. Always pass credentials with `--password-file`, `--token-file`, or `--auth` (see [Join a machine](/storage/postgres#join-a-machine)). A URL containing a password is rejected immediately.
</Warning>

`atomic storage join` stores sessions in the shared database so any joined machine can resume them. If a machine sets `sessions.storage` to `{}` (keeping sessions local while sharing only Intercom), remove that setting so its sessions go to the shared database too. See [Sharing storage across hosts](/storage#sharing-storage-across-hosts).

To carry repository edits, build artifacts, and untracked files across machines on the same operating system, turn worktree snapshots on and point `snapshots.storage` at shared cloud object storage (Azure Blob Storage or ADLS Gen2, Amazon S3 or S3-compatible stores, or Google Cloud Storage; see [Store snapshots in the cloud](/worktree-snapshots/cloud-storage)). Session storage keeps conversations and small pointers; snapshot storage keeps prepared bases and chunked disk-image diffs; snapshot data never goes into PostgreSQL or SQLite.

Worktree snapshots are off by default on fresh installs and after upgrading from Atomic 0.10.x. They are effectively on only when requested on and configured with valid `snapshots.storage`. Otherwise Atomic writes no snapshot data anywhere, shows one plain notice, and resumes the conversation only.

Disk-image snapshots capture everything inside the mounted worktree image (including untracked files, build artifacts, and submodules inside the image). Running processes and files outside the image aren't saved, and restoring onto a different operating system is refused with `os-mismatch` so the session continues conversation-only. See [What is saved and what is left out](/worktree-snapshots#what-is-left-out).

## Resume a session

Resume a session with `atomic --session SESSION_ID`, `atomic --resume`, or `/resume` (see [Resuming and deleting sessions](/sessions#resuming-and-deleting-sessions)). When you resume, Atomic handles the session as follows:

- **Conversation restore:** Reads the session history from shared PostgreSQL storage and continues the conversation from its saved branch.
- **Disk-image blockdiff restore:** When worktree snapshots are effectively on (requested on with valid `snapshots.storage`), verifies OS and format compatibility, checks the chain head, ensures the verified prepared base, reassembles 8 MiB diff chunks, applies onto a writable image, and mounts (see [Save and restore worktree snapshots](/worktree-snapshots)). Existing local images with unsaved edits are preserved (`kept`) unless you pass `--force` on an explicit restore or rollback.
- **Pre-0.11.0 sessions:** Opens conversation-only. Atomic never restores pre-0.11.0 Git-patch `worktree_snapshot` entries; it lazily replaces them in place with tombstones after your first prompt (never during startup) and sweeps unreferenced old blobs in the background once sessions stay unchanged for 24 hours after the sweep marks them, measured on the database server's clock on PostgreSQL and on the machine's clock on SQLite.
- **Status and timing diagnostics:** Run `atomic snapshots status` (or `/session snapshot` in interactive mode) to inspect requested and effective snapshot state and the **Last resume** timing breakdown, or run `ATOMIC_TIMING=1 atomic --session SESSION_ID` to print timings to stderr.

If the recorded directory is missing, an interactive run lets you continue in the directory you launched from or fork a new session there ([Missing working directory](/sessions#resuming-and-deleting-sessions)). If shared storage doesn't respond within 15 seconds, `atomic --session`, `--resume`, `--continue`, and `/resume` stop without modifying anything; verify connectivity with `atomic storage status` and try again.

For SDK resume behavior with `createAgentSession({ sessionManager })`, see [Worktree snapshots in the SDK](/sdk#worktree-snapshots) and [SDK session storage](/sdk/storage).

### When the session is already open {#when-the-session-is-already-open}

A session runs in one process at a time. `atomic --session`, `--resume`, and `--continue` claim the session before writing to it or restoring checkouts. If another live process on the same agent directory already holds the session, resume makes no changes and exits with code `75`:

```text
Error: Session SESSION_ID is already open in process PID on HOST. Nothing was changed. Close it there or wait for that process to exit, then resume again.
```

Interactive mode prints the same message before starting. If several resumes start simultaneously, one succeeds and the others exit with code `75`.

Atomic uses two separate coordination records:

- **Session claims (`~/.atomic/agent/session-claims/SESSION_ID.json`).** Prevent concurrent resumes across processes sharing an agent directory. Claims left by dead processes (such as after `SIGKILL`) are taken over automatically—matching holders by PID and, on Linux and Windows, by process start time so reused PIDs never block resume. Claims refresh every 15 seconds and expire after 60 seconds without a refresh on another host sharing the directory.
- **Open-session markers (SQL `session_open` or `AGENT_DIR/open-sessions/SESSION_ID/TOKEN.json`).** Track active sessions across every host sharing a database so another host can't delete an open session and one-way shared-history schema upgrades wait until older releases close. Markers refresh every 15 seconds, expire after 60 seconds from another host, and expire after 24 hours without a refresh on same-host markers that lack a process start timestamp (such as on macOS).

If a process using a different agent directory writes to the same session in shared storage at the same time, the conflicting write stops with `Another process wrote to session SESSION_ID ...` and exit code `1`. Resume again to continue from saved state.

## Resume subagents on another machine

Both fresh and forked (`context: "fork"`) subagents store their sessions in the launching parent's shared database and can resume and export on another machine.

When a background subagent resumes on another machine, Atomic opens its session from shared PostgreSQL storage, describes any repository `.atomic/blueprint.yaml` context in place, and restores a disk-image worktree snapshot when snapshots are turned on with valid `snapshots.storage`.

Only subagents whose parent uses JSONL session files, and file-backed subagents from earlier releases, stay tied to the machine that launched them and report as unrestorable elsewhere.

## Set the environment up with a blueprint {#set-the-environment-up-with-a-blueprint}

A fresh checkout or base image may still need runtimes, dependencies, or environment variables set up. A *blueprint* defines how Atomic builds or updates the environment. Atomic uses the [blueprint](https://docs.devin.ai/onboard-devin/environment/blueprints) YAML format, reading `.atomic/blueprint.yaml` instead of `.devin/blueprint.yaml` (Atomic never reads `.devin/` paths).

The following table lists the three blueprint scopes and their working directories:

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
**Always set `runs-on` for macOS or Windows.** If a blueprint omits `runs-on`, Atomic defaults to `["linux"]` only, which silently skips the blueprint on macOS and Windows. Set `runs-on: [macos]`, `runs-on: [windows]`, or `runs-on: [linux, macos, windows]`, or define separate `---`-separated YAML documents per operating system.
</Warning>

The following table summarizes each blueprint section:

| Section | Purpose | When it runs |
| --- | --- | --- |
| `initialize` | Install tools, runtimes, and system packages | During a build |
| `maintenance` | Install or update project dependencies. Keep it fast and incremental (for example `npm install` rather than `npm ci`) | During a build. Shown to the agent at session start, never run automatically at prompt time |
| `knowledge` | List of `{ name, contents }` items (by convention `lint`, `test`, and `build`) | Never executed. Provided to the agent as context |
| `post-build` | Verify the assembled environment (global blueprint only) | During a build, after all repositories |

Each section accepts a single string (one `run` step) or a list of steps. A step is a bare string, `{ name?, run, env? }`, or `{ name?, uses, with?, env? }`, never both `run` and `uses`. `with` applies only to `uses`: YAML scalars convert to strings, `null` becomes `""`, and YAML arrays or objects serialize as JSON strings.

`uses` accepts `github.com/OWNER/REPO[/SUBPATH]@REF` in `initialize` and `post-build` (never in `maintenance`, where Atomic rejects it). Owner must start with an alphanumeric character and use `[A-Za-z0-9-]`, repo uses `[A-Za-z0-9._-]`, and `REF` can't start with `-` or contain whitespace, control characters, or `~^:?*[\`. Anything an action writes to `GITHUB_ENV` or `GITHUB_PATH` is appended to `$ENVRC` automatically for later steps and the session. Actions cache under `~/.atomic/agent/blueprint-actions`; set `ATOMIC_BLUEPRINT_GITHUB_BASE_URL` to fetch actions from a host other than `https://github.com`.

<Accordion title="GitHub Actions compatibility details">
- **Supported action types:** Node.js actions targeting `node12`, `node16`, `node20`, or `node24`, and composite actions. Docker actions and unknown `runs.using` types fail the step.
- **Lifecycle hooks:** Node.js actions run `runs.pre` (respecting `runs.pre-if`) and `runs.main`. `runs.post` and `runs.post-if` are ignored.
- **Nesting limit:** Composite actions can nest nested `uses` steps up to **10** levels deep.
- **Expressions:** Composite actions support `contains`, `startsWith`, `endsWith`, `format`, `join`, `toJSON`, `fromJSON`, `always`, `success`, `failure`, and `cancelled`, along with standard comparison and boolean operators. `hashFiles`, `secrets`, and `matrix` expressions fail the step.
- **Stubbed `github.*` context:** `github.workspace`, `github.action_path`, `github.action_repository`, and `github.action_ref` reflect the actual build directory and action. Other `github.*` fields use fixed stubs (such as `github.repository: "atomic/blueprint"`, `github.sha: "0000000000000000000000000000000000000000"`, `github.token: ""`, `github.event: {}`).
</Accordion>

Key blueprint rules:

- **Platforms and validation.** `runs-on` accepts a string or list matched case-insensitively (`default` and `linux` are aliases; `macos` and `windows` are explicit). A file can hold multiple `---`-separated YAML documents as long as no two documents target the same platform. A machine runs only its matching document, but Atomic validates **every** document in the file.
- **Shell.** `shell` accepts `"default"`, `"bash"`, or `"powershell"` (case-insensitive). `run` steps execute in bash (Git Bash on Windows) with `set -e`. Setting `shell: powershell` runs PowerShell on Windows with `$ErrorActionPreference = 'Stop'` (on Linux and macOS, `run` steps always execute in bash). Commands must be non-interactive.
- **Environment.** Step `env:` applies to that step only and overrides `$ENVRC`. In bash, Atomic sources `$ENVRC` with `set -a`, so plain `KEY=VALUE` lines appended to `$ENVRC` (for example `echo "API_URL=http://localhost:3000" >> "$ENVRC"`) are exported to later steps and the resumed session's bash tool without needing `export`. On Windows, `$ENVRC` is evaluated by Git Bash with `PATH` converted back automatically; from PowerShell steps, write UTF-8 bash assignments with LF line endings and no BOM to `$env:ENVRC`. `$ENVRC` starts empty on every build, so `maintenance` shouldn't depend on values `initialize` wrote during an earlier build.
- **Timeout.** Any step running longer than 3 hours is stopped and marked failed.
- **Includes.** The repository blueprint can list workspace directories (or `DIR/.atomic/blueprint.yaml` paths) in `includes`, without `..` or duplicates. Workspace blueprints can't declare `includes`, global blueprints ignore `includes`, and only global blueprints allow `post-build`.
- **Ignored keys.** `clone` is ignored with a warning because resume restores the recorded tree. `cache` triggers a warning pointing to `resume.cache`. Other unknown keys are ignored silently.

<Note>
Legacy `.atomic/setup` and `resume.setupCommand` have been removed. Move setup commands into `.atomic/blueprint.yaml` (or `~/.atomic/agent/blueprint.yaml`) under `maintenance`.
</Note>

### How blueprint builds run

When resume restores a worktree, Atomic builds in order: global `initialize` and `maintenance`, then each repository's `initialize` and `maintenance` (followed by its included workspaces), then global `post-build`. Existing local checkouts that resume directly are never built.

<Note>
**Project trust required.** A restored worktree is a new directory, so project trust starts unset just like a fresh clone. Repository blueprints run only for trusted projects (saved trust, `--approve`, or `"defaultProjectTrust": "always"`). Untrusted worktrees skip project instructions, resources, and blueprint builds (the agent still receives `maintenance` and `knowledge` marked as not yet run), and the global blueprint runs only when at least one restored worktree is trusted.
</Note>

Builds are differential. Atomic compares each workspace blueprint against the last successful build on this machine:

- Unchanged workspaces skip `initialize` and run only `maintenance`.
- New, edited, or previously failed workspaces run both `initialize` and `maintenance`.
- A full rebuild runs across all workspaces (including global `initialize`) whenever the global blueprint changes or the last full build is older than 7 days.

A step fails if its command exits non-zero, raises a PowerShell error, times out after 3 hours, or can't start (Atomic retries temporarily busy executables for up to 2 seconds before failing). When a step fails, the remaining steps of that blueprint are skipped while other repositories and workspaces continue building. A blueprint failure never blocks resuming the session. The following table summarizes each blueprint build outcome:

| Outcome | Result | What you see |
| --- | --- | --- |
| Repository or workspace blueprint failed | Partial. Worktree files are intact and usable. | Warning naming the blueprint, failing step, and log path |
| Global blueprint or `post-build` failed | Failed. Repository blueprints don't run. | Prominent warning; the session still resumes |
| No blueprint, untrusted worktree, or no matching platform | Nothing ran | Nothing |

On Windows, if a stopped step couldn't be tracked as a process group after its root command exited, Atomic warns that child processes might still be running; check for leftover processes before retrying.

Blueprint build state lives under `~/.atomic/agent/worktree-snapshots/`:

- `blueprint-logs/`: per-step logs with command, timestamps, duration, exit status, and output.
- `blueprint-builds/ledger.json`: differential build ledger on this machine.
- `blueprint-builds/locks/ROOT_KEY.json`: active build lock per restored worktree.
- `blueprint-env/HASH.envrc`: exported session environment written to `$ENVRC`.

To recover from a failed build, read the step log, fix the environment or blueprint, and resume again.

### Start the first turn while the build runs {#start-the-first-turn-while-the-build-runs}

`resume.waitForBlueprint` controls whether Atomic waits for blueprint builds before opening the session:

- `"prompt"` (default in interactive mode) opens the session after the build finishes.
- `"tools"` (default in `-p`, `--mode json`, `--mode rpc`, and SDK sessions) opens the session immediately after restoring files so the first model request starts while the build runs in the background.

In `"tools"` mode, Atomic tells the agent that the environment is still building and holds every tool call and shell command in the restored worktree (including forks or switches into that worktree) until the build settles. The first waiting tool call receives the build result ahead of its own output. Warnings are delivered once on stderr (`-p`) or in a `blueprint_build_finished` event (`--mode json` and `--mode rpc`).

Interrupting a turn cancels the tool wait without stopping the build. `atomic -p` and `--mode json` print their answer and exit after the build finishes.

Stopping and concurrent builds:

- **Graceful stop (Ctrl-C, signals, or RPC stdin closing).** Atomic stops running build processes and rebuilds the worktree on the next resume.
- **Abrupt kill (`SIGKILL`).** On Unix, the next resume cancels the interrupted build, ends confirmed recorded build processes, and rebuilds the worktree with a warning naming the step logs. On Windows, step processes exit with Atomic, so the next resume rebuilds the same worktree.
- **Concurrent resumes on one worktree.** Only one build runs per worktree. Switching back to a session whose build is still running joins it. Another Atomic process waits up to 5 minutes (printing a stderr line or emitting `blueprint_build_waiting`) before rebuilding with a warning.
- **Concurrent blueprint ledger updates.** Builds on the same machine take turns saving their results. Atomic tells you when it is waiting for another writer. If it can tell that writer has stopped, it continues without waiting for the lock to expire. Locks from older versions that don't identify a writer still expire after 15 seconds without a refresh.

To override the mode default, set `resume.waitForBlueprint` in settings:

```json
{ "resume": { "waitForBlueprint": "prompt" } }
```

When an installed extension can decline saved project trust ([Project trust](/security#project-trust)), resume always defers the blueprint build like `"tools"` until trust is decided, and untrusted worktrees stay unbuilt.

<Accordion title="SDK and JSON/RPC events for background blueprint builds">
- **`blueprint_build_finished`** (SDK hook: `onBlueprintBuildFinished(listener)`): emitted once when a background build settles, with `{ type: "blueprint_build_finished", sessionId, roots, notices }` where each notice is `{ type: "info" | "warning", message }`.
- **`blueprint_build_waiting`** (SDK hook: `onBlueprintBuildWaiting(listener)`): emitted when a resume waits for another process's build on the same worktree, with `{ type: "blueprint_build_waiting", root, message }`.
- Both hooks replay any unannounced events from the current process when first subscribed and return an unsubscribe function. Use `blueprintBuildSettled(sessionId)` in the SDK to await build completion explicitly.
</Accordion>

### What the agent sees

The first turn of a resumed session includes each applicable blueprint's `maintenance` steps and `knowledge` items, tagged with their build status (ran in this build, not yet run, or partial with the failing step and log path). The agent reruns `maintenance` itself if dependencies change. Atomic's default system prompt also guides the agent to maintain `.atomic/blueprint.yaml` as project setup evolves, leaving `~/.atomic/agent/blueprint.yaml` alone unless asked.

### Caches for runners {#caches-for-runners}

Ephemeral runners start with an empty home directory on every job. Run `atomic blueprint cache-key` to compute cache keys, restore prefixes, and paths for CI cache actions such as `actions/cache` (Atomic never uploads or downloads caches itself):

```bash
atomic blueprint cache-key [DIR] [--format text|json|github-output]
```

Atomic detects package stores automatically from lockfiles at the repository root (subdirectory lockfiles in monorepos aren't auto-detected). It reads project `resume.cache` from `.atomic/settings.json` without requiring project trust (validating paths and refusing credential locations without executing any project code) and hashes the root `.atomic/blueprint.yaml`.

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

Environment variables in parentheses override each store path, and `XDG_CACHE_HOME` moves Linux `~/.cache` paths. On macOS, Yarn v1 uses `~/Library/Caches/Yarn`, pip uses `~/Library/Caches/pip`, Poetry uses `~/Library/Caches/pypoetry`, Go build cache uses `~/Library/Caches/go-build`, and pnpm uses `~/Library/pnpm/store` (npm, uv, Bun, Cargo, Go modules, Gradle, and Maven match Linux). On Windows, paths use `%LOCALAPPDATA%` (`npm-cache`, `pnpm\store`, `Yarn\Cache`, `uv\cache`, `pip\Cache`, `pypoetry\Cache`, and `go-build` for `GOCACHE`).
</Accordion>

Declare additional package stores under `resume.cache` in `.atomic/settings.json` (a project list replaces the global list; blueprints themselves don't declare caches):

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

Each entry takes `paths`, an optional `"kind": "store"` (the default), and optional `keyFiles`:

- Paths must be absolute or start with `~/` outside the worktree and join the `stores` entry.
- `keyFiles` lists root-relative files hashed into the key (defaulting to detected lockfiles and toolchain files). `keyFiles` can't be empty (`[]` causes the entry to be ignored with a warning) and can't contain `..` or absolute/drive paths.
- Paths must be literal paths without glob characters (`*`, `?`, `[`, `]`, `{`, `}`) or a leading `!`. Invalid entries are skipped with a warning.

The following table summarizes the cache entries that `atomic blueprint cache-key` emits:

| Entry | Paths | Key changes when |
| --- | --- | --- |
| `stores` | Detected package stores plus `resume.cache` store paths | Lockfiles, `keyFiles`, `resume.cache`, root repository blueprint, OS, or architecture change |
| `atomic` | Atomic's compiled extension cache | Atomic version, OS, or architecture change |

Entries with no paths are omitted.

<Accordion title="Excluded credential paths">
To protect secrets, `cache-key` omits store paths inside the worktree, credential locations ([What is saved and what is left out](/worktree-snapshots#what-is-left-out)), `AGENT_DIR/auth.json`, and these home credential paths (along with any parent directory containing one, so `~/.cargo` is omitted because it holds `~/.cargo/credentials`, while `~/.cargo/registry` is allowed):

`.aws`, `.azure`, `.cargo/credentials`, `.cargo/credentials.toml`, `.config/gcloud`, `.config/gh`, `.docker/config.json`, `.gem/credentials`, `.git-credentials`, `.gnupg`, `.gradle/gradle.properties`, `.kube`, `.m2/settings.xml`, `.netrc`, `.npmrc`, `.pypirc`, `.ssh`, `.terraform.d/credentials.tfrc.json`, and `.yarnrc.yml`.

Checks run case-insensitively and across symlinks, printing a warning on stderr for every omitted path.
</Accordion>

Use `--format github-output` to emit `ENTRY_NAME-key`, `ENTRY_NAME-restore-prefix`, and `ENTRY_NAME-paths` lines for `$GITHUB_OUTPUT`. See [Caching between runs](/guides/team-setup#caching-between-runs) for a full GitHub Actions workflow.

## What can stop a resume

Atomic checks required setup in one pass before restoring anything: the storage adapter, its credentials, and Git.

A session resume fails only when the session can't be read, its recorded directory is missing in a non-interactive run, or shared storage times out. Snapshot storage problems, OS mismatches (`os-mismatch`), and blueprint failures never block opening the conversation—Atomic reports one plain notice and continues.

The following table lists common resume problems and how to resolve them:

| Symptom | What to do |
| --- | --- |
| Session ID not found on this machine | If this machine keeps sessions locally, join the shared database with `atomic storage join` and remove any `sessions.storage` override. If already joined, check the session ID, database URL, and table prefix. |
| Missing storage adapter, missing or unreadable credentials, or offline mode | Follow each fix listed in the error—run `atomic install`, create the password or token file, or unset offline mode. |
| Git can't be started | Install Git on `PATH` and try again. Session resumes still open conversation-only. |
| Shared database unreachable or timed out after 15 seconds | Check connectivity with `atomic storage status` and resume again. |
| Snapshot storage unset, unreachable, or snapshot from another OS (`os-mismatch`) | Run `atomic snapshots status --check` to verify `snapshots.storage` and credentials, or wake the snapshot on a machine running the same operating system. |
| Local worktree image has unsaved edits (`kept`) or a restored base fails verification | Run `atomic snapshots status` to inspect the chain, pass `--force` on explicit `atomic snapshots restore` if you want to discard unsaved edits, or keep local edits on a new chain with `atomic snapshots fork --new-chain`. |

Secret values never appear in error messages; errors name only the file or environment variable.

<Accordion title="SDK resume and blueprint error classes">
All resume and blueprint errors carry stable `code`, `hint`, `retryable`, and JSON-safe `fields` and are exported from `@bastani/atomic`:

- **Resume and snapshot errors:** `ResumeNotFoundError` (`not-found`, reasons `local-storage-not-joined` / `shared-miss`), `ResumePreconditionError` (`preconditions-unmet`), `ResumeCatalogUnavailableError` (`catalog-unavailable`), `ResumeCatalogTimeoutError` (`catalog-timeout`), `GitUnavailableError`, `WorkspaceRestoreError`, and `SnapshotError` (with `isResume*Error` and `isSnapshotError` guards). See [Resuming on another machine](/sdk/reference#resuming-on-another-machine) and [Worktree snapshot errors](/worktree-snapshots/reference#errors).
- **Blueprint errors (`BlueprintError`):** Resuming never throws a `BlueprintError`—instead, builds record failures in `BlueprintBuildOutcome.failures` so the session still resumes with warnings:
  - `BlueprintInvalidError` (`code: "blueprint-invalid"`): invalid YAML or rule violation (`reason`: `yaml-syntax`, `not-a-mapping`, `invalid-shell`, `invalid-field`, `uses-in-maintenance`, `run-and-uses`, `missing-run-or-uses`, `with-without-uses`, `invalid-uses-reference`, `duplicate-platform`, `nested-includes`, `include-parent-path`, `duplicate-include`, or `post-build-not-global`).
  - `BlueprintStepFailedError` (`code: "blueprint-step-failed"`): step exited non-zero, stopped by a signal, or couldn't start (`exitStatus`, `signal`, `logPath`).
  - `BlueprintStepTimedOutError` (`code: "blueprint-step-timed-out"`): step exceeded its 3-hour timeout (`timeoutMs`, `elapsedMs`, `phase`, `logPath`).
  - `BlueprintUsesUnsupportedError` (`code: "blueprint-uses-unsupported"`): `uses` action couldn't run (`reason`: `docker-action`, `unknown-action-type`, `action-not-found`, `action-fetch-failed`, `action-metadata-invalid`, `node-unavailable`, `required-input-missing`, or `unsupported-expression`).
  - `BlueprintBuildFailedError` (`code: "blueprint-build-failed"`): build infrastructure failure (`phase`: `read-blueprint`, `ledger`, `environment`, or `unknown`).
  - Match and pass across boundaries with `isBlueprintError`, `isBlueprintInvalidError`, `isBlueprintStepFailedError`, `isBlueprintStepTimedOutError`, `isBlueprintUsesUnsupportedError`, `isBlueprintBuildFailedError`, `findBlueprintError`, `serializeBlueprintError`, and `rehydrateBlueprintError`.
</Accordion>

## Long paths on Windows {#long-paths-on-windows}

Sessions resume on Windows the same way as on Linux and macOS (see [Windows setup](/windows)).

Atomic stores blueprint state, snapshot base caches, and worktree images under `%USERPROFILE%\.atomic\agent` unless `ATOMIC_CODING_AGENT_DIR` (or `snapshots.imageDir` / `snapshots.baseCacheDir`) overrides it. If deep repository paths approach Windows path limits, enable Git `core.longpaths` and point `ATOMIC_CODING_AGENT_DIR` at a shorter folder:

```powershell
$env:ATOMIC_CODING_AGENT_DIR = "C:\atomic\agent"
```

## What's next

- [Save and restore worktree snapshots](/worktree-snapshots) — prepare base images, save, restore, roll back, and fork chains.
- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage) — configure Azure Blob, Amazon S3, or Google Cloud Storage.
- [Set up teams and CI](/guides/team-setup) — share Intercom and configure GitHub Actions runner caches.
