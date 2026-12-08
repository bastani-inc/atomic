---
title: "Operate Intercom"
sidebarTitle: "Operate Intercom"
description: "Configure Intercom connections, multi-machine routing, broker upgrades, delivery recovery, and troubleshooting."
---

Use this guide to operate Intercom reliably across restarts, Atomic upgrades, and multiple machines sharing a PostgreSQL database, and to diagnose connection or delivery failures. For daily messaging patterns and `contact_supervisor`, see [Coordinate sessions with Intercom](/intercom). For the complete tool schema, `config.json` keys, and SDK errors, see [Intercom reference](/intercom/reference). For CLI subcommands, see [Storage and Intercom CLI commands](/reference/cli#storage-and-intercom-commands).

The following table points directly to each operational topic:

| What you need | Jump to |
| --- | --- |
| Share Intercom across machines or a team | [Run Intercom across machines](#running-intercom-across-machines) |
| Upgrade Atomic without dropping active sessions | [Upgrade Atomic with sessions running](#upgrading-atomic-with-sessions-running) |
| Inspect logs, local queues, or socket paths | [Local files, logs, and locks](#local-files-logs-and-locks) |
| Diagnose a disconnect, hold, or queued send | [Connection states and recovery](#connection-states-and-recovery) |

## How connection works {#how-connection-works}

Interactive sessions connect to Intercom in the background three seconds after startup—including new, resumed, and forked sessions—without delaying initial render or your first prompt. After connecting, other sessions in the same group can list and message them immediately.

In an untrusted folder, an interactive session waits until you trust the folder or send your first prompt before joining. If the session cannot reach the broker at startup, it silently tries again a maximum of five times. It tries after 1, 2, 5, 10, and 30 seconds. Then it waits until your first Intercom use.

Non-interactive and restricted sessions connect on first use when you or the model invoke `intercom`, `/intercom`, or `Alt+M`. This applies to:

- Print (`-p`), JSON, remote procedure call (RPC), and SDK sessions
- Interactive sessions whose tool selection excludes `intercom`
- Interactive sessions with `joinAtStartup: false` in [Intercom configuration](/intercom/reference#configuration) or `ATOMIC_INTERCOM_JOIN_AT_STARTUP=0` (or `false`; `1` or `true` turns startup join back on; legacy alias `PI_INTERCOM_JOIN_AT_STARTUP`)

Any session connects immediately when it launches a subagent with Intercom so it can authorize supervisor contact.

Subagents launched with Intercom connect immediately before their first turn, regardless of `joinAtStartup`, and inherit the launching session's group unless the launch sets `group`. If subagent registration cannot reach the broker, startup waits at `registering on Intercom` and retries after 1, 2, 5, and 10 seconds, then every 30 seconds. A start that takes longer than `sessionStartTimeoutMs` counts as stalled. It tries again one time before it fails. See [Background launches and waiting](/subagents#background-launches-and-waiting). If the broker fails to start, subagent startup fails immediately.

Only connected sessions appear in `intercom list` and the `Alt+M` overlay—not every open Atomic process. Internal control connections never appear as recipients, and do not change session counts. Connected sessions stay visible, and you can send messages to them while they run tools or wait for human input.

Use `/name` to assign readable targets such as `planner` and `worker`. Unnamed sessions get a runtime-only fallback alias (`subagent-chat-<id>`, stripping any leading `session-` prefix) so peers can address them without overwriting the `/resume` transcript preview.

### Troubleshoot initialization

Intercom can fail to start its background client, or to connect to the broker. Then interactive sessions show a yellow warning in chat. Print, JSON, and RPC sessions write a diagnostic to stderr. Atomic keeps the session usable and retries automatically on the next Intercom call.

If startup keeps failing, inspect the error message and `~/.atomic/agent/intercom/broker.log` (or the `intercom/` directory under `ATOMIC_CODING_AGENT_DIR`). Never resend a message whose delivery outcome was reported as unknown before checking with the recipient.

### Upgrade Atomic with sessions running {#upgrading-atomic-with-sessions-running}

Sessions on one machine share a single local broker that keeps running after you install a newer Atomic release. Run `atomic intercom status` to inspect the broker's process ID (PID), connected session count, storage match, multi-node state, and protocol version. Upgrades follow these handover rules:

- **Automatic handover.** A session on a newer Atomic version can find an older compatible broker. Then it asks that broker to stop, and waits a maximum of one minute for it to exit. Older Windows brokers with active sessions can take approximately 30 seconds. Then the session starts the new broker. Existing sessions reconnect automatically, keep their session IDs, and continue exchanging messages.
- **When replacement fails.** If the older broker does not stop, uses a different shared storage selection, or speaks an incompatible protocol, the session leaves it running. Without multi-node storage, the session warns once and runs locally on the existing broker, failing only requests that require newer protocol features (`IntercomBrokerProtocolError`). With multi-node storage configured, the session refuses to register (`IntercomRoutingUnavailableError`) until you run `atomic intercom restart`.
- **Installer and update hook.** The [native installer](/getting-started/installation#release-archive) and `atomic update` run `atomic intercom upgrade`. This stops an idle older broker immediately; an active broker keeps running until the next session on the new version hands it over. If you update directly with a package manager, run `atomic intercom upgrade` yourself.

<Note>
**Upgrading from Atomic 0.10.4 or earlier on Windows.** If `npm install -g @bastani/atomic` fails with `EBUSY` on `dist\builtin\intercom`, an older broker is holding that directory open. Close running Atomic sessions, wait five seconds (or run `atomic intercom restart`), and re-run the install. In Atomic 0.10.5 and later, the broker runs outside the installation directory and does not block npm updates or uninstalls.
</Note>

For exported SDK broker errors (`IntercomBrokerProtocolError`, `IntercomBrokerUpgradeError`, `IntercomBrokerStopTimeoutError`, and `IntercomBrokerSuccessorTimeoutError`), see [Broker errors](/intercom/reference#broker-errors).

### Mixed versions and legacy workflows {#mixed-versions-and-workflows}

On a single machine, the Intercom socket protocol stays backward-compatible. As a result, sessions that run 0.9.x and 0.10.x+ exchange sends, asks, replies, groups, and subagent messages through the local broker.

When machines share storage with multi-node routing, run all brokers that share that database on the same Atomic version. When brokers use a DML-only PostgreSQL runtime role, first run `atomic storage migrate` as the database owner role.

Atomic 0.10.0 removed workflows and `workflow:ROOT_RUN_ID/...` stage targets, which return `Session not found` without queueing. A 0.9.x workflow run can still be active on a 0.10.x+ broker. Then each started stage registers as an ordinary session in its `workflow:RUN_ID` group. To send to it by session ID or name, join that group.

## Broker lifecycle and crash recovery {#broker-lifecycle-and-crash-recovery}

Atomic starts the local broker on demand, retries recoverable disconnects automatically, and persists delivery receipts and local queues across restarts.

### Lifecycle and automatic retries

The local broker starts on demand when the first session connects and exits five seconds after its last session disconnects. Clients reconnect with backoff (1, 2, 5, 10, then 30 seconds) while keeping explicit connection errors visible.

A built-in watchdog stops an unresponsive broker if it stops answering health checks for about one minute, letting clients start a replacement. A single slow request does not cause a replacement. A process that the OS suspended cannot run its own watchdog. Before you stop a stuck broker manually, find the process that owns the broker PID.

For `send`, `ask`, and `reply`, the `intercom` tool retries recoverable disconnects internally. It makes one initial attempt, and a maximum of three retries after 1, 2, and 5 seconds, in an 11-minute deadline. Retries use the same message ID, arguments, attachments, and reply thread. Each new tool call is a new operation. If startup fails before delivery begins, the tool returns `outcome: "not_sent"`. Cancelling a call stops retries without undoing an already accepted delivery.

The `send`, `ask`, and `reply` calls of a session reach the broker in the order that the session made them. This is also true after a reconnect, and while Intercom still starts. A call made while an earlier call waits to retry goes after it. A call does not wait for the answers of earlier calls. An `ask` that waits for its reply does not hold later calls.

### Delivery receipts and crash recovery {#delivery-receipts-and-crash-recovery}

`delivered` means that the recipient saved the message to its session, not only got it over the socket. A busy recipient can close or crash before it shows a saved message. If the sender is still connected, a resume of that session replays unread messages one time, in arrival order. Messages from a sender that is gone are recorded once in full without starting a turn. If Intercom is unreachable on reopen or a relaunched subagent has not reconnected yet, recovery defers until the next reopen.

If the recipient does not confirm saving within about eight seconds, the sender receives an uncertain-outcome failure (`outcome: "unknown"`). **Check with the recipient before sending again**, because a new tool call sends a fresh message while Intercom's own retries deduplicate by message ID. Intercom refuses new deliveries if it cannot safely track duplicates (for example, on storage or capacity errors).

Clean exits and dropped connections behave differently on receipt confirmation:

- **Same-broker clean exit:** A recipient can start to exit before it confirms. Then the wait ends immediately with `outcome: "unknown"`, also while the recipient closes subagents and runs shutdown handlers. New messages that arrive during shutdown get the same answer. After the recipient disconnects, new messages fail with `Session not found`, while messages confirmed before exit stay delivered. The broker still holds the unconfirmed message for a session that reconnects with the same identity. An example is after a dropped socket, but not a resumed print run.
- **Crashes and multi-node delivery:** The full eight-second confirmation wait still applies when a recipient drops without an exit, such as in a crash. It also applies when the recipient gets a message through a different broker under [multi-node routing](#running-intercom-across-machines).

### Local files, logs, and locks {#local-files-logs-and-locks}

Configuration, logs, sockets, and durable local queues live in `~/.atomic/agent/intercom/` (or under `ATOMIC_CODING_AGENT_DIR`, falling back to `PI_CODING_AGENT_DIR`). Edit `config.json` to change [Intercom settings](/intercom/reference#configuration). Intercom manages these local files and locks:

- **Logs.** Read `broker.log` when startup fails (ordinary diagnostics cap at 8 KiB per broker). The previous broker's log is saved as `broker.log.previous`, and `broker-watchdog.log` records the latest watchdog stop's time, PID, and reason.
- **Local queues and deduplication.** On first registration, the broker creates owner-only local databases:
  - `delivered-messages.sqlite` and its paired hash-based message authentication code (HMAC) key `delivered-messages.key` track recently delivered message IDs across restarts so retries never duplicate messages.
  - `away-asks.sqlite` stores open asks waiting on closed sessions and replies held for away askers.
  - `ended-child-queue.sqlite` stores queued messages for finished or paused subagents (see [Across restarts](/intercom/reference#across-restarts)).
  - **Queue initialization:** The broker initializes `delivered-messages.sqlite` and `away-asks.sqlite` on separate threads. The first registration and later requests wait in order until both are ready. The exceptions are health checks, and `atomic intercom status` / `restart` / `atomic storage status` on idle connections. To check a broker that a disk blocks, run `atomic intercom status` from a different terminal.
    - If the broker gets a stop request during startup, it refuses waiting registrations, so that they join the next broker.
    - If one of the threads takes more than 30 seconds, the broker continues in memory until exit, and logs the reason in `broker.log`.
- **Unix socket path relocation.** On Linux and macOS, when `AGENT_DIR/intercom/broker.sock` exceeds the OS Unix socket path limit (107 bytes on Linux, 103 bytes on macOS and BSDs):
  - **Relocation order:** The broker resolves a short per-user path `atomic-intercom-UID/DIGEST.sock`. It uses an absolute `$XDG_RUNTIME_DIR`, else an absolute `$TMPDIR`, else `/tmp`. On macOS, it resolves aliases such as `/tmp` to `/private/tmp`. It ignores values that are not absolute. It uses `/tmp` in these cases: `$XDG_RUNTIME_DIR` is too long, or `$TMPDIR` is missing, read-only, too deep, or group-/world-writable and not sticky.
  - **Discovery and permissions:** The broker records the resolved path in `broker.sock.path`. Sessions ignore paths that are longer than the platform limit, contain symlinks, or fail directory checks.
    - The per-user socket directory must be a real `0700` directory that your user owns.
    - Root or your user must own all ancestors. When group or others can write to an ancestor, it must have the sticky bit.

    If not, startup fails with `Intercom refuses the broker socket directory ...`, and the command or variable that corrects it.
- **Session teardown.** Disposing a session cancels any unstarted broker spawn and waits for a broker it already started to finish initializing before resolving. On Windows, a running broker keeps `broker.log` open until its five-second idle exit finishes.
- **Unchecked startup locks.** Startup can find a lock that a process holds, and Atomic cannot examine that process. Examples are across containers, on a shared file system, or a process of a different user. Then Atomic does not change the lock. After 30 seconds, it logs the lock path and recovery steps. Confirm no process still needs the files before removing a stale lock.

<Warning>
Never delete `delivered-messages.sqlite`, `delivered-messages.key`, `away-asks.sqlite`, or `ended-child-queue.sqlite` while troubleshooting delivery outcomes. Deleting them removes duplicate-delivery protection and drops queued messages or open asks.
</Warning>

## Subagent notifications

Intercom delivers subagent run results and activity notices from the [subagent runtime](/subagents) back to the launching session.

### Subagent control notices

By default, Atomic monitors running subagents. It tells the parent session, in chat and over Intercom, in these cases:

- A subagent has no observed activity for one minute.
- A subagent fails three consecutive mutating tool calls.
- A subagent runs actively for four minutes.

To change thresholds, events, or delivery channels, use `control.*` in `~/.atomic/agent/extensions/subagent/config.json`, or per-call `control` options. See [Subagent `config.json` reference](/subagents/reference#subagent-config-json-reference).

Run results report each subagent's Intercom target as `Run intercom target` or `Previous intercom target` (a target might no longer be live after finishing). Call `intercom({ action: "status" })` before launching subagents to verify your connection and groups. Fresh subagents launched with Intercom receive it even when an extension allowlist omits it.

### Delivery ordering

In standard interactive and background sessions, single and parallel subagent launches run without cancelling siblings. An `intercom` `ask` returns at delivery, and delivers late replies as messages in the same subagent. A `contact_supervisor` decision or interview waits only in the requesting subagent, and resumes that subagent when it gets an answer.

Sends and progress updates wait for no reply. These rules apply:

- A send to a live recipient waits for save confirmation for a maximum of approximately 2 minutes while the recipient is busy.
- A progress update waits a maximum of approximately one second.
- Queued or refused sends return without that confirmation.
- Sends that are still unconfirmed when the window ends return as uncertain. See [Delivery receipts and crash recovery](#delivery-receipts-and-crash-recovery).

Queued messages from a subagent arrive before its completion notice. Delivery retries never rerun work or change its outcome, and messages from one sender always arrive in order whether delivered immediately or queued until idle.

## Run Intercom across machines {#running-intercom-across-machines}

By default, each machine's broker serves only local sessions. With multi-node routing enabled, brokers on different machines exchange messages through a shared database. Sessions still connect only to their local broker, and brokers never open network ports or connect directly to each other.

### Enable multi-node routing

Before you start, make sure that you have these items:

- A [PostgreSQL](/storage/postgres) database that you can reach.
- The URL and password of the runtime role.
- The `--prefix` of your team, if many teams share one database.

Point all machines at the same PostgreSQL database with the same `prefix`. Run all brokers that share that database on the same Atomic version. After upgrades, when brokers use a DML-only PostgreSQL runtime role, first run `atomic storage migrate` as the owner role:

<Steps>
  <Step title="Set up the PostgreSQL database once">
    Follow [Set up the database](/storage/postgres#set-up-the-database). If you use a table prefix (such as `team_`), pass the same `--prefix` to `atomic storage migrate`.
  </Step>
  <Step title="Install the storage adapter and join on each machine">
    Install the PostgreSQL storage adapter (`@bastani/atomic-storage-postgres`), save the runtime role's password in a temporary file, join the database, and restart the broker:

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
      'postgresql://atomic_runtime@db.example.com:5432/atomic' \
      --password-file ~/atomic-db-password --prefix team_
    rm ~/atomic-db-password  # atomic storage join keeps its own copy
    atomic intercom restart
    ```
  </Step>
  <Step title="Optional: Keep personal sessions local">
    `atomic storage join` sets top-level `storage`, which shares both sessions and Intercom. To share Intercom while keeping personal sessions in local SQLite (see [Set up teams and CI](/guides/team-setup)), add an empty `sessions.storage` object to `~/.atomic/agent/settings.json`:

    ```json
    { "sessions": { "storage": {} } }
    ```
  </Step>
  <Step title="Verify multi-node routing">
    Run `atomic intercom status`, `atomic storage status`, or `intercom({ action: "status" })`. Confirm that the `Multi-node routing:` line shows your storage adapter, prefix, and live peer broker count.
  </Step>
</Steps>

For all options, see [Sharing storage across hosts](/storage#sharing-storage-across-hosts) and [Storage and Intercom CLI commands](/reference/cli#storage-and-intercom-commands). Any database-backed [custom storage adapter](/storage/custom-adapters#selecting-an-adapter) also works when every machine uses the same `storage` setting and `prefix`, on both npm installs and standalone binaries.

The broker resolves its storage selection in this order:

1. The launching process's `--storage`, `--storage-file`, or `ATOMIC_STORAGE` (see [Selecting storage per process](/storage#selecting-storage-per-process)).
2. The top-level `storage` setting in `~/.atomic/agent/settings.json` (or under `ATOMIC_CODING_AGENT_DIR`).

The following `settings.json` snippet configures shared PostgreSQL session and Intercom storage reading its password from an environment variable:

```json
{
  "storage": {
    "adapter": "@bastani/atomic-storage-postgres",
    "options": {
      "url": "postgresql://atomic_runtime@db.example.com:5432/atomic"
    },
    "secrets": { "password": { "env": "ATOMIC_DB_PASSWORD" } },
    "prefix": "team_"
  }
}
```

A running broker keeps the storage selection it started with until it exits, so run `atomic intercom restart` after changing `storage`. Each broker logs `Intercom multi-node routing is on (...)` or `Intercom multi-node routing is off: REASON` to `broker.log`. Multi-node routing stays off when any of these conditions hold:

- No global or process-level `storage` is configured (project `.atomic/settings.json`, `sessions.storage`, and `ATOMIC_SESSIONS_STORAGE` never enable multi-node routing).
- Storage is in memory (`{ "memory": true }` or `{ "path": ":memory:" }`).
- The storage adapter stores only session files and exposes no shared database tables.
- The selection is invalid (such as a missing `env` secret or unloadable adapter package).

A local `path` selection shares only among brokers on the same machine—never place a local SQLite file on a network filesystem. Different `prefix` values isolate teams or tenants inside one database.

### Project groups {#project-groups}

When multi-node routing is on, sessions without an explicit group join `project:REPO_PATH` instead of `default` so sessions in different repositories cannot accidentally message each other:

- **Git detection.** Atomic walks parent directories looking for `.git` without spawning `git`. Outside a Git repository, it uses the working directory's base name (`project:DIR_NAME`), so missing Git never fails outside a repository.
- **Remote URL path and casing.** In a Git repository, Atomic reads the `origin` remote URL. If there is no `origin`, it uses the name of the repository directory. It keeps all path segments: `https://gitlab.com/org/team/repo.git` becomes `project:org/team/repo`. **Atomic keeps the casing verbatim**. As a result, `project:Owner/Repo` and `project:owner/repo` are separate groups. Make sure that teammates use the same remote casing, or set `ATOMIC_INTERCOM_GROUP`.
- **Missing or broken Git inside a repo.** If `.git` exists but `git` is missing or fails, Intercom fails startup with `ProjectGroupError` until you install Git, fix the repository, or set `ATOMIC_INTERCOM_GROUP`.

Explicit groups override the project group: an inherited subagent group, an SDK reach policy, `ATOMIC_INTERCOM_GROUP`, or `group` in `config.json`. Joining `default` explicitly while multi-node routing is on prints a warning because every teammate on the shared database can message `default`. Running sessions keep their group until restarted or reloaded.

Before it registers, each session checks the routing mode of the running broker. As a result, it never joins `default` on a multi-node broker, or runs locally when it requested shared storage. If the storage of the running broker is different from the storage of the session, run `atomic intercom restart`, and restart the session. For `ProjectGroupError` and `IntercomRouting*Error` classes, see [Routing and project-group errors](/intercom/reference#routing-and-project-group-errors).

### What works across machines

Sessions on remote brokers appear in `intercom list` and behave like local sessions:

- `send`, `ask`, and `reply` preserve sender identity, reply threads, and save-confirmed `delivered` receipts.
- Group isolation, [return paths](/intercom/reference#answering-a-sender-outside-your-groups), supervisor routing with `contact_supervisor`, and retry deduplication work identically across machines.
- Routing holds for restoring or released subagents work across machines with the same failure codes (see [Connection states and recovery](#connection-states-and-recovery)).

If a local and a remote session share the same name, lookup prefers the local session. Give sessions distinct names or address remote peers by session ID.

### Latency

On PostgreSQL, `LISTEN`/`NOTIFY` wakes the receiving broker immediately. As a result, cross-machine messages and `delivered` receipts usually complete in a few database round trips. There is also a 5-second safety poll and a 30-second backup check. Behind a transaction pooler without `listenUrl`, or with a custom adapter, brokers poll every 0.5 seconds. See [Wake-ups](/storage/postgres#wake-ups).

Senders wait about eight seconds for a live recipient to confirm saving. A recipient that actively saves extends that window to a maximum of two minutes. A claimed remote delivery gets one extra 8-second window, approximately 16 seconds in total, before it returns an uncertain outcome.

Same-machine traffic does not need the database to be available:

- Local delivery checks shared storage for a prior cross-machine retry for a maximum of 0.3 seconds.
- The initial connection waits a maximum of five seconds.
- If the remote lookup takes more than two seconds, `intercom list` shows only local sessions.

### Offline sessions {#offline-sessions}

With multi-node routing on, a session that exits or crashes stays known across brokers for about seven days. It leaves `intercom list`, but peers in its group can still message it by name, Intercom session ID, or Atomic session ID:

- Sends, asks, and replies return immediately as queued (`Message queued for TARGET`, `target: "offline session"`); asks do not wait for a reply.
- Queued messages stay in the shared database. They are delivered in order when the same Atomic session reconnects with the same home group, on a machine that shares that storage.
- Messages queued for a [released subagent](/subagents#released-subagents) wake it through its launching session (immediately on reconnect or within about 30 seconds). Paused or quit subagents wait until resumed.
- Each offline session holds up to **1,000 queued messages or 64 MiB**; messages past that limit are refused without dropping earlier ones. Messages expire undelivered after seven days.

If a machine or broker crashes abruptly, its sessions appear connected for up to 30 seconds. Sends during that window time out with an uncertain outcome after approximately eight seconds. After 30 seconds, sends queue normally. Atomic delivers unconfirmed messages again one time on reconnect.

### Data and security

Multi-node Intercom routing enforces these retention and transport properties:

- **Retention.** Cross-machine messages, attachments, and sender metadata stay in shared storage until delivered, and delivered rows are pruned within about 15 minutes to prevent duplicate retries. Offline messages stay until delivered or expired after seven days. One broker handles cleanup every five minutes, with another taking over within about 15 minutes if it stops.
- **Database access.** Anyone who can read the shared database can read cross-machine Intercom messages. Keep credentials in `secrets` (`{ "env": ... }` or `{ "file": ... }`) rather than plain `options`, and use project groups instead of `default`.
- **No open ports.** Intercom opens no network listeners or broker-to-broker sockets; network security matches your database's authentication and Transport Layer Security (TLS) configuration.

### Troubleshoot multi-node

Use the following checks when cross-machine messaging does not behave as expected:

- **A remote session does not appear in `intercom list`.**
  - Run `atomic storage status` on both machines to confirm they share the exact `storage` selection and `prefix` and report `storage: matches the selection above`. Run `atomic intercom restart` if a broker predates a settings change.
  - Run `atomic intercom status` or check `broker.log` for `Intercom multi-node routing is on`, `off`, or `unavailable`. A local `path` selection reaches only brokers on the same machine.
  - Confirm the remote session joined Intercom (call `intercom({ action: "status" })` in first-use sessions) and shares a group with your session (check `origin` URL casing for `project:REPO_PATH` groups).
  - If the database was briefly slow, `intercom list` falls back to local sessions after two seconds; retry shortly.
- **A send stays queued.** The recipient is offline. It gets the message when that Atomic session reconnects with the same home group, on a host that shares the database and prefix.
- **The shared database is unavailable.** Same-machine sessions keep messaging normally.

  Sends to remote sessions fail with `Session not found on this node, and Intercom could not reach the shared storage database to look for it on other nodes. Try again once the database is available.`

  On startup failure, the broker logs `Intercom multi-node routing is unavailable: REASON` and retries with exponential backoff (1 to 30 seconds) without falling back to memory. If sends still fail after recovery, run `atomic intercom restart`.
- **A cross-machine ask never gets an answer.** If the remote recipient disconnects before answering, the asker is not notified and the ask stays pending. Cancel it with `intercom({ action: "cancel", askId })` and ask again after the recipient returns.

## Connection states and recovery {#connection-states-and-recovery}

For underlying broker retries and crash recovery, see [Broker lifecycle and crash recovery](#broker-lifecycle-and-crash-recovery). The following table maps chat warnings, `/intercom` behavior, and tool responses to recovery actions:

| State | What you see | What to do |
| --- | --- | --- |
| Not connected yet (connects on first use) | Interactive sessions join three seconds after startup unless startup join is off or the folder is untrusted. Print (`-p`), JSON, RPC, SDK sessions, and sessions excluding `intercom` join on first use or when launching a subagent with Intercom. Subagents join on start. | Invoke the `intercom` tool, `/intercom`, or `Alt+M` in that session; the broker starts on demand (see [How connection works](#how-connection-works)). |
| Recoverable disconnect | An explicit Intercom call or overlay action fails visibly while background reconnection keeps running. | Wait for reconnect. Check the reported outcome before repeating a send, ask, or reply, and never repeat an unknown outcome automatically. |
| Reconnect backoff | The session stays disconnected between reconnect attempts. | No action needed. Retries wait 1, 2, 5, 10, then 30 seconds until connected or closed. |
| Recipient refused the message | A non-parent asker receives a correlated failed-ask message, or an inline error while waiting, instead of a reply. | Act on the refusal reason, then send again after the recipient can accept messages. |
| Broker restart or concurrent startup | Sessions disappear briefly, or several sessions start Intercom at once. | No action needed. Clients reconnect automatically, and startup locking prevents duplicate brokers. |
| Broker started by an older Atomic | After an upgrade, the first session on the newer version replaces the older broker and sessions reconnect briefly. If replacement fails, the session warns that it uses the older broker locally. | Usually nothing. If the warning appears, run `atomic intercom restart` when a brief reconnect is acceptable (see [Upgrade Atomic with sessions running](#upgrading-atomic-with-sessions-running)). |
| Broker accepts connections but stops answering | List or send requests time out. | Wait about one minute for automatic watchdog replacement and reconnect backoff. Check `broker.log` and `broker-watchdog.log` if it repeats. |
| Broker does not start | The startup or readiness error prints the broker log path and a bounded tail. | Inspect `~/.atomic/agent/intercom/broker.log` (or the Intercom directory under `ATOMIC_CODING_AGENT_DIR`). |
| Peer disconnected unexpectedly | The send returns `Session not found`; its message ID stays retryable. | Refresh the session list and retry after the target reconnects. |
| Subagent that is starting | A send or ask to a starting, resuming, or relaunching background subagent waits for registration (up to `2 × sessionStartTimeoutMs + 2 min`, capped at 1 hour; 20 seconds across nodes). If startup fails, the sender receives the failure reason. | Wait for the send to return, or run `subagent({ action: "status", id })` to inspect progress. |
| Subagent restoring after a restart | A send or ask to a restoring background subagent waits up to 20 seconds by name, Atomic session ID, or pre-restart Intercom ID, returning a retryable error if still restoring or a gone error if it did not survive. | Retry shortly if still restoring, or launch a fresh subagent if it did not survive. |
| Subagent that finished or was paused | A single-target `send` or `ask` to a completed or failed subagent returns immediately as queued and resumes it; one to a paused or quit subagent queues without resuming until continued (see [Messages that resume a finished subagent](/intercom/reference#messages-that-resume-a-finished-subagent)). | Wait for the reply or result. If delivery fails later, you receive one delivery failure and can resend if needed. |
| Subagent that ended or dropped off | A send or ask to a subagent that recently disconnected waits up to 20 seconds for reconnection or an owner report. If not queued for resume, senders in its group get a refusal with `reasonCode` (`recipient_completed`, `recipient_failed`, `recipient_stopped`, `recipient_cancelled`, or retryable `recipient_disconnected`); other groups get `Session not found` (see [Subagents with no live session](/intercom/reference#subagents-with-no-live-session)). | Ask the launching session to resume the subagent, or launch a fresh one if it was cancelled. |
| Subagent released while waiting | A send or ask to a [released subagent](/subagents#released-subagents) waits while its launching session wakes it (20 seconds default, up to 120 seconds on confirmed wake; 20 seconds across nodes). Failures report `reasonCode` (`recipient_not_restored`, `recipient_parked`, or retryable `recipient_owner_suspended`). | Retry shortly, or ask the launching session to resume it if paused or quit (see [Released subagents](/intercom/reference#released-subagents)). |
| Queued for an offline session | With [multi-node routing](#running-intercom-across-machines) on, a send, ask, or reply to a recently disconnected session returns immediately as queued (`Message queued for TARGET`, `target: "offline session"`). | Do not resend as a new message; the broker delivers it when that session reconnects (see [Offline sessions](#offline-sessions)). |

## Keyboard shortcuts

The following table lists the Intercom overlay shortcuts:

| Key | Action |
| --- | --- |
| `Alt+M` | Open session list overlay |
| `↑` / `↓` | Navigate session list |
| `Enter` | Select session or send message |
| `Esc` | Cancel or close overlay |

## Limitations

Keep these operational limits in mind:

- **Local broker sockets.** Each session connects to the broker on its own machine over local sockets or Windows named pipes. Cross-machine delivery requires a shared database (see [Run Intercom across machines](#running-intercom-across-machines)).
- **No separate Intercom log.** Messages live in each session's history rather than a dedicated inbox file.
- **No attachment picker in the overlay.** `file`, `snippet`, and `context` attachments work through the `intercom` tool, not the `Alt+M` compose overlay.
- **Only connected sessions appear.** `intercom list` and the overlay show sessions connected to the broker, not every open Atomic process.
- **Unsaved sessions.** A session started with `--no-session` keeps received messages only in memory, so unread messages are lost on exit.
- **Subagent queues while the launching session is away.**
  - Routing holds for subagents that start or restore apply while the launching session is open. They end on disconnect, or after 60 seconds in non-recoverable single-run modes such as `atomic -p`.
  - Messages to subagents reported as completed, failed, paused, or quit queue durably in `ended-child-queue.sqlite` or shared storage. They stay for a maximum of seven days while the launching session is away.
  - Pattern sends never queue. See [Run control](/subagents#run-control).
- **Released subagent asks on a local broker.** Under multi-node routing, replies from remote machines survive broker restarts. Questions to a session on the own local broker of the subagent are only in that broker. As a result, a broker restart times out the ask. See [Released subagents](/intercom/reference#released-subagents).
- **Offline session queueing precedence.** Under [multi-node routing](#running-intercom-across-machines), sends to a session that disconnected in the last seven days, approximately, queue for its return. They do not return `Session not found`. The exception is when an active subagent hold or an ended-subagent queue processes them first. See [Offline sessions](#offline-sessions).
