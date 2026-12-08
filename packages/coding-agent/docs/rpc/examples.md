---
title: "Connect with RPC clients"
sidebarTitle: "RPC client examples"
description: "Connect to Atomic RPC mode using the typed RpcClient in TypeScript or a standalone Node.js script."
---

This guide is for JavaScript and TypeScript developers driving an `atomic --mode rpc` subprocess. With this page, you can do these tasks:

- Launch Atomic through the typed `RpcClient` of `@bastani/atomic`.
- Wait reliably for turns to settle.
- Answer extension UI requests.
- Catch rehydrated typed errors.
- Write a dependency-free Node.js client with strict JSON Lines (JSONL) framing.

For startup flags, concurrency lanes, Remote Procedure Call (RPC) framing rules, and a Python client, see [Drive Atomic over RPC](/rpc). If you prefer to run sessions in-process without a child process, see [Use the TypeScript SDK](/sdk).

## Before you begin

Before you run these examples, confirm that you have:

- Node.js 24.20 or newer (`node --version`).
- A provider credential configured in your environment or saved with `atomic auth login`.
- For the `RpcClient` examples, `@bastani/atomic` installed (`npm install @bastani/atomic`).
- For the standalone Node.js script, the `atomic` CLI available on `PATH`.

## Use the typed TypeScript client (`RpcClient`)

`RpcClient` spawns Atomic in a child process, sends typed commands, streams events, rehydrates structured error responses, and routes extension UI requests.

<Warning>
By default, `RpcClient` launches `bun dist/cli.js`, which fails under Node.js or npm installs. Always pass `runtimeExecutable: process.execPath` with `cliPath: fileURLToPath(import.meta.resolve("@bastani/atomic/rpc-entry"))` in Node.js apps, or `runtimeExecutable: "atomic"` with `cliPath: ""` to drive an installed `atomic` binary on `PATH`.
</Warning>

`@bastani/atomic/rpc-entry` is a dedicated RPC entry script. It sets `process.title = "atomic-rpc"`, and suppresses Node.js runtime warnings, so that stderr stays clean. It inserts `--mode rpc` before a `--` terminator, so that caller `--mode` flags cannot change away from RPC mode.

### Configure `RpcClientOptions`

The following table lists the options accepted by `new RpcClient(options?)`:

| Option | Default | Description |
| --- | --- | --- |
| `cliPath` | `"dist/cli.js"` | Path to the Atomic CLI entry script (pass `""` when `runtimeExecutable` is `"atomic"`). |
| `cwd` | `process.cwd()` | Working directory for the child process. |
| `env` | `undefined` | Extra environment variables merged into the child process environment. |
| `provider` | `undefined` | Passed as `--provider <name>` (requires `model`). |
| `model` | `undefined` | Passed as `--model <pattern>`. |
| `args` | `[]` | Additional CLI flags forwarded to Atomic (for example `["--no-session"]`). |
| `runtimeExecutable` | `"bun"` | Executable used to spawn the child process. |
| `runtimeArgs` | `[]` | Arguments passed to `runtimeExecutable` before `cliPath`. |
| `requestTimeoutMs` | `30000` | Timeout in milliseconds for short metadata and control commands. |

Keep these timing rules in mind:

- **Request timeout exemptions:** `requestTimeoutMs` (default `30_000` ms) applies only to short metadata and control requests such as `get_state`, `get_available_models`, `set_model`, `get_entries`, and `list_sessions`. These commands are exempt, and never time out on the client timer:
  - Long-lived or interaction-gated commands: `prompt`, `steer`, `follow_up`, `resume_queued_messages`, `bash`, `user_bash`, `compact`, `login_provider`, `fork`, `clone`, `switch_session`, `new_session`, `import_session`, `navigate_tree`, `invoke_shortcut`, `start_pending_recovery`, and `start_pending_recovery_restore`.
  - Cooperative cancellation commands: `abort`, `abort_bash`, `abort_compaction`, `abort_branch_summary`, `abort_retry`, and `cancel_login_provider`.

  If the child exits or the transport breaks, pending requests reject immediately.
- **Startup and shutdown lifecycle:** In standalone mode, `client.start()` waits 100 ms after spawning the subprocess. `client.stop()` terminates the subprocess with `SIGTERM` and a 250 ms grace period before escalating to `SIGKILL` (on Windows, `SIGTERM` terminates immediately). Wait for `agent_settled` and any pending writes before calling `stop()`.

### Send a prompt and wait for it to settle

`waitForIdle()` and `collectEvents()` wait for the next `agent_settled` event, not for `agent_end`. As a result, they stay pending through these steps, and then leave the session idle for an immediate follow-up `prompt()`:

- Automatic retries (`retryPending: true`).
- Post-compaction continuations.
- Follow-up turns already attached to the active run.

`promptAndWait()` acts on the `disposition` of the `prompt` response:

- `"started"`: it follows the same `agent_settled` boundary.
- `"handled"`: it returns early with collected events.
- `"queued"`: it rejects. This occurs, for example, when the queue is paused or compaction runs. The message is then already queued. Do not send it again.

If the child process exits before it settles, all three helpers reject immediately after stdout drains.

To stream text deltas during a run, attach `client.onEvent()` before calling `promptAndWait()`. Some prompts can be handled without a turn. For them, use `promptAndWait()`. Or subscribe to `client.onEvent()` before you call `client.prompt()`, so that you can unsubscribe when `disposition === "handled"`. `waitForIdle()` has no cancellation method.

Some future prompts can be queued while the queue is paused or compaction runs. For them, call `client.prompt()`, examine the returned disposition, and track queue state. Do not assume that the next `agent_settled` belongs to the queued message.

The following example streams text deltas, sends one prompt through `promptAndWait()`, and stops the child in `finally`:

```typescript
import { fileURLToPath } from "node:url";
import { RpcClient } from "@bastani/atomic";

const client = new RpcClient({
  runtimeExecutable: process.execPath,
  cliPath: fileURLToPath(import.meta.resolve("@bastani/atomic/rpc-entry")),
  args: ["--no-session"],
  requestTimeoutMs: 30_000,
});

const unsubscribe = client.onEvent((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await client.start();
  await client.promptAndWait("Explain this repository");
  process.stdout.write("\n");
} finally {
  unsubscribe();
  await client.stop();
}
```

Confirm that the script streams the assistant's reply to stdout and exits cleanly after `client.stop()` resolves.

### Send commands without a typed wrapper

`RpcClient` provides typed wrappers for common commands—including `importFromJsonl()`, `reload()`, `setCompactionModel()`, `setDecisionModel()`, `listUsageAccounts()`, `getUsage()`, `getTools()`, `setDebug()`, `startPendingRecovery()`, and `startPendingRecoveryRestore()`—plus these lower-level helpers:

- **`client.requestInternal<T>(command)`:** Sends any [`RpcCommand`](/rpc/protocol#commands) and unwraps its response `data`. Use this for commands without a dedicated typed wrapper (`set_scoped_models`, `pause_queued_messages`, `resume_queued_messages`, `abort_compaction`, `abort_branch_summary`, `navigate_tree`, `set_label`, `get_shortcuts`, `invoke_shortcut`, `stop_all_background`, and OAuth `login_provider` with `authType: "oauth"`).
- **`client.userBashWithUpdates(command, onUpdate, options?)`:** Streams correlated `stdout` and `stderr` deltas and supports `excludeFromContext` and `onRequestId` (by contrast, `client.bash(command)` does not expose `excludeFromContext`).
- **`client.getEntries({ windowOnly: true })`:** Sends `get_context_window` instead of `get_entries`.
- **`client.findQueuedMessages(query)`:** Checks which queued message IDs were committed to session storage after a sequence number.
- **`client.getStderr()`:** Returns bounded stderr text captured from the child process for diagnostics.

<Warning>
Do not call `client.loginProvider(provider)` in standalone RPC mode: it omits `authType` (defaulting to `"api_key"`), which requires Atomic's interactive input host and fails in standalone `atomic --mode rpc`. Save API keys with `await client.saveProviderCredential(provider, { type: "api_key", key })`, or start OAuth sign-in with `await client.requestInternal({ type: "login_provider", provider, authType: "oauth", loginId })`.
</Warning>

### Handle extension UI and questionnaires

Subscribe with `onExtensionUIRequest()` and reply with `respondExtensionUI()`. To handle `ask_user_question` questionnaires, call `setExtensionUiCapabilities({ questionnaire: true })` right after `start()`:

```typescript
await client.start();
await client.setExtensionUiCapabilities({ questionnaire: true });

const unsubscribeUi = client.onExtensionUIRequest((request) => {
  if (request.method === "confirm") {
    void client.respondExtensionUI({
      type: "extension_ui_response",
      id: request.id,
      confirmed: true,
    });
  } else if (request.method === "select") {
    void client.respondExtensionUI({
      type: "extension_ui_response",
      id: request.id,
      value: request.options[0],
    });
  } else if (request.method === "questionnaire") {
    const answers = request.questions.map((q, questionIndex) => ({
      questionIndex,
      question: q.question,
      kind: "option" as const,
      answer: q.options[0].label,
    }));
    void client.respondExtensionUI({
      type: "extension_ui_response",
      id: request.id,
      answers,
    });
  }
});
```

More TypeScript examples live in the repository under [`examples/rpc-client.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/rpc-client.ts), [`examples/rpc-extension-ui.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/rpc-extension-ui.ts), and [`examples/extensions/rpc-demo.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/rpc-demo.ts).

### Isolate subprocess session storage

To give an RPC subprocess its own session storage without a change to user settings, give `--storage-file`, `--session-store`, or `ATOMIC_STORAGE` in `RpcClientOptions`. See [Selecting storage per process](/storage#selecting-storage-per-process) and [Configure session storage](/sdk/storage):

```typescript
import { fileURLToPath } from "node:url";
import { RpcClient } from "@bastani/atomic";

const client = new RpcClient({
  runtimeExecutable: process.execPath,
  cliPath: fileURLToPath(import.meta.resolve("@bastani/atomic/rpc-entry")),
  args: [
    "--session-store",
    "./rpc-sessions.sqlite",
    "--session-prefix",
    "job_",
  ],
  // Or select shared session storage via --storage-file or env:
  // args: ["--storage-file", "/etc/atomic/storage.json"],
  // env: {
  //   ...process.env,
  //   ATOMIC_STORAGE: JSON.stringify({ path: "./rpc-sessions.sqlite" }),
  // },
});
```

Invalid session storage flags or environment values fail subprocess startup with `StorageConfigError` before the process accepts RPC commands.

### Catch rehydrated typed errors

`RpcClient` automatically rehydrates structured `errorCode` responses back into their exported error classes (see [Error handling](/rpc/protocol#error-handling)):

- `"compaction_error"` → `CompactionError` (`isCompactionError`)
- `"decision_error"` → `DecisionError` (`isDecisionError`)
- `"debug_error"` → `DebugError` (`isDebugError`)
- `"credential_synchronization"` → `CredentialSynchronizationError`
- `"damaged_parent_link"` → `SessionInvalidParentError`
- `"duplicate_history_entry"` → `SessionDuplicateEntryError`
- `"session_already_open"` → `SessionAlreadyOpenError`
- `"missing_session_cwd"` → `MissingSessionCwdError` (`isMissingSessionCwdError`)

The following example catches rehydrated errors after switching sessions and compacting:

```typescript
import {
  CredentialSynchronizationError,
  isCompactionError,
  isDebugError,
  isDecisionError,
  isMissingSessionCwdError,
  SessionAlreadyOpenError,
} from "@bastani/atomic";

const sessionId = "SESSION_ID";

try {
  await client.switchSession(sessionId);
  await client.compact();
} catch (error) {
  if (isCompactionError(error) && error.code === "nothing-to-compact") {
    console.log("Nothing new to compact.");
  } else if (isMissingSessionCwdError(error)) {
    await client.switchSession(sessionId, error.issue.fallbackCwd);
  } else if (error instanceof SessionAlreadyOpenError) {
    console.error(`Session is open in pid ${error.pid} on ${error.host}.`);
  } else if (
    isDecisionError(error) ||
    isDebugError(error) ||
    error instanceof CredentialSynchronizationError
  ) {
    console.error(error.message);
  } else {
    throw error;
  }
}
```

Replace the following:

- `SESSION_ID`: The ID of a stored session listed by `client.listSessions()` or shown by `/session`.

## Write a standalone Node.js client

If you do not want to import `@bastani/atomic`, use the following ECMAScript Modules (ESM) script to spawn an installed `atomic --mode rpc` binary. The script does these steps:

- It parses stdout with strict line feed (LF) JSONL framing. It does not use the `readline` of Node.js, which splits on `U+2028` and `U+2029`.
- It checks `disposition` on the `prompt` response.
- It aborts on `SIGINT`.
- It closes stdin cleanly after `agent_settled` arrives.

```javascript
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const agent = spawn("atomic", ["--mode", "rpc", "--no-session"]);

function attachJsonlReader(stream, onLine) {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  stream.on("data", (chunk) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);

    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) break;

      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) onLine(line);
    }
  });

  stream.on("end", () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      onLine(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
    }
  });
}

attachJsonlReader(agent.stdout, (line) => {
  const event = JSON.parse(line);

  if (event.type === "response" && event.id === "p-1") {
    if (!event.success) {
      console.error(event.error);
      agent.stdin.end();
    } else if (event.data?.disposition === "handled") {
      agent.stdin.end();
    }
    return;
  }

  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }

  if (event.type === "agent_settled") {
    process.stdout.write("\n");
    agent.stdin.end();
  }
});

agent.stdin.write(
  JSON.stringify({ id: "p-1", type: "prompt", message: "Hello" }) + "\n",
);

process.on("SIGINT", () => {
  agent.stdin.write(JSON.stringify({ type: "abort" }) + "\n");
});
```

Confirm that the script prints the assistant's reply and exits cleanly after `agent_settled` closes stdin.

## Troubleshoot RPC examples {#troubleshooting}

Use the following table to resolve common RPC client errors:

| Error or symptom | Cause | Fix |
| --- | --- | --- |
| `client.start()` fails with `ENOENT` for `bun` or `dist/cli.js` | `RpcClient` defaults to `runtimeExecutable: "bun"` and `cliPath: "dist/cli.js"`. | Set `runtimeExecutable: process.execPath` and `cliPath: fileURLToPath(import.meta.resolve("@bastani/atomic/rpc-entry"))`, or set `runtimeExecutable: "atomic"` and `cliPath: ""`. |
| `waitForIdle()` times out after `client.prompt()` | The turn settled before `waitForIdle()` subscribed, or the prompt returned `disposition: "handled"` and started no turn. | Use `client.promptAndWait()` for prompts that might be handled, or subscribe to `client.onEvent()` before calling `client.prompt()` so you can unsubscribe when `disposition === "handled"`. |
| `client.loginProvider()` fails in standalone RPC mode | `loginProvider()` omits `authType` and defaults to `"api_key"`, which requires an interactive host. | Use `client.saveProviderCredential()` for API keys, or `client.requestInternal({ type: "login_provider", provider, authType: "oauth", loginId })` for OAuth. |
| Subprocess exits immediately with `StorageConfigError` in `client.getStderr()` | Invalid `--storage`, `--storage-file`, `--session-store`, or `ATOMIC_STORAGE` configuration. | Inspect `client.getStderr()` and fix the session storage flag or environment variable. |

## Next steps

<Columns cols={2}>
  <Card title="Drive Atomic over RPC" href="/rpc">
    Startup flags, concurrency lanes, framing rules, shutdown signals, and a Python client.
  </Card>
  <Card title="Handle extension UI over RPC" href="/rpc/extension-ui">
    Implement dialogs, questionnaires, widgets, and interactive OAuth prompts.
  </Card>
  <Card title="RPC protocol reference" href="/rpc/protocol">
    Find all commands, streamed events, and structured error codes.
  </Card>
  <Card title="Use the TypeScript SDK" href="/sdk">
    Embed `AgentSession` directly in-process when you do not need subprocess isolation.
  </Card>
</Columns>
