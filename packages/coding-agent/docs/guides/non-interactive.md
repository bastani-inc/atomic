---
title: "Run Atomic non-interactively"
sidebarTitle: "Run non-interactively"
description: "Run Atomic from shell scripts, CI pipelines, and editors using print mode (-p), JSON event streams, RPC, or the TypeScript SDK."
---

Use this guide to run Atomic without the fullscreen terminal UI. Use these modes for one-shot shell commands, continuous integration (CI) pipelines, and automation. Select the mode for your integration:

| Goal | Mode | Reference |
| --- | --- | --- |
| Send a prompt, get one plain-text answer, and exit | Print mode (`-p`, `--print`) | [CLI modes](/reference/cli#modes) |
| Stream structured JSON events for each message and tool call | JSON event stream (`--mode json`) | [JSON event stream](/json) |
| Control a long-lived session from a different program through stdin and stdout | Remote procedure call (RPC) mode (`--mode rpc`) | [RPC](/rpc) |
| Embed Atomic directly in a Node.js or TypeScript app | TypeScript SDK | [Use the TypeScript SDK](/sdk) |

## Before you begin

In CI or in automated scripts, make sure that your provider credentials are ready before you start a run:

```bash
atomic auth check --provider PROVIDER_ID
```

Replace the following:

- `PROVIDER_ID`: the provider ID that you configured, for example `anthropic` or `openai`.

When the credentials are usable, the command shows `ready` and exits with `0`. For more information, see [Verify readiness before a session](/providers#verify-readiness-before-a-session).

## Run one-shot tasks in print mode

To run prompts without the terminal UI, add `-p` (`--print`). Atomic exits when the prompts are complete:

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

Print mode obeys these rules:

- **Automatic print mode on pipes and redirects:** Standard input or standard output can be something other than an interactive terminal (TTY). Examples are a pipe into `atomic`, or a redirect such as `atomic > out.txt`. In this case, Atomic uses print mode automatically, also without `-p`.
- **Piped stdin and timeouts:** Atomic removes the leading and trailing white space from piped stdin. If necessary, it puts a blank line between stdin and the CLI prompt text or the `@file` blocks.
  - When you give a prompt argument or an `@file`, Atomic waits a maximum of **2 seconds** for the first piped byte. Then it starts without stdin. As a result, an open, idle pipe from a harness never makes Atomic wait forever.
  - To change this time, set [`ATOMIC_STDIN_TIMEOUT_MS`](/environment-variables#diagnostics-and-performance). To wait until the end of the file (EOF), set it to `0`.
- **Multiple prompts:** When you give more than one positional prompt, Atomic runs them one after the other in the same session. Plain-text print mode writes only the answer to the last prompt to stdout. `--mode json` sends events for each turn.
- **No interactive prompts or trust dialogs:** Print mode and `--mode json` disable `ask_user_question`. They never ask about project trust.
  - An untrusted repository can contain `.atomic/` files or project instructions. Atomic then shows a warning on stderr and skips these files.
  - To load them, add `--approve` (`-a`), or set the global `defaultProjectTrust` to `"always"`. For more information, see [Project trust](/security#project-trust).
- **Truncated answers exit with a non-zero code:** A reply can reach the output token limit of the model. Print mode then keeps the partial text on stdout, writes a truncation warning to stderr, and exits with `1`. Always check the exit code before you use redirected output as complete output.
- **Extension slash commands:** You can run extension slash commands in print mode, for example `atomic --session SESSION_ID -p "/curator off"`. If the command starts a turn, print mode waits for the reply and shows it before it exits.
- **Messages from subagents and other sessions:**
  - While a print run works, it reads an arriving [Intercom](/intercom) message at the next step, for example a question from a subagent. As a result, the run can answer the message before it exits. If the message arrives while the run answers, the run can do one more turn and show the reply of that turn.
  - After the run completes its prompts, arriving messages and task notices do not start new turns. Saved sessions record them and do not reply to asks. Runs with `--no-session` fail incoming asks. Subagents stop when Atomic exits.
  - Plain-text print mode never shows a turn that only a notice or a message started. `--mode json` streams that turn. If the last streamed message is a model error, Atomic exits with `1`.
  - To isolate a run from the messages of other sessions, give the run its own Intercom group, for example `ATOMIC_INTERCOM_GROUP=nightly-check atomic -p "PROMPT"`.
- **Structured outputs:** For typed classification or guaranteed JSON output in scripts and SDK hosts, see [Structured decisions](/sdk/structured-decisions).

### Check exit codes and signals

Atomic exits with these status codes:

| Exit code | Meaning |
| --- | --- |
| `0` | Completed normally. |
| `1` | A model error, an aborted or truncated response, a session write conflict, or a CLI error. |
| `75` | The target `--session` is already open in a different live Atomic process. |
| `129` | Stopped by `SIGHUP` on Linux or macOS, after a graceful shutdown. |
| `130` | Stopped by `SIGINT` (`Ctrl+C`), after a graceful shutdown. |
| `143` | Stopped by `SIGTERM` on Linux or macOS, after a graceful shutdown. |

If you send a second termination signal during a graceful shutdown, Atomic exits immediately.

<Tip>
**Continue to run after the terminal disconnects (`SIGHUP`):** On Linux and macOS, the standalone native Atomic binary keeps an ignored `SIGHUP`, for example under `nohup atomic -p ...`. As a result, it continues to run after the terminal closes. An npm install runs on Node.js, and Node.js resets an ignored `SIGHUP`. To keep an npm install running after a disconnect, start it with `setsid`.
</Tip>

## Stream JSON events

If a script or a CI job needs each message, tool call, and result, use `--mode json`:

```bash
atomic --mode json "Run the test suite and report any failures"
```

Atomic writes one JSON event object on each line of stdout. For the event schema, see [JSON event stream](/json).

## Drive a persistent session over RPC

Use `--mode rpc` to control a long-lived session through JSON messages on stdin and stdout. This mode is useful for editors, bots, and background services that need control of many turns or UI callbacks:

```bash
atomic --mode rpc --no-session
```

To start, read [RPC](/rpc) and the [RPC protocol](/rpc/protocol).

## Troubleshoot non-interactive runs

If a script or a CI job fails, examine these frequent problems:

- **The command shows a warning about an untrusted project and skips `AGENTS.md` or `.atomic/settings.json`:** Add `--approve` (`-a`) for that run. You can also save a trust decision one time with `/trust` in an interactive session.
- **The script exits with code `75`:** A different live Atomic process already holds that `--session`. Close the other session, or use a new session. You can also fork the session with `--fork SESSION_ID`.
- **The script waits for stdin and has no prompt argument:** Close stdin explicitly with `< /dev/null`, or give a prompt argument. With a prompt argument, Atomic waits a maximum of `ATOMIC_STDIN_TIMEOUT_MS` (default `2000` ms) for piped bytes. Then it starts.
- **Redirected output is not complete:** Check the exit code (`$?`). Exit code `1` with a warning on stderr means that the reply reached the output limit of the model.

## Next steps

<Columns cols={2}>
  <Card title="CLI reference" href="/reference/cli">
    All flags, model-matching rules, subcommands, and exit codes.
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
