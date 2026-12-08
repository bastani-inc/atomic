---
title: "Write an extension"
sidebarTitle: "Write an extension"
description: "Structure an extension, manage state across reloads and restarts, build custom tools, and customize terminal rendering."
---

This guide is for developers authoring Atomic extensions in TypeScript or JavaScript. With this page, you can do these tasks:

- Structure an extension.
- Manage state across reloads and restarts.
- Register custom tools, and override built-in tools.
- Customize terminal user interface (TUI) tool rendering.

For extension discovery locations, available imports, and worker isolation, see [Build extensions](/extensions). For lifecycle event payloads, see [Extension events](/extensions/events). For exact method signatures, see [Extension API reference](/extensions/api-reference).

## Before you begin

Before writing an extension, confirm the following:

- Atomic is installed and available on your `PATH`.
- You have read [Build extensions](/extensions) to understand extension discovery paths and worker isolation.

## Extension factory basics

An extension exports a default factory function that receives `ExtensionAPI`. The parameter can have any name; older extensions and examples call it `pi`. The factory can be synchronous or asynchronous:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default function (atomic: ExtensionAPI) {
  // Subscribe to lifecycle events
  atomic.on("session_start", async (_event, ctx) => {
    const ok = await ctx.ui.confirm("Ready?", "Enable extension checks?");
    if (ok) ctx.ui.notify("Enabled!", "info");
    ctx.ui.setStatus("my-ext", "Active"); // Footer status
    // Widget above editor (default)
    ctx.ui.setWidget("my-ext", ["Line 1", "Line 2"]);
  });

  // Register tools, commands, shortcuts, and flags
  atomic.registerTool({ /* ... */ });
  atomic.registerCommand("name", { /* ... */ });
  atomic.registerShortcut("ctrl+x", { /* ... */ });
  atomic.registerFlag("my-flag", { /* ... */ });
}
```

Atomic loads TypeScript extensions directly with no separate build step. If your factory returns a `Promise`, Atomic awaits it before continuing startup—before `session_start`, before `resources_discover`, and before provider registrations queued with `atomic.registerProvider()` flush.

## Async factory functions

Use an async factory for one-time startup work such as fetching remote configuration or discovering available models:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";

export default async function (atomic: ExtensionAPI) {
  const response = await fetch("http://localhost:1234/v1/models");
  const payload = (await response.json()) as {
    data: Array<{
      id: string;
      name?: string;
      context_window?: number;
      max_tokens?: number;
    }>;
  };

  await atomic.registerProvider("local-openai", {
    baseUrl: "http://localhost:1234/v1",
    apiKey: "$LOCAL_OPENAI_API_KEY",
    api: "openai-completions",
    models: payload.data.map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: model.context_window ?? 128000,
      maxTokens: model.max_tokens ?? 4096,
    })),
  });
}
```

Models registered here become available during normal startup and in `atomic --list-models`.

## Long-lived resources and shutdown

Extension factories can run during commands that never start a full session, such as `atomic --help` or `atomic --list-models`. Do not start child processes, sockets, file watchers, or timers directly inside the factory function.

Start background resources inside `session_start` or inside the command, tool, or event handler that needs them. Register an idempotent `session_shutdown` handler to close every resource you open.

## Extension layouts

Choose the directory layout that matches the size and dependencies of your extension.

For small extensions, use a single file:

```text
~/.atomic/agent/extensions/
└── my-extension.ts
```

For multi-file extensions with helper modules, use a directory with `index.ts`:

```text
~/.atomic/agent/extensions/
└── my-extension/
    ├── index.ts        # Entry point (exports default function)
    ├── tools.ts        # Helper module
    └── utils.ts        # Helper module
```

For extensions that depend on third-party npm packages, add a `package.json`:

```text
~/.atomic/agent/extensions/
└── my-extension/
    ├── package.json    # Declares dependencies and entry points
    ├── package-lock.json
    ├── node_modules/   # After dependency install
    └── src/
        └── index.ts
```

Point `atomic.extensions` at your entry file in `package.json`:

```json
{
  "name": "my-extension",
  "dependencies": {
    "zod": "^3.0.0",
    "chalk": "^5.0.0"
  },
  "atomic": {
    "extensions": ["./src/index.ts"]
  }
}
```

Use `"atomic"` as the manifest key (legacy `"pi"` is also accepted). Run `npm install` (or your package manager's install command) in the extension directory so imports from `node_modules/` resolve automatically.

## State management

Choose the store that matches how long your extension's state must survive. The following table compares all three options:

| What you need | Store | Survives `/reload`? | Survives restarts and `/branch`? |
| --- | --- | --- | --- |
| State tied to conversation branches | Tool result `details` | Yes (rebuilt from transcript) | Yes (follows `/branch`, `/tree`, and `/resume`) |
| Durable session data hidden from the model | `atomic.appendEntry()` | Yes | Yes |
| Live in-memory handles (pools, registries, counters) | `sessionScopedExtensionState()` | Yes | No (resets on process restart) |

<Note>
**Module caching across `/reload`:** `/reload` evaluates your extension and the local files that you edited again. When those files change, it resets module-scoped variables. Unchanged files in Bun single-file builds can keep module-scoped variables. The bundled core packages of Atomic, also the `@earendil-works/pi-coding-agent` compatibility alias, always resolve to the instances of the running host across `/reload`. As a result, `instanceof` checks continue to work. Restart Atomic after updating Atomic itself.
</Note>

For state that must follow conversation branches, store a snapshot in tool result `details` and rebuild it in `session_start`:

```typescript
export default function (atomic: ExtensionAPI) {
  let items: string[] = [];

  // Reconstruct state from the active branch
  atomic.on("session_start", async (_event, ctx) => {
    items = [];
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.role === "toolResult") {
        if (entry.message.toolName === "my_tool") {
          items = entry.message.details?.items ?? [];
        }
      }
    }
  });

  atomic.registerTool({
    name: "my_tool",
    // ...
    async execute(_toolCallId, _params) {
      items.push("new item");
      return {
        content: [{ type: "text", text: "Added" }],
        details: { items: [...items] },
      };
    },
  });
}
```

### Session-scoped in-memory state

When an extension must keep a live object across `/reload`, import `sessionScopedExtensionState` from `@bastani/atomic`. Examples are a registry, abort controller, connection pool, or handle that you cannot build again from the transcript:

```typescript
import {
  sessionScopedExtensionState,
  type ExtensionAPI,
} from "@bastani/atomic";

interface CounterState {
  count: number;
}

export default function (atomic: ExtensionAPI) {
  const state = sessionScopedExtensionState<CounterState>(
    atomic.events,
    "my-extension:counter:v1",
    () => ({ count: 0 }),
  );

  atomic.registerCommand("bump", {
    description: "Increment a counter that survives /reload",
    handler: async (_args, ctx) => {
      state.count += 1;
      ctx.ui.notify(`count=${state.count}`, "info");
    },
  });
}
```

Follow these rules when using `sessionScopedExtensionState()`:

- **Required scope:** Pass the extension's `atomic.events` object (or the session `EventBus` directly). Every `/reload` of the same session reconnects to the same stored object, while separate sessions stay independent. Do not pass a plain object; an unregistered scope will not reconnect after reload.
- **Session-wide key namespace:** Keys are shared across all extensions in the session. Two extensions passing the same key receive the first extension's object, and the second factory does not run. Prefix every key with a unique extension identifier.
- **Key versioning:** Append a version suffix and bump it when the stored shape changes (for example `"my-extension:counter:v1"` to `"my-extension:counter:v2"`). The new key ignores older incompatible state.
- **Reload behavior:** `/reload` creates a new `atomic.events` wrapper backed by the same session bus. Calling `sessionScopedExtensionState()` with the same key returns the existing object without running `create` again. Failed reloads do not undo mutations made to this object during factory setup, so keep factory setup idempotent and avoid mutating shared state until `session_start`. Use `atomic.appendEntry()` when data must survive a full restart.
- **Shutdown:** `session_shutdown` still runs for resources you opened. Close sockets, watchers, or timers there; the next `session_start` or first use can recreate them inside the same session-scoped object.

## Custom tools

Register tools the model can call with `atomic.registerTool()`. Use `defineTool(tool)` from `@bastani/atomic` when storing tool definitions in variables or arrays so TypeScript preserves parameter type inference. Standalone tools built with `defineTool()` can also be passed directly to `createAgentSession({ customTools })` without writing a full extension (see [SDK custom tools](/sdk/reference#custom-tools)).

Tool name collisions follow two rules:

- Within one extension, registering the same tool name twice keeps the last registration and emits a warning.
- Across multiple extensions, the **first** loaded extension wins. The mandatory bundled `intercom` tool cannot be shadowed.

Two optional metadata fields control how your tool appears in the default system prompt:

- **`promptSnippet`:** Adds a short one-line entry in the `Available tools` section of the default system prompt. When omitted, Atomic leaves the tool out of that list.
- **`promptGuidelines`:** Adds tool-specific bullets to the default system prompt `Guidelines` section while the tool is active. Because guidelines append flat without grouping, always name the tool explicitly (write `"Use my_tool when..."`, not `"Use this tool when..."`).

<Tip>
Some models include a leading `@` prefix in file path arguments. Built-in tools strip a leading `@` before resolving paths; normalize it in your custom path-taking tools too.
</Tip>

### Tool definition

`parameters` is required, including for no-argument tools (`Type.Object({})`). Registration rejects missing, null, array, and primitive values before they can break provider requests.

If a root schema is an `anyOf` or `oneOf` union, give every branch an explicit `type: "object"` (xAI rejects non-object root branches with `tool parameter root must be an object type`). Prefer a plain `Type.Object` root with optional properties when a union is not needed.

Use `StringEnum` from `@bastani/atomic` (also exported from `@bastani/atomic-ai`) for string enums instead of `Type.Union` with `Type.Literal`, which Google's API rejects.

The following example shows a complete custom tool with prompt metadata, argument normalization, streaming progress updates, and early turn termination:

```typescript
import { Type } from "typebox";
import { defineTool, StringEnum } from "@bastani/atomic";

const myTool = defineTool({
  name: "my_tool",
  label: "My Tool",
  description: "What this tool does (shown to the model)",
  promptSnippet: "List or add items in the project todo list",
  promptGuidelines: [
    "Use my_tool for todo planning instead of direct file edits when asked " +
      "for a task list.",
  ],
  // Per-tool cap for persisted model-visible output (Infinity opts out)
  maxResultSizeChars: 40_000,
  parameters: Type.Object({
    action: StringEnum(["list", "add"] as const),
    text: Type.Optional(Type.String()),
  }),
  prepareArguments(args) {
    if (!args || typeof args !== "object") return args;
    const input = args as { action?: string; oldAction?: string };
    if (typeof input.oldAction === "string" && input.action === undefined) {
      return { ...input, action: input.oldAction };
    }
    return args;
  },

  async execute(_toolCallId, params, signal, onUpdate) {
    if (signal?.aborted) {
      return { content: [{ type: "text", text: "Cancelled" }] };
    }

    onUpdate?.({
      content: [{ type: "text", text: "Working..." }],
      details: { progress: 50 },
    });

    const result = await atomic.exec("git", ["status", "--short"], { signal });

    return {
      content: [{ type: "text", text: "Done" }], // Sent to model
      details: { data: result },                  // For rendering and state
      // Optional: end the turn without a follow-up model call when every
      // finalized tool result in the batch also returns terminate: true.
      terminate: true,
    };
  },

  renderCall(args, theme, context) { /* optional */ },
  renderResult(result, options, theme, context) { /* optional */ },
});

atomic.registerTool(myTool);
```

Additional `ToolDefinition` fields work as follows:

- **`maxResultSizeChars?: number`:** Sets a per-tool character cap for model-visible result persistence. Pass `Infinity` to opt out for self-bounded tools.
- **`prepareArguments(args)`:** Optional normalizer that runs before schema validation and `execute()`. Use it to accept renamed fields without cluttering the public schema.
- **`terminate: true`:** Return on a tool result to skip the automatic follow-up model call when every finalized result in the batch also sets `terminate: true`.
- **Signaling errors:** Throw an `Error` from `execute()` to report a failure. When a failure also carries structured data, return `{ isError: true, content, structuredContent }`.

The following example throws an error to signal invalid input:

```typescript
async execute(_toolCallId, params) {
  if (!isValid(params.input)) {
    throw new Error(`Invalid input: ${params.input}`);
  }
  return { content: [{ type: "text", text: "OK" }], details: {} };
}
```

### Serialize file mutations

If your tool edits files, wrap the full read-modify-write operation in `withFileMutationQueue()` so it shares the same per-file lock as built-in `edit` and `write`. Because tool calls run concurrently by default, unqueued tools can read stale contents and overwrite each other's changes.

Resolve the target path to an absolute path relative to `ctx.cwd` before calling `withFileMutationQueue()`. For existing files, Atomic canonicalizes the path with `realpath()` so symlinks share the same queue; for new files, it uses the resolved absolute path. If your callback throws, the queue releases automatically so waiting mutations can proceed:

```typescript
import { withFileMutationQueue } from "@bastani/atomic";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
  const absolutePath = resolve(ctx.cwd, params.path);

  return withFileMutationQueue(absolutePath, async () => {
    await mkdir(dirname(absolutePath), { recursive: true });
    const current = await readFile(absolutePath, "utf8");
    const next = current.replace(params.oldText, params.newText);
    await writeFile(absolutePath, next, "utf8");

    return {
      content: [{ type: "text", text: `Updated ${params.path}` }],
      details: {},
    };
  });
}
```

### Concurrency and sequential execution

When one assistant message contains multiple tool calls, Atomic runs them concurrently by default unless configured otherwise:

- **`concurrency: "shared"` (default):** Can overlap other shared calls, starting only after any earlier `"exclusive"` call finishes.
- **`concurrency: "exclusive"`:** Waits for every earlier call in the message to finish, and blocks later calls until it completes.
- **`concurrency: (args) => "shared" | "exclusive"`:** Decides per call. If the function throws, the call runs exclusively.
- **`executionMode: "sequential" | "parallel"`:** Setting `executionMode: "sequential"` forces every call in the message to run strictly one at a time in order (see [tic-tac-toe.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/tic-tac-toe.ts)).

Built-in `edit`, `write`, `todo`, and `ask_user_question` are exclusive, and `bash` is exclusive when `pty: true`. Other `bash` calls are shared, so declare `"exclusive"` on custom tools that modify state later calls depend on:

```typescript
atomic.registerTool({
  name: "apply_migration",
  label: "Apply Migration",
  description: "Apply one database migration",
  parameters: Type.Object({
    name: Type.String(),
    dryRun: Type.Optional(Type.Boolean()),
  }),
  concurrency: (args) => (args.dryRun === true ? "shared" : "exclusive"),
  async execute(_toolCallId, params) {
    return {
      content: [{ type: "text", text: `Applied ${params.name}` }],
      details: {},
    };
  },
});
```

### Output truncation

**Tools must truncate large output** to avoid context overflow errors, compaction failures, and degraded responses. The built-in limit is **50 KB** (roughly 10,000 tokens) and **2,000 lines**, whichever comes first:

```typescript
import {
  truncateHead,      // Keep first N lines/bytes (file reads, search results)
  truncateTail,      // Keep last N lines/bytes (logs, command output)
  truncateLine,      // Truncate a single line to maxBytes with ellipsis
  formatSize,        // Human-readable size ("50KB", "1.5MB")
  DEFAULT_MAX_BYTES, // 50KB
  DEFAULT_MAX_LINES, // 2000
} from "@bastani/atomic";

async execute() {
  const output = await runCommand();
  const truncation = truncateHead(output, {
    maxLines: DEFAULT_MAX_LINES,
    maxBytes: DEFAULT_MAX_BYTES,
  });

  let result = truncation.content;
  if (truncation.truncated) {
    const tempFile = writeTempFile(output);
    const { outputLines, totalLines, outputBytes, totalBytes } = truncation;
    result += `\n\n[Output truncated: ${outputLines} of ${totalLines} lines`;
    result += ` (${formatSize(outputBytes)} of ${formatSize(totalBytes)}).`;
    result += ` Full output saved to: ${tempFile}]`;
  }

  return { content: [{ type: "text", text: result }] };
}
```

Follow these rules:

- Use `truncateHead` when the beginning is important, and `truncateTail` when the end is important.
- Tell the model where the full output was saved.
- Document truncation limits in the tool description.

`@bastani/atomic` also exports `boundOversizedText()`. It spills and limits arbitrary extension text with the same mechanism that Atomic uses for oversized tool results. See [examples/extensions/truncated-tool.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/truncated-tool.ts).

### Structured results and nested tools

Declare `outputSchema` when a tool returns machine-readable data, and return a matching `structuredContent` alongside model-facing `content`. Script callers receive `structuredContent`; tools without an `outputSchema` return text to scripts. A `tool_result` handler that redacts text must also replace `structuredContent`; replacing only `content` drops `structuredContent` so redacted data cannot leak.

Inside `execute()`, `ctx` is an `ExtensionToolContext`:

- `ctx.tools` lists callable tools allowed by the session.
- `ctx.executeTool(name, args, { signal, onUpdate })` invokes another tool through the normal argument preparation, validation, permission hooks, and result hooks, returning an `AgentToolCallOutcome`. Nested calls cannot bypass session allowlists, exclusions, or `model-only` exposure.
- If your orchestrator calls a tool with `concurrency: "exclusive"`, mark the orchestrator `concurrency: "exclusive"` as well. A shared tool cannot upgrade a nested call to exclusive access and receives an error before the target runs.

Nested execution events and the nested tool's `ctx` include `parentToolCallId`. Nested calls do not create separate transcript messages; the parent reports their outcomes and can attach bounded `nestedCalls` metadata. Report only the parent's own usage because nested usage aggregates automatically.

### Tool exposure

`ToolDefinition.exposure` controls whether a tool is declared to the model or callable from another tool. Omitting it defaults to `"direct"`. The following table summarizes every exposure mode:

| Exposure | Model declaration | Callable from another tool |
| --- | --- | --- |
| `direct` | While active | While active |
| `model-only` | While active | Only its permitted `scriptAccess` subset while active |
| `codemode` | Only if explicitly activated | When registered and permitted by the session |
| `deferred` | Only if explicitly activated | When registered and permitted by the session |
| `hidden` | Never | Never |

Additional exposure and metadata options work as follows:

- Use `model-only` for interactive or orchestration tools that scripts should not invoke freely. You can expose a restricted subset to scripts with `scriptAccess: { description, outputSchema?, refuse(params) }`. `refuse` runs after validation and before permission hooks, returning an error reason string or `undefined` to allow execution. Direct model calls are unaffected.
- `codemode` tools appear in the codemode tool catalog; `deferred` tools stay discoverable without occupying the inline catalog. Session allowlists and exclusions always take precedence.
- `direct` and `model-only` tools activate by default. Set `defaultActive: false` to keep a tool inactive until activated with `atomic.setActiveTools()`.
- `namespace: { name, description, instructions? }` groups related tools and optional namespace-level guidance.
- Optional `annotations` carry advisory hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`) that do not enforce permissions.
- Set `writesFiles: true` on tools that modify files so turns calling them record a [worktree snapshot](/worktree-snapshots) like `bash`, `edit`, and `write`.

### Multiple tools

One extension can register multiple tools sharing one resource and release it on `session_shutdown`:

```typescript
export default function (atomic: ExtensionAPI) {
  let connection: DbConnection | null = null;

  atomic.registerTool({ name: "db_connect", /* ... */ });
  atomic.registerTool({ name: "db_query", /* ... */ });
  atomic.registerTool({ name: "db_close", /* ... */ });

  atomic.on("session_shutdown", async () => {
    connection?.close();
    connection = null;
  });
}
```

## Advanced tool options

Use the following options for schema-enforced structured output, constrained tool sampling, detachable long waits, and dynamic tool loadouts.

### Structured output helper

For a schema-backed decision, register a tool built with `createStructuredOutputTool({ schema, name?, capture?, output?, timeoutMs? })` from `@bastani/atomic`. It marks the tool with `structuredOutput: true`. As a result, print mode emits its validated JSON result, also with a custom tool name. By default, normal sessions do not register `structured_output`. Include custom names in explicit tool allowlists.

Pass `capture: createStructuredOutputCapture()` to inspect `{ called, value }` in memory, `output: { outputPath }` to write validated JSON with `0o600` permissions, and optional `timeoutMs` to override `httpIdleTimeoutMs`. See [Structured decisions](/sdk/structured-decisions) for model fallback, classifier routing, and repair behavior.

### Constrained sampling

Atomic preserves `ToolDefinition.constrainedSampling` for extension tools, [SDK `customTools`](/sdk/reference#custom-tools), wrappers, and default interactive mode. It accepts `false` or a `ConstrainedSamplingConfig`:

```typescript
atomic.registerTool({
  name: "strict_edit",
  label: "Strict edit",
  description: "Edit one file",
  parameters: Type.Object({ path: Type.String(), content: Type.String() }),
  constrainedSampling: { type: "json_schema", strict: "prefer" },
  async execute(_id, params) {
    return { content: [{ type: "text", text: params.path }], details: {} };
  },
});
```

Supported values are:

- `{ type: "json_schema", strict: "prefer" }`: Requests strict provider enforcement and falls back to ordinary tool calling when unavailable.
- `{ type: "json_schema", strict: "require" }`: Fails the request instead of weakening the constraint.
- `{ type: "grammar", variants: { openai_lark?: string, openai_regex?: string } }`: Requests an OpenAI custom grammar tool (Lark wins when both non-empty variants are set).
- `false`: Explicitly opts out while preserving `false` during public tool inspection.

Anthropic can reject a request because strict tools are larger than its grammar-size, tool-count, or union-parameter limits. Then Atomic tries again one time. `prefer` tools use ordinary schemas, and `require` tools stay strict. Atomic never tries again after streaming starts.

Built-in `read`, `edit`, `write`, `bash`, and `powershell` default to `{ type: "json_schema", strict: "prefer" }`. Grammar tools require an object schema with one required string property and apply only when model metadata advertises `supportsOpenAIGrammarTools` (alias `supportsGrammarTools`). See [Custom models](/models/reference#constrained-tool-sampling) and [Remote Procedure Call (RPC) protocol](/rpc/protocol#get_available_models).

### Detachable long waits

A tool that only waits on external work (such as a CI job or deployment) can set `detachable: true` or `detachable: (args) => boolean`. In a background subagent that suspends while it waits, a call that still runs after the detachment delay continues independently. It releases the subagent, and wakes it when the result arrives.

The tool can need to record a durable handoff before it can safely detach. Examples are an external request, or a stored job ID. Then also set `detachmentRequiresReady: true`. After the handoff is saved, call `markToolCallReadyForDetachment(signal)`. `@bastani/atomic` exports it, and also `toolCallNeedsDetachmentHandoff(signal)`. Atomic will not detach the call until that readiness callback fires.

After a call detaches, Atomic drops `onUpdate` progress updates and `ctx` answers only `cwd`. Because a restarted session can re-run a detached call with the same ID and arguments, mark a tool `detachable` only when re-running it is safe. Built-in `bash` detaches only `{ action: "wait" }` calls without `budgetMs`.

### Customize tool loadouts

An active orchestrator tool can implement `prepareLoadout(loadout)` to adjust how other tools are described or hidden from the model for that turn. It changes model presentation only, not authorization.

`loadout` (`ToolLoadout`) provides:

- `declared`, `callable`, and `registered`: Read-only arrays of tools in each visibility bucket.
- `getExposure(name)`: Returns the tool's `ToolExposure`.
- `getNamespace(name)`: Returns the tool's `ToolNamespace` if set.
- `getPromptGuidelines(name)`: Returns the tool's prompt guidelines (omitted from system prompt rules when its declaration is hidden).

Return `{ descriptions?: Record<string, string>, hiddenDeclarations?: string[] }` (or `undefined` to leave the loadout unchanged).

## Override built-in tools

Extensions can override built-in tools (`read`, `bash`, `powershell`, `kill`, `edit`, `write`, `find`, `search`, `ls`, `ask_user_question`, and `todo`) by registering a tool with the same name. Interactive mode displays a warning when an extension overrides a built-in tool.

Test an override with `-e`:

```bash
atomic -e ./tool-override.ts
```

To start with no built-in tools while keeping extension tools enabled, pass `--no-builtin-tools` (`-nbt`):

```bash
atomic --no-builtin-tools -e ./my-extension.ts
```

See [examples/extensions/tool-override.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/tool-override.ts) for a complete override example.

When overriding a built-in tool, keep these rules in mind:

- **Renderer inheritance:** Execution and rendering overrides are independent per slot. If your override omits `renderCall` or `renderResult`, Atomic keeps the built-in renderer for that slot (syntax highlighting, diffs, and framing).
- **Prompt metadata:** `promptSnippet` and `promptGuidelines` are not inherited from the built-in tool. Set them explicitly or reuse the exported `*ToolSystemPromptContribution` constants from `@bastani/atomic`.
- **Matching `details` shapes:** Match the built-in tool's `details` type so built-in renderers and session logic work. Import exported detail types and factories from `@bastani/atomic`:
  - `read`: `ReadToolDetails` (`createReadToolDefinition`)
  - `bash`: `BashToolDetails` (`createBashToolDefinition`)
  - `powershell`: `PowerShellToolDetails` (`createPowerShellToolDefinition`)
  - `edit`: `EditToolDetails` (`createEditToolDefinition`)
  - `find`: `FindToolDetails` (`createFindToolDefinition`)
  - `search`: `SearchToolDetails` (`createSearchToolDefinition`)
  - `ls`: `LsToolDetails` (`createLsToolDefinition`)
  - `todo`: `TodoToolDetails` (`createTodoToolDefinition`)
  - `write`, `kill`, and `ask_user_question`: `createWriteToolDefinition`, `createKillToolDefinition`, and `createAskUserQuestionToolDefinition`

### Keep render state in an override {#render-state-in-an-override}

The built-in tool definitions keep no render state of their own, so `context.state` in their renderers has the type `unknown`. The `renderCall` or `renderResult` of your override can keep state between renders of one call. Then declare the type of that state, and give it as the third type argument of `ToolDefinition`:

```typescript
import { type BashToolDetails, createBashToolDefinition, type ToolDefinition } from "@bastani/atomic";
import { Text } from "@bastani/atomic-tui";

// The state your own renderers keep for one call.
interface BashRenderState {
  startedAt?: number;
}

const builtin = createBashToolDefinition(process.cwd());

export const bash: ToolDefinition<typeof builtin.parameters, BashToolDetails | undefined, BashRenderState> = {
  ...builtin,
  renderCall(_args, theme, context) {
    context.state.startedAt ??= Date.now();
    return new Text(theme.fg("toolTitle", "bash"), 0, 0);
  },
};
```

The same applies to `createPowerShellToolDefinition` (with `PowerShellToolDetails`) and `createEditToolDefinition` (with `EditToolDetails`).

## Remote execution

Built-in tools accept pluggable operations objects for SSH, containers, and sandboxes:

```typescript
import { createReadTool, type ReadOperations } from "@bastani/atomic";

const remoteRead = createReadTool(cwd, {
  operations: {
    readFile: (path) => sshExec(remote, `cat ${path}`),
    access: (path) => sshExec(remote, `test -r ${path}`).then(() => {}),
  },
});

atomic.registerTool({
  ...remoteRead,
  async execute(id, params, signal, onUpdate) {
    const ssh = getSshConfig();
    if (ssh) {
      const tool = createReadTool(cwd, { operations: createRemoteOps(ssh) });
      return tool.execute(id, params, signal, onUpdate);
    }
    return localRead.execute(id, params, signal, onUpdate);
  },
});
```

Keep these details in mind when wiring remote operations:

- `ReadOperations` can give `stat` and `listDir` for remote directory reads. It can also give an optional `createReadStream`, which returns an async iterable of `Uint8Array` chunks, such as a Node `Readable` without encoding. Then line ranges of large files stream, and Atomic does not read the full file into memory. `:conflicts` views and notebooks still read the full file. Archive, SQLite, internal-resource, and notebook helpers stay local.
- **Exported operations interfaces:** `ReadOperations`, `WriteOperations`, `EditOperations`, `BashOperations`, `PowerShellOperations`, `LsOperations`, and `FindOperations`.
- Built-in `search` always scans the local filesystem; override `execute()` to search a remote host.
- For `user_bash` handlers, call `createLocalBashOperations()` to reuse Atomic's local shell spawning and process-tree cleanup.
- `createBashTool()` supports `spawnHook` to modify `command`, `cwd`, or `env` before launch:

```typescript
import { createBashTool } from "@bastani/atomic";

const bashTool = createBashTool(cwd, {
  spawnHook: ({ command, cwd, env }) => ({
    command: `source ~/.profile\n${command}`,
    cwd: `/mnt/sandbox${cwd}`,
    env: { ...env, CI: "1" },
  }),
});
```

See [examples/extensions/ssh.ts](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/ssh.ts) for a full SSH example.

## Custom rendering

Tools can provide `renderCall` and `renderResult` for custom display in the interactive transcript and HTML exports. See [TUI components](/tui) for the full component API.

To select renderers dynamically for any tool—including Model Context Protocol (MCP) tools in resumed sessions before their server connects—register a resolver with `atomic.registerToolRenderer((toolName, next) => renderers)` returning `{ renderCall?, renderResult?, renderShell?, label? }`. Resolvers run in extension load order; `next()` returns the remaining resolvers' choice and then the tool's own renderers, so `next() ?? mine` acts as a fallback. See [`atomic.registerToolRenderer()`](/extensions/api-reference#atomic-registertoolrenderer-resolver).

Extension `Image` components render JPEG, GIF, and WebP images on Kitty-protocol terminals automatically.

By default, tool output wraps in a `Box` handling padding and background. Each defined `renderCall` or `renderResult` must return a `Component`; an omitted slot falls back to Atomic's default renderer. Set `renderShell: "self"` when the tool draws its own outer framing and background:

```typescript
atomic.registerTool({
  name: "my_tool",
  label: "My Tool",
  description: "Custom shell example",
  parameters: Type.Object({}),
  renderShell: "self",
  async execute() {
    return { content: [{ type: "text", text: "ok" }], details: undefined };
  },
  renderCall(_args, theme) {
    return new Text(theme.fg("accent", "my custom shell"), 0, 0);
  },
});
```

`renderCall` and `renderResult` receive a `ToolRenderContext` object with these fields:

- `args`: Current tool call arguments.
- `state`: Shared row-local state across `renderCall` and `renderResult`.
- `lastComponent`: Previously returned component for that slot, if any. Read it during the call. After the call returns, the context no longer holds it. As a result, a component that you return can keep `context`, and does not keep all components drawn before it.
- `invalidate()`: Requests a rerender of this tool row.
- `toolCallId`, `cwd`, `executionStarted`, `argsComplete`, `isPartial`, `expanded`, `showImages`, and `isError`.
- `durationMs`: Recorded execution time of the final result (`undefined` while running, when skipped, or on older saved results).
- `outputPad`: Configured horizontal padding (apply it yourself when `renderShell: "self"`).
- `keyText()`, `keyHint()`: Format configured keybindings (see [Keybinding hints](#keybinding-hints)).
- Optional helpers `getTaskRecord?()`, `getElapsedMs?()`, and `getToolDefinition?()` when exposed by the host.

### `renderCall`

Implement `renderCall` to customize the tool call header:

```typescript
import { Text } from "@bastani/atomic-tui";

renderCall(args, theme, context) {
  const text =
    (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
  let content = theme.fg("toolTitle", theme.bold("my_tool "));
  content += theme.fg("muted", args.action);
  if (args.text) {
    content += " " + theme.fg("dim", `"${args.text}"`);
  }
  text.setText(content);
  return text;
}
```

### `renderResult`

Implement `renderResult` to customize streaming and final tool output:

```typescript
renderResult(result, { expanded, isPartial }, theme) {
  if (isPartial) {
    return new Text(theme.fg("warning", "Processing..."), 0, 0);
  }

  if (result.details?.error) {
    return new Text(theme.fg("error", `Error: ${result.details.error}`), 0, 0);
  }

  let text = theme.fg("success", "✓ Done");
  if (expanded && result.details?.items) {
    for (const item of result.details.items) {
      text += "\n  " + theme.fg("dim", item);
    }
  }
  return new Text(text, 0, 0);
}
```

Return an empty `Container` when a slot intentionally displays nothing.

### Keybinding hints

Use `context.keyHint()` and `context.keyText()` (or `options.keyHint()` and `options.keyText()` in message and entry renderers) so hints match the active `keybindings.json`. Test `keyText()` for an empty string before adding punctuation when a keybinding might be unbound:

```typescript
renderResult(result, { expanded }, theme, context) {
  let text = theme.fg("success", "✓ Done");
  if (!expanded && context.keyText("app.tools.expand")) {
    text += ` (${context.keyHint("app.tools.expand", "to expand")})`;
  }
  return new Text(text, 0, 0);
}
```

Do not import `keyHint()`, `keyHintIfBound()`, or `keyText()` from `@bastani/atomic` inside renderers; use the injected context methods so they read Atomic's active keybinding configuration. `rawKeyHint(key, description)` formats a literal key string and is safe to import.

In fullscreen mode, clicking a hint from `keyHint()` or `rawKeyHint()` sends the named key (except `app.tools.expand` inside an expandable block, which toggles that block alone). Hints embed zero-width markers that the renderer strips before writing to the terminal; use `keyText()` for plain text such as notifications or logs.

To make a plain-text hint clickable, pass it through `clickableHintText()` from `@bastani/atomic-tui` (for example `clickableHintText("↑↓ select · enter choose · esc cancel")`), or use `clickableKeysHint([{ text: "a", key: "a" }], "\u00a0accept")` for bare keys. When a label contains `/`, pass extra bare keys in the second argument (for example `clickableHintText("1/2 / esc pick", ["1", "2"])`).

Use namespaced keybinding IDs (`app.*` for coding-agent actions and `tui.*` for shared TUI actions; see [Keybindings](/keybindings)). Custom editors and `ctx.ui.custom()` components receive `keybindings: KeybindingsManager` as an argument; use it directly instead of calling `getKeybindings()` or `setKeybindings()`.

### Best practices

Follow these practices for fast, predictable tool renderers:

- Use `Text` with padding `(0, 0)` because the default `Box` adds padding.
- Handle `isPartial` for streaming progress and `expanded` for details on demand (`Ctrl+O` switches all blocks; clicking switches one block).
- Read `context.args` in `renderResult` instead of copying arguments into `context.state`.
- Reuse `context.lastComponent` when updating the same component across renders. Read it before you return; later reads see `undefined`.
- Use `renderShell: "self"` only when you need custom outer framing, padding, and background.

### Fallback

If a slot renderer is omitted or throws:

- `renderCall`: Shows the tool name.
- `renderResult`: Shows raw text from `content`.

## Troubleshoot extension authoring {#troubleshooting}

The following table lists common extension authoring mistakes and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Background timers or sockets leak during `atomic --help` | Started long-lived resources directly inside the default factory function. | Move startup work into `session_start` and clean it up idempotently in `session_shutdown`. |
| In-memory state resets on `/reload` | Stored state in a module-level variable instead of `sessionScopedExtensionState()` or `atomic.appendEntry()`. | Use `sessionScopedExtensionState(atomic.events, ...)` for live handles or `atomic.appendEntry()` for durable data. |
| Provider rejects custom tool parameters | Used `Type.Union` of `Type.Literal` (rejected by Google) or non-object `anyOf` branches (rejected by xAI). | Use `StringEnum([...])` from `@bastani/atomic` and keep a `Type.Object` root schema. |
| Nested `ctx.executeTool()` fails on an exclusive target tool | Parent orchestrator tool runs with default `concurrency: "shared"`. | Set `concurrency: "exclusive"` on the parent tool as well. |

## Next steps

To hook into the session lifecycle, continue with [Extension events](/extensions/events). To find context properties and registration methods, see the [Extension API reference](/extensions/api-reference).
