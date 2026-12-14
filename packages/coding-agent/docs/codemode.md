---
title: "Codemode"
sidebarTitle: "Codemode"
description: "Write JavaScript scripts inside Atomic's sandbox to compose tool calls, persist branch state, and call classifier or image models."
---

This reference is for developers who write or debug JavaScript scripts that run in the `codemode` tool of Atomic. It documents the sandbox globals, tool return shapes, persistent branch storage, classifier and image model calls, and runtime limits.

By default, Atomic enables `codemode`. With it, the model can chain permitted tool calls, or run them in parallel, and return only filtered output. To turn `codemode` on or off, see [Enable or disable codemode](/tools#codemode). To embed the sandbox in your own app, see [`@bastani/atomic-codemode`](/libraries/codemode).

<Columns cols={2}>
  <Card title="Enable or disable codemode" href="/tools#codemode">
    Configure `codemode` with CLI flags, `settings.json`, or SDK options.
  </Card>
  <Card title="Orchestrate with codemode" href="/orchestration">
    Coordinate parallel subagents, save handoff state, and recover after interruptions.
  </Card>
  <Card title="MCP servers" href="/mcp-servers">
    Discover and call `codemode` and `deferred` MCP tools from scripts.
  </Card>
  <Card title="Embed @bastani/atomic-codemode" href="/libraries/codemode">
    Embed the standalone codemode sandbox in your own Node.js or Cloudflare Workers app.
  </Card>
</Columns>

## Scripts

Pass raw JavaScript source with no JSON wrapper or Markdown code fences. Code runs as an async function body inside a sandboxed QuickJS runtime, so top-level `await` and `return` work.

The following script reads two files in parallel and returns a small summary:

```javascript
const [readme, pkg] = await Promise.all([
  tools.read({ path: "README.md:1-40" }),
  tools.read({ path: "package.json" }),
]);
return { name: JSON.parse(pkg).name, excerpt: readme.slice(0, 400) };
```

A successful run produces output shaped like the following block:

```text
Script completed
Wall time 0.0 seconds
Output:
{"name":"acme-cli","excerpt":"# Acme CLI\n..."}
```

Keep the following script runtime rules in mind:

- **Available built-ins:** Standard ECMAScript built-ins, and `atob`, `btoa`, `DOMException`, `eval`, and `Function`, work in the sandbox. `TextEncoder`, `TextDecoder`, `URL`, `fetch`, `crypto`, `setTimeout`, and all Node or Bun file system, network, and process APIs are not available. All external interaction uses `tools` and `models`.
- **Options directive for each script:** An optional comment on the first line sets the output budget and the timeout. Put `// @options:` on line 1, followed by JavaScript code. The script fails before execution starts in these cases: the directive is on a later line, it uses unknown keys, or the script is empty.

The following line sets a 2,000-token output budget and a 60-second deadline:

```javascript
// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}
```

The following table lists every supported `@options` field:

| Option | Default | Behavior |
| --- | --- | --- |
| `max_output_tokens` | `10000` | Non-negative safe integer (`0` is accepted; character budget is `max_output_tokens * 4`). Text overflow keeps the start and end and writes full text to a temp file named in the result. Emitted images survive text truncation and keep their `[Image saved to ...]` paths intact. |
| `timeout_ms` | Unset | Hard deadline in milliseconds for the whole script, including waiting for a worker slot. Must be a positive whole number in JavaScript's safe range; `0`, negative numbers, decimals, or out-of-range values fail before running. Avoid short deadlines when generating images, which can take minutes. |

Every run starts with `Script completed` or `Script failed` plus wall time, followed by text and image items in order. Multiple text items (from `text()` or `return`) are separated by `==> text N/M <==`, and `console.*` output follows in one `<console_output>` block. On failure, partial output appears before `Script error:`. Side effects from completed tool calls are not rolled back; still-running tool calls are cancelled and unawaited promises are dropped when the script exits.

## Globals

Use `await` with every async global (`tools.*`, `searchTools()`, `describeTool()`, `describeNamespace()`, and `models.*`). Output, store, and exit helpers are synchronous.

The following table lists every global available inside a codemode script:

| Global | Sync or async | Purpose |
| --- | --- | --- |
| `tools.<name>(args)` | Async (`await`) | Calls a permitted tool. See [Call tools](#call-tools). |
| `text(value)` | Sync | Emits a text item (primitives as `String(value)`, objects as JSON). |
| `image(value)` | Sync | Emits an image from a base64 `data:` URL, `{ image_url }`, or `{ type: "image", data, mimeType }` (PNG, JPEG except JPEG-LS, GIF, or WebP; no remote URLs or SVG). Validates base64 magic bytes instead of trusting the declared MIME type, strips whitespace and newlines, throws `TypeError` on invalid or mismatched data, saves a temp file, and prints its path. |
| `console.log(...)` | Sync | Appends a space-joined line to `<console_output>` (`info`, `warn`, `error`, and `debug` behave identically). |
| `return value` | Sync | Emits the script's final value across the sandbox bridge with `JSON.stringify` (strings emit verbatim). Unlike `text()`, `return undefined` emits nothing, `return NaN` and `return Infinity` serialize to `"null"`, and non-JSON-serializable values (`BigInt`, circular objects) fail. |
| `exit()` | Sync | Ends the script immediately with success. Persists prior `store()` writes, takes no argument (call `text()` first to emit output), and ignores further `text()` or `image()` calls inside `finally` blocks. |
| `store(key, value)` / `load(key)` | Sync | Persists small JSON values across `codemode` calls on the current branch. See [Store values](#store-values). |
| `ALL_TOOLS` | Value | Array of `{ name, description }` for every script-callable tool (excludes [model-only tools](#model-only-tools)). |
| `searchTools(query, { limit?, namespace? })` | Async (`await`) | Runs ranked keyword search over script-callable tools (`limit` must be a positive integer, default `8`). Exact tool names or suffixes after `__` (such as `thread_read` for `mcp__app__thread_read`) rank first. Querying an exact active model-only tool name returns a hint to call it directly unless `namespace` is passed. |
| `describeTool(name)` | Async (`await`) | Returns a script-callable tool's description and TypeScript declaration, a direct-call hint for an active model-only tool, or `undefined`. Accepts exact names, JS identifiers, `mcp.<server>.<tool>`, `mcp__<raw-server>__<tool>`, `<server>__<tool>`, or `<tool>` suffixes; throws on ambiguous shorthand. |
| `describeNamespace(name)` | Async (`await`) | Returns `{ name, description?, instructions?, tools }` for a namespace (such as an MCP server), or `undefined`. |
| `models` | Async methods (`await`) | Inspects and calls classifier and image models. See [Models](#models). |

## Call tools

Atomic makes each tool that scripts can call available on `tools` with two names:

- Its normalized JavaScript identifier, with characters that are not valid in identifiers replaced by `_`, such as `tools.mcp__dev_docs__search`.
- Its raw tool name, such as `tools["mcp__dev-docs__search"]`.

If two tool names normalize to the same identifier, the first registered tool keeps the normalized key. Each method accepts one argument object.

### Return values by tool

The following table shows what each tool resolves to inside a codemode script and how failures behave:

| Tool | Resolves to | Notes and failure behavior |
| --- | --- | --- |
| `bash`, `powershell` (foreground finish) | `{ output, truncated, full_output_path?, exit_code, wall_time_seconds }` | Resolves with this object even for nonzero `exit_code`. `output` keeps up to 1 MiB (first and last 512 KiB around an omission marker if truncated, with full output at `full_output_path`). Rejects if the command times out or is cancelled. |
| `bash`, `powershell` (background yield or `action: "wait"`) | Plain `string` | When a command yields to the background (with `wait: { kind: "background" }` or after the default 10-second wait) or is observed with `{ action: "wait", id }`, the call returns a plain string instead of a structured object. Rejects if a waited command stopped on its execution timeout or was cancelled. |
| `read` (text and URLs) | Plain `string` | Plain LF text with `[Lines S-E of N]` headers on partial reads (`:raw` returns exact bytes). Unselected HTTP(S) URL reads include `URL:`, `Content-Type:`, `Method:` (and optional `Notes:`) followed by `---`; only line-selected URL reads include `URL:`, `Status:`, and `Content-Type:`. |
| `read` (images) | `{ type: "image", data, mimeType, note }` | Pass directly to `image()` or `models.classify()`. |
| Model Context Protocol (MCP) tools | `{ content, isError?, structuredContent? }` | Complete untruncated MCP result (`_meta` stripped). Does not throw on `isError: true`—check `res.isError`, then read `res.structuredContent` or text blocks in `res.content`. |
| `subagent`, `intercom`, other structured tools | Tool-specific structured object | Returns structured results, including structured error objects when the tool defines an output schema. |
| `edit`, `write`, `find`, `search`, `todo`, `kill`, other text tools | Plain `string` | Rejects with `Error` on failure. |

The following script checks `isError` and extracts text from an MCP tool result:

```javascript
const res = await tools.mcp__docs__search({ query: "compaction" });
if (res.isError) throw new Error("Docs search failed");
const textOut =
  res.structuredContent ??
  res.content.find((block) => block.type === "text")?.text;
return textOut;
```

### Errors and tool discovery

Use the following patterns when checking tool availability and handling errors:

- **Forwarded error details:** Calls that fail, are blocked, or are not valid reject with `Error`. The exception is structured tools that return `exit_code` or `isError`. A tool can throw an `Error` with extra own properties that JSON can serialize, such as `code`, `hint`, or `fields`. Then Atomic copies those properties to the `Error` that your script catches. Use `Promise.allSettled()` for independent parallel calls.
- **Tool availability:** Accessing an unknown property on `tools` throws with close-match suggestions (for example, `tools.Bash` suggests `tools.bash`). Check availability with `"name" in tools`.
- **Inline catalog and schema limits:** Inline tool declarations share a 3,000-token budget (`codemode.inlineBudget` in [settings](/settings#tools)); deferred tools stay unlisted, and scripts discover them with `await searchTools()`, `await describeTool()`, `await describeNamespace()`, or `ALL_TOOLS`. Declarations carry each tool's usage instructions. If a tool's input schema exceeds 16,000 characters, `describeTool()` and inline declarations drop constraint annotations first and collapse it to `unknown` if still oversized.
- **Visibility mode:** `codemode.mode` in [settings](/settings#tools) defaults to `"on"` (direct tools declared alongside codemode). Setting `"only"` hides ordinary direct tools so the model calls them through codemode while keeping active model-only tools (such as `ask_user_question`) top-level.

### Model-only tools

Tools without script access (such as `ask_user_question` and `tool_search`) are absent from `tools`, `ALL_TOOLS`, and `searchTools()` rankings. Call them as top-level tools instead. Querying their exact name with `await searchTools()` or `await describeTool()` returns a hint to call them directly without making them script-callable. For example, if `ask_user_question` is active, a script that reads `tools.ask_user_question` fails with `ask_user_question can't be called from a script; call it directly as a tool.`

Two tools expose a script-safe subset:

- **`tools.subagent`:** Starts subagents (`{ agent, task }` or `{ tasks }`). At admission, it returns the `childId`, `taskId`, `intercomTarget`, and `intercomGroup` of each subagent. It also supports `status`, bounded `wait`, `pause`, `quit`, `resume`, and agent and model inspection. A script timeout cancels `wait`, not the subagent. Admitted subagents continue to run after a script returns or throws. See [Subagents from codemode scripts](/subagents#from-codemode-scripts).
- **`tools.intercom`:** Supports `list`, `status`, `pending`, and `send` to an exact target (returning structured results). Call other actions and glob or `subagents:` targets directly. For a supervisor decision, return the question from the script. Then call `intercom({ action: "supervisor", reason: "need_decision", message })` directly as an authorized subagent. See [Intercom from codemode scripts](/intercom/reference#from-codemode-scripts).

## Store values

`store(key, value)` synchronously saves a JSON value for subsequent `codemode` calls; `store(key, undefined)` deletes it; `load(key)` synchronously reads it back (or returns `undefined`).

Keep the following persistence rules and size limits in mind:

- Writes become visible to `load()` immediately inside the same script. They persist to session history only when the script succeeds (including through `exit()`), so values survive resume and stay isolated per session branch. Failed scripts discard uncommitted writes.
- Keys must be strings. Non-JSON-serializable values (functions, `BigInt`, circular references) throw `TypeError`.
- Size caps are 262,144 JSON characters per value (`json.length`) and 1,048,576 characters total across all stored entries (`key.length + json.length`). Do not store images; emit them with `image()`, which writes a temp file automatically.

## Models

`models` accesses the model catalog and calls classifier and image models (models other than chat LLMs) with the session's credentials:

- **Classifiers:** Answer typed questions about JSON state (and images when supported). Examples include [TypeSafe Jev](/providers#typesafe-jev), [Gemini Decision 1](/providers#gemini-decisions), [OpenAI GPT-6 Luna](/models#use-classifier-models), and [local `llama.cpp` models](/llama-cpp).
- **Image models:** Generate or edit images. These providers are built in:
  - OpenRouter (`provider: "openrouter"`), with IDs such as `google/gemini-2.5-flash-image` and `black-forest-labs/flux.2-pro`. They use your OpenRouter credential.
  - OpenAI (`provider: "openai-images"`), with IDs such as `gpt-image-2.6-flare`. They use your [OpenAI API key](/providers#subscription-and-api-key-at-the-same-time).
  - Google's Nano Banana models (`provider: "google-images"`), with IDs such as `gemini-nano-banana-3`. They use your Gemini API key.

Chat models appear in the catalog (with active service-tier pricing) but cannot be called from scripts. Neither classifiers nor image models appear in `/model`.

<Note>
A forked subagent can have no `codemode` in its own tool list. Atomic can still give it a routing-only `codemode` channel. Then the child can call its own tools, and the tool declarations of its parent do not change. Those routing-only subagents do not expose `models`.
</Note>

The following TypeScript declarations describe the `models` global:

```typescript
type ModelType = "chat" | "image" | "classifier";

interface ModelInfo {
  type?: ModelType;
  provider: string;
  id: string;
  name: string;
  api: string;
  input: ("text" | "image")[];
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  [key: string]: unknown;
}

declare const models: {
  getModelsOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  getAvailableOfType(type: ModelType, provider?: string): Promise<ModelInfo[]>;
  getModelOfType(
    type: ModelType,
    provider: string,
    id: string,
  ): Promise<ModelInfo | undefined>;
  classify(
    model: ModelInfo,
    context: ClassifierContext,
  ): Promise<ClassifierResult>;
  generateImages(
    model: ModelInfo,
    context: ImagesContext,
    options?: ImagesOptions,
  ): Promise<ImagesResult>;
};
```

The following table documents every `models` method, its return value, and when it throws:

| Method | Description | Returns | Errors |
| --- | --- | --- | --- |
| `getModelsOfType(type, provider?)` | Lists registered catalog models matching `type` and optional `provider`. | Array of `ModelInfo` objects (empty array when none match). | Throws `Error` when `type` is not `"chat"`, `"image"`, or `"classifier"`, or `provider` is not a string. |
| `getAvailableOfType(type, provider?)` | Lists catalog models matching `type` and optional `provider` that have usable credentials in the active session. | Array of `ModelInfo` objects (empty array when none are available). | Throws `Error` on invalid `type` or `provider`. |
| `getModelOfType(type, provider, id)` | Gets one catalog model by `type`, `provider`, and `id`. | Matching `ModelInfo`, or `undefined` when no model matches. | Throws `Error` when `provider` or `id` is not a string, or `type` is invalid. |
| `classify(model, context)` | Runs a classifier model against `context.state`, optional `context.images`, and `context.questions`. | `ClassifierResult` with `answers` and `stopReason`. Provider errors return `stopReason: "error"`, `errorMessage`, and the transport's `code`, with the request's credentials replaced by `[redacted]`. When a credential is shorter than 4 characters, each of these texts is `error text not shown: the request's credential is too short to hide in it` instead. | Throws `Error` on an invalid model reference, unknown model, or wrong model type (pointing to `models.getAvailableOfType("classifier")`), or on a malformed `context`. |
| `generateImages(model, context, options?)` | Generates or edits images from `context.input` and optional `ImagesOptions`. | `ImagesResult` with `output` blocks and `stopReason`. Provider errors return `stopReason: "error"`, `errorMessage`, and structured `error`, with the request's credentials replaced by `[redacted]` in both, and any `error.fields` entry whose name holds a credential left out. When a credential is shorter than 4 characters, each text is `error text not shown: the request's credential is too short to hide in it` instead. | Throws `Error` on an invalid model reference, unknown model, or wrong model type (pointing to `models.getAvailableOfType("image")`), or on a malformed `context` or unsupported `options`. |

Keep these calling rules in mind:

- Pass a `ModelInfo` or `{ provider, id }`; Atomic ignores script-supplied `baseUrl` or headers so credentials cannot be redirected.
- Up to 4 model calls run concurrently per script (extra calls queue, so `Promise.all()` is safe). Token usage and cost count toward the session total.

### Classify

The following types describe `models.classify()` inputs and results:

```typescript
interface ClassifierContext {
  state: Record<string, unknown>;
  images?: { type: "image"; data: string; mimeType: string }[];
  questions: Record<string, ClassifierQuestion>;
}

type ClassifierQuestion =
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] } // Lowest first
  | {
      type: "bool";
      instructions: string;
      criteria: { true: string; false: string };
    };

interface ClassifierResult {
  provider: string;
  model: string;
  answers: Record<string, ClassifierAnswer>;
  usage?: ModelUsage;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  status?: number; // HTTP status, when reported
  code?: string; // Failure code, when reported
  retryAfterMs?: number; // Server-requested delay, when reported
}

type ClassifierAnswer =
  | {
      type: "choice";
      choice: string;
      probabilities: Record<string, number>;
      confidence: number;
    }
  | { type: "score"; score: number; confidence: number } // 0..criteria.length-1
  | { type: "bool"; probability: number };

type ModelUsage = {
  input: number;
  output: number;
  totalTokens: number;
  cost: { total: number };
};
```

The following script classifies an array of messages in parallel:

```javascript
const jev = await models.getModelOfType("classifier", "typesafe", "jev-latest");
const results = await Promise.all(
  messages.map((message) =>
    models.classify(jev, {
      state: { message },
      questions: {
        sentiment: {
          type: "choice",
          instructions: "How does the customer feel about the product?",
          criteria: {
            positive: "Satisfied or happy",
            negative: "Unhappy or frustrated",
            neutral: "Neither",
          },
        },
        urgency: {
          type: "score",
          instructions: "How urgently does this need a reply?",
          criteria: ["no reply needed", "reply this week", "reply today"],
        },
      },
    }),
  ),
);
return results.map((result, i) =>
  result.stopReason === "stop"
    ? {
        message: messages[i],
        sentiment: result.answers.sentiment.choice,
        urgency: result.answers.urgency.score,
      }
    : { message: messages[i], error: result.errorMessage },
);
```

When a classifier's `input` includes `"image"`, pass image blocks (such as those returned by `tools.read()`) in `images`. Text-only models return an error result for non-empty `images`.

The following script checks a screenshot with a vision-capable classifier:

```javascript
const luna = await models.getModelOfType(
  "classifier",
  "openai-decisions",
  "gpt-6-luna",
);
const photo = await tools.read({ path: "screenshot.png" });
const result = await models.classify(luna, {
  state: { task: "Settings page redesign" },
  images: [photo],
  questions: {
    broken: {
      type: "bool",
      instructions: "Does the screenshot show a broken layout?",
      criteria: {
        true: "Overlapping, cut-off, or misaligned elements",
        false: "Clean layout",
      },
    },
  },
});
return result.stopReason === "stop" ? result.answers : result.errorMessage;
```

### Generate images

The following types describe `models.generateImages()` inputs, options, and results:

```typescript
interface ImagesContext {
  input: (TextBlock | ImageBlock)[];
}

// Unsupported options (such as `apiKey`, `headers`, or `fetch`) throw.
interface ImagesOptions {
  size?: string;
  quality?: "low" | "medium" | "high" | "xhigh" | "max" | "auto";
  n?: number;
  background?: "transparent" | "opaque" | "auto";
  outputFormat?: "png" | "jpeg" | "webp" | "svg" | "gif";
  outputCompression?: number;
  frameCount?: number;
  frameDurationMs?: number;
  complexity?: "low" | "medium" | "high";
  svg?: {
    model: string;
    reasoning?: {
      effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
    };
  };
  moderation?: "auto" | "low";
  safetyIdentifier?: string;
}

interface ImagesResult {
  provider: string;
  model: string;
  output: (TextBlock | ImageBlock)[];
  usage?: ModelUsage;
  svgModel?: string;
  stopReason: "stop" | "error" | "aborted";
  errorMessage?: string;
  error?: {
    name: string;
    code: string;
    message: string;
    hint?: string;
    retryable: boolean;
    fields: Record<string, unknown>;
  };
}

type TextBlock = { type: "text"; text: string };
type ImageBlock = {
  type: "image";
  data: string;
  mimeType: string;
  role?: "markup" | "mask";
};
```

#### OpenAI image options and constraints

This section covers the `openai-images` models of OpenAI. OpenRouter models ignore `ImagesOptions`. For Google's models, see [Gemini image options and constraints](#gemini-image-options-and-constraints). For image editing, these rules apply:

- The first untagged image in `input` is the base image. Additional untagged images are references.
- `role: "markup"` is a transparent PNG overlay with the same size. `role: "mask"` is an alpha mask. You can use only one of them. Both need an untagged base image earlier in `input`.

The following table lists validation constraints for OpenAI image options:

| Option | Constraints |
| --- | --- |
| `outputCompression` | Integer `0`–`100`; valid only with `outputFormat: "jpeg"` or `"webp"`. |
| `background: "transparent"` | Valid only with `outputFormat: "png"`, `"webp"`, or omitted. |
| `safetyIdentifier` | Maximum 128 characters. |
| `complexity` | `"low"`, `"medium"`, or `"high"` (API default `"high"`); GPT Image 2.6 only. |
| `outputFormat: "gif"` | Requires GPT Image 2.6 and text-only input. `frameCount` (`2`–`16`, API default `9`) and `frameDurationMs` (`20`–`2000`, API default `200`, rounded to 10 ms) are valid only with `"gif"`. |
| `outputFormat: "svg"` | Requires GPT Image 2.6 and text-only input; `n` must be `1` or omitted; `svg` is valid only with `"svg"`. Allow at least `timeout_ms: 180000` (Atomic's own request timeout is at least 10 minutes). |

`{ outputFormat: "svg" }` works without extra options. An account can need `svg.model` when you did not give `svg`. Then Atomic tries again one time with `gpt-6.1-sol`, and reports it in `result.svgModel`. If the provider refuses that as not supported, Atomic tries again one time without `svg`. Atomic sends an explicit `svg: { model, reasoning }` verbatim without automatic fallback.

#### Gemini image options and constraints

The `google-images` models take text and image blocks in order. The model edits the first image and uses the other images as references. These models do not support image roles. Each request returns one image, and sometimes text. A request that returns no image fails.

Before it sends a request, Atomic checks these options:

| Option | Constraints |
| --- | --- |
| `size` | `"auto"`, or a size from [Google's size table](https://ai.google.dev/gemini-api/docs/image-generation#aspect-ratios-and-image-size), such as `"1024x1024"`, `"1344x756"` (16:9), or `"2048x2048"` (2K). The size chooses the aspect ratio and the resolution. Each model supports only some resolutions and aspect ratios. |
| `outputFormat` | `"png"` or `"jpeg"`. `"svg"` is for `gemini-nano-banana-3` only, and returns a layered SVG and a PNG preview. |
| `background` | For `gemini-nano-banana-3` only. `"transparent"` needs `outputFormat: "png"`, or no `outputFormat`. |
| `complexity` | How long the model thinks before it draws. Each model supports different values. |
| `n` | `1`, or omit it. |
| `quality`, `moderation`, `outputCompression`, `frameCount`, `frameDurationMs`, `svg`, `safetyIdentifier` | Not supported. |

For the resolutions, aspect ratios, and `complexity` values of each model, see [Gemini image options](/models#gemini-image-options).

Large outputs, such as 4K and 8K, can take several minutes. Allow at least `timeout_ms: 300000`.

The following script generates a transparent 2K icon with Nano Banana 3:

```javascript
// @options: {"timeout_ms": 300000}
const banana = await models.getModelOfType("image", "google-images", "gemini-nano-banana-3");
const result = await models.generateImages(
  banana,
  { input: [{ type: "text", text: "A brass steampunk compass game icon" }] },
  { size: "2048x2048", outputFormat: "png", background: "transparent" },
);
if (result.stopReason !== "stop") return result.error ?? result.errorMessage;
for (const block of result.output) if (block.type === "image") image(block);
```

#### Structured errors

Branch on `result.error.code` and `result.error.retryable` instead of message text (see [Image generation](/libraries/ai#image-generation)).

The following table lists every `result.error.code` value:

| `error.code` | Meaning |
| --- | --- |
| `invalid-option` | Local or API option validation failure. `error.fields.field` names the field; SVG errors also set `error.fields.reason` (`required-by-api`, `rejected-by-api`, or `unsupported-by-api`). |
| `moderation-blocked` | Prompt or output blocked by provider safety filters. |
| `user-error` | Non-retryable client request error. |
| `quota-exceeded` | Account quota or billing limit reached. |
| `rate-limited` | Provider rate limit hit (`retryable: true`). |
| `server-error` | Provider 5xx failure (`retryable: true`). |
| `timeout` | Request exceeded its deadline. |
| `api-error` | Other provider API error. |

#### Display and save generated images

For PNG, JPEG, GIF, and WebP, call `image(block)`. Never show base64 `data` with `text()` or `return`. Scripts that make images and show none get a reminder note.

- `image()` automatically saves a private temp file, and shows its path.
- For SVG (`image/svg+xml`), Atomic automatically saves a private temp `.svg` file (`[SVG saved to <path> (image/svg+xml, <size>)]`). Scripts can examine the XML with `atob(block.data)`.

The following script generates a raster image through OpenRouter and emits it:

```javascript
// @options: {"timeout_ms": 300000}
const painter = await models.getModelOfType(
  "image",
  "openrouter",
  "google/gemini-2.5-flash-image",
);
const result = await models.generateImages(painter, {
  input: [{ type: "text", text: "A red fox in the snow, watercolor" }],
});
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

The following script generates an SVG icon and an animated GIF with GPT Image 2.6:

```javascript
// @options: {"timeout_ms": 180000}
const flare = await models.getModelOfType(
  "image",
  "openai-images",
  "gpt-image-2.6-flare",
);
const logo = await models.generateImages(
  flare,
  { input: [{ type: "text", text: "A flat red paper lantern icon" }] },
  { outputFormat: "svg" },
);
if (logo.stopReason !== "stop") return logo.error ?? logo.errorMessage;

const gif = await models.generateImages(
  flare,
  {
    input: [
      {
        type: "text",
        text: "A paper lantern swinging gently, flat vector style",
      },
    ],
  },
  { outputFormat: "gif", frameCount: 4, frameDurationMs: 200, size: "512x512" },
);
if (gif.stopReason !== "stop") return gif.error ?? gif.errorMessage;
for (const block of gif.output) if (block.type === "image") image(block);
return {
  svgModel: logo.svgModel,
  svg: logo.output.map((block) => block.mimeType),
};
```

Extensions can call `ctx.modelRegistry.classify()` and `ctx.modelRegistry.generateImages()` directly without codemode.

## Limits

Every codemode script runs under the following sandbox limits:

- **Memory and stack:** Each script sandbox gets a 256 MiB heap; exceeding it stops the script with an uncatchable `InternalError: out of memory`. A 512 KiB QuickJS recursion stack guard makes deep recursion throw a catchable `RangeError` instead of crashing the worker. Filter or aggregate data instead of buffering everything in memory.
- **Hard output caps:** Across `text()`, `image()`, and `console.*`, a script can emit at most 16 MiB (16,777,216 characters) total and 100,000 items. Exceeding either cap stops the script immediately with an uncatchable `RangeError`.
- **Frozen built-in prototypes:** Standard JavaScript globals and built-in prototypes are frozen before your script starts. Monkey-patching built-in prototypes throws `TypeError`; normal own properties on your own objects (`name`, `message`, `toString`, `toJSON`, and custom keys) work normally.
- **Worker concurrency:** The default limit is 2 concurrent script workers per Atomic process (override with `ATOMIC_CODEMODE_MAX_WORKERS`). Cancelled workers occupy a slot until they exit. Additional scripts queue in first in, first out (FIFO) order and fail if no slot opens within 60 seconds (or `timeout_ms`).
- **Deadlocks and nesting:** Waiting on a promise with no pending tool call fails immediately because there are no timers. Scripts cannot invoke `codemode` recursively.
- **Messages:** When a message for the session arrives, the `codemode` call returns at once with a task ID, such as `codemode-1`. The script continues in the background with the calls that it awaits. Its result arrives later as a completion notice, and images that it shows appear there as saved files. Later tool calls do not wait for the script, so they can run at the same time as it. The `store()` writes of the script persist when the script ends. If a script must not run at the same time as other calls, do not put long waits in it. The script stops at its `timeout_ms` or when the session closes. See [A message ends a wait](/background-tasks#message-ends-wait).

<Note>
**Cancellation in standalone binaries:** Stopping a script or hitting `timeout_ms` cancels execution promptly. In the standalone binary release, a single long-running native built-in operation (such as a catastrophic regular expression) finishes before the worker exits.
</Note>

## Troubleshoot codemode {#troubleshooting}

Use the following checks when a codemode script fails before or during execution:

- **`@options` rejected before execution:** Put `// @options: {...}` on line 1 followed by at least one line of JavaScript, and use only `max_output_tokens` (non-negative safe integer) and `timeout_ms` (positive safe integer).
- **Unknown tool or model-only tool error:** Check `"name" in tools`, or run `await searchTools("keyword")` and `await describeTool("name")`. Call model-only tools (such as `ask_user_question` and `tool_search`) as top-level tools instead of inside codemode; a script that reads one fails with `<name> can't be called from a script; call it directly as a tool.`
- **Script waited 60 seconds and failed for a worker slot:** Increase `ATOMIC_CODEMODE_MAX_WORKERS` if you run several concurrent in-process subagents that use codemode, or wait for active scripts to finish.
- **Image generation timed out:** Raise `timeout_ms` in line 1 `// @options:` (at least `180000` ms for SVG generation and `300000` ms for slow image providers).
- **`store()` writes disappeared:** `store()` persists only when the script finishes without throwing (including through `exit()`). Check for uncaught exceptions or keep values within the 262,144-character per-key and 1,048,576-character total caps.
