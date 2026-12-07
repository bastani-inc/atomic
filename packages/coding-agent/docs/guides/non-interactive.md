---
title: "Run Atomic non-interactively"
sidebarTitle: "Run non-interactively"
description: "Run Atomic from shell scripts, CI pipelines, and editors using print mode (-p), JSON event streams, RPC, or the TypeScript SDK."
---

This guide shows how to run Atomic without the fullscreen terminal UI—for one-shot shell commands, continuous integration (CI) pipelines, and automation. Pick the mode that fits your integration:

| Goal | Mode | Reference |
| --- | --- | --- |
| Send a prompt, get one plain-text answer, and exit | Print mode (`-p`, `--print`) | [CLI modes](/reference/cli#modes) |
| Stream structured JSON events for every message and tool call | JSON event stream (`--mode json`) | [JSON event stream](/json) |
| Control a long-lived session from another program over stdin and stdout | Remote procedure call (RPC) mode (`--mode rpc`) | [RPC](/rpc) |
| Embed Atomic directly in a Node.js or TypeScript app | TypeScript SDK | [Use the TypeScript SDK](/sdk) |

## Before you begin

In CI or automated scripts, verify that your provider credentials are ready before launching a run:

```bash
atomic auth check --provider PROVIDER_ID
```

Replace the following:

- `PROVIDER_ID`: the provider ID you configured, for example `anthropic` or `openai`.

The command prints `ready` and exits `0` when credentials are usable. See [Verify readiness before a session](/providers#verify-readiness-before-a-session).

## Run one-shot tasks in print mode

Pass `-p` (`--print`) to run prompts without launching the terminal UI and exit when finished:

```bash
# Single prompt
atomic -p "Summarize the architecture of this repository"

# Pipe input into a prompt
git diff | atomic -p "Write a concise commit message for these changes"

# Run multiple sequential prompts in one session (prints the final answer)
atomic -p "Inspect src/auth.ts" "List any edge cases you found"

# Read-only analysis with structured JSON event output
atomic --mode json --tools read,search,find \
  -p "Audit src/ for hardcoded secrets"
```

### How print mode behaves

Print mode follows these rules:

- **Automatic print mode on pipes and redirects:** When standard input or standard output isn't an interactive terminal (TTY)—for example piping into `atomic` or redirecting `atomic > out.txt`—Atomic enters print mode automatically even without `-p`.
- **Piped stdin and timeouts:** Atomic trims piped stdin and separates it from CLI prompt text or `@file` blocks with a blank line when needed. When a prompt argument or `@file` is present, Atomic waits up to **2 seconds** for the first piped byte before starting without stdin (so an open, idle pipe from a harness never hangs). Override with [`ATOMIC_STDIN_TIMEOUT_MS`](/environment-variables#diagnostics-and-performance), or set `0` to wait until end of file (EOF).
- **Multiple prompts:** Passing multiple positional prompts runs them sequentially in the same session. Plain-text print mode prints only the final prompt's answer to stdout; `--mode json` emits events for every turn.
- **No interactive prompts or trust dialogs:** Print mode and `--mode json` disable `ask_user_question` and never prompt for project trust. If an untrusted repository contains `.atomic/` files or project instructions, Atomic warns on stderr and skips them unless you pass `--approve` (`-a`) or set global `defaultProjectTrust` to `"always"`. See [Project trust](/security#project-trust).
- **Truncated answers exit non-zero:** If a reply hits the model's output token limit, print mode keeps the partial text on stdout, writes a truncation warning to stderr, and exits `1`. Always check the exit code before treating redirected output as complete.
- **Extension slash commands:** You can run extension slash commands in print mode (for example `atomic --session <id> -p "/curator off"`). If the command triggers a turn, print mode waits for the reply and prints it before exiting.
- **Messages from subagents and other sessions:** While a print run works, an [Intercom](/intercom) message that reaches it, such as a subagent's question, is read at its next step, so the run can answer it before it ends. If a message reaches the run while it is still answering, the run can take one more turn for it, and that turn's reply is the printed answer. Once the run has finished its prompts, a message or task notice that arrives starts no turn in this run; a saved session records it, and the run doesn't reply to an ask. A subagent the run started is stopped when the run exits, so a question it is still asking then ends unanswered. Plain-text print mode never prints the reply of a turn that a message or task notice started on its own; `--mode json` streams that turn too and exits `1` if the last message it streamed is a model error. With `--no-session` nothing is kept, and an ask fails with a message that the run ended before replying. To keep a run away from other sessions' messages, give it its own Intercom group, for example `ATOMIC_INTERCOM_GROUP=nightly-check atomic -p "..."`.
- **Structured outputs:** For typed classification or guaranteed JSON outputs in scripts and SDK hosts, see [Structured decisions](/sdk/structured-decisions).

### Check exit codes and signals

Atomic exits with the following status codes:

| Exit code | Meaning |
| --- | --- |
| `0` | Completed normally |
| `1` | Model error, aborted or truncated response, session write conflict, or CLI error |
| `75` | Target `--session` is already open in another live Atomic process |
| `129` | Stopped by `SIGHUP` on Linux or macOS after graceful shutdown |
| `130` | Stopped by `SIGINT` (`Ctrl+C`) after graceful shutdown |
| `143` | Stopped by `SIGTERM` on Linux or macOS after graceful shutdown |

Sending a second termination signal during graceful shutdown forces immediate exit.

<Tip>
**Keep running after terminal disconnect (`SIGHUP`):** On Linux and macOS, the standalone native Atomic binary preserves an ignored `SIGHUP` (such as under `nohup atomic -p ...`) and keeps running after the terminal closes. An npm install runs on Node.js, which resets an ignored `SIGHUP`; start it with `setsid` to survive disconnect.
</Tip>

## Stream JSON events

Use `--mode json` when a script or CI job needs every message, tool call, and result instead of only the final answer:

```bash
atomic --mode json "Run the test suite and report any failures"
```

Atomic writes one JSON event object per line to stdout. See [JSON event stream](/json) for the event schema.

## Drive a persistent session over RPC

Use `--mode rpc` to control a long-lived session through JSON messages on stdin and stdout—useful for editors, bots, and background services that need multi-turn control or UI callbacks:

```bash
atomic --mode rpc --no-session
```

Start with [RPC](/rpc) and the [RPC protocol](/rpc/protocol).

## Troubleshoot non-interactive runs

Check these common fixes if a script or CI job fails:

- **Command warns about untrusted project and skips `AGENTS.md` or `.atomic/settings.json`:** Pass `--approve` (`-a`) for that run, or save a trust decision once with `/trust` in an interactive session.
- **Script exits with code `75`:** Another live Atomic process already holds that `--session`. Close the other session, use a new session, or fork it with `--fork <id|prefix>`.
- **Script hangs waiting for stdin with no prompt argument:** Close stdin explicitly (`< /dev/null`) or pass a prompt argument. With a prompt argument, Atomic waits at most `ATOMIC_STDIN_TIMEOUT_MS` (default `2000` ms) for piped bytes before starting.
- **Redirected output looks cut off:** Check the exit code (`$?`). Exit code `1` with a stderr warning means the reply hit the model's output limit.

## Next steps

<Columns cols={2}>
  <Card title="CLI reference" href="/reference/cli">
    Every flag, model-matching rule, subcommand, and exit code.
  </Card>
  <Card title="Environment variables" href="/environment-variables">
    Configure `ATOMIC_STDIN_TIMEOUT_MS`, `ATOMIC_STORAGE`, and CI overrides.
  </Card>
  <Card title="Programmatic use" href="/programmatic">
    Compare print mode, JSON events, RPC, and the TypeScript SDK.
  </Card>
  <Card title="Background tasks" href="/background-tasks">
    Run subagents and shells in the background during interactive sessions.
  </Card>
</Columns>
