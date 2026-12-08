---
title: "Choose an integration mode"
sidebarTitle: "Choose a mode"
description: "Compare Print mode, JSON event streams, RPC mode, and the TypeScript SDK, run a minimal example for each, and continue to its guide."
---

This page is for developers integrating Atomic into shell pipelines, CI jobs, editors, or backend services. Use it to pick the smallest programmatic interface that fits your workflow, run a minimal example, and jump to the full guide.

For interactive terminal sessions, see [Use Atomic daily](/usage). To extend Atomic with custom tools or hooks inside the CLI, see [Extensions](/extensions).

## Compare integration modes

Atomic offers four programmatic interfaces plus a terminal UI (TUI) component API for interactive extensions. The following table compares the four programmatic modes:

| Goal | Mode | Entry point |
| --- | --- | --- |
| Run prompts and capture plain text in a shell pipeline | [Print mode](/guides/non-interactive) | `atomic -p` |
| Run prompts and parse structured session events in scripts or CI | [JSON event stream](/json) | `atomic --mode json` |
| Drive a long-lived Atomic process from another language, editor, or service | [Remote Procedure Call (RPC) mode](/rpc) | `atomic --mode rpc` |
| Embed Atomic directly inside a Node.js 24.20 or newer app | [TypeScript SDK](/sdk) | `@bastani/atomic` |

Each mode matches a different lifecycle:

- **Print mode:** Runs one or more prompts (including piped stdin or `@file` inputs), writes the final response as plain text to stdout, and exits.
- **JSON event stream:** Runs prompts in sequence, writes every session event as newline-delimited JSON (NDJSON) to stdout, and exits.
- **RPC mode:** Keeps an Atomic subprocess running over stdin and stdout JSON Lines (JSONL). Then you can send follow-up prompts, steer or cancel turns, and change models. You can also answer extension dialogs and OAuth prompts.
- **TypeScript SDK:** Runs the agent runtime in-process inside Node.js with direct control over extensions, skills, tools, models, workspaces, and [session storage](/sdk/storage).

## Before you begin

Before you run the examples on this page, confirm that you have:

- The Atomic CLI installed (see [Installation](/getting-started/installation)) and signed in to a model provider (see [Authentication](/getting-started/authentication)).
- For the TypeScript SDK example, Node.js 24.20 or newer and `@bastani/atomic` installed in your project.
- For the JSON example, `jq` installed if you want to filter the output stream.

## Run a minimal example

Use the following examples to test each integration mode before reading its full guide.

### Print mode

To pipe a Git diff into Atomic and get a plain-text commit message, run:

```bash
git diff | atomic -p "Write a concise commit message for this diff"
```

Atomic writes only the final response to stdout and exits with status `0`, for example:

```text
docs(embed): tighten examples across integration guides
```

For flags, attachments, and exit codes, see [Non-interactive mode](/guides/non-interactive).

### JSON event stream

To run a prompt and print the assistant's final text from the JSON event stream, run:

```bash
atomic --mode json "List the TypeScript files in src/" 2>/dev/null \
  | jq -r '
    select(.type == "message_end" and .message.role == "assistant")
    | .message.content[] | select(.type == "text") | .text
  '
```

Atomic writes one JSON object on each line of stdout. These include loading events, a `session` header, streaming deltas, and a final `agent_settled` event. `jq` extracts the text of the assistant, for example:

```text
src/index.ts
```

For event shapes and filtering recipes, see [Parse JSON event streams](/json).

### RPC mode

To send one newline-delimited JSON command on stdin and read JSON responses and events from stdout, run:

```bash
printf '%s\n' \
  '{"id":"1","type":"prompt","message":"Say hello in one sentence."}' \
  | atomic --mode rpc --no-session
```

Atomic prints a `response` object matching `"id": "1"`, streams session events as JSON lines, and exits cleanly after stdin closes. The first line is the `prompt` response:

```json
{"type":"response","id":"1","command":"prompt","success":true,"data":{"disposition":"started"}}
```

For multi-turn control, framing rules, and Python or TypeScript clients, see [Drive Atomic over RPC](/rpc) and [Connect with RPC clients](/rpc/examples).

### TypeScript SDK

To create an in-memory session inside Node.js, stream text deltas to stdout, and dispose of the session in `finally`, run:

```typescript
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
} from "@bastani/atomic";

const modelRuntime = await ModelRuntime.create();
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("List the files in the current directory.");
} finally {
  await session.dispose();
}
```

Confirm that the assistant's text streams to stdout and the process exits cleanly after `session.dispose()` settles. For workspaces, session storage, structured decisions, and web servers, see [Use the TypeScript SDK](/sdk).

## TypeScript SDK guides

Use these guides to configure sessions, session storage, decisions, and HTTP streaming in Node.js:

<Columns cols={2}>
  <Card title="Use the TypeScript SDK" href="/sdk">
    Create sessions, bind Git workspaces, configure Intercom policies, handle human input, and manage lifecycle events.
  </Card>
  <Card title="Configure session storage" href="/sdk/storage">
    Wire SQLite, JSONL, in-memory, and PostgreSQL session storage for `createAgentSession()`, `createAgentSessionRuntime()`, and `SessionManager`.
  </Card>
  <Card title="Make structured decisions" href="/sdk/structured-decisions">
    Run typed classifier or chat decisions with `decide()`, `generateStructuredOutput()`, and `structured_output`.
  </Card>
  <Card title="Stream from a web server" href="/sdk/web-server">
    Run Atomic behind a Next.js App Router endpoint and stream NDJSON transcript updates to a browser.
  </Card>
  <Card title="SDK API reference" href="/sdk/reference">
    Find session options, runtime methods, resource loaders, run modes, error classes, and exports.
  </Card>
  <Card title="Compactors and blueprints" href="/compaction/custom-compactors">
    Plug in custom remote compactors or configure repeatable environment blueprints for cross-machine resume.
  </Card>
</Columns>

## RPC and JSON guides

Use these guides to drive Atomic from external processes, scripts, or CI pipelines:

<Columns cols={2}>
  <Card title="Drive Atomic over RPC" href="/rpc">
    Configure startup flags, command concurrency lanes, strict JSONL framing, shutdown signals, and a Python client.
  </Card>
  <Card title="RPC protocol reference" href="/rpc/protocol">
    Find all RPC commands, streamed events, structured error codes, and JSON wire types.
  </Card>
  <Card title="Handle extension UI over RPC" href="/rpc/extension-ui">
    Implement dialogs, notifications, widgets, questionnaires, and interactive OAuth prompts over RPC.
  </Card>
  <Card title="Connect with RPC clients" href="/rpc/examples">
    Use the typed `RpcClient` in TypeScript or a standalone Node.js script.
  </Card>
  <Card title="Parse JSON event streams" href="/json">
    Inspect event shapes, `message_update` wire stripping, piped input, exit codes, and `jq` filtering for `--mode json`.
  </Card>
</Columns>

## Terminal UI and standalone libraries

Use these guides when building custom interactive terminal UIs or importing Atomic's core libraries directly:

<Columns cols={2}>
  <Card title="Build TUI components" href="/tui">
    Build custom interactive components, overlays, status bars, and common extension UI patterns.
  </Card>
  <Card title="TUI API reference" href="/tui/reference">
    Find component, focus, keyboard input, and rendering contracts for interactive extensions.
  </Card>
  <Card title="Standalone libraries" href="/libraries">
    Use the six core `@bastani/atomic-*` packages (`ai`, `agent-core`, `tui`, `codemode`, `schema`, and `telemetry`) directly.
  </Card>
  <Card title="PostgreSQL storage adapter" href="/libraries/storage-postgres">
    Install the optional PostgreSQL storage adapter package (`@bastani/atomic-storage-postgres`) for shared multi-machine sessions.
  </Card>
</Columns>
