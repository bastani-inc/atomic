---
title: "@bastani/atomic-agent-core"
sidebarTitle: "@bastani/atomic-agent-core"
description: "Build custom agents with a stateful loop, tool execution, event streaming, steering, follow-up queues, and browser proxy streaming."
---

Use `@bastani/atomic-agent-core` to run a stateful large language model (LLM) agent loop with tool execution, streaming events, steering, and follow-up queues on top of [`@bastani/atomic-ai`](/libraries/ai). Atomic's own sessions run on this loop.

If you want Atomic's full session persistence, built-in tools, extensions, and compaction instead of assembling an agent loop from scratch, see [TypeScript SDK](/sdk). For all published packages, see [Standalone libraries](/libraries).

## Before you begin

Make sure your environment meets these requirements:

- **Node.js 24.20 or later.**
- **An LLM provider API key**, such as `ANTHROPIC_API_KEY`, for the quick start example.

## Install the package

Install `@bastani/atomic-agent-core` alongside `@bastani/atomic-ai`:

```bash
npm install @bastani/atomic-agent-core @bastani/atomic-ai
```

## Run your first agent

Export `ANTHROPIC_API_KEY`, then construct an `Agent`, subscribe to streaming text deltas, and send a prompt:

```typescript
import { Agent } from "@bastani/atomic-agent-core";
import { createModels } from "@bastani/atomic-ai";
import { anthropicProvider } from "@bastani/atomic-ai/providers/anthropic";

const models = createModels();
models.setProvider(anthropicProvider());
const model = models.getModel("anthropic", "claude-sonnet-4-6");
if (!model) throw new Error("Model not found");

const agent = new Agent({
  initialState: {
    systemPrompt: "You are a helpful assistant.",
    model,
  },
  streamFn: models.streamSimple.bind(models),
});

agent.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await agent.prompt("Hello!");
```

Confirm that the assistant's reply streams to stdout and `agent.prompt()` resolves cleanly.

## Message pipeline: `AgentMessage` and LLM `Message`

The agent stores `AgentMessage` objects: standard LLM messages (`system`, `user`, `assistant`, and `toolResult`) plus any custom app-specific message types you declare. Because LLMs accept only standard message roles, `convertToLlm` filters or translates custom messages before each provider request:

```text
AgentMessage[] -> transformContext() (optional) -> AgentMessage[]
  -> convertToLlm() (required for custom types) -> Message[] -> LLM
```

Each stage has one job:

1. **`transformContext`:** Prune old messages or inject external context at the `AgentMessage` level.
2. **`convertToLlm`:** Drop UI-only messages and convert custom types into standard LLM messages.

## Event flow and tool execution

Every call to `prompt()` or `continue()` streams a predictable sequence of agent, turn, message, and tool events that you can observe or intercept through hooks.

### Standard `prompt()` sequence

A single prompt with no tool calls emits events in the following order:

```text
prompt("Hello")
├─ agent_start
├─ turn_start
├─ message_start   { message: userMessage }      // Your prompt
├─ message_end     { message: userMessage }
├─ message_start   { message: assistantMessage } // LLM starts responding
├─ message_update  { message: partial... }       // Streaming deltas
├─ message_end     { message: assistantMessage } // Complete response
├─ turn_end        { message, toolResults: [] }
└─ agent_end       { messages: [...] }
```

### Turns with tool calls

When the assistant emits tool calls, the loop runs them and starts another turn so the model can respond to the tool results:

```text
prompt("Read config.json")
├─ agent_start
├─ turn_start
├─ message_start/end  { userMessage }
├─ message_start      { assistantMessage with toolCall }
├─ message_update...
├─ message_end        { assistantMessage }
├─ tool_execution_start  { toolCallId, toolName, args }
├─ tool_execution_update { partialResult }       // If tool streams updates
├─ tool_execution_end    { toolCallId, result, isError, durationMs }
├─ message_start/end  { toolResultMessage }
├─ turn_end           { message, toolResults: [toolResult] }
│
├─ turn_start                                    // Next turn
├─ message_start      { assistantMessage }       // LLM uses tool result
├─ message_update...
├─ message_end
├─ turn_end
└─ agent_end
```

Control how batches of tool calls run through `toolExecution` in `AgentOptions` or per-tool `executionMode` on `AgentTool`:

- **`parallel` (default):** Preflights tool calls sequentially, runs allowed tools concurrently, emits `tool_execution_end` in completion order, and then emits `toolResult` messages and `turn_end.toolResults` in assistant source order.
- **`sequential`:** Runs tool calls one at a time in assistant source order. If any call in a batch targets a tool with `executionMode: "sequential"`, the entire batch runs sequentially.

`beforeToolCall` runs after `tool_execution_start` and argument validation (and after assistant `message_end` listeners settle on `Agent`, so `agent.state` already contains the assistant message). It can block execution with `{ block: true, reason }` and attach `terminate: true`. `afterToolCall` runs after tool execution finishes and before `tool_execution_end` and tool-result events.

`afterToolCall` overrides merge field by field (`content`, `details`, `structuredContent`, `isError`, `usage`, and `terminate`) with no deep merge. Returning `content` without `structuredContent` drops the original `structuredContent` so the two can't fall out of sync; pass both to keep `structuredContent`.

Tools, blocked `beforeToolCall` results, and `afterToolCall` overrides can return `terminate: true` to skip the automatic follow-up LLM turn. Early termination takes effect only when every finalized tool result in that batch sets `terminate: true`. The loop also ends the run after a long run of identical failed calls; see [Repeated failures](#repeated-failures).

### Turn lifecycle hooks

Each provider turn follows this exact sequence:

```text
selected input events
-> prepareRequest          (before every request, including turn 1)
-> late steering           (steers queued meanwhile join this request; prepareRequest runs again, up to 3 times)
-> provider response
-> tool results
-> finishTurn              (before turn_end; decides continue / end / default)
-> turn_end
-> continuation check
-> prepareNextTurn / prepareNextTurnWithContext (only if another turn starts)
-> next turn OR agent_end
```

The following table summarizes the three turn lifecycle hooks:

| Hook | When it runs | Return shape | Use it for |
| --- | --- | --- | --- |
| `prepareRequest` | Immediately before every conversational provider request (including the first), after pending messages emit; doesn't poll queues itself. A steer queued while it ran joins the same request: on an `Agent`, every such steer in `"all"` steering mode, and in one-at-a-time mode one when the boundary took no message. The steer emits its message events, and `prepareRequest` runs again for the same request, with `again: true`. This happens at most 3 times per request; a steer queued after the last time waits for the next boundary, as does steering the boundary held back. | `AgentRequestUpdate` (`{ context?, model?, thinkingLevel? }`) or `undefined` | Installing canonical persisted context, model, or thinking level for the request. |
| `finishTurn` | After the assistant message and all tool results finalize, before `turn_end` (runs on normal, error, and aborted responses). | `{ action: "continue" } \| { action: "end" } \| undefined` | Stopping a run immediately after `turn_end` without polling queues (`"end"`), or guaranteeing one more request on a normal response (`"continue"`), except after a run of identical failed calls (see [Repeated failures](#repeated-failures)). |
| `prepareNextTurn` / `prepareNextTurnWithContext` | After `turn_end` only when the loop starts another turn, immediately before the next turn begins. | `AgentLoopTurnUpdate` (`{ context?, messages?, model?, thinkingLevel? }`) or `undefined` | Swapping context, model, or thinking level, or appending lifecycle-emitted `messages` between turns (for example, post-turn compaction). |

The following example configures all three hooks on an `Agent`:

```typescript
// Install canonical context right before every request
agent.prepareRequest = async ({ context }) => ({
  context: { ...context, messages: await session.loadModelContext() },
});

// Decide whether to stop or force continuation before turn_end
agent.finishTurn = async ({ message }) => {
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return;
  }
  if (shouldEndRun(message)) return { action: "end" };
  return needsAnotherResponse(message) ? { action: "continue" } : undefined;
};

// Update state or append messages between turns when another turn is scheduled
agent.prepareNextTurnWithContext = async (turn, signal) => {
  // turn: { message, toolResults, context, newMessages }
  const updated = await maybeCompactBetweenTurns(turn.context, signal);
  return updated ? { context: updated } : undefined;
};
```

On `Agent`, `prepareNextTurnWithContext(turn, signal)` receives the completed turn's `PrepareNextTurnContext` (`{ message, toolResults, context, newMessages }`) and takes precedence over `prepareNextTurn(signal)` if both are set. On low-level `agentLoop()`, `AgentLoopConfig.prepareNextTurn(context)` always receives `PrepareNextTurnContext`.

On `finishTurn`, returning `{ action: "continue" }` on a normal response guarantees one more provider request (satisfied by tool results, steering, or follow-up scheduling when present, or a context-only request otherwise). Error and aborted responses remain hard exits, and the loop ignores their `finishTurn` decisions. A turn whose tool calls include the 25th identical failure in a row also ends the run, whatever `finishTurn` returns; see [Repeated failures](#repeated-failures). Don't return `{ action: "continue" }` unconditionally or the loop runs indefinitely.

<Note>
**Migrating from `shouldStopAfterTurn`:** Replace the removed `shouldStopAfterTurn` hook with `finishTurn`, returning `undefined` on `error` or `aborted` responses and `{ action: "end" }` when you want the run to stop after `turn_end`.
</Note>

### Continue and queued input

Calling `continue()` on an empty or system-only transcript throws an error without consuming queues. Calling `continue()` on a non-assistant tail continues from the existing context (the loop polls steering messages at startup, while follow-ups wait until the response stops naturally). Pass `{ retryOf: omittedAssistantMessage }` to retry a previously omitted assistant reply under the same logical request ID.

Because an assistant tail can't be sent directly as a new prompt, `continue()` falls back to one queued steering batch, or else one queued follow-up batch (respecting queue mode):

```typescript
agent.steer({
  role: "user",
  content: "Continue from here",
  timestamp: Date.now(),
});
// Consumes the queued message because the tail is an assistant message
await agent.continue();
```

Call `await agent.promptQueuedMessages()` to start a turn from queued steering or follow-up messages regardless of what the transcript ends with; it returns `false` without starting a run if both queues are empty.

### Event types

The following table lists every `AgentEvent` emitted to `agent.subscribe()` listeners:

| Event | Description |
| --- | --- |
| `agent_start` | Agent begins processing a run. |
| `agent_end` | Final event for the run; awaited listeners for this event still count toward run settlement. |
| `turn_start` | New turn begins (one LLM call plus any tool runs). |
| `turn_end` | Turn finishes with the assistant message and tool results. |
| `message_start` | Any message begins (`system`, `user`, `assistant`, or `toolResult`). |
| `message_update` | **Assistant only.** Carries `assistantMessageEvent` with streaming deltas. |
| `message_end` | Message finishes. |
| `tool_execution_start` | Tool call begins. |
| `tool_execution_update` | Tool streams a partial progress result. |
| `tool_execution_end` | Tool finishes with `result`, `isError`, and optional `durationMs`. |

`Agent` awaits `subscribe()` listeners in registration order, passing `(event, signal)` to each. Errors thrown or rejected by a listener propagate to the caller awaiting `prompt()` or `continue()`. `await agent.waitForIdle()` and `await agent.prompt(...)` settle only after all awaited `agent_end` listeners finish.

## Configure `Agent` options

Pass an `AgentOptions` object when creating an `Agent`:

```typescript
const agent = new Agent({
  // Initial state: systemPrompt and tools seed the leading system message
  // unless messages already starts with one.
  initialState: {
    systemPrompt: "You are a helpful assistant.",
    model,
    // "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
    thinkingLevel: "medium",
    tools: [],
    messages: [],
  },

  // Required stream function receiving a normalized TranscriptContext
  streamFn: models.streamSimple.bind(models),

  // Convert AgentMessage[] to LLM Message[]
  // (required for custom types; must not throw)
  convertToLlm: (messages) =>
    messages.filter((m) =>
      ["system", "user", "assistant", "toolResult"].includes(m.role),
    ),

  // Optional transform before convertToLlm
  // (for pruning or compaction; must not throw)
  transformContext: async (messages, signal) =>
    pruneOldMessages(messages, signal),

  // Queue drain modes: "one-at-a-time" (default) or "all"
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  // Optional predicate that moves matching queued messages first
  prioritizeQueuedMessage: (message) => message.role === "system",
  // Optional batch of a queued message: a one-at-a-time queue delivers a batch
  // together
  queuedMessageBatch: (message) => batches.get(message),

  // Session ID for provider prompt caching
  sessionId: "session-123",

  // Client identity merged over DEFAULT_AGENT_IDENTITY
  // Pass { attribution: null } to omit attribution headers
  identity: {
    attribution: { name: "my-app", url: "https://my-app.example" },
  },

  // Dynamic API key resolution (for expiring OAuth tokens; must not throw)
  getApiKey: async (provider) => refreshToken(provider),

  // Transport ("auto" default, "sse", "websocket", "websocket-cached"),
  // retries, and hooks
  transport: "auto",
  maxRetryDelayMs: 60_000,
  onPayload: (payload, _model) => payload,
  onResponse: (_response) => {},
  onProviderStreamEvent: (_event) => {},

  // Rewrite a failed reply's error text before state and listeners see it,
  // for example to remove a credential the provider repeated
  redactErrorText: (text) => text.replaceAll(apiKey, "[redacted]"),

  // Tool mode ("parallel" default, or "sequential") and unknown-tool text
  toolExecution: "parallel",
  unknownToolMessage: (toolName) => `Tool "${toolName}" isn't available.`,

  // Tool preflight and postprocessing hooks
  beforeToolCall: async ({ toolCall }) => {
    if (toolCall.name === "bash") {
      return { block: true, reason: "bash is disabled", terminate: true };
    }
  },
  afterToolCall: async ({ toolCall, result, isError }) => {
    if (toolCall.name === "notify_done" && !isError) return { terminate: true };
    if (!isError) return { details: { ...result.details, audited: true } };
  },

  // Turn lifecycle hooks (see "Turn lifecycle hooks")
  prepareRequest: async ({ context }, signal) => ({
    context: { ...context, messages: await loadCanonicalMessages(signal) },
  }),
  prepareNextTurn: async (_signal) => undefined,
  prepareNextTurnWithContext: async (_turn, _signal) => undefined,
  finishTurn: async ({ message, toolResults }, _signal) =>
    shouldContinue(message, toolResults) ? { action: "continue" } : undefined,

  // Custom thinking token budgets for token-based providers
  thinkingBudgets: { minimal: 128, low: 512, medium: 1024, high: 2048 },
});
```

<Note>
**No-throw contracts (`StreamFn` and `convertToLlm`):** `StreamFn` must never throw or reject for request, model, or runtime failures—always return an `AssistantMessageEventStream` and report failures through stream `error` events and a final `AssistantMessage` with `stopReason: "error"` or `"aborted"` and `errorMessage`. `convertToLlm` and `transformContext` must also never throw or reject. Call `setDefaultStreamFn(streamFn | undefined)` to register a process-wide fallback `StreamFn` when callers omit `streamFn`.
</Note>

## Manage agent state and methods

`agent.state` exposes the live conversation state:

```typescript
interface AgentState {
  readonly systemPrompt: string;
  model: Model<any>;
  thinkingLevel: ThinkingLevel;
  tools: AgentTool<any>[];
  messages: AgentMessage[];
  readonly isStreaming: boolean;
  readonly streamingMessage?: AgentMessage;
  readonly pendingToolCalls: ReadonlySet<string>;
  readonly errorMessage?: string;
}
```

Assigning `agent.state.tools = [...]` or `agent.state.messages = [...]` copies the top-level array before storing it, while mutating the returned array mutates live state. `agent.state.isStreaming` stays `true` until all awaited `agent_end` listeners settle.

The transcript owns the system prompt and tool declarations: `agent.state.systemPrompt` is read-only and replays the transcript's system messages (see [System messages and transcript normalization](/libraries/ai#system-messages-and-transcript-normalization)). Before each request, the loop diffs `agent.state.tools` against declared tools in the transcript and appends a system-message update when they change. To update the prompt mid-conversation, append a system message:

```typescript
await agent.prompt([
  {
    role: "system",
    content: "",
    sections: { skills: "<skills>...</skills>" },
    timestamp: Date.now(),
  },
  { role: "user", content: "Continue", timestamp: Date.now() },
]);
```

The following snippet shows common `Agent` control and inspection methods:

```typescript
// Prompting and continuation
await agent.prompt("Hello");
await agent.prompt("Describe this", [
  { type: "image", data: base64Data, mimeType: "image/jpeg" },
]);
await agent.prompt({ role: "user", content: "Hello", timestamp: Date.now() });
await agent.continue();
await agent.promptQueuedMessages();

// State and configuration
const nextModel = models.getModel("openai", "gpt-4o");
if (nextModel) agent.state.model = nextModel;
agent.state.thinkingLevel = "medium";
agent.state.tools = [myTool];
agent.sessionId = "session-123";
agent.thinkingBudgets = { minimal: 128, low: 512, medium: 1024, high: 2048 };
agent.redactErrorText = (text) => text.replaceAll(apiKey, "[redacted]");
agent.redactReplyErrorText(assistantMessage); // Redacts error text in place
const hasQueued = agent.hasQueuedMessages();
const queued = agent.peekQueuedMessages(); // Inspects without consuming
const steering = agent.peekSteeringMessages();
agent.reset();

// Lifecycle control and events
agent.abort();
await agent.waitForIdle();
const unsubscribe = agent.subscribe(async (event, signal) => {
  if (event.type === "agent_end") await flushSessionState(signal);
});
unsubscribe();
```

### Queue steering and follow-up messages

Steering messages inject after the current turn's tool batch completes; follow-up messages run only after no tool calls or steering messages remain. Set `agent.onQueuedMessagesTaken` if you need to observe messages as they drain from either queue:

```typescript
agent.steeringMode = "one-at-a-time"; // or "all"
agent.followUpMode = "one-at-a-time"; // or "all"

agent.steer({
  role: "user",
  content: "Stop and focus on the failing test instead.",
  timestamp: Date.now(),
});
agent.followUp({
  role: "user",
  content: "Also summarize the result.",
  timestamp: Date.now(),
});

agent.clearSteeringQueue();
agent.clearFollowUpQueue();
agent.clearAllQueues();
```

In one-at-a-time mode, a queue delivers one message per turn. To have several messages you queue together delivered in one turn, give them the same batch with `queuedMessageBatch`. It returns an object for a message, or `undefined` for none, and messages belong to the same batch when it returns the same object for them. A one-at-a-time queue then delivers the message at its head together with the queued messages right after it from the same batch. It applies to both the steering and the follow-up queue. `"all"` mode already delivers everything queued, and messages without a batch are delivered one at a time. Messages that `prioritizeQueuedMessage` moves first are never delivered together with messages that it doesn't move. The following example queues two notes for one turn:

```typescript
const batches = new WeakMap<object, object>();
agent.queuedMessageBatch = (message) => batches.get(message);

const batch = {};
for (const text of ["Build finished.", "Tests finished."]) {
  const message = {
    role: "user" as const,
    content: text,
    timestamp: Date.now(),
  };
  batches.set(message, batch);
  agent.steer(message);
}
```

### Add custom message types

Extend `AgentMessage` with TypeScript declaration merging and filter or transform your custom roles inside `convertToLlm`:

```typescript
declare module "@bastani/atomic-agent-core" {
  interface CustomAgentMessages {
    notification: { role: "notification"; text: string; timestamp: number };
  }
}

const agent = new Agent({
  streamFn: models.streamSimple.bind(models),
  convertToLlm: (messages) =>
    messages.flatMap((message) =>
      message.role === "notification" ? [] : [message],
    ),
});
```

## Define and run tools

Define tools with `AgentTool` and any JSON Schema. Using `@bastani/atomic-schema` builders types `params` automatically:

```typescript
import { readFile } from "node:fs/promises";
import type { AgentTool } from "@bastani/atomic-agent-core";
import { obj, str } from "@bastani/atomic-schema";

const readFileParameters = obj({ path: str({ description: "File path" }) });

const readFileTool: AgentTool<typeof readFileParameters> = {
  name: "read_file",
  label: "Read file",
  description: "Read a file's contents",
  parameters: readFileParameters,
  // Optional structuredContent schema
  outputSchema: obj({ path: str(), content: str() }),
  // Optional override ("sequential" forces the batch sequential)
  executionMode: "sequential",
  execute: async (_toolCallId, params, signal, onUpdate) => {
    onUpdate?.({
      content: [{ type: "text", text: "Reading..." }],
      details: {},
    });
    const content = await readFile(params.path, { encoding: "utf8", signal });
    return {
      content: [{ type: "text", text: content }],
      structuredContent: { path: params.path, content },
      details: { path: params.path, size: content.length },
    };
  },
};

agent.state.tools = [readFileTool];
```

`AgentTool` also accepts optional `prepareArguments(args)` (to normalize raw model arguments before schema validation) and `replay?: "never" | "safe"` (for durable recovery policies).

When a tool fails, throw an error or return `{ content, details, structuredContent?, isError: true }` instead of only describing the failure in text. Returning `isError: true` preserves `details` and `structuredContent` for UI and programmatic callers.

### Repeated failures

When the model repeats a tool call that already failed, with the same tool, the same arguments, and the same error text, the loop adds one line to the end of the failed result's `content`. The line tells the model how many times the call has failed and that the preceding error says what to change. For example, a `read_file` call with the same missing path, made a second time, produces the following output (wrapped here for readability):

```text
ENOENT: no such file or directory, open 'notes.md'
This exact call failed the same way 2 times. The error above says what to
change; repeat it unchanged only if something it depends on has changed.
```

The wording depends on where the call failed:

| Where the call failed | Line added from the second identical failure | From the fifth identical failure |
| --- | --- | --- |
| `prepareArguments` or schema validation | `... The error above says what to change; don't repeat the call unchanged.` | The count is followed by `and was not run`, because rejected arguments never reach `execute()` |
| Anywhere else: an unknown tool name, a `beforeToolCall` block, `execute()`, or `afterToolCall` | `... The error above says what to change; repeat it unchanged only if something it depends on has changed.` | The same line |

No call is ever skipped. The loop prepares, validates, and runs every call as usual, and adds the line only to a failure that has already happened, so polling a server until it starts keeps working.

After 25 identical failures in a row, the loop ends the run after the tool calls of that response finish, instead of asking the model for another response. The loop still handles the 25th call normally: it runs unless its arguments were rejected. Its result's line says that the agent stopped and what to change. "In a row" means no other tool result and no user message came between the failures. The run ends even when the response's other calls succeed or a `finishTurn` hook asks to continue. For example, a model that keeps polling a server that never starts gets this line on its 25th identical `curl` call (wrapped here for readability):

```text
This exact call failed the same way 25 times in a row, so the agent stopped
after the tool calls of this response. The error above says what to change.
To wait for something to become ready, run one command that retries with a
pause.
```

The loop applies these rules when counting failures:

- **Arguments:** compared as JSON with object keys sorted, so `{ "a": 1, "b": 2 }` and `{ "b": 2, "a": 1 }` match. Each earlier result is compared with the call that issued it, even when a provider reuses a call ID. Arguments that can't be serialized as JSON, such as a `BigInt`, never match, so their failures get no line.
- **Error text:** the result's text parts, without an earlier repeated-failure line.
- **Window:** the transcript's latest 64 tool results, so the count continues across turns and after a session resumes.
- **Same assistant message:** a call isn't compared with the other calls of its own assistant message. Calls in later messages count them.
- **Not counted:** aborted calls and calls made through `runToolCall()`.

`afterToolCall` sees the result before the line is added. The `tool_execution_end` event and the tool result message include it.

### Run nested tools with `runToolCall()`

When embedding [`@bastani/atomic-codemode`](/libraries/codemode) or Model Context Protocol (MCP) wrappers, invoke nested tools through `runToolCall()` so argument validation, `beforeToolCall`, and `afterToolCall` run consistently:

```typescript
import {
  type AgentToolCallOutcome,
  runToolCall,
} from "@bastani/atomic-agent-core";

const outcome: AgentToolCallOutcome = await runToolCall(toolCall, {
  tools,
  assistantMessage,
  context,
  beforeToolCall: agent.beforeToolCall,
  afterToolCall: agent.afterToolCall,
  signal,
});
// outcome: { toolCall, result, isError, durationMs? }
```

For a full nested-tool integration example, see [Use with agent-core](/libraries/codemode#using-with-agent-core).

## Proxy usage

In browser apps, route LLM requests through your own proxy server instead of exposing provider API keys to the client by passing `streamProxy()` as `streamFn`:

```typescript
import { Agent, streamProxy } from "@bastani/atomic-agent-core";

const agent = new Agent({
  streamFn: (model, context, options) =>
    streamProxy(model, context, {
      ...options,
      authToken: "AUTH_TOKEN",
      proxyUrl: "PROXY_URL",
    }),
});
```

Replace the following:

- `AUTH_TOKEN`: your app's bearer token for authenticating with your proxy server.
- `PROXY_URL`: the base URL of your proxy server, for example `https://api.example.com`.

### Proxy server HTTP and SSE contract

Your proxy server must expose `POST PROXY_URL/api/stream` with the following contract:

- **Request headers:** `Authorization: Bearer AUTH_TOKEN` and `Content-Type: application/json`.
- **Request JSON body:** `{ model, context, options }`, where `model` is the serialized `Model`, `context` is the `TranscriptContext`, and `options` carries the serializable `SimpleStreamOptions` fields (`temperature`, `samplingParams`, `maxTokens`, `reasoning`, `cacheRetention`, `sessionId`, `disableContinuation`, `headers`, `metadata`, `transport`, `thinkingBudgets`, and `maxRetryDelayMs`).
- **Error responses:** On non-2xx HTTP responses, `streamProxy()` reads `{ "error": "..." }` from the JSON response body when present (falling back to the HTTP status text) and emits a stream `error` event.
- **Streaming response (Server-Sent Events (SSE)):** Return newline-delimited `data: <JSON>` lines where each `<JSON>` payload is a `ProxyAssistantMessageEvent` (the same event vocabulary as `AssistantMessageEvent` with `partial` omitted to save bandwidth; `streamProxy()` reconstructs `partial` client-side).

The following table lists every `ProxyAssistantMessageEvent` payload type:

| `type` | Required fields | Optional fields |
| --- | --- | --- |
| `start` | None | None |
| `text_start`, `thinking_start` | `contentIndex` | None |
| `text_delta`, `thinking_delta` | `contentIndex`, `delta` | None |
| `text_end`, `thinking_end` | `contentIndex` | `contentSignature` |
| `toolcall_start` | `contentIndex`, `id`, `toolName` | None |
| `toolcall_delta` | `contentIndex`, `delta` | None |
| `toolcall_end` | `contentIndex`, `toolCall` | None |
| `done` | `reason` (`"stop"` \| `"length"` \| `"toolUse"`), `usage` | `providerThinkingLevel` |
| `error` | `reason` (`"aborted"` \| `"error"`), `usage` | `errorMessage`, `providerThinkingLevel` |

If the server closes the HTTP stream cleanly without sending a terminal `done` or `error` event, `streamProxy()` synthesizes an `error` event (`"Connection closed by proxy server before the response completed"`) instead of hanging.

## Use the low-level loop directly

Use `agentLoop()` and `agentLoopContinue()` directly when you don't need the stateful `Agent` wrapper:

```typescript
import {
  type AgentContext,
  type AgentLoopConfig,
  agentLoop,
  agentLoopContinue,
} from "@bastani/atomic-agent-core";
import { createModels } from "@bastani/atomic-ai";
import { openaiProvider } from "@bastani/atomic-ai/providers/openai";

const models = createModels();
models.setProvider(openaiProvider());
const model = models.getModel("openai", "gpt-4o");
if (!model) throw new Error("Model not found");

const context: AgentContext = {
  messages: [
    { role: "system", content: "You are helpful.", timestamp: Date.now() },
  ],
  tools: [],
};

const config: AgentLoopConfig = {
  model,
  convertToLlm: (msgs) =>
    msgs.filter((m) =>
      ["system", "user", "assistant", "toolResult"].includes(m.role),
    ),
  toolExecution: "parallel",
};

const userMessage = { role: "user", content: "Hello", timestamp: Date.now() };
const streamFn = models.streamSimple.bind(models);

for await (const event of agentLoop(
  [userMessage],
  context,
  config,
  undefined,
  streamFn,
)) {
  console.log(event.type);
}

for await (const event of agentLoopContinue(
  context,
  config,
  undefined,
  streamFn,
)) {
  console.log(event.type);
}
```

Low-level streams are observational: they preserve event order without waiting for async consumer work before later producer phases continue. Use `Agent` when async event listeners must finish before tool preflight or run settlement.

## Troubleshooting

The following table maps common runtime errors to their cause and fix:

| Error or symptom | Cause | How to fix |
| --- | --- | --- |
| `Agent is already processing` (`prompt()` throws `...a prompt. Use steer() or followUp()...`; `continue()` and `promptQueuedMessages()` throw `...Wait for completion before continuing.`; `reset()` throws `...Wait for completion before resetting.`) | You called `prompt()`, `continue()`, `promptQueuedMessages()`, or `reset()` while a run was active. | Queue input with `steer()` or `followUp()`, or `await agent.waitForIdle()` first. |
| `No messages to continue from` | You called `continue()` on an empty or system-only transcript. | Start the conversation with `agent.prompt(...)` instead. |
| `Cannot continue from message role: assistant` | You called `continue()` when the last message was an assistant reply and both queues were empty. | Send a new prompt with `prompt()`, or queue a message with `steer()` or `followUp()` before calling `continue()`. |
| Loop never ends when using `finishTurn` | Your `finishTurn` callback returned `{ action: "continue" }` unconditionally. | Return `{ action: "continue" }` only while your stop condition isn't met, and return `undefined` (or `{ action: "end" }`) to stop. |
| `Connection closed by proxy server before the response completed` | Your proxy SSE endpoint closed the stream without emitting a `done` or `error` event. | Ensure `POST /api/stream` always flushes a terminal `done` or `error` SSE event before closing the response. |

## What's next

Explore these companion packages to build a complete integration:

- Learn provider catalogs, auth, streaming, and custom providers in [`@bastani/atomic-ai`](/libraries/ai).
- Run sandboxed tool scripts with [`@bastani/atomic-codemode`](/libraries/codemode).
- Switch to Atomic's full session runtime with the [TypeScript SDK](/sdk).
