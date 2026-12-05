---
title: "Drive Atomic over RPC"
sidebarTitle: "Drive over RPC"
description: "Drive a long-lived Atomic process over stdin and stdout using newline-delimited JSON commands, concurrency lanes, and streamed events."
---

Use this guide if you drive a long-lived Atomic process over stdin and stdout from another program, editor, IDE, or non-Node host using newline-delimited JSON commands. By the end of this page, you can start RPC mode, send correlated commands across both concurrency lanes, manage worktree snapshots and rotating credentials over RPC, and shut down cleanly.

If you're building a Node.js or TypeScript app, you can embed `AgentSession` directly with the [TypeScript SDK](/sdk) or use the typed `RpcClient` exported from `@bastani/atomic` (see [Connect with RPC clients](/rpc/examples)). To compare all four programmatic modes, see [Choose an integration mode](/programmatic).

## Reference pages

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

## Start RPC mode

Start a headless RPC session with the following command:

```bash
atomic --mode rpc [OPTIONS]
```

Common startup options include the following flags:

- `--provider NAME`: Select the model provider (`anthropic`, `openai`, `google`, and others).
- `--model PATTERN`: Select a model by `provider/id` or pattern, with optional `:THINKING` level.
- `--models PATTERNS`: Restrict scoped models (comma-separated patterns).
- `--thinking LEVEL`: Set the initial thinking level.
- `--session ID` / `--continue` (`-c`) / `--resume` (`-r`): Open or resume a stored session.
- `--name NAME` / `-n NAME`: Set the session display name at startup.
- `--no-session`: Run without a resumable session (released idle history might still page to disk; see [Sessions](/sessions)).
- `--session-dir PATH`: Select a JSONL session storage and lookup directory.
- `--session-store PATH`: Select a SQLite session database file (can't combine with `--session-dir` or `--no-session`).
- `--session-prefix PREFIX`: Table prefix for `--session-store` (requires `--session-store`; defaults to empty).
- `--storage JSON` / `--storage-file PATH`: Select storage for this process's sessions.
- `--snapshots` / `--no-snapshots` / `--snapshots-storage URL` / `--snapshots-base-storage URL` / `--snapshots-credential-file PATH` / `--snapshots-base-credential-file PATH` / `--snapshots-chain CHAIN_ID` / `--snapshots-engine MODE`: Configure worktree snapshot storage for this process (see [Worktree snapshots over RPC](#worktree-snapshots-over-rpc) and [Store snapshots in the cloud](/worktree-snapshots/cloud-storage)).
- `--tools LIST` / `--no-tools` / `--exclude-tools LIST`: Control which tools are active.

<Note>
`@file` CLI arguments are **not supported** in RPC mode; passing any `@file` argument writes an error to stderr and exits immediately with code `1`. Send file content or base64 `images` inside `prompt`, `steer`, or `follow_up` commands instead.
</Note>

To isolate an RPC subprocess's session store without changing user settings, start it with `ATOMIC_STORAGE` or `--storage` set to the same JSON object as the `storage` setting (for example, an adapter config reading secrets from `{ "env": "..." }`). `list_sessions` reports that store while other `atomic` processes keep their own settings. Invalid storage selections fail at startup with `StorageConfigError`. See [Selecting storage per process](/storage#selecting-storage-per-process).

## Protocol overview

- **Commands:** JSON objects written to stdin, one per line.
- **Responses:** JSON objects with `type: "response"` reporting command success or failure.
- **Events:** session events streamed to stdout as JSON lines.

Every command accepts an optional `id` string for request correlation. When you send `id`, the matching response echoes the same `id`.

If a saved default `provider/model` names a provider that remains unsupported after startup, the process stays alive and `prompt` returns a correlated error containing the configuration diagnostic before emitting any event. Non-prompt commands such as `get_available_models` keep working. Clear the error state with a successful explicit `set_model`, or a `cycle_model` that switches to a different available model (an unchanged or `null` cycle does not clear it). Supported providers with an unknown model or missing credentials fall back automatically as usual.

On compacted or branched sessions, `get_entries` and `get_tree` return the loaded context window, while `get_fork_messages` still includes prompts from older branches using short picker labels. Use [`get_history_page`](/rpc/protocol#get_history_page) (following `nextCursor`) and [`get_history_chunk`](/rpc/protocol#get_history_chunk) to read older entries and oversized items.

### Wait for turns to finish (`agent_settled` versus `agent_end`)

A single `prompt` can trigger retries, model fallbacks, automatic compaction recovery, or queued turns:

- Check the `prompt` response's `data.disposition` first. If `disposition` is `"handled"`, an extension command or input hook consumed the message and **no turn started** — don't wait for `agent_end` or `agent_settled`.
- `agent_end` fires after **one** low-level agent loop finishes, even when a retry (`retryPending: true`), post-compaction continuation, or queued follow-up is about to run next.
- **`agent_settled`** fires after the entire turn chain finishes with no automatic work remaining (`{ "type": "agent_settled", "aborted": false }`). Wait for `agent_settled` rather than `agent_end` before closing stdin or treating a multi-step prompt as done.

## Command execution and concurrency

Atomic dispatches stdin frames across two lanes so cancellations and extension UI replies are never blocked behind slow commands:

| Lane | Commands | Behavior |
| --- | --- | --- |
| **Sequential (FIFO) lane** | Ordinary commands (such as `get_state`, `set_model`, `switch_session`, `compact`, `set_snapshots`, `save_snapshot`, and `prompt`) | Runs strictly one at a time in arrival order. `prompt` responds after preflight completes and detaches immediately so later commands run while the turn streams. In standalone RPC mode, `compact` holds this lane until compaction completes. |
| **Concurrent / control lane** | Interrupts (`abort`, `cancel_login_provider`, `abort_compaction`, `abort_branch_summary`, `abort_retry`, `abort_bash`, `pause_queued_messages`, `resume_queued_messages`, `clear_queue`), `extension_ui_response`, and concurrent commands (`bash`, `user_bash`, `refresh_models`, `get_usage`, `set_compaction_model`, `set_decision_model`, `start_pending_recovery`, `stop_all_background`) | Bypasses the sequential queue and runs immediately even while an ordinary command (such as `compact` or a slow `switch_session`) is in flight. |

Because the first sequential frame starts synchronously before the next line is read, a follow-up interrupt sent immediately after a command can't overtake the command's initialization.

### Framing

RPC mode uses strict JSONL framing with LF (`\n`) as the only record delimiter.

Atomic imposes no line-size cap on RPC JSONL records; commands, responses, and events serialize in full. Account for memory and latency on large tool outputs or images, and don't enforce smaller line limits unless you intend to reject valid output.

Follow these framing rules in your client:

- Split records on `\n` only.
- Strip an optional trailing `\r` from `\r\n` lines.
- Avoid generic line readers that split on Unicode line separators (`U+2028`, `U+2029`) or bare `\r`.

<Warning>
Node's `readline` module is **not** protocol-compliant because it splits on `U+2028` and `U+2029`, which are valid unescaped inside JSON strings. Similarly, Python's `text=True` universal newlines mode splits on bare `\r`; always read raw bytes and split strictly on `b"\n"`.
</Warning>

## Worktree snapshots over RPC

Worktree snapshots are off by default on fresh installs and after upgrading from 0.10.x. In RPC mode, snapshots are effectively on (`active: true` in `get_state.snapshots`) only when requested on (`on: true`) and backed by valid `storage`. If snapshots are requested on without valid storage, Atomic writes no snapshot data anywhere, reports one clear notice (and populates `get_state.snapshots.configError`), and keeps the RPC session running normally.

Hosts running RPC inside untrusted workspaces should also set `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES=env,flags` so project or user `settings.json` files can't override snapshot storage or `mountHelper`.

The following RPC commands manage worktree snapshots for the active session:

| Command | Purpose |
| --- | --- |
| `set_snapshots` | Updates session-scoped snapshot configuration (`on`, `storage`, `chain`, `credential`) without writing `settings.json` unless `"persist": true` is passed (refuses `enabled` and unsupported fields such as `encryption` instead of ignoring them; configure encryption via `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, `settings.json`, or the SDK before session start). Secrets in `credential` stay in memory and are never written to disk or echoed back. |
| `get_state` | Returns `data.snapshots` showing both `on` (requested) and `active` (effective) state, provenance (`source`, `storageSource`, `chainSource`), storage URL and type, active engine, non-secret `credential` metadata (`type`, `expiresAt`, `source`), `last` snapshot summary, and `configError` if misconfigured. |
| `save_snapshot` | Saves a quiesced disk-image snapshot (`reason`: `"manual"` or `"release"`, optional `stopBackgroundWork` and `newChain`) and responds only after objects, manifest, and chain head are durable. |
| `list_snapshots` | Lists retained generations and the store head summary (including opaque `attestation`) for the active or named `chain`. |
| `rollback_snapshot` | Restores an earlier generation (`to`: generation number or snapshot ID) and publishes a new head at `head + 1` after mount succeeds. |
| `fork_snapshot` | Starts generation 1 of a new chain from a stored generation (`fromChain`) or the current local worktree (`newChain: true`). |

Atomic streams three snapshot events over stdout: `snapshot_saved`, `snapshot_save_failed` (emitted once per error code with optional `notice` and `report.error` including `code`, `message`, `retryable`, and optional `conflict`), and `snapshot_restored` (emitted once per session after subscribing with the open restore report and optional `notice`). See [Worktree snapshots reference](/worktree-snapshots/reference) for exact request and response schemas.

## Shutdown and signals

RPC mode shuts down cleanly on EOF or POSIX signals according to these rules:

- Closing stdin, `SIGTERM`, and `SIGHUP` start an orderly shutdown that disposes the active session before exiting. After shutdown begins, closing stdin or sending a single signal doesn't interrupt cleanup, so closing stdin and sending `SIGTERM` together still lets disposal finish.
- Standalone RPC mode doesn't register `SIGHUP` on Windows, and skips `SIGHUP` on Unix when the process inherits `SIG_IGN` (for example under `nohup`).
- A second signal exits immediately (`143` for `SIGTERM`, `129` for `SIGHUP`), and `SIGKILL` always exits immediately. Orderly shutdown exits with code `0`; if disposal fails, Atomic emits a [`shutdown_error`](/rpc/protocol#shutdown_error) event and exits with code `1` (or the signal's exit code when a signal started shutdown).
- An extension can call `ctx.shutdown()` to end an idle RPC session without another client command. Shutdown waits for any active command response and running turn; a request sent during extension-started compaction outside a turn runs after compaction completes.
- [`abort`](/rpc/protocol#abort) holds queued messages (like pressing `Esc` in the TUI) so a client can abort and close stdin safely, preserving queued completion notices for the next session instead of failing disposal.

## Example Python client

This minimal client reads stdout as binary lines split strictly on `\n`, sends one correlated `prompt`, checks `data.disposition` in case an extension command handled it without starting a turn, streams text deltas, waits for `agent_settled` (covering any retries or continuations), and closes stdin for orderly shutdown:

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
    send({"id": "p-1", "type": "prompt", "message": "Hello!"})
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
