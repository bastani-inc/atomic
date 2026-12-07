---
title: "Storage"
sidebarTitle: "Overview"
description: "Choose where Atomic keeps sessions and Intercom messages, share one PostgreSQL database across machines, move sessions between stores, and handle storage errors."
---

Use this page to choose where Atomic keeps sessions and Intercom messages. It's for developers and operators who run Atomic on one machine, across a team, or in CI. By the end of this page, you can pick a store, share one PostgreSQL database across machines, select a store for a single process, and upgrade or migrate an older store.

Atomic saves every session—messages, tool output, and small snapshot pointers—in **session storage**. Session storage keeps conversations, [snapshot storage](/worktree-snapshots/cloud-storage) keeps worktree snapshots, and snapshot data never goes into session storage. By default, sessions live in a local SQLite file (`~/.atomic/workflows/journal.sqlite`) and require no setup. Intercom keeps its own local files on each machine until you point machines at a shared database.

<Columns cols={2}>
  <Card title="Local SQLite" href="/storage/sqlite">
    Default single-machine store with zero setup, WAL concurrency, and low-level Node SQLite APIs.
  </Card>
  <Card title="JSONL" href="/storage/jsonl">
    Plain text `.jsonl` files on one machine—easy to inspect, copy, or delete by hand.
  </Card>
  <Card title="PostgreSQL" href="/storage/postgres">
    Shared database for teams, CI fleets, and multi-machine Intercom, with [PgBouncer](/storage/postgres/pgbouncer) and [server tuning](/storage/postgres/tuning) guides.
  </Card>
  <Card title="Custom adapters" href="/storage/custom-adapters">
    Connect Atomic to another SQL or non-SQL database through your own adapter module.
  </Card>
</Columns>

Applications built on the SDK choose their store in code. See [SDK session storage](/sdk/storage).

<Note>
Two rules hold for every store:

- **No silent fallback.** If the configured store fails to open, Atomic stops with an error rather than falling back to in-memory storage.
- **Subagents inherit the parent's store.** A subagent always writes to the same store as the session that launched it, regardless of its working directory or project settings. Subagent sessions are hidden from normal session lists. See [Subagents](/subagents).
</Note>

## Which store to choose

The following table matches common situations to a store:

| Situation | Store | Why |
| --- | --- | --- |
| One person on one machine | [Local SQLite](/storage/sqlite) (default) | Zero setup, supports snapshots and shared-history forks |
| Data that must stay local | Local SQLite | Nothing leaves the machine |
| Sessions and Intercom shared across machines, a team, or CI | [PostgreSQL](/storage/postgres) | Concurrent multi-host writes, managed backups, and HA |
| More than ~8 Atomic processes on a default 100-connection PostgreSQL server | PostgreSQL behind [PgBouncer](/storage/postgres/pgbouncer) | Each agent process opens up to 10 connections (11 for an Intercom broker); [count connections](/storage/postgres#count-the-connections-atomic-needs) first |
| Plain-text session files on one machine | [JSONL](/storage/jsonl) | One readable file per session; holds sessions only and copies forks in full |
| Another database backend | [Custom adapter](/storage/custom-adapters) | Implement `openDatabase` or `openSessionStore` |

To move sessions between stores, see [Export and import sessions](/storage/export-import). Atomic 0.10.11 removed Turso and libSQL support; see [Move off libSQL](#moving-off-libsql).

## Share storage across hosts {#sharing-storage-across-hosts}

To share sessions and Intercom across machines, point every machine at the same [PostgreSQL](/storage/postgres) database with the same `prefix`. A prefix prepends a namespace to every table name so several teams can share one database without seeing each other's data.

Which setting you configure controls what is shared:

| Setting | Shares sessions | Shares Intercom across machines |
| --- | --- | --- |
| Top-level `storage` in `~/.atomic/agent/settings.json` (or `ATOMIC_STORAGE`, `--storage`, `--storage-file`) | Yes | Yes |
| `sessions.storage` only, pointing at the shared database | Yes | No |
| Top-level `storage` on the shared database, plus `sessions.storage` set to `{}` | No (sessions stay in local SQLite) | Yes |

Project settings (`.atomic/settings.json`) can choose where a project's sessions go, never Intercom's store.

Sharing Intercom across machines enables **multi-node routing**: an agent on one machine can message an agent on another through the shared database. Atomic runs one Intercom broker per agent directory (usually one per machine or container). See [Running Intercom across machines](/intercom/operations#running-intercom-across-machines) and [Resume sessions on any machine](/guides/resume-on-any-machine).

<Warning>
- **Never put a local SQLite file on a network drive (NFS/SMB) or synced folder.** File locks do not coordinate safely across hosts and can corrupt the database.
- **Database read access equals full session read access.** A shared session database holds conversations, tool output, snapshot pointers, and Intercom messages in transit. Grant database access only to people and services allowed to read those sessions. Snapshot file data lives separately in [snapshot storage](/worktree-snapshots/cloud-storage) (`snapshots.storage`).
</Warning>

### Join a machine to a shared database {#joining-a-machine-to-a-shared-database}

Create the database and roles once with [Set up the database](/storage/postgres#set-up-the-database), then connect each machine with [Join a machine](/storage/postgres#join-a-machine).

`atomic storage join <url>` performs four steps:

1. Validates the URL, adapter, and credentials, then runs `SELECT 1` with a 15-second timeout. If any check fails, nothing is written.
2. Copies `--password-file` into an owner-only file (`~/.atomic/agent/storage-token.<id>`, mode `600`). A `--token-file` stays in place and is re-read for every new connection.
3. Writes the top-level `storage` object (and `prefix` if `--prefix` is passed) to `~/.atomic/agent/settings.json`, leaving all other settings untouched.
4. Reports any environment variable or project setting that overrides the new configuration, and notes if a running Intercom broker still uses the previous store.

The URL must not include a password. Pass exactly one of `--password-file <path>`, `--token-file <path>`, or `--auth azure|aws|gcp`. `atomic storage migrate --db <url>` accepts the same authentication flags.

<Note>
`atomic storage join` replaces any existing top-level `storage` setting without keeping a backup copy. Save your current `storage` value first if you still need it.
</Note>

### Check the selected storage {#checking-the-selected-storage}

Run `atomic storage status` in your project directory (or `atomic storage status --json` for scripts). For both sessions and Intercom, it reports:

- the active store and where it came from (environment variable, project settings, global settings, or default);
- any overridden or ignored selection (such as project settings in an untrusted project);
- whether the adapter loads (15-second load timeout) and whether the database answers `SELECT 1` (separate 15-second probe timeout), plus the server version on PostgreSQL or library version on SQLite;
- for sessions on SQLite or PostgreSQL, how much of your history the [history search index](/sessions#history-search-index) covers, and whether a session is catching up the rest now;
- the local Intercom broker state, active session count, multi-node routing status, and peer brokers sharing the database.

`atomic storage status` is read-only: it never creates files, directories, or tables, and opens local SQLite files read-only. It exits `1` when settings are unreadable, a selection is invalid, an adapter fails to load, or a database does not answer. Interactive sessions also warn at startup if the shared `storage` adapter fails to load.

## Select storage per process {#selecting-storage-per-process}

A launcher—such as a CI job or an app running `atomic --mode rpc`—can choose a store for one process without editing `settings.json`. Each option takes the same JSON object as the `storage` setting (`adapter`, `options`, `secrets`, `prefix`):

| Option | Applies to | Equivalent setting |
| --- | --- | --- |
| `--storage '<json>'` | Sessions and Intercom | `storage` |
| `--storage-file <path>` | Sessions and Intercom (reads JSON from file) | `storage` |
| `ATOMIC_STORAGE` | Sessions and Intercom | `storage` |
| `ATOMIC_SESSIONS_STORAGE` | Sessions only (also accepts `{ "dir": "..." }` for JSONL) | `sessions.storage` |

For example, the following commands start an RPC process on a PostgreSQL store, first through `ATOMIC_STORAGE` and then from a file:

```bash
ATOMIC_STORAGE='{"adapter":"@bastani/atomic-storage-postgres","options":{"url":"postgresql://atomic_runtime@db.example.com:5432/atomic"},"secrets":{"password":{"env":"ATOMIC_DB_PASSWORD"}},"prefix":"svc_"}' \
  atomic --mode rpc

atomic --mode rpc --storage-file /etc/atomic/storage.json
```

- Pass `--storage` or `--storage-file`, not both.
- An interactive session keeps `--storage` for its lifetime. Spawned child processes inherit environment variables (`ATOMIC_STORAGE`), not CLI flags.
- Each agent directory runs one Intercom broker, which keeps the storage selection of the process that started it until it exits or `atomic intercom restart` replaces it. Project settings never select the broker's store.

### Which selection wins

For sessions, the first selection set wins (selections replace whole objects; fields are never merged):

1. SDK options: `sessionManager`, then `sessionStore`, then `createAgentSession({ storage })`
2. Session CLI flags: `--session-store <file>`, `--no-session`, or `--session-dir <directory>`
3. Process CLI flags: `--storage` or `--storage-file`
4. Session env vars: `ATOMIC_SESSIONS_STORAGE` or `ATOMIC_CODING_AGENT_SESSION_DIR`
5. Shared env var: `ATOMIC_STORAGE`
6. `sessions.storage` in settings
7. `storage` in settings
8. Default local SQLite file (`~/.atomic/workflows/journal.sqlite`)

Interaction rules:

- Session flags (`--session-dir`, `--session-store`, `--no-session`) override `--storage` for sessions only; Intercom still uses `--storage`.
- `ATOMIC_CODING_AGENT_SESSION_DIR` overrides `ATOMIC_STORAGE` for sessions only.
- Combining a non-empty `ATOMIC_CODING_AGENT_SESSION_DIR` with `ATOMIC_SESSIONS_STORAGE`, `--storage`, or `--storage-file` fails startup with `StorageConfigError` (`conflicting-overrides`). Unset one of them or pass a session flag.
- Relative `path`, `dir`, and `secrets.file` values resolve against the [storage home](#storage-home). Relative adapter paths resolve from the agent directory. Relative `--storage-file` paths resolve from the current working directory. Empty environment variables count as unset.

Atomic validates `--storage`, `--storage-file`, `ATOMIC_STORAGE`, and `ATOMIC_SESSIONS_STORAGE` before any session starts, even when a higher-precedence selection wins. Invalid JSON, unknown fields, unreadable files, libSQL selections, or removed team-profile variables (`ATOMIC_PROFILE`, `ATOMIC_TEAM_*`) stop the CLI with exit code `1` and make the SDK throw `StorageConfigError`. Error messages name the variable or flag, never a secret.

### Keep credentials safe {#keeping-credentials-safe}

Follow these rules for storage credentials:

- Process-level options come from the launcher, so they apply even in an untrusted project (see [Security](/security)).
- Adapter modules run code with Atomic's privileges. Select only adapters you trust.
- Put passwords and tokens in `secrets`, never in `options`.
- Prefer `--storage-file` or an environment variable over `--storage` for sensitive config—other local users can inspect command-line arguments.
- In the SDK, `inMemorySecret(value)` keeps a secret in memory only. It serializes as `[redacted]` and is refused in settings, flags, and environment variables.

## Storage home

Relative paths in storage settings (`path`, `dir`, `secrets.file`), relative `--storage` / `ATOMIC_STORAGE` paths, and shared `repos/` and `worktrees/` directories resolve against the **storage home**:

| Agent directory | Storage home |
| --- | --- |
| Default (`~/.atomic/agent`) | `~/.atomic` under the current `HOME` |
| Custom (`ATOMIC_CODING_AGENT_DIR`, legacy `PI_CODING_AGENT_DIR`, or SDK `agentDir`) | The agent directory itself, isolating separate profiles |

An older layout stored a custom agent directory's session database in its parent directory. When an older profile upgrades, the first profile that finds an existing parent session database continues using it and prints a one-time notice; profiles with their own database keep theirs. Relative `secrets.file` paths also fall back to an existing file in the parent directory. To share one local store across profiles intentionally, use absolute paths.

A profile never takes over the store of a directory that other users share, one any user may write to or with the sticky bit set like `/tmp`, nor of a directory with more than 50,000 entries: it uses its own store there. A `.atomic-storage-parent-owner` claim already in such a directory is still honored, but is not made again once deleted.

The profile that continues using a parent store is recorded in `.atomic-storage-parent-owner` in the parent directory, by its path and by an ID kept in `.atomic-storage-owner-id` in the profile. Each time the profile starts, Atomic records where it is in `~/.atomic/agent/storage-owners`, one small file per ID, so a profile moved or renamed within its parent directory is found at once, however many entries that directory has. A copy of a profile gets an ID of its own. If the profile cannot be found that way, as with a claim written by an earlier version, or a profile copied to another file system, Atomic looks through the parent directory's entries to find it. When none of them is that profile, Atomic records in the claim that its owner is missing, so later starts skip the search while the parent directory stays the same directory. A copy of the directory is searched again. If the profile comes back under another name, it uses the store again the next time it starts. If the parent directory is read-only, Atomic keeps that result in memory until an entry of the directory changes.

Atomic checks at most 50,000 entries for at most 1 second, both for that search and for the check of whether another profile in the directory uses its store. Past either limit, the agent directory uses its own store. When the search for a claim's profile stops at the limit, Atomic records that in the claim, and later starts skip the search for a day, unless the claim changes or the directory is copied. A read-only directory keeps the result in memory. Atomic reports why the search stopped once a day per claim, as a process warning and, in [debug mode](/development#debugging), in the debug log; it notes when it last did so in `~/.atomic/agent/storage-notices`. To skip the search in a large directory such as `/tmp`, delete `.atomic-storage-parent-owner` if its profile is gone, or replace the file's contents with the profile's new absolute path.

`atomic storage status` never creates a missing agent directory. A read-only agent directory works as long as the storage home is writable.

On Linux and macOS, when Atomic creates the agent directory, `~/.atomic` above it, or the folders of a SQLite store, it asks for mode `700`, so other accounts and the other members of your group can't change them. Your umask can only make that stricter: with umask 002, Ubuntu's default, they are no longer writable by your group, as they used to be. Atomic creates the agent directory when a session starts or a setting is saved, as `atomic storage join` saves one; `--help` and `atomic storage status` create none. A folder that already exists keeps its mode; to make one private, run `chmod g-w FOLDER`, or `chmod go-w FOLDER` if other accounts can write it too.

## Locks in the agent directory

Processes sharing an agent directory coordinate writes to `settings.json`, `auth.json`, project trust decisions, and session claims through adjacent lock files. If a process exits while holding a lock, the next process takes it over.

<Warning>
Agent-directory locks work only between processes on one machine accessing the same local filesystem. Do **not** share an agent directory:

- across machines through NFS, SMB, or a cloud-synced folder;
- on one machine across both a host path and a container volume or bind mount.

Give each machine or container its own directory with `ATOMIC_CODING_AGENT_DIR`, and share state through a [PostgreSQL database](#sharing-storage-across-hosts).
</Warning>

If Atomic warns that it cannot open or remove a lock file (such as `settings.json.lock.takeover.lock`), another user usually owns it—often from a previous `sudo` run. Fix ownership or delete the lock file (for example, `sudo chown $USER ~/.atomic/agent/settings.json.lock.takeover.lock`). Until resolved, Atomic takes over a stale lock after 10 seconds.

## Tune for many concurrent agents {#tuning-for-many-concurrent-agents}

Write concurrency depends on the store:

- **PostgreSQL:** writes to different sessions run in parallel up to each process's connection pool limit; writes to the same session wait in line. See [Tune for many concurrent agents](/storage/postgres#tuning-for-many-concurrent-agents) and [Server tuning](/storage/postgres/tuning).
- **Local SQLite:** one writer at a time across the database file, with no `settings.json` knob to change. See [Local SQLite with many concurrent agents](/storage/sqlite#tuning-for-many-concurrent-agents).
- **JSONL:** writes to different sessions run in parallel; writes to the same session wait in line. Nothing to configure. See [Several Atomic processes](/storage/jsonl#several-atomic-processes).

## Export and import sessions {#exporting-and-importing-sessions}

<div id="layout" />
<div id="export" />
<div id="import" />
<div id="selecting-storage-for-export-and-import" />
<div id="session-file-format-and-redaction" />
<div id="persisting-sessions-between-ci-runs" />

`atomic storage export` writes sessions to portable JSONL files, one per session, and `atomic storage import` loads them into a target store, within the limits that [Choose the store to export from or import into](/storage/export-import#choose-the-store-to-export-from-or-import-into) describes. Use them to move sessions between stores or machines, or to keep sessions between CI runs. See [Export and import sessions](/storage/export-import).

The sections that this page used to hold are on that page: [Export folder layout](/storage/export-import#export-folder-layout), [Export sessions](/storage/export-import#export-sessions), [Import sessions](/storage/export-import#import-sessions), [Choose the store to export from or import into](/storage/export-import#choose-the-store-to-export-from-or-import-into), [Export file format and redaction](/storage/export-import#export-file-format-and-redaction), and [Keep sessions between CI runs](/storage/export-import#keep-sessions-between-ci-runs).

## Move off libSQL {#moving-off-libsql}

Atomic 0.10.11 removed libSQL support (Turso, self-hosted `sqld`, and libSQL `file:` databases). To migrate existing sessions to PostgreSQL or local SQLite, export them with `0.10.11-alpha.2` (the last release that reads every libSQL schema, including stores upgraded for [shared-history forks](#shared-history-forks)) and import them with your current release. Forks retain their full history and worktree snapshots keep their content.

Before you start:

- **Export before running `atomic storage join`**, which overwrites the libSQL `storage` setting.
- **Run the migration once from a single machine.** Other machines sharing that database only need to upgrade Atomic and [join the new database](/storage/postgres#join-a-machine).
- **Requires Node.js with `npx`** (matching Atomic's minimum Node.js version) to run `@bastani/atomic@0.10.11-alpha.2`.
- **Only sessions transfer.** Undelivered Intercom messages are left behind, and forks import as full copies (using more space than shared forks).

<Steps>
  <Step title="Save the libSQL setting to a file">
    Extract your top-level `storage` setting (or `.sessions.storage` if libSQL was configured there):

    ```bash
    jq .storage ~/.atomic/agent/settings.json > old-storage.json
    ```

    If you already overwrote the setting, create `old-storage.json` manually:

    ```json
    {
      "adapter": "@bastani/atomic-storage-libsql",
      "options": { "url": "libsql://my-db.turso.io" },
      "secrets": { "authToken": { "file": "/home/me/turso-token" } }
    }
    ```
  </Step>
  <Step title="Export sessions with Atomic 0.10.11-alpha.2">
    Run the export with that release, reading the libSQL setting from the file:

    ```bash
    npx -y @bastani/atomic@0.10.11-alpha.2 storage export ~/moved --storage-file old-storage.json
    ```

    If it reports `Cannot find module '@bastani/atomic-storage-libsql'`, install that version's adapter and re-run the export:

    ```bash
    npx -y @bastani/atomic@0.10.11-alpha.2 install npm:@bastani/atomic-storage-libsql@0.10.11-alpha.2
    ```
  </Step>
  <Step title="Import into PostgreSQL or local SQLite">
    **To move to PostgreSQL**, [set up the database](/storage/postgres#set-up-the-database), join it, and import by name:

    ```bash
    (umask 077; printf 'Runtime password: '; read -rs password; printf '\n'; printf '%s' "$password" > ~/atomic-db-password)
    atomic storage join 'postgresql://atomic_runtime@db.example.com:5432/atomic' --password-file ~/atomic-db-password
    rm ~/atomic-db-password  # atomic storage join keeps its own copy
    jq .storage ~/.atomic/agent/settings.json > new-storage.json
    atomic storage import ~/moved --storage-file new-storage.json
    atomic intercom restart
    ```

    **To keep sessions on this machine**, remove the libSQL `storage` (and any libSQL `sessions.storage`) entries from `~/.atomic/agent/settings.json`, then import into default local SQLite:

    ```bash
    atomic storage import ~/moved
    atomic intercom restart
    ```
  </Step>
  <Step title="Verify and remove the old adapter">
    Confirm `atomic storage status` shows the new store and `atomic -r` lists your project's sessions, then uninstall the retired adapter:

    ```bash
    atomic remove npm:@bastani/atomic-storage-libsql
    ```
  </Step>
</Steps>

Until you remove libSQL references (or legacy `ATOMIC_PROFILE` / `ATOMIC_TEAM_*` variables), Atomic exits with a `libsql-removed` configuration error pointing to this section.

## Size limits

Long sessions, large pasted logs, and inline images work across every session store because Atomic splits large payloads into chunks automatically. Worktree snapshot payloads live in [snapshot storage](/worktree-snapshots/cloud-storage), never in session storage.

Search indexing limits differ by search surface:

- **`/resume` picker search** indexes up to **65,536 characters** (64K UTF-16 code units) per user or assistant message so session listings stay compact.
- **`history://` search** indexes entries of up to **8,388,608 characters** (8M characters) of rendered text, and a search reads any larger entry directly. The index splits an entry longer than **65,536 characters** (UTF-16 code units), such as a long tool output, into parts of 262,144 characters, so it holds each distinct three-character sequence of the entry once per part. The part size is how the index divides a long entry, not a limit on what you can store or search.

If a single database value still exceeds the backend's limit (~1 GB per value on local SQLite and PostgreSQL), the write fails with `StoragePayloadTooLargeError` (not retryable). Reduce the value size or raise the limit on a custom backend.

For what happens to pre-0.11.0 worktree snapshots in existing session databases, see [Pre-0.11.0 Git-format snapshot data](#pre-0110-git-format-snapshot-data).

## Upgrade older stores {#upgrading-older-stores}

Some Atomic releases perform one-way store layout upgrades that earlier versions cannot read:

- **Large session entries:** Saving a session entry over 1 MiB on Atomic 0.9.88 or later upgrades the store; older releases then fail with `StorageSchemaVersionError`.
- **Shared-history forks:** Atomic 0.10.11+ upgrades stores for [shared-history forks](#shared-history-forks) when no earlier release has an open session on the store. See [Older Atomic versions](#older-atomic-versions).

Upgrade all machines sharing a database together.

### Pre-0.11.0 Git-format snapshot data {#pre-0110-git-format-snapshot-data}

Atomic 0.11.0 moves worktree snapshots to external object storage (`snapshots.storage`) using disk-image blockdiff; snapshot data no longer lives in SQLite or PostgreSQL, and worktree snapshots stay off by default after upgrading until you configure `snapshots.storage` and turn them on. Old Git-format `worktree_snapshot` entries in existing session stores are lazily replaced in place with lightweight tombstones after your first prompt without affecting conversations, and unreferenced legacy blobs are swept automatically once sessions stay unchanged for 24 hours (measured from the sweep's mark of each session, on the database server's clock on PostgreSQL and on the machine's clock on SQLite) and a grace period. The retired `atomic storage move-snapshot-chunks` command is no longer needed; manage snapshot storage with `atomic snapshots storage` and `atomic snapshots cleanup`.

### Return free space to the disk

Deleting data inside a SQLite session store leaves free pages in the file. SQLite reuses them for new data, but the file keeps its size. `atomic storage cleanup` returns that space to the disk and reports how much it freed. It keeps every session as it was.

The cleanup of pre-0.11.0 snapshot data can free hundreds of megabytes this way. When it frees 32 MB or more, Atomic says so once at the next start and names the command to run.

#### How cleanup works on SQLite

- **The first cleanup of an older store is a one-time rewrite.** SQLite's `VACUUM` copies the store without its free pages and switches it to SQLite's incremental auto-vacuum mode. Atomic can't open the store until the rewrite finishes, so the command needs every other Atomic session and command that uses the store closed. It says how long the rewrite may take before it starts.
- **Every later cleanup runs while sessions keep the store open.** It returns free pages in small steps, each a short write, so sessions keep working meanwhile. Stores that Atomic creates are already in incremental mode, so their cleanups run this way from the start.
- **The trade-off:** in incremental mode SQLite keeps a page map that takes about 0.1% of the file and adds a little work to each write, and steps that move pages can leave a table's pages out of order in the file.

#### Before you begin

On Linux and macOS, every cleanup needs the store's folder, and every folder above it, to be one no other account can change: each must belong to you or to root, and no other account or other member of its group may write it, unless it is sticky as `/tmp` is. On macOS, no access control entry may give another account the right to add, remove or rename what a folder holds, or to delete the store file or a link on the way to it. The store file, and every link on the way to it, must belong to you or to root. These rules cover every folder and link the system passes through to reach the store, in the order it follows them. Otherwise another account could put a different file at the store's path while the cleanup writes. Atomic asks for mode `700` when it creates its own folders and a store's (see [Storage home](#storage-home)), so this matters for folders made earlier or by hand. A folder a shell with umask 002 created is group-writable; `chmod g-w FOLDER` fixes it, where `FOLDER` is the folder the message names.

For the one-time rewrite of an older store, also make sure that:

- No other Atomic session or command uses the store. Quit those sessions with `/quit`.
- The disk has room for two copies of the store's data, plus 10% and 64 MB per copy: one copy in SQLite's temporary directory and one beside the store. When both are on the same disk, that disk needs both copies. SQLite's temporary directory is the first writable directory of `SQLITE_TMPDIR`, `TMPDIR`, `/var/tmp`, `/usr/tmp`, `/tmp`, and the working directory, or the system's temporary directory on Windows.

A dry run checks the folders and both conditions for you.

#### Clean up a store

1. See what the cleanup would do. A dry run only reads the store and creates no file:

   ```bash
   atomic storage cleanup --dry-run
   ```

   For a store that needs the one-time rewrite, the output looks like this:

   ```text
   Would rewrite /home/you/.atomic/workflows/journal.sqlite once (SQLite VACUUM): it keeps 27.7 GB of data and 15.1 GB of free space. This one-time step also sets it up so that later cleanups run while sessions keep it open. It may take 12 to 24 minutes, depending on the disk, and atomic can't open the store until it finishes.
   This operation would free approximately 15.1 GB of disk space.
   ```

   When running the cleanup now would be refused, the report ends with lines that start with `It would be refused now:`, each naming what to fix first: the processes that have the store open, the disk that lacks room, or a folder another account could change. The line before them says how much the cleanup would free once it can run.

2. Run the cleanup:

   ```bash
   atomic storage cleanup
   ```

3. Confirm that the last line reports the space it freed and that the command exits `0`:

   ```text
   This operation has freed approximately 15.1 GB of disk space.
   ```

To clean up a store other than the one selected here, name it with `--storage <json>` or `--storage-file <path>`, as for [export and import](#selecting-storage-for-export-and-import). Add `--json` to print the report as one JSON object, for scripts.

#### Refusals and exit codes

The command changes nothing when it refuses, so you can run it again after you fix the cause. It exits with one of these codes:

| Exit code | Meaning | What to do |
| --- | --- | --- |
| `0` | Done, or nothing to clean up. A dry run also exits `0`. | Nothing. |
| `1` | The cleanup didn't finish: the disk filled up during the rewrite, so SQLite undid it; a process outside Atomic was still reading the store, so its write-ahead log (`-wal` file) still holds the old pages; or other sessions kept the store busy for 10 seconds, so free space is left (the message says how much). | Free disk space, wait for that reader to finish, or wait until the store is less busy, then run the same command again. |
| `2` | The arguments are invalid. | Check them with `atomic storage --help`. |
| `3` | Refused: another account could change the store's folder or a folder above it (the message names the folder and the fix); or, before the rewrite, other Atomic processes have the store open (the message names their process IDs), the disk lacks room, another process is writing to the store, or this system has no file locks to tell whether the store is in use. | Fix what the message names, then run the same command again. |

If you stop a cleanup, for example with Ctrl+C, the store stays valid: a rewrite that hasn't finished leaves the store as it was, and online steps that finished stay done.

After the one-time rewrite, you don't need to close sessions again: run `atomic storage cleanup` whenever Atomic says it freed space, or whenever the store has grown more than you want.

#### Trim old tool output

Tool output is most of what a long session store holds: the full text of every command, file read and search a session ran. `atomic storage cleanup --trim-tool-output <days>` also shortens each tool result older than `<days>` days to its first and last part, about 4,000 characters of each, with a note between them that says how many characters were removed. The cleanup that follows returns the freed space to the disk on SQLite, or makes it reusable for later writes on PostgreSQL. Use it when a store has grown large and you don't need old tool output in full.

The following stay as they were:

- Every entry, its place in the session, and its links, so sessions, forks and `/tree` work as before.
- User and assistant messages, summaries, images, and each tool result's details.
- Tool results newer than `<days>` days, and tool output of about 16,000 characters or less.
- Sessions a running Atomic session has open, and sessions whose entries a running fork reads. The report counts them as in use.

A trim can't be undone. A `history://` search still finds what each trimmed result kept, but not what was removed.

Trimming works on SQLite and PostgreSQL session stores. On PostgreSQL, the `VACUUM (ANALYZE)` that follows makes the freed space reusable for later writes. Upgrade every machine that opens this store to 0.11.0 before trimming tool output on PostgreSQL. If the cleanup sees an older schema or an open session from a build older than 0.11.0 before it trims anything, `--trim-tool-output` refuses with exit code `3`, changes nothing, and names what blocks it; if one appears after earlier batches have already been trimmed, it stops with exit code `1`, reports what it already trimmed (with `kind: "stopped"` in `--json`), and leaves later sessions untouched. On JSONL and in-memory storage, the command refuses `--trim-tool-output` with exit code `3` and changes nothing.

1. See what it would trim. A dry run changes nothing:

   ```bash
   atomic storage cleanup --trim-tool-output 90 --dry-run
   ```

   The output includes a line like this:

   ```text
   Would trim 1,284 tool results older than 90 days in 212 sessions to their first and last part (about 2.1 GB).
   ```

2. Run it. On a terminal, the command shows what it will trim and asks before it changes anything. In a script, add `--yes`:

   ```bash
   atomic storage cleanup --trim-tool-output 90 --yes
   ```

3. Confirm that the report says `Trimmed …` and that the command exits `0`. Run it again whenever you like: tool results it already trimmed are short enough to be left alone.

`<days>` is a whole number of days, 1 or more. With `--json`, the report holds `trimmedToolOutput: { sessions, results, bytesFreed, sessionsInUse }`. Without a terminal to ask on and without `--yes`, the command exits `2` and changes nothing; answering no exits `1`.

#### PostgreSQL

On PostgreSQL, `atomic storage cleanup` runs a plain `VACUUM (ANALYZE)` on Atomic's tables. Plain `VACUUM` makes the space of deleted rows reusable while other sessions keep reading and writing, and it returns empty pages at the end of a table to the disk. Their writes can slow down while it runs, as they do while PostgreSQL's autovacuum runs. Atomic skips a table that another `VACUUM` or a schema change holds, and a table your database role may not vacuum (its owner, the database's owner, and a superuser may, and from PostgreSQL 17 a role with the `MAINTAIN` privilege). Atomic never runs `VACUUM FULL`, which locks each table while it rewrites it: that decision belongs to the database operator. A dry run reports how many tables it would vacuum and their size, without running anything.

<Warning>
After a crash, **never** delete a SQLite `-wal` file by hand—doing so can lose committed data or corrupt the database. Open the database with Atomic or SQLite first so WAL recovery completes cleanly.
</Warning>

## Shared-history forks

A fork reuses the parent's stored entries instead of copying them. It shares each entry it keeps unchanged and in the parent's order, and stores every other entry itself.

This works when the fork and its parent are in the same SQLite or PostgreSQL store, and the store has been upgraded for shared history. SQLite stores upgrade automatically; a PostgreSQL store needs `atomic storage migrate` once (see [Older Atomic versions](#older-atomic-versions)). A fork into another store writes a self-contained copy.

How much a fork stores depends on how you create it. The following table shows what each kind of fork carries and stores:

| How you fork | What the fork carries | What the fork stores of the parent's history |
| --- | --- | --- |
| `atomic --fork` | The whole session, with every branch | None of it |
| `/fork` or `/clone` | The branch up to the fork point | Only the entries it changes, such as the entry that follows a [label](/session-format#labelentry) (a bookmark set on an entry). It also writes the branch's labels again. |
| A subagent with `context: "fork"` | The parent's context at the fork point | Every entry it adjusts for the child. See [Forked subagents](#forked-subagents). |

Every kind of fork also has these properties:

- **Zero setup on SQLite:** Handled automatically. On PostgreSQL, run `atomic storage migrate` once as the owner role (see [Older Atomic versions](#older-atomic-versions)).
- **Independent copy semantics:** A fork shows the parent's history up to the fork point only. Later edits or deletes on the parent never alter the fork—before modifying shared history, Atomic detaches affected parts for forks, and deleting a parent hides it immediately while retaining shared segments until no fork needs them.
- **Full copies on export:** Anything that exports a fork out of its store writes a self-contained copy: `/export`, `/share`, `atomic storage export`, and cross-store forks. (`atomic --export <file>` only converts an existing `.jsonl` file on disk to HTML and does not read SQLite or PostgreSQL stores.)

JSONL directories and in-memory stores always write full copies on fork.

### Forked subagents

A forked subagent carries the parent's context, not its full history. That context is mostly the entries since the latest compaction. It also includes the settings, extension state, and saved tool outputs that the context needs.

The fork adjusts that context for the child:

- It leaves out records that belong to the parent alone, such as Intercom and subagent bookkeeping.
- It turns messages that were delivered to the parent into plain context.
- It links the remaining entries into one chain.

The fork stores each entry it adjusts. Leaving out a record changes the link of the entry that follows it, so the fork stores that entry too. How many entries a fork stores depends on how much bookkeeping the parent's context holds.

Most of the fork's work grows with the size of the parent's context, not of its whole history. Compacting the parent makes its forks cheaper. A fork can still read older history, for example a saved tool output that its context names.

In one test on Linux (Atomic built from commit `75f5719ff7`), 100 other subagents were running, and the parent's context held 4,200 to 5,800 entries. Each fork stored 790 to 1,250 entries again, less than a third of the context. The forked subagent sent its first model request about 0.9 seconds later than a fresh subagent: 2.4 seconds instead of 1.5 seconds (median of 24 launches each). With no other subagents running, the difference was about 40 milliseconds.

### Older Atomic versions {#older-atomic-versions}

Shared-history forks require Atomic 0.10.11 (or `0.10.11-alpha.2`) or newer. After a store upgrades, earlier releases refuse to open it with `Unsupported sessions storage schema version 3`.

- Atomic upgrades a store automatically on open when no earlier release has an active session on it across any machine (crashed sessions expire after about a minute). Until then, forks remain full copies so older releases continue working.
- On PostgreSQL, the least-privilege runtime role cannot create the shared-fork tables. Forks stay full copies without error until the owner runs `atomic storage migrate`.

To upgrade a shared store cleanly:

1. Upgrade every machine that shares the database to 0.10.11 or later.
2. On PostgreSQL, run `atomic storage migrate` as the owner role.

To move sessions back to an earlier release after an upgrade, run `atomic storage export` (which writes full copies) and import them into a fresh store with the older release. With [debug mode](/development#debugging) enabled, Atomic logs why an upgrade was deferred.

## Workflow data from earlier releases

Releases before 0.10.0 stored workflow runs under `workflows/journal/`, `workflows/pool/`, `workflows/runs/`, and `wf_*` tables. Atomic no longer runs those workflows and leaves their data untouched so downgrading remains safe:

- `atomic storage status`, `migrate`, `export`, and `import` operate on sessions and Intercom only. On PostgreSQL, `atomic storage migrate` still moves existing `wf_*` tables from `public` to `atomic` so a database is not split across schemas.
- Worktree snapshot garbage collection continues preserving snapshots referenced by old workflow runs.
- `atomic storage adopt`, `consolidate`, `--workflows`, `--run`, `--unfinished`, `ATOMIC_WORKFLOWS_JOURNAL`, `ATOMIC_WORKFLOW_JOURNAL_PATH`, `workflows.journal`, and `createAgentSession({ journal })` no longer select a store.

To migrate legacy workflow definitions, see [Migrating workflows](/orchestration/migrating-workflows).

## Storage errors {#storage-errors}

<div id="common-errors" />
<div id="session-errors" />
<div id="database-handle-errors" />
<div id="handling-errors-in-code" />
<div id="team-setup-errors" />

Storage operations raise typed errors with a `code` and structured fields. For every error, what it means, and what to do, see [Storage errors](/storage/errors): [Common errors](/storage/errors#common-errors), [Session errors](/storage/errors#session-errors), [Database handle errors](/storage/errors#database-handle-errors), [Handle storage errors in code](/storage/errors#handling-errors-in-code), and [Errors from `atomic storage join`](/storage/errors#team-setup-errors).
