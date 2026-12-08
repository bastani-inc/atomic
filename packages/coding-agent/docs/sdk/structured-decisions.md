---
title: "Make structured decisions"
sidebarTitle: "Make decisions"
description: "Make typed, schema-validated classifier or chat model decisions with decide(), generateStructuredOutput(), and structured_output without starting an agent session."
---

This guide is for SDK and extension developers. They need typed classifications, yes/no checks, numeric scores, or arbitrary JSON Schema outputs, without a full agent turn. With this page, you can do these tasks:

- Choose the correct decision API.
- Run `decide()` and `generateStructuredOutput()`.
- Configure `decisionModel` live.
- Handle `DecisionError` failures cleanly.

If you need multi-turn tool execution or full agent sessions, see [Use the TypeScript SDK](/sdk). For `createStructuredOutputTool()` signatures, see [Structured output final results](/sdk/reference#structured-output-final-results).

## Choose a decision entry point

Atomic provides one decision engine across three entry points. None of these APIs starts a child agent, invokes other tools, authorizes an action, or changes the selected chat model.

The following table compares the three entry points:

| Entry point | Use when | Error contract |
| --- | --- | --- |
| [`decide()`](#decide) | You want typed `choice`, `bool`, or `score` answers (with classifier probabilities) and built-in secret screening. | Always throws `DecisionError` subclasses (or `signal.reason` on caller abort). |
| [`generateStructuredOutput()`](#select-the-inference-model) | You need arbitrary JSON Schema output from explicit model candidates or `settings`. | Wraps into `DecisionError` only when you pass `settings` and omit `model` (timeouts always throw `DecisionTimeoutError`). |
| `structured_output` tool | An agent session should infer and return a final schema-validated answer. | Same as `generateStructuredOutput()`, using session `decisionModel` unless the model passes an explicit `model`. |

## Before you begin

Before you run a decision call, confirm that you have:

- Node.js 24.20 or newer with `@bastani/atomic` installed.
- A configured classifier model in [`decisionModel`](/settings#decisionmodel) (for example `typesafe/jev-latest`), or an explicit `provider/model` ID plus credentials for that provider.
- A `ModelRuntime` and `ModelRegistry` (or `ctx.modelRegistry` inside an extension handler).

## Make typed decisions with `decide()` {#decide}

`decide({ state, questions, settings, modelRegistry, currentModel, ... })` evaluates one or more independent named questions against one `state` object in a single request:

- **`choice`:** Pick one option. `criteria` maps each option name to its meaning.
- **`bool`:** Answer a yes/no question. `criteria` defines what `true` and `false` mean.
- **`score`:** Grade on ordered levels. `criteria` lists at least two level descriptions, lowest first.

`decide()` uses the classifier configured in [`decisionModel`](/settings#decisionmodel). Because `decisionModel` is unset by default, calling `decide()` without choosing a classifier or passing an explicit `model` throws `DecisionModelUnavailableError` (`reason: "not-configured"`).

When the classifier answers, `source` is `"classifier"` and answers include probabilities and confidence scores. If the classifier fails at runtime, the active chat model can answer without probabilities. Then `source` is `"chat"`, and `result.fallback` has a value. To require a classifier answer, give `requireProbabilities: true`.

The following standalone SDK example evaluates two questions against a message and checks classifier probability thresholds before acting:

```typescript
import {
  decide,
  ModelRegistry,
  ModelRuntime,
  SettingsManager,
} from "@bastani/atomic";

const modelRuntime = await ModelRuntime.create();
const modelRegistry = new ModelRegistry(modelRuntime);
const settings = await SettingsManager.createAsync(process.cwd());
const currentModel = modelRegistry.getAvailable()[0];

const result = await decide({
  settings,
  modelRegistry,
  currentModel,
  state: { message: "Ship it after the tests pass." },
  questions: {
    intent: {
      type: "choice",
      instructions: "What does the message ask for?",
      criteria: {
        approve: "Approval to go ahead.",
        change: "A change before going ahead.",
      },
    },
    complete: {
      type: "bool",
      instructions: "Does the message leave nothing to clarify?",
      criteria: {
        true: "Nothing to clarify.",
        false: "Something to clarify.",
      },
    },
  },
  deadline: 30_000,
  requireProbabilities: true,
});

const approve = result.answers.intent.probabilities?.approve ?? 0;
if (approve >= 0.9 && (result.answers.complete.probability ?? 0) >= 0.8) {
  // Application code decides what to do at each threshold.
}
```

Confirm that `result.source` is `"classifier"` and each answer carries probability fields:

```json
{
  "source": "classifier",
  "model": "typesafe/jev-latest",
  "responseModel": "jev-latest",
  "usage": { "inputTokens": 0, "outputTokens": 0 },
  "answers": {
    "intent": {
      "type": "choice",
      "choice": "approve",
      "probabilities": { "approve": 0.96, "change": 0.04 },
      "confidence": 0.96
    },
    "complete": {
      "type": "bool",
      "value": true,
      "probability": 0.91
    }
  }
}
```

Inside an extension handler, pass `settings: { getDecisionModel: () => ctx.getDecisionModel() }`, `modelRegistry: ctx.modelRegistry`, and `currentModel: ctx.model`. To override `decisionModel` without reading settings files, pass `SettingsManager.inMemory({ decisionModel: "typesafe/jev-latest" })` or pass `model: "typesafe/jev-latest"` directly on the request.

### Request options

The following options configure a `decide()` request:

- `state`: Non-empty plain JSON object containing the facts to evaluate.
- `questions`: Non-empty record mapping caller-chosen IDs to `choice`, `bool`, or `score` question definitions.
- `instructions`: Optional top-level context shared across all questions. Defaults to ``"Answer each question about `state`."`` and must be non-blank if supplied.
- `deadline`: Optional positive safe integer wall-clock limit in milliseconds covering credential screening, requests, retries, repairs, and fallbacks. Defaults to `settings.getHttpIdleTimeoutMs?.()` (from [`httpIdleTimeoutMs`](/settings#http)), or 10 minutes (`600_000` ms) if unset.
- `retry`: Optional retry policy for temporary classifier and chat failures. Precedence is `request.retry`, then `settings.getRetrySettings?.()`, then `{ enabled: true, maxRetries: 3, baseDelayMs: 2000 }`. Atomic does not retry an exhausted account quota, or a server wait longer than `maxRetryDelayMs` (60,000 ms by default). But a fallback can still answer, if it is allowed. See [Retries outside chat](/settings#retries-outside-chat).
- `signal`: Optional `AbortSignal`. Cancellation rejects immediately with `signal.reason`.
- `model`: Optional exact `provider/model` ID to use instead of `decisionModel` (cannot be `"auto"` or have surrounding whitespace).
- `requireProbabilities`: If `true`, only a classifier can answer.

### Return value (`DecisionResult`)

`decide()` resolves with the following `DecisionResult` shape:

```typescript
interface DecisionResult<Q> {
  answers: Record<keyof Q, DecisionAnswer>;
  source: "classifier" | "chat";
  model: string;
  responseModel: string;
  usage: { inputTokens: number; outputTokens: number };
  fallback?: { from: string; to: string; reason: string };
}
```

Each entry in `result.answers.<questionId>` (where `<questionId>` matches a key in `questions`) matches its question type:

- **`choice`:** `{ type: "choice", choice: string, probabilities?: Record<string, number>, confidence?: number }`.
- **`bool`:** `{ type: "bool", value: boolean, probability?: number }`. When a classifier answers, `value` is `probability >= 0.5`.
- **`score`:** `{ type: "score", score: number, confidence?: number }`. Levels are 0-indexed from `0` to `criteria.length - 1`: chat models return an integer index, while classifiers return a numeric score (rounded during validation).

Keep action logic in application code. Follow these rules:

- Compare probabilities against per-action thresholds.
- Require stricter thresholds for actions that you cannot undo.
- Use a `bool` applicability check with `choice` questions, because `choice` always selects one option.

`decide()` does not cache results. If necessary, cache them yourself.

### Input validation and credential screening

`decide()` validates and snapshots the request before calling any model so later caller mutations cannot alter an in-flight call. It rejects immediately with `DecisionRequestError` (`code: "invalid-request"`) if any of the following conditions apply:

- `state` is empty, an array, cyclic, contains `NaN` or `Infinity`, or contains non-plain objects (such as `Date`, `Map`, or class instances).
- `questions` is empty. Or it has blank or whitespace-only question IDs or option keys, or blank instructions or criteria descriptions. Or it defines a `score` question with fewer than two levels.
- `instructions` is blank when supplied, `deadline` is not a positive safe integer, or `model` is `"auto"`, empty, or has leading or trailing whitespace.
- `state` contains a credential (`reason: "credential-in-state"`). This is a known environment credential, a `Bearer` token, or a Privacy-Enhanced Mail (PEM) private key. It can also be a `sk-` / `ghp_` / `github_pat_` key pattern, or a credential configured in `modelRegistry`.

If `modelRegistry.containsConfiguredCredential()` throws during screening, `decide()` rejects with `DecisionProviderError` (`detail: "configured-credential screening failed before any model was asked"`).

<Warning>
`generateStructuredOutput()` does not run automatic credential screening. Always strip secrets from `state` and `instructions` yourself before calling `generateStructuredOutput()`.
</Warning>

### Errors {#errors}

Every failure from `decide()` rejects with a `DecisionError` (except caller cancellation, which rejects with `signal.reason`). Branch on the error class, type guard, or `code`—never on message text.

Every `DecisionError` exposes `code`, `hint`, `retryable`, `cause`, and `fields()` (returning the JSON-safe structured fields for that subclass). Use these helpers:

- Across process boundaries, use `isDecisionError(error)` and the per-class guards.
- To walk a `cause` chain, use `findDecisionError(error)` or `isRetryableDecisionError(error)`.
- To send errors across processes, use `serializeDecisionError()`, `parseSerializedDecisionError()`, and `rehydrateDecisionError()`. `parseSerializedDecisionError()` returns `undefined` for malformed payloads.

The following table lists every `DecisionError` subclass and code:

| Class | `code` | When | Fields (`error.fields()`) | What to do |
| --- | --- | --- | --- | --- |
| `DecisionConfigError` | `invalid-setting` | `decisionModel` has an invalid format (wrong type, surrounding whitespace, missing `provider/model`), or an SDK or RPC setter received an invalid `scope` or `persist` value. | `source` (`"settings" \| "sdk" \| "rpc"`), `field`, optional `scope` (`"global" \| "project"`) | Set an exact classifier `provider/model` ID or `""` to unset it. |
| `DecisionRequestError` | `invalid-request` | Invalid `state`, credential in `state`, malformed `questions`, blank `instructions`, invalid `deadline`, or invalid `model`. | `field`, `reason` | Fix the request; Atomic sent no provider call. |
| `DecisionModelUnavailableError` | `model-unavailable` | `decisionModel` is unset (`not-configured`), names a model that is not a registered classifier (`not-in-catalog`), no chat model is active (`no-chat-model`), the request requires probabilities from a chat model (`no-probabilities`), or the host provides no decision model or registry (`host-unsupported`). | `reason`, optional `model` | Choose a registered classifier in `/settings`, or set it with `setDecisionModel()`. |
| `DecisionTimeoutError` | `timeout` | The wall-clock deadline expired. | `timeoutMs`, `elapsedMs`, `phase`, `attempts` | Retry, or raise `deadline` or `timeoutMs`. `retryable` is `true`. |
| `DecisionOutputError` | `invalid-output` | The model responded, but output failed schema validation after repairs. | `model`, `detail` | Clarify questions or pick another model. |
| `DecisionProviderError` | `provider-failure` | The provider request failed, or credential screening threw an error. | `model`, `providerStatus`, `providerCode`, `retryAfterMs`, `detail` | `retryable` is `true` only when `providerCode` is `"rate_limit_exceeded"` or `"insufficient_quota"`; otherwise check provider status and authentication. |

A provider can report a throttle or exhausted quota, and give retry advice. Then `DecisionProviderError` keeps that delay as `retryAfterMs`, in milliseconds, also if it is larger than the retry limit. For an exhausted quota, wait for a reset, add credit to the account, or change providers. Do not retry immediately.

<Note>
Atomic does not read the old `routerModel` setting. Use `decisionModel` instead. `DecisionConfigError` still recognizes the legacy decode-only code `"renamed-setting"` when rehydrating serialized errors from older processes. See [decisionModel](/settings#decisionmodel).
</Note>

The following example catches `DecisionError` failures and branches on `error.code`:

```typescript
import {
  decide,
  isDecisionError,
  isDecisionProviderError,
  isDecisionTimeoutError,
} from "@bastani/atomic";

try {
  const result = await decide({
    settings,
    modelRegistry,
    currentModel,
    state: { message: "Ship it after the tests pass." },
    questions: {
      ready: {
        type: "bool",
        instructions: "Is this an explicit approval to ship?",
        criteria: {
          true: "Explicit approval to proceed.",
          false: "Not an approval or requests changes.",
        },
      },
    },
    deadline: 30_000,
  });
  console.log(result.answers.ready.value, result.source);
} catch (error) {
  if (!isDecisionError(error)) throw error;

  switch (error.code) {
    case "timeout":
      if (isDecisionTimeoutError(error)) {
        console.error(
          `Timed out after ${error.elapsedMs}ms in ${error.phase}.` +
            ` ${error.hint}`,
        );
      }
      break;
    case "provider-failure":
      if (isDecisionProviderError(error) && error.retryable) {
        // retryable is true only for rate_limit_exceeded or insufficient_quota.
        console.error(
          `Retryable provider error (${error.providerCode});` +
            ` wait ${error.retryAfterMs ?? 0}ms.`,
        );
      } else {
        console.error(error.hint);
      }
      break;
    case "model-unavailable":
    case "invalid-setting":
    case "invalid-request":
    case "invalid-output":
      console.error(`${error.code}: ${error.hint}`);
      break;
  }
}
```

## Understand `decisionModel` and `DecisionError` wrapping

`DecisionError` wrapping differs between `decide()`, `generateStructuredOutput()`, and `structured_output`:

- **`decide()`:** Always resolves `decisionModel` (or validates explicit `model`) and wraps every failure into a `DecisionError` subclass (except caller aborts, which reject with `signal.reason`).
- **`generateStructuredOutput()` with `settings` and no explicit `model`:** Resolves `decisionModel` (throwing `DecisionConfigError` or `DecisionModelUnavailableError` immediately if invalid) and wraps inference, output, and provider failures into `DecisionError` subclasses (`DecisionOutputError`, `DecisionProviderError`). Input validation errors still throw plain `Error`.
- **`generateStructuredOutput()` without `settings` or with an explicit `model`:** Ignores `settings` and throws plain `Error` instances on resolution, inference, output, and provider failures.
- **Timeouts:** Always reject with `DecisionTimeoutError` whether or not you pass `settings` or `model`.
- **`structured_output` tool:** Delegates to `generateStructuredOutput()` with session `settings` and `timeoutMs` resolved from the session's `httpIdleTimeoutMs`. When the calling model omits `model`, Atomic starts on `decisionModel`, and wraps inference failures into `DecisionError`. When the calling model gives an explicit `model`, Atomic ignores `settings`, and throws plain `Error` for failures that are not timeouts.

<Warning>
In `generateStructuredOutput()` and the `structured_output` tool, an explicit `model` makes Atomic ignore `settings`. Atomic does not use `decisionModel`. As a result, inference, output, and provider errors throw plain `Error` instances, not `DecisionError` subclasses.

Input validation errors also throw plain `Error`, also when you give `settings`. These errors are invalid `maxTokens`, invalid `state`, blank `instructions`, invalid `currentModel`, invalid `timeoutMs`, or missing `model` and `currentModel`.
</Warning>

### Switch `decisionModel` on a live session

To update `decisionModel` on an active `AgentSession` without restarting or running `/reload`, call `session.setDecisionModel(model, scope?, options?)`:

```typescript
// Persist a registered classifier to global settings
session.setDecisionModel("typesafe/jev-latest", "global");

// Clear the decision model for the active session without writing settings.json
session.setDecisionModel("", undefined, { persist: false });
```

`setDecisionModel()` enforces these rules:

- Pass an exact registered classifier `provider/model` ID (such as `"typesafe/jev-latest"` or `"github-copilot/gpt-6-luna-decisions"`), or `""` to unset it.
- Omit `scope` to update the active layer (project settings if the trusted project already defines `decisionModel`, otherwise global settings), or pass `"global"` or `"project"` explicitly. Pass `{ persist: false }` to update only in-memory session state.
- Invalid formats throw `DecisionConfigError` (`code: "invalid-setting"`) synchronously. Chat models, image models, compactors, and unknown IDs throw `DecisionModelUnavailableError` (`reason: "not-in-catalog"`) synchronously without changing the active setting.
- Remote Procedure Call (RPC) clients can call `set_decision_model` (`client.setDecisionModel(model, scope?, options?)`). It applies the same classifier-only rules. It returns typed `decision_error` payloads that `RpcClient` rehydrates automatically. See [RPC protocol](/rpc/protocol#set_decision_model).

## Select the inference model {#select-the-inference-model}

In `generateStructuredOutput()`, pass an optional exact `provider/model` string (not a `Model` object and not `"auto"`):

- `model`: Primary candidate (chat model or registered classifier such as `typesafe/jev-latest`).
- `fallbackModels`: Ordered list of exact `provider/model` IDs.
- Omit `model` to start on `decisionModel` when you pass `settings`, or on `currentModel` otherwise.
- After `model` and `fallbackModels`, Atomic tries `currentModel` if it has not already been tried.

Image-generation models, wildcard patterns, reasoning suffixes, surrounding whitespace, and unregistered IDs are invalid. When you give an explicit `model`, or omit `settings`, Atomic skips invalid `model` and `fallbackModels` entries. It records each error in `modelAttempts`, and moves to the remaining candidates, also `currentModel`. It fails with the first error only when no candidate resolves. When you omit `model` and pass `settings`, an invalid or unregistered `decisionModel` fails immediately with a [`DecisionError`](#errors) instead of skipping.

### Use choice-compatible schemas with classifiers

Classifiers answer finite Choice schemas: literal unions, enums, booleans, and flat closed objects (`additionalProperties: false`) whose required fields all use those types. Free-form text, unconstrained numbers, arrays, optional fields, and nested objects are not compatible. For those schemas, Atomic skips classifier candidates, records each skip in `modelAttempts`, and moves to chat fallbacks.

Pass the session `modelRegistry` so classifier credentials resolve from its login store (such as `/login typesafe` or `TYPESAFE_API_KEY`). Never copy API keys into `state`.

The following example classifies a message with a classifier primary candidate and a chat model fallback:

```typescript
import { Type } from "@bastani/atomic/typebox";
import {
  generateStructuredOutput,
  ModelRegistry,
  ModelRuntime,
} from "@bastani/atomic";

const modelRuntime = await ModelRuntime.create();
const modelRegistry = new ModelRegistry(modelRuntime);
const currentModel = modelRegistry.getAvailable()[0];
if (!currentModel) {
  throw new Error("Choose a configured chat model before making this request.");
}

const schema = Type.Object(
  {
    category: Type.Union([
      Type.Literal("question"),
      Type.Literal("statement"),
    ]),
  },
  { additionalProperties: false },
);

const result = await generateStructuredOutput({
  model: "typesafe/jev-latest",
  fallbackModels: [`${currentModel.provider}/${currentModel.id}`],
  currentModel,
  modelRegistry,
  schema,
  instructions:
    "Classify whether the message asks a question or makes a statement.",
  state: { message: "What time does the train leave?" },
});

console.log(result.value.category, result.model);
```

Expected output:

```text
question typesafe/jev-latest
```

`result.value` holds the schema-validated result, `result.model` identifies the candidate that answered, and `result.modelAttempts` records skipped and failed candidates when a fallback chain ran. `result.usage` reports chat token usage when a chat candidate produces the result (the classifier operation reports classifier billing separately). A schema-valid result does not guarantee policy compliance, so verify the result against your own rules before acting.

The `structured_output` tool accepts required `instructions`, non-empty named `state`, and optional `model` and `fallbackModels` from the calling model. `createStructuredOutputTool({ schema })` fixes the output schema; the calling model cannot override the deadline (set it with `timeoutMs`). See [Structured output final results](/sdk/reference#structured-output-final-results).

## Prepare a decision

Put the task criteria in `instructions` and all relevant facts, constraints, and text snippets in named `state` fields. File paths and URLs identify sources, but do not substitute for their contents. Exclude secrets from both `state` and `instructions`.

For `generateStructuredOutput()`, supply `instructions`, `state`, and `schema` (prefer `{ additionalProperties: false }` on object schemas). Keep numeric thresholds in application code, and add an explicit abstention option when no choice might fit.

## Provider behavior and limits {#provider-behavior-and-limits}

The following table compares how chat models and classifiers run structured decisions:

| Behavior | Chat models | Classifiers (for example [TypeSafe Jev](/providers#typesafe-jev)) |
| --- | --- | --- |
| **Schema support** | Any valid JSON Schema | Finite Choice schemas only (skipped otherwise) |
| **Execution mechanism** | One internal result tool matching `schema`, strict sampling where supported, validated without coercion or key stripping | One `classify` call with `state` and derived choice questions (no trimming of `state`) |
| **Repair loop** | Up to three repair attempts (one initial attempt plus three repairs) for prose-only replies, extra tool calls, truncated output, or invalid payloads | No repair loop; invalid or rejected requests advance directly to the next fallback candidate |
| **Transport and retries** | HTTP and Server-Sent Events (SSE) only (no WebSocket fallback; Anthropic server-side fallbacks disabled); transient transport errors follow `retry` (default `{ enabled: true, maxRetries: 3, baseDelayMs: 2000 }`) | Provider `classify` implementation owns transport retries within the shared abort signal and retry limit |
| **Probabilities and confidence** | Not returned | Returned on `decide()` answers; advisory and never reject an otherwise valid option |

### Optional fields and `null` placeholders

Use `Type.Optional(...)` for fields the model can omit. A strict chat provider can encode an omitted optional field as `null`. If the property schema rejects `null`, Atomic removes that `null` placeholder. This also applies in nested objects and array items. Allow `null` explicitly in the schema if `null` is a valid answer. Always set `additionalProperties: false` on closed objects.

## Cancellation and failures {#cancellation-and-failures}

One wall-clock deadline covers the entire call: credential screening, every repair attempt, transport retry, and fallback candidate combined.

### Deadlines and timeouts

Configure the wall-clock limit with `deadline` (in `decide()`) or `timeoutMs` (in `generateStructuredOutput()` and `createStructuredOutputTool()`) as a positive safe integer in milliseconds. Atomic checks the deadline before every retry so overdue backoffs never start another request.

Default deadlines depend on the entry point:

- **`decide()` and `structured_output`:** Read `httpIdleTimeoutMs` from settings or session first, then fall back to 10 minutes (`600_000` ms).
- **Standalone `generateStructuredOutput()`:** Defaults directly to 10 minutes (`600_000` ms) and does not read `settings.getHttpIdleTimeoutMs()`. Pass `timeoutMs` explicitly to override it.
- **Disabled idle timeout:** Setting `httpIdleTimeoutMs` to `0` (`"disabled"`) uses a default decision deadline of `2,147,483,647` ms (about 24.8 days). An explicit deadline can be longer.

When a deadline expires, Atomic aborts the in-flight request, also if the provider ignores abort signals. It rejects with `DecisionTimeoutError`, with `timeoutMs`, `elapsedMs`, `phase`, `hint`, and per-attempt timings. An example of timings is `Attempts: 1) stopReason=stop 25m02s; 2) still generating 4m58s.` Timeouts are final and never trigger further repairs or fallbacks.

### Caller cancellation (`AbortSignal`)

Pass an `AbortSignal` (such as `AbortSignal.timeout(ms)`) to cancel sooner. Cancellation stops the in-flight request immediately and halts the fallback chain:

- **`decide()`** rejects with `signal.reason`.
- **`generateStructuredOutput()`** replaces non-timeout caller aborts with a plain `Error("Structured output cancelled; no decision was accepted.")` (discarding custom `signal.reason`).

### Output token cap and error hygiene

`generateStructuredOutput()` sets no default output token cap. Pass optional `maxTokens` as a positive safe integer up to `2,147,483,647` to cap output below the model's limit. Provider errors report static reasons without raw response bodies or credentials. Classifier failures and chat provider errors move to the next fallback candidate. Ordinary chat text without a valid tool call gets a maximum of three repair attempts before Atomic moves to the next candidate.

## Troubleshoot structured decisions {#troubleshooting}

Use the following table to resolve common decision errors:

| Error or symptom | Cause | Fix |
| --- | --- | --- |
| `DecisionModelUnavailableError` (`reason: "not-configured"`) | `decisionModel` is unset and you did not pass `model` to `decide()`. | Configure a classifier in `/settings`, call `session.setDecisionModel()`, or pass `model` on the request. |
| `DecisionModelUnavailableError` (`reason: "not-in-catalog"`) | `decisionModel` or `setDecisionModel()` named a chat model, image model, compactor, or unknown ID. | Pass an exact registered classifier `provider/model` ID (such as `typesafe/jev-latest`). |
| `DecisionRequestError` (`reason: "credential-in-state"`) | `state` matched a secret pattern or configured provider credential. | Strip API keys, bearer tokens, and PEM keys from `state` before calling `decide()`. |
| `generateStructuredOutput()` throws plain `Error` instead of `DecisionError` | You passed an explicit `model` or omitted `settings`. | Omit `model` and pass `settings` if you want `DecisionError` wrapping, or handle plain `Error` for explicit-model calls. |
| Classifier skipped in `result.modelAttempts` | The schema uses arrays, nested objects, optional fields, or free-form strings. | Use a flat closed Choice schema (`additionalProperties: false`) for classifiers, or rely on chat fallbacks. |

## Next steps

<Columns cols={2}>
  <Card title="Use the TypeScript SDK" href="/sdk">
    Create sessions, manage lifecycle events, and integrate decisions into full agent hosts.
  </Card>
  <Card title="SDK API reference" href="/sdk/reference#structured-output-final-results">
    Find `createStructuredOutputTool()` and full structured-output options.
  </Card>
  <Card title="Providers" href="/providers#typesafe-jev">
    Configure classifier providers such as TypeSafe Jev and Gemini Decisions.
  </Card>
  <Card title="Settings" href="/settings#decisionmodel">
    Configure `decisionModel`, `httpIdleTimeoutMs`, and retry policies in `settings.json`.
  </Card>
</Columns>
