---
title: "Diagnostics and debugging"
sidebarTitle: "Diagnostics"
description: "Enable debug logs, capture UI snapshots, profile event-loop stalls, and collect diagnostics for bug reports."
---

This guide is for developers and operators who troubleshoot Atomic. It explains how to do these tasks:

- Enable debug logging.
- Capture terminal UI snapshots.
- Profile event-loop freezes.
- Verify subsystem health.
- Collect bug-report diagnostics.

To build extensions, custom providers, or SDK integrations, see [Build with Atomic](/build). To install Atomic, see [Installation](/getting-started/installation). For building Atomic from source or contributing to the repository, see [DEV_SETUP.md](https://github.com/bastani-inc/atomic/blob/main/DEV_SETUP.md) and [CONTRIBUTING.md](https://github.com/bastani-inc/atomic/blob/main/CONTRIBUTING.md).

## Enable debug mode {#debugging}

Enable debug mode in one of these ways:

- In `/settings`, enable **Debug mode** (saves the global [`debug` setting](/settings#debug-mode)).
- On the command line, pass `--debug` for one run.
- In your environment, set `ATOMIC_DEBUG=1` (legacy `PI_DEBUG=1`; see [Environment variables](/environment-variables#diagnostics-and-performance)).
- Over remote procedure call (RPC), send [`set_debug`](/rpc/protocol#set_debug) (`{"type": "set_debug", "enabled": true}`, which leaves saved settings unchanged).

Confirm that debug mode is active by checking for the `debug` badge in the footer.

<Note>
Only the exact value `"1"` enables debug mode through the environment variable (Atomic ignores `true` and `yes`). If `"debug": true` is saved in `~/.atomic/agent/settings.json`, `ATOMIC_DEBUG=0` does not disable debug mode for that run. Disable **Debug mode** in `/settings`, or edit `settings.json`.
</Note>

When debug mode is active, Atomic appends one JSON line per event to `~/.atomic/agent/atomic-debug.log` in the form `{"at", "pid", "area", "event", "data"}`.

The following table describes each diagnostic area recorded in `atomic-debug.log`:

| Area | What it records |
| --- | --- |
| `decision` | A [classifier decision](/settings#decisionmodel) that failed and fell back to the active chat model. |
| `engine` | Background session recovery events, late tool results dropped after the conversation moved past them (`stale-detached-call`), and log and warning output an interactive session keeps off the screen: background session worker stderr (`engine-stderr`), `console.*`, `process.stdout`, or `process.stderr` output while the terminal user interface (TUI) owns the terminal (`terminal-output` with `source` set to `console`, `stdout`, or `stderr`), messages captured by Atomic's native panic hook (`terminal-output` with `source` set to `panic`), and PDF reader diagnostics (`mupdf-diagnostic`). |
| `storage` | Storage fallback and diagnostic events across SQLite [writer queues](/storage), worktree snapshot pools (locks, leases, evictions, seeds, refs), lock releases, compaction backups, resume checkouts and timings, startup progress, migrations, and subscription usage figures that a closing session stopped waiting to save (`usage-not-saved`). Writer-queue degradation records its code, reason, adapter, path, and error code; other fallback events include redacted error messages and causes. |

Debug mode logs record IDs, names, counts, and status details. They never record prompts or conversation text. The exception is what code printed to the terminal (`engine-stderr` and `terminal-output`). There, console objects render three levels deep, with the first 100 array items and the first 2,000 string characters.

Atomic replaces common credential formats with `[redacted]`:

- Bearer tokens, JSON Web Tokens (JWTs), and GitHub tokens.
- Private key blocks, and `sk-...` API keys.
- URL credentials.
- Key, token, secret, or password pairs.

Atomic truncates individual text fields at 2,000 characters. Review the log before sharing it because unusual secret formats can still pass through.

The Intercom broker and other child processes started while debug mode is on inherit it, and subagents follow it right away. Already-running processes keep the setting they started with until restart. If Atomic cannot write the debug log, it shows one warning and continues. When the interactive TUI starts or is on screen, the warning is in the chat. In other cases, it is on stderr when Atomic exits.

Extensions and SDK programs can read debug state and append records with the [debug output API](/sdk/reference#debug-output).

### Capture a UI and message snapshot (`/debug`)

To append a plain-text diagnostic snapshot to `~/.atomic/agent/atomic-debug.log`, run `/debug`, an unlisted slash command. Or press `Shift+Ctrl+D` in the TUI. This key works for all elements that have focus.

Each snapshot records the following items:

- Timestamp, terminal dimensions (`columns x rows`), and total rendered line count.
- Every rendered TUI line, JSON-escaped with ANSI codes and visible widths.
- All messages in the session context as JSON Lines (JSONL), completely unredacted.
- The most recent 200 records of log and warning output that Atomic kept off the screen (`terminal-output`, `engine-stderr`, and `mupdf-diagnostic`). This applies also when debug mode is off. Atomic cuts each record to 2,000 characters, and redacts common credential formats.

<Warning>
`/debug` and `Shift+Ctrl+D` write all messages in the session context **completely unredacted**—including prompts, file contents, tool outputs, and any credentials in your conversation—into `~/.atomic/agent/atomic-debug.log`. Atomic never trims or rotates this file. Delete `atomic-debug.log` before reproducing an issue, and review and redact it before sharing.
</Warning>

## Find what freezes the UI {#finding-what-freezes-the-ui}

The interactive UI can stall, and keystrokes or streamed output can appear late. Then do these steps: set `ATOMIC_EVENT_LOOP_BLOCK_MS` to the shortest stall duration, in milliseconds, that you want to capture. Reproduce the stall, and quit cleanly:

```bash
ATOMIC_EVENT_LOOP_BLOCK_MS=100 atomic
```

`ATOMIC_EVENT_LOOP_BLOCK_MS` must be a positive whole number (`1` or greater); Atomic ignores `"0"`, negative numbers, decimals, and non-numeric values and starts no monitor.

Interactive sessions log both the terminal UI process (`role: "host"`) and the background session worker (`role: "engine"`) to `~/.atomic/agent/event-loop-blocks.jsonl`. Single-process runs write only `role: "host"`. Override the path with `ATOMIC_EVENT_LOOP_BLOCK_LOG` (relative paths resolve from the startup working directory). If the file cannot be written at startup, Atomic prints one warning and skips monitoring.

The following table describes each record type in `event-loop-blocks.jsonl`:

| `type` | Written | Fields |
| --- | --- | --- |
| `start` | When monitoring starts | `at`, `role`, `pid`, `runtime` (`"node"` or `"bun"`), `thresholdMs`, and `stacks` (`"profiler"`, `"disabled"`, or `"unavailable"` if the inspector cannot connect). |
| `block` | After each stall at or above `thresholdMs` | `at` (when the event loop was due to respond), `role`, `pid`, `durationMs`, `thresholdMs`, `samples`, `hotFrames` (up to 10 most specific functions first), and `stacks` (up to 3 most common stacks, trimmed to the first 12 and last 12 frames). |
| `delay` | When ready for input (`startup`), when starting to quit (`session`), and on exit (`shutdown`) | `at`, `role`, `pid`, `phase` (`"startup"`, `"session"`, or `"shutdown"`), `durationMs`, `ticks`, `p50Ms`, `p99Ms`, and `maxMs`. |
| `profile` | Every 5 seconds, with `ATOMIC_EVENT_LOOP_PROFILE_SUMMARY=1` and stacks on | `at`, `role`, `pid`, `durationMs`, `samples`, `idleSamples`, `selfFrames` (the 40 functions most samples were in; a built-in function also names its nearest caller with a source location), and `totalFrames` (the 40 functions most samples were in or under). |

Quit Atomic cleanly, close the terminal or console window, or sign out of Windows so the final `shutdown` delay summary flushes to disk. Block records contain function names and source paths—never prompts or message text. Atomic never trims `event-loop-blocks.jsonl`, so delete it before reproducing a fresh issue.

The monitor checks the event loop every 20 ms, and tracks delay histograms at 10 ms resolution. It samples CPU stacks every 2 ms with a sampling profiler, not with debugger pauses. A `debugger;` statement does not pause Atomic while monitoring is active, and an attached debugger keeps control of its own breakpoints.

Because CPU sampling adds some overhead, pass `ATOMIC_EVENT_LOOP_BLOCK_STACKS=0` (must be exact `"0"`; `"false"` leaves stacks enabled) when measuring raw latency:

```bash
ATOMIC_EVENT_LOOP_BLOCK_MS=100 ATOMIC_EVENT_LOOP_BLOCK_STACKS=0 atomic
```

In delay-only mode, `start` records report `stacks: "disabled"` and `block` records have zero samples, while Atomic still records every stall duration and delay summary.

Stalls show only work that holds the event loop at least `ATOMIC_EVENT_LOOP_BLOCK_MS`. A busy process can spend most of its time in many shorter tasks, which no `block` record shows. To see where all of that time goes, also set `ATOMIC_EVENT_LOOP_PROFILE_SUMMARY=1`. Atomic then writes a `profile` record for every 5 seconds of samples, whether or not the loop stalled:

```bash
ATOMIC_EVENT_LOOP_BLOCK_MS=100 ATOMIC_EVENT_LOOP_PROFILE_SUMMARY=1 atomic
```

## Capture terminal rendering diagnostics

Use three environment variables to capture raw terminal output and main-screen redraw logs. Legacy `PI_*` aliases work when the `ATOMIC_*` variable is unset. See [TUI debug logging](/tui/reference#debug-logging) and [Environment variables](/environment-variables#diagnostics-and-performance).

The following table lists each terminal rendering diagnostic variable:

| Variable | Output location | Scope |
| --- | --- | --- |
| `ATOMIC_TUI_WRITE_LOG` | File path, or `tui-TIMESTAMP-PID.log` inside a directory path | Raw ANSI stdout stream in both fullscreen and main-screen modes. |
| `ATOMIC_TUI_DEBUG=1` | `/tmp/tui/render-TIMESTAMP-RANDOM.log` | Main-screen render snapshots (`TuiMainScreen` only, not fullscreen). |
| `ATOMIC_TUI_DEBUG_REDRAW=1` | `~/.atomic/agent/pi-tui-debug.log` (or `AGENT_DIR/pi-tui-debug.log`) | Main-screen full-redraw triggers (`TuiMainScreen` only; the `pi-` filename prefix is intentional). |

Run the following command to record the raw ANSI output stream to a file:

```bash
ATOMIC_TUI_WRITE_LOG=LOG_FILE_PATH atomic
```

Replace the following:

- `LOG_FILE_PATH`: the destination file or directory for raw terminal output, such as `/tmp/tui-ansi.log`.

<Warning>
Terminal output logs contain everything painted to your screen, including prompts, code, and tool outputs. Review and redact captured terminal logs before sharing them.
</Warning>

## Check subsystem health and native modules

Before collecting full traces, verify the health of individual subsystems.

The following table lists built-in health checks and what each one verifies:

| Check | What it verifies |
| --- | --- |
| `atomic storage status` | Active storage selection across sessions and Intercom, storage adapter loading, database connectivity, and peer brokers ([Checking the selected storage](/storage#checking-the-selected-storage)). |
| `atomic intercom status` | Local Intercom broker state; broker logs live at `~/.atomic/agent/intercom/broker.log` and `broker-watchdog.log` ([Intercom operations](/intercom/operations#local-files-logs-and-locks)). |
| `atomic mcp list` | MCP configuration and enabled server connections ([MCP servers](/mcp-servers#shell-commands)). |
| `/tools` | Active and inactive tools plus which `git` binary Atomic selected ([Built-in tools](/tools)). |
| `/session snapshot` | [Worktree snapshots](/worktree-snapshots) and the `Last resume` timing breakdown ([Inspecting snapshots](/worktree-snapshots#inspecting-snapshots)). |

For process-spawning or native-module errors, use the following workarounds:

- **Fallback process spawning:** Set `ATOMIC_HOST_SPAWN=child-process` to start helper processes through standard Node child spawning, not through the native spawner of Atomic. Helper processes are Git snapshots, `rg`, `fd`, worktree setup, and standalone shell commands. See [Environment variables](/environment-variables#diagnostics-and-performance).
- **Native add-on load failure:** Check [Package manager troubleshooting](/getting-started/installation#package-manager-troubleshooting), or point `NAPI_RS_NATIVE_LIBRARY_PATH` at a locally built `.node` binary (which bypasses Atomic's exact release version check).

## Collect document conversion diagnostics

Diagnostics from document conversion (`.pdf`, `.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.rtf`, and `.epub`) appear in tool error results when conversion fails. Interactive sessions keep them out of the chat, and also all other stderr output of the background session worker. While debug mode is on, this output goes to the [debug log](#debugging). Other modes write them to stderr or console output, and RPC clients receive them separately from JSON responses.

Long or noisy diagnostics might truncate. When reporting a document conversion issue, copy the conversion error along with the `mupdf-diagnostic` and `engine-stderr` records from `atomic-debug.log`.

## Profile startup timing and file a bug report

Use the following environment variables to profile slow startup or session resume (see [Environment variables](/environment-variables#diagnostics-and-performance)):

- Set `ATOMIC_TIMING=1` (legacy `PI_TIMING=1`) to print startup timings and `atomic --session` resume timings to stderr ([Inspecting snapshots](/worktree-snapshots#inspecting-snapshots)).
- Set `ATOMIC_STARTUP_TRACE=TRACE_PATH` (legacy `PI_STARTUP_TRACE`, for example `/tmp/atomic-startup.jsonl`) to append JSONL startup milestones with wall-clock timestamps. The file also records every step `ATOMIC_TIMING` prints, such as resume steps, from both the TUI and its background session process.

<Tip>
Inside Atomic, run `/skill:feedback SUMMARY` to draft a bug report automatically. It examines the failure, and removes private details from the Markdown draft. You can review the draft before it posts to GitHub through your authenticated `gh` CLI. See [Bundled skills](/skills#setup-notes-for-specific-bundled-skills).
</Tip>

When filing a bug or startup issue manually, include the following details:

- Your OS and version.
- Your [terminal emulator](/terminal-setup) (and [tmux](/tmux) or [Herdr](/herdr) version if applicable).
- Your installation method (npm or package manager, self-contained release archive, or standalone binary).
- Output of `atomic --version`.
- Relevant redacted diagnostic logs.

If you installed from a self-contained release archive, keep the archive's complete directory structure intact so Atomic can locate its bundled assets and native module. For dependency versions and official release downloads, see [Installation](/getting-started/installation#package-managers).

## Next steps

Explore related configuration and diagnostic references:

- [Environment variables](/environment-variables#diagnostics-and-performance): complete list of diagnostic and performance environment variables.
- [Settings](/settings#debug-mode): configure persistent debug settings in `settings.json`.
- [Configure your terminal](/terminal-setup): resolve terminal input, clipboard, and rendering issues.
