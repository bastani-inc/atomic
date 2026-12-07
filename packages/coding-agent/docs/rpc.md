---
title: "Drive Atomic over RPC"
sidebarTitle: "Drive over RPC"
description: "Drive a long-lived Atomic process over stdin and stdout using newline-delimited JSON commands, concurrency lanes, and streamed events."
---

This guide is for developers integrating Atomic into editors, integrated development environments (IDEs), custom UIs, or non-Node.js services. By the end of this page, you can start Atomic in headless Remote Procedure Call (RPC) mode, send correlated JSON Lines (JSONL) commands, manage worktree snapshots and rotating credentials over RPC, wait reliably for turns to settle, follow strict framing rules, and shut down the process cleanly.

If you're building a Node.js or TypeScript app, you can embed `AgentSession` in-process with the [TypeScript SDK](/sdk) or use the typed `RpcClient` in [Connect with RPC clients](/rpc/examples). To compare all four programmatic modes, see [Choose an integration mode](/programmatic).

<Columns cols={2}>
  <Card title="RPC protocol reference" href="/rpc/protocol">
    Every RPC command, streamed event, structured error code, and JSON wire type.
  </Card>
  <Card title="Handle extension UI over RPC" href="/rpc/extension-ui">
    Answer extension dialogs, notifications, widgets, questionnaires, and OAuth prompts.
  </Card>
  <Card title="Connect with RPC clients" href="/rpc/examples">
    TypeScript `RpcClient` recipes, caveats, and a standalone Node.js client.
  </Card>
  <Card title="Stored session summaries" href="/rpc/protocol#stored-session-summaries">
    Inspect saved sessions with `get_session_summary` and `list_sessions` without starting a model turn.
  </Card>
</Columns>

## Before you begin

Before you launch an RPC process, confirm that you have:

- The Atomic CLI installed on `PATH` (see [Installation](/getting-started/installation)).
- At least one model provider signed in or configured with an API key (see [Authentication](/getting-started/authentication)).

## Start RPC mode

To launch Atomic in headless RPC mode, run:

```bash
atomic --mode rpc [OPTIONS]
```

Common startup options from `atomic --help` include:

- `--provider <name>`: Select the provider to search for `--model` (requires `--model`).
- `--model <pattern>`: Select a model by `provider/id` or pattern, with an optional `:<thinking>` level.
- `--models <patterns>`: Restrict scoped models using comma-separated patterns.
- `--thinking <level>`: Set the initial thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`).
- `--session <id|prefix>`, `--continue` (`-c`), or `--resume` (`-r`): Open or resume a stored session.
- `--name <name>` (`-n <name>`): Set the session display name at startup.
- `--no-session`: Run without saving a resumable session (see [Sessions](/sessions)).
- `--session-dir <dir>`: Select a JSONL session storage and lookup directory.
- `--session-store <path>`: Select a SQLite session database file (can't be combined with `--session-dir` or `--no-session`).
- `--session-prefix <prefix>`: Set a table prefix for `--session-store` (defaults to empty).
- `--storage <json>` or `--storage-file <path>`: Select session storage for this process.
- `--snapshots` or `--no-snapshots`, with the `ATOMIC_SNAPSHOTS_*` environment variables for storage, credentials, and the chain: Configure worktree snapshots for this process (see [Worktree snapshots over RPC](#worktree-snapshots-over-rpc) and [Store snapshots in the cloud](/worktree-snapshots/cloud-storage)).
- `--tools <tools>`, `--no-tools`, `--no-builtin-tools`, or `--exclude-tools <tools>`: Control which tools are active.

<Note>
`@file` CLI arguments aren't supported in RPC mode. Passing any `@file` argument writes an error to stderr and exits immediately with code `1`. Send file text or base64 `images` inside `prompt`, `steer`, or `follow_up` commands instead.
</Note>

To isolate an RPC subprocess's session storage without changing user settings, start it with `ATOMIC_STORAGE` or `--storage` set to the same JSON object as the `storage` setting (for example, an adapter config reading secrets from `{ "env": "..." }`). `list_sessions` reports that store while other `atomic` processes keep their own settings. Invalid session storage selections fail at startup with `StorageConfigError`. See [Selecting storage per process](/storage#selecting-storage-per-process).

## Protocol overview

RPC mode exchanges three kinds of JSON Lines frames over stdin and stdout:

- **Commands:** JSON objects written to stdin, one per line.
- **Responses:** JSON objects with `type: "response"` reporting command success or failure.
- **Events:** Session events streamed to stdout as JSON lines.

Every command accepts an optional `id` string for request correlation. When you include `id`, the matching response echoes the same `id`.

If a saved default `provider/model` names a provider that stays unsupported after startup, the process stays alive and `prompt` returns a correlated error with the configuration diagnostic before emitting any event. Non-prompt commands such as `get_available_models` keep working. Clear the error state with a successful explicit `set_model`, or with a `cycle_model` that switches to a different available model (an unchanged or `null` cycle doesn't clear it). Supported providers with an unknown model or missing credentials fall back automatically.

On compacted or branched sessions, `get_entries` and `get_tree` return the loaded context window, while `get_fork_messages` still includes prompts from older branches using short picker labels. Use [`get_history_page`](/rpc/protocol#get_history_page) (following `nextCursor`) and [`get_history_chunk`](/rpc/protocol#get_history_chunk) to read older entries and oversized items.

### Wait for turns to finish

A single `prompt` can trigger automatic retries, model fallbacks, compaction recovery, or queued turns:

- **Check `data.disposition` first:** On the `prompt` response, if `data.disposition` is `"handled"`, an extension command or input hook consumed the message and no turn started. Don't wait for `agent_end` or `agent_settled`.
- **Don't stop on `agent_end`:** `agent_end` fires after one low-level agent loop finishes, even when a retry (`retryPending: true`), post-compaction continuation, or queued follow-up runs next.
- **Wait for `agent_settled`:** `{ "type": "agent_settled", "aborted": false }` fires after the entire turn chain finishes with no automatic work remaining. Wait for `agent_settled` before closing stdin or treating a prompt as complete.

## Command execution and concurrency {#command-execution-and-concurrency}

Atomic dispatches stdin frames across two lanes so cancellations and extension UI replies aren't blocked behind slow commands. The following table compares the two lanes:

| Lane | Commands | Behavior |
| --- | --- | --- |
| **Sequential first-in, first-out (FIFO) lane** | Ordinary commands (`get_state`, `set_model`, `switch_session`, `compact`, `set_snapshots`, `save_snapshot`, `prompt`, and similar commands) | Runs strictly one at a time in arrival order. `prompt` responds after preflight completes and detaches immediately so later commands run while the turn streams. In standalone RPC mode, `compact` holds this lane until compaction completes. |
| **Concurrent / control lane** | Interrupts (`abort`, `cancel_login_provider`, `abort_compaction`, `abort_branch_summary`, `abort_retry`, `abort_bash`, `pause_queued_messages`, `resume_queued_messages`, `clear_queue`), `extension_ui_response`, and concurrent commands (`bash`, `user_bash`, `refresh_models`, `list_usage_accounts`, `get_usage`, `set_compaction_model`, `set_decision_model`, `start_pending_recovery`, `start_pending_recovery_restore`, `stop_all_background`, `find_queued_messages`) | Bypasses the sequential queue and runs immediately even while an ordinary command (such as `compact` or a slow `switch_session`) is in flight. |

Because the first sequential frame starts synchronously before the next line is read, a follow-up interrupt sent immediately after a command can't overtake the command's initialization.

A concurrent command doesn't wait for earlier ordinary commands. `find_queued_messages` reads the session store as it is when the lookup runs, so it can run before an earlier `switch_session` loads another session: wait for that command's response before you look up the new session. A `prompt` response confirms only the prompt's preflight, not that its message was saved, so waiting for it doesn't make a lookup find that message saved.

### Frame format and line delimiters {#framing-rules}

RPC mode uses strict JSONL framing with line feed (LF, `\n`) as the only record delimiter. Atomic imposes no line-size cap on RPC JSONL records, so commands, responses, and events serialize in full. Account for memory and latency on large tool outputs or images, and don't enforce smaller line limits unless you intend to reject valid output.

Follow these client framing rules:

- Split records on `\n` only.
- Strip an optional trailing `\r` from `\r\n` lines.
- Avoid generic line readers that split on Unicode line separators (`U+2028`, `U+2029`) or bare `\r`.

<Warning>
Node.js's `readline` module isn't protocol-compliant because it splits on `U+2028` and `U+2029`, which are valid unescaped inside JSON strings. Similarly, Python's `text=True` universal newlines mode splits on bare `\r`. Always read raw bytes and split strictly on `b"\n"`.
</Warning>

## Worktree snapshots over RPC

Worktree snapshots are off by default on fresh installs and after upgrading from 0.10.x. In RPC mode, snapshots are effectively on (`active: true` in `get_state.snapshots`) only when requested on (`on: true`) and backed by valid `storage`. If snapshots are requested on without valid storage, Atomic writes no snapshot data anywhere, reports one clear notice (and populates `get_state.snapshots.configError`), and keeps the RPC session running normally.

Hosts running RPC inside untrusted workspaces should also set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so project or user `settings.json` files can't override snapshot storage or `mountHelper`.

The following RPC commands manage worktree snapshots for the active session:

| Command | Purpose |
| --- | --- |
| `set_snapshots` | Updates session-scoped snapshot configuration (`on`, `storage`, `chain`, `credential`) without writing `settings.json` unless `"persist": true` is passed (refuses `enabled` and unsupported fields such as `encryption` instead of ignoring them; configure encryption through `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `settings.json`, or the SDK before session start). When snapshots are active afterward, runs a storage write/read check (up to 15 seconds) and returns `check` (`{ ok, code?, message, latencyMs? }`) and `lastCheck` without changing `active` on a failed check. Secrets in `credential` stay in memory and are never written to disk or echoed back. |
| `get_state` | Returns `data.snapshots` showing both `on` (requested) and `active` (effective) state, provenance (`source`, `storageSource`, `chainSource`), storage URL and type, non-secret `credential` metadata (`type`, `expiresAt`, `source`), `last` snapshot summary, `lastCheck` (`{ ok, code?, message, at }`, the session's last storage check or save), and `configError` if misconfigured. |
| `save_snapshot` | Saves a quiesced disk-image snapshot (`reason`: `"manual"` or `"release"`, optional `stopBackgroundWork` and `newChain`) and responds only after objects, manifest, and chain head are durable. |
| `list_snapshots` | Lists retained generations and the store head summary (including opaque `attestation`) for the named `chain`, or else the session's chain (a configured chain, then the worktree's own when it was recorded with the storage in use, then the session ID). |
| `rollback_snapshot` | Restores an earlier generation (exactly one of `generation` or `snapshotId`) and publishes a new head at `head + 1` after mount succeeds. |
| `fork_snapshot` | Starts generation 1 of a new chain from a stored generation (`fromChain`, or else the session's chain) or the current local worktree (`newChain: true`). |

Atomic streams three snapshot events over stdout: `snapshot_saved` (with optional `notice` once per session if free disk space drops below `lowDiskSpace`, or when a save detached the worktree from under the shell that started Atomic), `snapshot_save_failed` (emitted once per error code with optional `notice` and `report.error` including `code`, `message`, `retryable`, and optional `conflict`), and `snapshot_restored` (emitted once per session after subscribing with the open restore report and optional `notice`). See [Worktree snapshots reference](/worktree-snapshots/reference) for exact request and response schemas.

## Shutdown and signals

RPC mode shuts down cleanly when stdin closes or when the process receives a termination signal:

- **Orderly shutdown:** Closing stdin, `SIGTERM`, and `SIGHUP` start an orderly shutdown that disposes of the active session before exiting. After shutdown starts, closing stdin or sending a single signal doesn't interrupt cleanup, so closing stdin and sending `SIGTERM` together still lets disposal finish.
- **Platform `SIGHUP` rules:** Standalone RPC mode doesn't register `SIGHUP` on Windows, and skips `SIGHUP` on Unix when the process inherits `SIG_IGN` (for example under `nohup`).
- **Forced exit and exit codes:** A second signal exits immediately (`143` for `SIGTERM`, `129` for `SIGHUP`), and `SIGKILL` always stops the process immediately. Orderly shutdown exits with code `0`. If disposal fails, Atomic emits a [`shutdown_error`](/rpc/protocol#shutdown_error) event and exits with code `1` (or the signal's exit code when a signal started shutdown).
- **Extension-driven shutdown:** An extension can call `ctx.shutdown()` to end an idle RPC session without another client command. Shutdown waits for any active command response and running turn; a request sent during extension-started compaction outside a turn runs after compaction completes.
- **Abort before exit:** [`abort`](/rpc/protocol#abort) holds queued messages (like pressing **Esc** in the terminal UI (TUI)) so a client can abort and close stdin safely, preserving queued completion notices for the next session instead of failing disposal.

## Run a Python RPC client

The following Python client reads stdout as raw bytes split strictly on `b"\n"`, sends one correlated `prompt`, checks `data.disposition` in case an extension command handled it without starting a turn, streams text deltas, waits for `agent_settled`, and closes stdin for orderly shutdown:

```python
import json
import subprocess

proc = subprocess.Popen(
    ["atomic", "--mode", "rpc", "--no-session"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
)


def send(cmd: dict) -> None:
    assert proc.stdin is not None
    proc.stdin.write((json.dumps(cmd) + "\n").encode("utf-8"))
    proc.stdin.flush()


def read_events():
    assert proc.stdout is not None
    buf = b""
    while True:
        chunk = proc.stdout.read(4096)
        if not chunk:
            if buf:
                yield json.loads(buf.rstrip(b"\r").decode("utf-8"))
            break
        buf += chunk
        while b"\n" in buf:
            raw_line, buf = buf.split(b"\n", 1)
            line = raw_line.rstrip(b"\r")
            if line:
                yield json.loads(line.decode("utf-8"))


try:
    send({
        "id": "p-1",
        "type": "prompt",
        "message": "Say hello in one sentence.",
    })
    for event in read_events():
        if event.get("type") == "response" and event.get("id") == "p-1":
            if not event.get("success"):
                raise RuntimeError(event.get("error", "prompt failed"))
            if event.get("data", {}).get("disposition") == "handled":
                break
        elif event.get("type") == "message_update":
            delta = event.get("assistantMessageEvent", {})
            if delta.get("type") == "text_delta":
                print(delta["delta"], end="", flush=True)
        elif event.get("type") == "agent_settled":
            print()
            break
finally:
    if proc.stdin:
        proc.stdin.close()
    proc.wait()
```

Confirm that the script prints the assistant's sentence to stdout and exits with status `0`:

```text
Hello! How can I help you today?
```

## Troubleshoot RPC mode {#troubleshooting}

Use the following table to resolve common RPC mode issues:

| Symptom | Cause | Fix |
| --- | --- | --- |
| Process exits immediately with code `1` when passed `@file` | `@file` CLI arguments aren't supported in RPC mode. | Pass file contents in `prompt.message` or base64 images in `prompt.images`. |
| JSON parsing fails on tool outputs containing `\r`, `U+2028`, or `U+2029` | A text line reader split inside a valid JSON string. | Read raw UTF-8 bytes and split strictly on `\n` (stripping a single trailing `\r`). |
| Client hangs waiting for `agent_settled` after sending a slash command | An extension command or input hook returned `disposition: "handled"`, so no turn started. | Inspect the `prompt` response's `data.disposition` and stop waiting when it equals `"handled"`. |
| Client stops before retries or follow-ups finish | The client waited for `agent_end` instead of `agent_settled`. | Wait for `agent_settled` to cover retries, compaction continuations, and queued turns. |
| `prompt` returns a provider error, while `get_available_models` works | A saved default `provider/model` names an unsupported provider. | Send an explicit `set_model` (or `cycle_model` to a different available model) to clear the startup error state. |

## Next steps

<Columns cols={2}>
  <Card title="Connect with RPC clients" href="/rpc/examples">
    Use the typed `RpcClient` in TypeScript or a standalone Node.js client with strict framing.
  </Card>
  <Card title="Handle extension UI over RPC" href="/rpc/extension-ui">
    Implement dialogs, notifications, widgets, questionnaires, and OAuth prompts.
  </Card>
  <Card title="RPC protocol reference" href="/rpc/protocol">
    Look up every command, streamed event, and structured error code.
  </Card>
  <Card title="Parse JSON event streams" href="/json">
    Run one-shot prompts with `--mode json` when you don't need follow-up commands.
  </Card>
</Columns>
