---
title: "@bastani/atomic-codemode"
sidebarTitle: "@bastani/atomic-codemode"
description: "Run model-written JavaScript in a QuickJS WebAssembly sandbox whose only capability is calling injected tools."
---

Use `@bastani/atomic-codemode` to run model-written JavaScript inside an isolated QuickJS WebAssembly virtual machine (VM) whose only capability is calling the tools you inject. Nested tool calls stay outside the large language model (LLM) context, so only the script's output and return value enter the conversation.

Atomic uses `@bastani/atomic-codemode` for its built-in `codemode` tool, and the package has zero dependencies on other Atomic packages. To use Atomic's built-in tool rather than embedding the sandbox yourself, see [Codemode](/codemode). For all published packages, see [Standalone libraries](/libraries).

## Before you begin

Make sure your target runtime meets one of these requirements:

- **Node.js 24.20 or later** (or Bun) for `CodemodeSandbox` worker thread execution.
- **Cloudflare Workers** (with Wrangler) for `RemoteCodemodeSandbox` + `CodemodeSandboxDurableObject` or `createInlineCodemodeSandbox()`.
- **Any WebAssembly runtime with microtasks** for `InlineCodemodeSandbox` from `@bastani/atomic-codemode/portable`.

## Install and choose a sandbox

Install `@bastani/atomic-codemode` with npm:

```bash
npm install @bastani/atomic-codemode
```

Three sandbox classes share the same API, script environment, and result format. Choose the one that fits your runtime:

| Environment | Sandbox class | Import from | Where scripts run |
| --- | --- | --- | --- |
| Node.js and Bun | `CodemodeSandbox` | `@bastani/atomic-codemode` | A dedicated worker thread per run |
| Cloudflare Workers and Durable Objects | `RemoteCodemodeSandbox` | `@bastani/atomic-codemode/portable` | A Durable Object in a separately deployed Worker |
| Other WebAssembly runtimes or single-request Workers | `InlineCodemodeSandbox` | `@bastani/atomic-codemode/portable` (or `/cloudflare`) | The calling thread (blocks caller during synchronous compute) |

The package exports the following public entry points:

- **`@bastani/atomic-codemode`:** `CodemodeSandbox`, `loadQuickJSWasm`, `parseCodemodeSource`, `renderDeclarations`, `toCodemodeIdentifier`, and the worker runtime for Node.js and Bun.
- **`@bastani/atomic-codemode/portable`:** `RemoteCodemodeSandbox`, `InlineCodemodeSandbox`, and shared runtime helpers with zero Node.js imports.
- **`@bastani/atomic-codemode/cloudflare`:** `CodemodeSandboxDurableObject`, `createInlineCodemodeSandbox`, and `cloudflareQuickJSWasm` for Cloudflare Workers.
- **`@bastani/atomic-codemode/declarations`:** Lightweight `renderDeclarations()` with no worker or WebAssembly dependencies.
- **`@bastani/atomic-codemode/source`:** Lightweight `parseCodemodeSource()`, `CodemodeSourceError`, and `CODEMODE_SOURCE_GRAMMAR`.
- **`@bastani/atomic-codemode/node-options`:** Node.js `NODE_OPTIONS` and command-line launch option helpers (`splitNodeOptions`, `nodeOptionsFromEnvironment`, `nodeOptionsFromCommandLine`, `startupNodeOptions`, and `startedWithInputType`).
- **`@bastani/atomic-codemode/worker`:** Worker entry point for bundled Node.js and Bun hosts.

## Run a script on Node.js and Bun

Create a `CodemodeSandbox` with your injected tools, pass a JavaScript string to `execute()`, inspect `result.output` and `result.value`, and close the sandbox when finished:

```typescript
import { readFile } from "node:fs/promises";
import { CodemodeSandbox } from "@bastani/atomic-codemode";

const sandbox = new CodemodeSandbox({
  timeoutMs: 60_000,
  tools: [
    {
      name: "read",
      execute: async (args, { signal }) => {
        const { path } = args as { path: string };
        return await readFile(path, { encoding: "utf8", signal });
      },
    },
  ],
});

const result = await sandbox.execute(`
  const source = await tools.read({ path: "package.json" });
  text("bytes " + source.length);
  return JSON.parse(source).name;
`);

console.log(result.output);
if (result.ok) {
  console.log(result.value);
} else {
  console.error(result.error.kind, result.error.message);
}

await sandbox.close();
```

Confirm that running the preceding script in a package directory prints the output items and return value:

```text
[ { type: 'text', text: 'bytes 1234' } ]
@bastani/atomic-codemode
```

### Script environment

Scripts run as the body of an `async` function, so `return` and top-level `await` work. Every sandbox provides the following built-in APIs and restrictions:

- **`tools.<name>(args)`:** Returns a promise; arguments and results pass through JSON round trips. Rejected `Error` instances cross into the script with the same message plus any extra JSON-serializable own properties (such as `code`, excluding `name`, `message`, and `stack`). The sandbox maps hyphenated or special names through `toCodemodeIdentifier()`, so `my-tool` works as both `tools.my_tool` and `tools["my-tool"]`.
- **`ALL_TOOLS`:** Array of `{ name, description }` for every tool, using the identifier form for `name`.
- **`text(value)` and `console.*`:** `text()` appends a text item to `result.output` (JSON-stringifying non-strings); `console.log`, `info`, `warn`, `error`, and `debug` append text items with `console: true`.
- **`image(urlOrItem)`:** Appends an image item from a base64 `data:` URL, `{ image_url }`, or an image block (`{ type: "image", data, mimeType }`). `image()` rejects remote URLs.
- **`exit()`:** Ends the script immediately with a successful result (`value: undefined`), preserving output and store writes.
- **`globals`:** Optional host helpers callable as top-level functions (or dotted `namespace.member` on a frozen object) that the sandbox omits from `result.calls`. You cannot shadow reserved names (`tools`, `ALL_TOOLS`, `console`, `text`, `image`, `exit`, `globalThis`, `store`, and `load`). Set `spread: true` to receive all call arguments as an array, and `signature` to customize the generated declaration.
- **`modelOnlyTools`:** Optional names of your host's model-only tools, the tools it offers only as direct calls and never to scripts. A script that `execute()` runs can read one, such as `tools.contact_supervisor`. Then it fails with `contact_supervisor can't be called from a script; call it directly as a tool.`, not with a "does not exist" error. A name that is also a built-in object property, or a promise or JSON hook (`toString`, `then`, `toJSON`), reads as usual. These names are not callable, are not `in tools`, and are not listed in `ALL_TOOLS`. A registered tool with the same name stays callable.
- **`store(key, value)` and `load(key)`:** Synchronous JSON key-value store across runs (see [Store](#store)).
- **Frozen built-in prototypes:** Before it runs a script, the sandbox freezes built-in prototypes (`Object.prototype`, `Array.prototype`, and others). Monkey-patching throws a `TypeError`. Instance overrides of `constructor`, `name`, `message`, `toString`, `toLocaleString`, `valueOf`, and `toJSON` are still allowed.
- **No ambient capabilities:** Scripts have no timers, `fetch`, `process`, `require`, modules, or `WebAssembly`. `eval` and `Function` evaluate only inside the same VM.

When `timeoutMs` is omitted, `CodemodeSandbox` defaults to `300,000` ms (5 minutes). Pass `timeoutMs: Infinity` to disable the deadline so scripts run until completion or `signal` cancellation. A script that awaits a promise nothing can settle fails immediately instead of hanging. Set `memoryLimitBytes` to cap the VM heap (`InternalError: out of memory` when exceeded).

<Note>
**Stopping workers and concurrency limits:** Cancellations, timeouts, and `close()` ask the worker to stop and unref it without waiting for exit. On Bun, long-running built-ins such as `String.prototype.indexOf` might not poll QuickJS's interrupt handler and can delay process exit until the built-in returns. To hold concurrency slots until the worker actually exits, use `onWorkerStarted(exited)`. To apply shared admission limits across sandbox instances, use `acquireWorker()`. The sandbox calls it synchronously before each worker starts. Throw to deny admission, or return a release callback.
</Note>

## Store

`store()` and `load()` let scripts pass JSON state across runs without the sandbox persisting anything itself. Supply saved values in `options.store`, and apply `result.storeWrites` (`{ set, delete }`) when `result.ok` is `true` (failed runs report no writes):

```typescript
const saved: Record<string, unknown> = {};
const result = await sandbox.execute(
  `store("runs", (load("runs") ?? 0) + 1)`,
  { store: saved },
);

if (result.ok) {
  for (const key of result.storeWrites.delete) delete saved[key];
  Object.assign(saved, result.storeWrites.set);
}
```

`load()` returns a copy so mutations do not affect stored data, and storing `undefined` deletes a key. Individual values have a limit of `MAX_STORE_VALUE_CHARS` (256 KiB / 262,144 JSON characters). Total stored data has a limit of `MAX_STORE_TOTAL_CHARS` (1 MiB / 1,048,576 characters). If you go above either limit, the script gets a `RangeError`.

## Parse optional source headers

`parseCodemodeSource()` splits an optional `// @options:` JSON header from line 1 of a model-written script:

```js
// @options: {"max_output_tokens": 2000, "timeout_ms": 30000}
const source = await tools.read({ path: "package.json" });
text(JSON.parse(source).name);
```

The header supports two snake_case fields:

- **`max_output_tokens`:** Non-negative safe integer (`>= 0`), returned as `options.maxOutputTokens`.
- **`timeout_ms`:** Positive safe integer, returned as `options.timeoutMs`.

`parseCodemodeSource()` returns `{ code, options: { maxOutputTokens?, timeoutMs? } }` and replaces line 1 with a blank line so stack-trace line numbers match the input. Empty input, invalid JSON, unknown fields, header-only input, or a header after line 1 throws `CodemodeSourceError`. `CODEMODE_SOURCE_GRAMMAR` exports a Lark grammar for grammar-constrained tool calling (both are also exported from `@bastani/atomic-codemode/source`). The sandbox does not enforce parsed options automatically; apply them in your caller.

## Generate model-facing declarations

Tools and globals can carry `description`, `inputSchema`, and `outputSchema` (JSON Schema). Call `renderDeclarations()` to generate compact TypeScript declarations for a model-facing tool description:

```typescript
const declarations = renderDeclarations({
  tools: sandbox.tools,
  globals: sandbox.globals,
});
console.log(declarations);
```

For a `read` tool taking `{ path: string }` and returning a string, `renderDeclarations()` produces:

```ts
declare const tools: {
  /** Read a file */
  read(args: {
    path: string;
  }): Promise<string>;
};
```

Property descriptions render as `//` comments. Extra JSON Schema constraints render as tags, such as `// @integer @minimum 1 @default 20`. If a declaration reaches the size limit, Atomic drops these tags first. Local `$ref` targets (`#/$defs/...`, `#/definitions/...`) expand inline; recursive and remote references render as `unknown`. Schemas shape declarations only and do not validate runtime values.

## Inspect results and errors

`execute()` never rejects for script failures. When `result.ok` is `false`, `result.error.kind` is one of the following values:

| Kind | Meaning |
| --- | --- |
| `script` | The script threw an error or failed to parse (`stack` references `codemode.js:<line>`). |
| `timeout` | The deadline expired or the interrupt budget ran out, and the host requested VM shutdown. |
| `aborted` | `options.signal` fired or `close()` was called, and the host requested VM shutdown. |
| `sandbox` | The VM or its transport failed (for example, a WebAssembly trap, missing worker file, or failed remote call). |

`result.output` holds text and image blocks in production order (including on failures), capped at `MAX_OUTPUT_CHARS` (16 MiB / 16,777,216 characters) and `MAX_OUTPUT_ITEMS` (100,000 items). Exceeding either limit ends the script with an uncatchable `RangeError`.

`result.calls` records every tool call with `status: "ok" | "error" | "cancelled"` and `durationMs`. When a script finishes while an unawaited call is still running, the sandbox cancels that call through its `signal` and records it as `"cancelled"`.

## Use with agent-core {#using-with-agent-core}

To expose an [`@bastani/atomic-agent-core`](/libraries/agent-core) `Agent`'s tools to a sandbox, map each tool into a `CodemodeTool` and wrap `sandbox.execute()` as an `AgentTool`:

```typescript
import type { AgentTool } from "@bastani/atomic-agent-core";
import {
  type CodemodeJsonSchema,
  CodemodeSandbox,
  type CodemodeTool,
  renderDeclarations,
} from "@bastani/atomic-codemode";
import { obj, str } from "@bastani/atomic-schema";

function createCodemodeTool(agentTools: AgentTool[]): AgentTool {
  const sandboxTools: CodemodeTool[] = agentTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters as CodemodeJsonSchema,
    outputSchema:
      (tool.outputSchema as CodemodeJsonSchema | undefined) ?? {
        type: "string",
      },
    execute: async (args, { signal }) => {
      const result = await tool.execute("nested", args as never, signal);
      if (tool.outputSchema && result.structuredContent !== undefined) {
        return result.structuredContent;
      }
      return result.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
    },
  }));

  const declarations = renderDeclarations({ tools: sandboxTools });

  return {
    name: "codemode",
    label: "Codemode",
    description:
      "Run JavaScript that calls tools as `await tools.<name>(args)`. " +
      `Output with text() or return.\n\n${declarations}`,
    parameters: obj({ code: str() }),
    execute: async (_toolCallId, { code }, signal) => {
      const sandbox = new CodemodeSandbox({ tools: sandboxTools });
      try {
        const result = await sandbox.execute(code, { signal });
        const content = [...result.output];
        if (result.ok && result.value !== undefined) {
          content.push({ type: "text", text: JSON.stringify(result.value) });
        }
        if (!result.ok) {
          content.push({
            type: "text",
            text: result.error.stack ?? result.error.message,
          });
        }
        return { content, details: undefined, isError: !result.ok };
      } finally {
        await sandbox.close();
      }
    },
  };
}
```

`result.output` items already match `@bastani/atomic-ai`'s `TextContent` and `ImageContent`. Because calling `tool.execute()` directly bypasses `beforeToolCall` and `afterToolCall`, route nested calls through `runToolCall()` from `@bastani/atomic-agent-core` when you want argument validation and hooks to apply consistently:

```typescript
import {
  type Agent,
  type AgentToolCallOutcome,
  runToolCall,
} from "@bastani/atomic-agent-core";
import type { JsonObject } from "@bastani/atomic-ai";

function createNestedToolRunner(
  agent: Agent,
): (
  name: string,
  args: unknown,
  signal: AbortSignal,
) => Promise<AgentToolCallOutcome> {
  let nextId = 1;
  return (name, args, signal) => {
    const assistantMessage = agent.state.messages.findLast(
      (message) => message.role === "assistant",
    );
    if (assistantMessage?.role !== "assistant") {
      throw new Error("Nested tool calls require an assistant message");
    }
    const tools = agent.state.tools;
    return runToolCall(
      {
        type: "toolCall",
        id: `nested-${nextId++}`,
        name,
        arguments: (args ?? {}) as JsonObject,
      },
      {
        tools,
        assistantMessage,
        context: { messages: agent.state.messages, tools },
        beforeToolCall: agent.beforeToolCall,
        afterToolCall: agent.afterToolCall,
        signal,
      },
    );
  };
}
```

Call the returned runner inside each sandbox tool's `execute` callback, and throw when `outcome.isError` is `true` so the script catches the failure.

## Run deterministically for replay

`sandbox.start(code, options)` runs a script deterministically. As a result, a host that puts sessions to sleep and wakes them on new machines can replay runs from a log of call results. `execute()` is not affected:

- **Time:** `Date.now()` starts at `startedAt` and advances monotonically from each delivered result's `now`; `performance.now()` counts from `startedAt`.
- **Randomness, timezone, and garbage collection:** `Math.random()` uses `seed`, timezone is fixed to UTC, and the VM omits `WeakRef` and `FinalizationRegistry`.
- **Strict result order:** You deliver results with sequential numbers (`1`, `2`, and so on), and the VM applies them in exact order regardless of transport arrival.

The following example drives a deterministic run and delivers tool results in sequence:

```typescript
import { readFile } from "node:fs/promises";
import { CodemodeSandbox } from "@bastani/atomic-codemode";

const sandbox = new CodemodeSandbox();
const code = 'return await tools.read({ path: "package.json" });';
let nextResult = 1;

const run = sandbox.start(code, {
  startedAt: Date.now(),
  seed: 7,
  tools: [{ name: "read", description: "Read a file" }],
  onStarted: (_fingerprint) => {}, // Engine versions, prelude hash, limits
  onCall: (call) => {
    const { path } = call.args as { path: string };
    void readFile(path, "utf8").then((content) =>
      run.deliver(nextResult++, Date.now(), call.id, {
        ok: true,
        value: content,
      }),
    );
  },
  onIdle: (_seq, _issued) => {},
});

const result = await run.result;
```

Deterministic runs have no deadline unless you pass `timeoutMs`. Replaying the same script, `startedAt`, `seed`, tools, globals, store, and ordered results produces identical calls and output on any VM with the same fingerprint. Cancel `signal` to stop a run with an uncatchable error.

## Bundle for Node.js and Bun executables

By default, `CodemodeSandbox` reads `quickjs-wasi/quickjs.wasm` and starts its worker file next to the package. In bundled executables, pass both explicitly:

```typescript
import { CodemodeSandbox, loadQuickJSWasm } from "@bastani/atomic-codemode";

const sandbox = new CodemodeSandbox({
  tools: [],
  // Compiled once per path and cached
  wasm: loadQuickJSWasm("QUICKJS_WASM_PATH"),
  // File containing: import "@bastani/atomic-codemode/worker";
  workerUrl: new URL("./codemode-worker.js", import.meta.url),
});
```

Replace the following:

- `QUICKJS_WASM_PATH`: filesystem path to the bundled `quickjs.wasm` file.

For Bun compiled executables, add the worker file as an extra build entry point. Give its relative source path as a string, such as `"./src/codemode-worker.ts"`.

## Deploy on Cloudflare Workers {#usage-on-cloudflare-workers}

Cloudflare Workers cannot spawn Node.js worker threads or compile WebAssembly at runtime. Use `RemoteCodemodeSandbox` (from `@bastani/atomic-codemode/portable`, which has zero Node.js imports) with `CodemodeSandboxDurableObject` (from `@bastani/atomic-codemode/cloudflare`) in a **separate** Worker. As a result, synchronous QuickJS compute bursts never block the Durable Object of your agent session.

A complete deployment example lives in [`packages/codemode/examples/cloudflare`](https://github.com/bastani-inc/atomic/tree/main/packages/codemode/examples/cloudflare).

### Deploy the sandbox Worker

Deploy a dedicated Worker that hosts `CodemodeSandboxDurableObject`:

1. Create `sandbox/src/index.ts` and export `CodemodeSandboxDurableObject`:

   ```typescript
   // sandbox/src/index.ts
   export {
     CodemodeSandboxDurableObject as CodemodeSandbox,
   } from "@bastani/atomic-codemode/cloudflare";

   export default {
     fetch: () => new Response("Not found", { status: 404 }),
   };
   ```

2. Configure the Worker and Durable Object migration in `sandbox/wrangler.jsonc`:

   ```jsonc
   // sandbox/wrangler.jsonc
   {
     "name": "atomic-codemode-sandbox",
     "main": "src/index.ts",
     "compatibility_date": "2026-04-22",
     "workers_dev": false,
     "preview_urls": false,
     "migrations": [{ "tag": "v1", "new_sqlite_classes": ["CodemodeSandbox"] }],
     "limits": { "cpu_ms": 60000 }
   }
   ```

3. Install `@bastani/atomic-codemode` in the sandbox Worker project and deploy it with Wrangler:

   ```bash
   npm install @bastani/atomic-codemode
   npx wrangler deploy
   ```

   Wrangler bundles QuickJS (~640 KB) as a precompiled WebAssembly module, and the Durable Object stores no state.

### Call the sandbox from the agent Worker

Connect your agent Worker to the deployed sandbox Worker:

1. Bind `CODEMODE_SANDBOX` in `agent/wrangler.jsonc` using `script_name` (binding a class in the agent's own Worker would reintroduce main-thread blocking):

   ```jsonc
   // agent/wrangler.jsonc
   "durable_objects": {
     "bindings": [
       {
         "name": "CODEMODE_SANDBOX",
         "class_name": "CodemodeSandbox",
         "script_name": "atomic-codemode-sandbox"
       }
     ]
   }
   ```

2. Import `RemoteCodemodeSandbox` from `@bastani/atomic-codemode/portable` (so QuickJS stays out of the agent bundle) and run scripts against the remote Durable Object:

   ```typescript
   import type {
     CodemodeSandboxDurableObject,
   } from "@bastani/atomic-codemode/cloudflare";
   import {
     type CodemodeExecuteOptions,
     RemoteCodemodeSandbox,
   } from "@bastani/atomic-codemode/portable";

   interface Env {
     CODEMODE_SANDBOX: DurableObjectNamespace<CodemodeSandboxDurableObject>;
   }

   async function runCode(
     env: Env,
     sessionId: string,
     code: string,
     options?: CodemodeExecuteOptions,
   ) {
     const sandbox = new RemoteCodemodeSandbox({
       tools: [],
       timeoutMs: 60_000,
       // Group one session's runs, or use crypto.randomUUID() for
       // one Durable Object per run
       remote: () => env.CODEMODE_SANDBOX.getByName(sessionId),
     });
     return sandbox.execute(code, options);
   }
   ```

3. Start both Workers locally with Wrangler to verify end-to-end execution:

   ```bash
   wrangler dev -c agent/wrangler.jsonc -c sandbox/wrangler.jsonc
   ```

   Confirm that calling `runCode()` from your agent Worker invokes the separate `atomic-codemode-sandbox` Worker and returns `result.ok === true`.

### Cloudflare limits and inline execution

Keep these Cloudflare runtime limits in mind:

- **Interrupt budget:** `DEFAULT_INTERRUPT_BUDGET` (`100,000` polls, roughly 10 seconds on Workers) bounds tight loops without tool calls and fails them with `kind: "timeout"`. Keep this lower than the Worker's `cpu_ms` limit so scripts fail cleanly instead of resetting the Durable Object.
- **Memory caps:** Default memory limit is `DEFAULT_REMOTE_MEMORY_LIMIT_BYTES` (32 MiB per VM, shared within the isolate's 128 MB cap). Subclass `CodemodeSandboxDurableObject` and override `protected maxInterruptBudget` or `protected maxMemoryLimitBytes` to raise or lower caps.
- **Cancellations, timeouts, and billing:** `timeoutMs` and `signal` settle immediately in the caller (`kind: "timeout"` or `"aborted"`), and the remote VM stops at its next tool call or interrupt poll. Each run bills one Durable Object request for wall-clock duration.
- **Calling-thread option (`InlineCodemodeSandbox`):** When blocking a stateless request Worker is acceptable, use `createInlineCodemodeSandbox({ tools, timeoutMs, interruptBudget })` from `@bastani/atomic-codemode/cloudflare`. It lowers QuickJS's stack guard to `INLINE_MAX_STACK_SIZE` (256 KiB) and blocks the caller during synchronous compute.

## Architecture and runtime notes

Each `CodemodeSandbox.execute()` starts a worker thread that makes a new QuickJS WebAssembly module with its own linear memory. The module imports only a minimal WebAssembly System Interface (WASI) shim (clock, random, discarded stdio), and one host-call bridge. Tool calls cross to the host thread over worker messages. Timeouts and cancellations set a shared interrupt flag polled by QuickJS and call `worker.terminate()`.

Keep these runtime characteristics in mind:

- Node.js and Bun enforce memory limits, interrupts, and catchable `RangeError` stack guards for deep recursion.
- Stack traces use QuickJS frames (`at f (codemode.js:2:31)`), prefixed with `Name: message` like V8. Line numbers match the script (column numbers on line 1 shift by the async wrapper prefix).
- QuickJS is an interpreter: glue code and result filtering run fast, while heavy CPU computation is slower than in V8.

## Troubleshoot `@bastani/atomic-codemode` {#troubleshooting}

The following table lists common sandbox failures and fixes:

| Symptom | Cause | How to fix |
| --- | --- | --- |
| `result.error.kind` is `"sandbox"` with `Failed to load QuickJS` or `Failed to start worker` | Running inside a bundled executable where `quickjs.wasm` or the worker file is not adjacent to the bundle. | Pass explicit `wasm: loadQuickJSWasm(...)` and `workerUrl` to `CodemodeSandbox`. |
| `result.error.kind` is `"timeout"` on Cloudflare Workers before `timeoutMs` | Synchronous compute exceeded `DEFAULT_INTERRUPT_BUDGET` (`100,000` polls). | Break up tight loops or subclass `CodemodeSandboxDurableObject` to increase `maxInterruptBudget` within your Worker's `cpu_ms` limit. |
| Script fails with `InternalError: out of memory` | Allocations exceeded `memoryLimitBytes` (or `DEFAULT_REMOTE_MEMORY_LIMIT_BYTES` on Workers). | Reduce data kept in VM memory or raise `memoryLimitBytes`. |
| Script fails with `RangeError` mentioning output or store limits | Output exceeded `MAX_OUTPUT_CHARS` (16 MiB) / `MAX_OUTPUT_ITEMS` (100,000), or `store()` exceeded `MAX_STORE_VALUE_CHARS` (256 KiB) / `MAX_STORE_TOTAL_CHARS` (1 MiB). | Summarize or filter tool output inside the script and clear unused keys with `store(key, undefined)`. |
| `CodemodeSourceError` thrown by `parseCodemodeSource()` | Input is empty, has only an `@options` header, puts `// @options:` after line 1, or uses unsupported keys. | Place `// @options:` on line 1 with only `max_output_tokens` and `timeout_ms`, followed by JavaScript source. |
| `Invalid global name` error on sandbox construction | A `globals` entry shadows a reserved global (`tools`, `ALL_TOOLS`, `console`, `text`, `image`, `exit`, `globalThis`, `store`, `load`) or is not a valid identifier. | Rename the global helper or namespace it (for example, `host.helper`). |

## Next steps

- Learn how Atomic exposes `codemode` to agents in [Codemode](/codemode).
- Wire nested tools safely with [`@bastani/atomic-agent-core`](/libraries/agent-core).
- Browse all packages in [Standalone libraries](/libraries).
