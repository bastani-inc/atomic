---
title: "Set up teams and CI"
sidebarTitle: "Set up teams and CI"
description: "Share Intercom across a team through PostgreSQL while keeping personal sessions local, and configure CI runners with environment variables."
---

Use this guide to do two tasks:

- Share one PostgreSQL database across a team. Teammates can then coordinate over Intercom, and keep personal sessions local.
- Configure continuous integration (CI) runners with environment variables and runner caches.

For the initial PostgreSQL schema and role setup, see [PostgreSQL setup](/storage/postgres). For [worktree snapshots](/worktree-snapshots) and resuming sessions across fresh machines, see [Resume sessions on any machine](/guides/resume-on-any-machine).

## Choose a session storage and Intercom layout

The following table compares the four team and CI layouts Atomic recognizes:

| Profile | Session storage | Intercom | Best for |
| --- | --- | --- | --- |
| `individual` (default) | Local SQLite | Local machine only | Solo development on one machine. |
| `team` | Local SQLite (share explicitly with `/share` or export/import) | Shared PostgreSQL, per-repository project group | Teammates collaborating over Intercom with private session history. |
| `ci` | Shared PostgreSQL | Shared PostgreSQL, per-run group (`ATOMIC_INTERCOM_GROUP`) | CI runners, shared swarms, or syncing your own sessions across machines. |
| `custom` | Any other combination (JSON Lines (JSONL), non-default SQLite path, project override, or mismatched prefixes) | Varies | Custom per-project or split-database layouts. |

To see the layout in effect, run the following command:

```bash
atomic storage status
```

The first line names the profile, for example `Profile: team (sessions on this machine; Intercom on the shared database)`. When Atomic can work out the Intercom group that sessions started in the current folder join, an `Intercom group:` line names it. The storage report for sessions and Intercom follows.

For scripts, run `atomic storage status --json`. Its `profile` field is `{ profile, sessions, intercom }`, or `null` with the reason in `profileError` when a `storage` selection is invalid, and `projectGroup` names the Intercom group. The command exits `1` if the `storage` selection is invalid, the adapter fails to load, or the database does not answer. If a settings file cannot be read or parsed, it prints that error instead of a report and exits `1`.

## Join a team

Connect each teammate's machine to the shared PostgreSQL database so Intercom routes across machines while personal sessions stay local.

### Before you begin

Confirm the following before connecting your machine:

- A teammate has created the shared PostgreSQL database, runtime role, and schema (see [Set up the database](/storage/postgres#set-up-the-database)).
- You have the runtime role's connection URL, password (or cloud Identity and Access Management (IAM) setup), and team `--prefix` if multiple teams share one database.

### Connect your machine

<Steps>
  <Step title="Prepare the PostgreSQL database once">
    Follow [Set up the database](/storage/postgres#set-up-the-database). If multiple teams share one database, pass the same `--prefix` (such as `team_`) to `atomic storage migrate` and to every teammate's `atomic storage join`.
  </Step>
  <Step title="Install the storage adapter and join on each machine">
    Install the PostgreSQL storage adapter (`@bastani/atomic-storage-postgres`), save the runtime role's password in a temporary file, and run `atomic storage join`:

    ```bash
    atomic install npm:@bastani/atomic-storage-postgres
    (
      umask 077
      printf 'Runtime password: '
      read -rs password
      printf '\n'
      printf '%s' "$password" > ~/atomic-db-password
    )
    atomic storage join \
      'postgresql://atomic_runtime@db.example.com:5432/atomic?sslmode=verify-full' \
      --password-file ~/atomic-db-password
    rm ~/atomic-db-password  # atomic storage join keeps its own private copy
    ```

    `atomic storage join` validates the URL, password, installed storage adapter, and a `SELECT 1` query within 15 seconds before updating `~/.atomic/agent/settings.json`. See [Joining a machine to a shared database](/storage#joining-a-machine-to-a-shared-database) for `--token-file`, `--auth azure|aws|gcp`, and `--prefix`.
  </Step>
  <Step title="Keep personal sessions local">
    By default, `atomic storage join` sets top-level `storage`, which shares both session storage and Intercom. To keep personal sessions in local SQLite while Intercom uses the team database, add `"sessions": { "storage": {} }` to `~/.atomic/agent/settings.json` while keeping the `storage` block that `atomic storage join` wrote:

    ```json
    {
      "storage": {
        "adapter": "@bastani/atomic-storage-postgres",
        "options": {
          "url": "postgresql://atomic_runtime@db.example.com:5432/atomic?sslmode=verify-full"
        },
        "secrets": {
          "password": { "file": "agent/storage-token.GENERATED_ID" }
        }
      },
      "sessions": { "storage": {} }
    }
    ```

    Replace the following:

    - `GENERATED_ID`: The ID in the `storage-token.GENERATED_ID` filename that `atomic storage join` wrote; copy it exactly.
  </Step>
  <Step title="Restart Intercom and verify">
    Restart the local Intercom broker so it connects to the shared database, then confirm the active profile reads `team`:

    ```bash
    atomic intercom restart
    atomic storage status
    ```

    Confirm that `atomic storage status` reports the `team` profile and shows the shared database and multi-node routing as connected.
  </Step>
</Steps>

Keep these lifecycle details in mind:

- **Running sessions:** Sessions started before joining keep their previous Intercom group until you restart them or run `/reload`.
- **Leaving a team:** Remove `storage` and `sessions.storage` from `~/.atomic/agent/settings.json`, run `atomic intercom restart`, and delete the generated `storage-token.GENERATED_ID` file in your agent directory.

## Project groups

When multi-node Intercom routing is enabled, sessions without an explicit group automatically join `project:OWNER/REPO`. Atomic gets this name from the `origin` remote of the Git repository. Without `origin`, it uses the name of the repository directory. Outside Git, it uses the name of the working directory.

Sessions in different repositories on the same database cannot see or message each other unless they join a shared group. An explicit group (`ATOMIC_INTERCOM_GROUP`, Intercom `config.json` `group`, or an inherited subagent group) always overrides the project group. Joining `default` explicitly while multi-node routing is on prints a warning because every teammate on the shared database can message `default`.

For remote URL casing rules, Git lookup errors, and multi-node checks, see [Run Intercom across machines](/intercom/operations#running-intercom-across-machines) and [Project groups](/intercom/operations#project-groups).

## CI and swarms {#ci-and-swarms}

CI runners do not need a `settings.json` file. Configure shared session storage and Intercom for the process and its children with environment variables, as listed in the following table:

| Variable | Value |
| --- | --- |
| `ATOMIC_STORAGE` | `{"adapter":"@bastani/atomic-storage-postgres","options":{"url":"POSTGRES_URL"},"secrets":{"password":{"env":"ATOMIC_DB_PASSWORD"}}}` (add `"prefix"` when your team uses one) |
| `ATOMIC_DB_PASSWORD` | Database password, read only when opening a store |
| `ATOMIC_INTERCOM_GROUP` | Optional per-run group isolating one CI job or swarm from others |

Atomic validates `ATOMIC_STORAGE` at startup before opening a session and never copies passwords into settings, logs, or child selections (see [Selecting storage per process](/storage#selecting-storage-per-process)).

### GitHub Actions

To run Atomic in GitHub Actions, install Atomic with the native installer and append its launcher directory to `GITHUB_PATH` for later steps:

```yaml
jobs:
  agent:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - name: Install Atomic
        run: |
          curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - run: atomic install npm:@bastani/atomic-storage-postgres
      - run: atomic -p "Fix the failing test in the checkout"
        env:
          ATOMIC_STORAGE: >-
            {"adapter":"@bastani/atomic-storage-postgres",
            "options":{"url":"${{ vars.ATOMIC_DB_URL }}"},
            "secrets":{"password":{"env":"ATOMIC_DB_PASSWORD"}}}
          ATOMIC_DB_PASSWORD: ${{ secrets.ATOMIC_DB_PASSWORD }}
```

<Tip>
Store `ATOMIC_DB_PASSWORD` in an encrypted secret and scope it only to the step that runs Atomic. Atomic removes storage `secrets` environment variables from the shell commands and tools that it starts. See [Choose which variables shell commands get](/security#shell-environment). The step scope prevents other workflow steps from seeing the password.

On Azure, AWS, or Google Cloud, you can authenticate with the cloud identity of the runner instead of a password. To do this, set `"options": { "auth": "azure-entra" }`, or `"aws-iam"` or `"gcp-iam"`. See [Cloud identities](/storage/postgres#cloud-identities).
</Tip>

### Cache dependencies between runs {#caching-between-runs}

Hosted CI runners start with an empty home directory. `atomic blueprint cache-key` writes cache keys and paths for these items. See [Caches for runners](/guides/resume-on-any-machine#caches-for-runners).

- The package stores that Atomic finds.
- The extra `resume.cache` store paths in `.atomic/settings.json`.
- The compiled extension cache of Atomic.

Save caches only from a trusted job on the default branch (`push`, `schedule`, or `workflow_dispatch`), and restore them read-only in agent jobs with `actions/cache/restore`. Install your project's dependencies and any required Atomic packages before saving, and run `atomic --list-models` to warm the compiled extension cache.

The following GitHub Actions job builds and saves both runner caches from the default branch:

```yaml
on:
  push:
    branches: [main]
  workflow_dispatch:
jobs:
  warm-cache:
    if: >-
      github.ref ==
      format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - name: Install Atomic
        run: |
          curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - id: keys
        run: >-
          atomic blueprint cache-key --format github-output
          >> "$GITHUB_OUTPUT"
      # Populate package stores on the default branch
      - run: npm ci
      # Compiles installed extensions into Atomic's cache
      - run: atomic --list-models
      - uses: actions/cache/save@v4
        if: steps.keys.outputs.stores-key != ''
        with:
          key: ${{ steps.keys.outputs.stores-key }}
          path: ${{ steps.keys.outputs.stores-paths }}
      - uses: actions/cache/save@v4
        with:
          key: ${{ steps.keys.outputs.atomic-key }}
          path: ${{ steps.keys.outputs.atomic-paths }}
```

In the agent job, restore those cache entries before running Atomic:

```yaml
      - uses: actions/checkout@v5
      - name: Install Atomic
        run: |
          curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh
          echo "$HOME/.local/bin" >> "$GITHUB_PATH"
      - id: keys
        run: >-
          atomic blueprint cache-key --format github-output
          >> "$GITHUB_OUTPUT"
      - uses: actions/cache/restore@v4
        if: steps.keys.outputs.stores-key != ''
        with:
          key: ${{ steps.keys.outputs.stores-key }}
          restore-keys: ${{ steps.keys.outputs.stores-restore-prefix }}
          path: ${{ steps.keys.outputs.stores-paths }}
      - uses: actions/cache/restore@v4
        with:
          key: ${{ steps.keys.outputs.atomic-key }}
          restore-keys: ${{ steps.keys.outputs.atomic-restore-prefix }}
          path: ${{ steps.keys.outputs.atomic-paths }}
      - run: atomic --session "$SESSION_ID" -p "Continue"
```

Runner cache keys follow these rules:

- Keys hash lockfiles, `keyFiles`, `resume.cache`, the repository blueprint, OS, architecture, and Atomic version; `restore-keys` falls back to the newest older cache for incremental updates.
- `cache-key` skips paths that might hold credentials and warns on stderr while keeping `$GITHUB_OUTPUT` clean. Skip `stores` steps when `stores-key` is empty so `actions/cache` never receives an empty `path`.

## Query the team layout from the SDK

`@bastani/atomic/storage` (and `@bastani/atomic`) exports `getTeamProfile(options?)`, which resolves the layout that `atomic storage status` reports:

- **Options (`TeamProfileOptions`):** `{ agentDir?, cwd? }` (both optional; default to the resolved agent directory and `process.cwd()`).
- **Return value (`Promise<TeamProfile>`):** `{ profile, sessions, intercom }`, where `profile` is `"individual" | "team" | "ci" | "custom"`, `sessions` describes active session storage, and `intercom` describes shared Intercom storage (or `"off"` when local only).

The following snippet reads the active team layout in TypeScript:

```typescript
import { getTeamProfile } from "@bastani/atomic/storage";

const layout = await getTeamProfile({ cwd: process.cwd() });
// layout: { profile: "team", sessions: "...", intercom: "..." }
```

To pass the team database to an embedded `createAgentSession({ storage })` call, keep the password in memory with `inMemorySecret(password)`. In-memory secrets serialize as `[redacted]`. As a result, `atomic` subprocesses that Atomic starts cannot open the store again from them. Give an `{ "env": "ATOMIC_DB_PASSWORD" }` reference in `ATOMIC_STORAGE` instead. See [SDK session storage](/sdk/storage) and [Errors from `atomic storage join`](/storage/errors#team-setup-errors).

## Security

<Warning>
Anyone with read access to the shared PostgreSQL database can read everything stored in it, including CI sessions and Intercom messages in transit. Treat database read access as full read access to every session and message under that prefix.
</Warning>

Follow these safeguards for shared team and CI databases:

- Give each team its own database or `--prefix` so teams never share tables or Intercom routing.
- Use a dedicated PostgreSQL runtime role with only the privileges that Atomic needs. Rotate passwords when a person leaves the team. Where possible, use cloud identities (`--auth`). See [PostgreSQL setup](/storage/postgres).
- In the `team` profile, personal sessions stay off the shared database only because `sessions.storage` selects local SQLite. Share individual sessions intentionally with `/share` or `atomic storage export` and `atomic storage import`.

### Migrate from libSQL or Turso

Atomic 0.10.11 and later do not support libSQL or `ATOMIC_PROFILE=ci`. Follow [Moving off libSQL](/storage#moving-off-libsql) to export existing sessions and move to PostgreSQL or local SQLite.

## Troubleshoot team and CI setup

The following table lists common team and CI setup issues and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| `atomic storage status` exits with code `1` | The `storage` selection is invalid, the PostgreSQL storage adapter is not installed, or the database is not reachable. | Run `atomic install npm:@bastani/atomic-storage-postgres` and verify the URL, password, and network access. |
| Teammates in the same repo cannot see each other in `intercom list` | Their Git `origin` URLs differ in casing, their broker predates the config change, or `--prefix` values do not match. | Match remote URL casing (or set `ATOMIC_INTERCOM_GROUP`), align `--prefix`, and run `atomic intercom restart`. |
| Spawned `atomic` subprocesses cannot connect using `inMemorySecret` | In-memory secrets serialize as `[redacted]` across child processes. | Pass `{ "env": "ATOMIC_DB_PASSWORD" }` inside `ATOMIC_STORAGE` for subprocesses. |

## Next steps

<Columns cols={2}>
  <Card title="PostgreSQL setup" href="/storage/postgres">
    Database schema, owner versus runtime roles, Transport Layer Security (TLS), connection poolers, cloud IAM, and concurrency tuning.
  </Card>
  <Card title="Session storage overview" href="/storage">
    All session storage options, selection precedence, session export/import, and session storage error reference.
  </Card>
  <Card title="Resume sessions on any machine" href="/guides/resume-on-any-machine">
    Cross-machine worktree snapshots, `.atomic/blueprint.yaml`, and runner cache configuration.
  </Card>
  <Card title="Operate Intercom" href="/intercom/operations#running-intercom-across-machines">
    Multi-node Intercom routing, project groups, offline queueing, and troubleshooting.
  </Card>
</Columns>
