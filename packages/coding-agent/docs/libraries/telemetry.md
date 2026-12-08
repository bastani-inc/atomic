---
title: "@bastani/atomic-telemetry"
sidebarTitle: "@bastani/atomic-telemetry"
description: "Instrument spans, metrics, and trace propagation using vendor-neutral contracts, typed schemas, trace rendering, and a conformance suite."
---

Use `@bastani/atomic-telemetry` to add tracing, metrics, and cross-process trace propagation to TypeScript libraries and apps without tying your code to a specific observability vendor. The package ships no exporter and sends nothing on its own; you pass an adapter for OpenTelemetry, Sentry, logs, or your own observability store.

This page covers recording spans, propagating trace context, recording metrics, defining compile-time typed schemas, rendering trace trees, and testing custom adapters. For all published packages, see [Standalone libraries](/libraries).

## Before you begin

Make sure that you have Node.js 24.20 or later. The root package is also runtime-neutral, and runs in Bun, browsers, and workers. `@bastani/atomic-telemetry/testing` uses the assertion APIs of Node. Inside an Atomic extension, you can import `@bastani/atomic-telemetry` without installing it.

## Install the package

Install `@bastani/atomic-telemetry` with npm:

```bash
npm install @bastani/atomic-telemetry
```

## Record and render your first trace

The following example instruments an async function with `TelemetryContext.startSpan()`, records a trace in memory with `InMemoryTelemetryContext`, and renders the trace tree with `renderTrace()`:

```typescript
import {
  InMemoryTelemetryContext,
  NOOP_TELEMETRY_CONTEXT,
  type TelemetryContext,
} from "@bastani/atomic-telemetry";
import { renderTrace } from "@bastani/atomic-telemetry/render";

const accounts = new Map<string, { id: string; plan: string }>([
  ["acct-1", { id: "acct-1", plan: "pro" }],
]);

async function loadAccount(
  accountId: string,
  telemetry: TelemetryContext = NOOP_TELEMETRY_CONTEXT,
) {
  return telemetry.startSpan(
    {
      name: "example.account.load",
      attributes: { "example.account.id": accountId },
    },
    async (span) => {
      const account = accounts.get(accountId);
      span.setAttributes({ "example.account.found": account !== undefined });
      return account;
    },
  );
}

const recorder = new InMemoryTelemetryContext();
await loadAccount("acct-1", recorder);

const { traces } = await recorder.findTraces();
if (traces[0]) console.log(renderTrace(traces[0].spans));
```

Confirm that running the preceding example prints the recorded span, its attributes, and its duration in milliseconds:

```text
example.account.load example.account.id="acct-1" example.account.found=true (0.042ms)
```

## Telemetry concepts

The following table defines the core concepts used across `@bastani/atomic-telemetry`:

| Concept | Meaning |
| --- | --- |
| **Span** | A timed record of one operation that starts before the work and settles when the callback finishes. |
| **Parent and child spans** | Nested operations that form a tree showing where time was spent. |
| **Attribute** | A named fact attached to a span or event, such as `provider: "openai"` or `cache.hit: true`. |
| **Event** | A point-in-time occurrence inside a span (such as `retry.scheduled`), optionally carrying its own attributes. |
| **Status** | The final outcome: `ok` or `error` (optionally with an error `name` and `message`). |
| **Context** | An explicit handle identifying where new child spans attach in the span tree, with zero ambient global state. |

The following diagram shows how spans, attributes, events, and status relate:

```text
example.account.load                         span
├─ attributes: account.id=123, found=true    facts about the span
├─ event: example.cache.lookup               occurrence during the span
│  └─ attribute: cache.hit=false             fact about the event
└─ status: ok                                final outcome
```

## Record nested spans and statuses

`TelemetryContext.startSpan()` starts a span around a callback and passes a `TelemetrySpan` to it. Because `TelemetrySpan` extends `TelemetryContext`, you pass that span directly to child calls to nest spans explicitly without ambient globals:

```typescript
async function runRequest(telemetryContext: TelemetryContext) {
  return telemetryContext.startSpan(
    { name: "example.parent" },
    async (parentSpan) => {
      return parentSpan.startSpan(
        { name: "example.child" },
        async (childSpan) => {
          childSpan.addEvent("example.cache.lookup", {
            "example.cache.hit": true,
          });
          return performWork();
        },
      );
    },
  );
}
```

There is no public `end()` method. `startSpan()` settles the span automatically when the callback returns, resolves, throws, or rejects. Contexts can expose optional `metrics?: TelemetryMetrics` and `propagation?: TelemetryPropagation` capabilities, which child spans and extracted parents inherit.

For expected failures that return normally instead of throwing, call `span.setStatus()` explicitly before returning:

```typescript
async function saveRecord(telemetryContext: TelemetryContext) {
  return telemetryContext.startSpan({ name: "example.save" }, async (span) => {
    const result = await save();
    if (!result.ok) {
      span.setStatus({
        status: "error",
        error: { name: "SaveError", message: result.reason },
      });
    }
    return result;
  });
}
```

## Propagate traces and link spans

Expose optional cross-process trace propagation on `context.propagation`:

```typescript
interface TelemetryPropagation {
  inject(context: TelemetryContext): TelemetryCarrier | undefined;
  extract(carrier: TelemetryCarrier | undefined): TelemetryContext;
}

type TelemetryCarrier = Record<string, string>;
```

Carriers are opaque JSON-safe string maps (for example, World Wide Web Consortium (W3C) `traceparent` and `tracestate` headers). Send only the serialized carrier across processes or networks, never a `TelemetryContext` or `TelemetrySpan`. Because `InMemoryTelemetryContext` also implements `TelemetryPropagation`, you can call `inject()` and `extract()` on it directly or through `.propagation`:

```typescript
const caller = new InMemoryTelemetryContext();
const receiver = new InMemoryTelemetryContext();

await caller.startSpan({ name: "rpc.client" }, async (span) => {
  const wire = JSON.stringify(caller.inject(span));
  await receiver
    .extract(JSON.parse(wire))
    .startSpan({ name: "rpc.server" }, (serverSpan) =>
      handleRequest(serverSpan),
    );
});
```

`inject()` returns a detached carrier, or `undefined` for roots, no-op contexts, and unsupported contexts. `extract()` returns a receiver-owned parent context, falling back to the adapter's root context for absent or unrecognized carriers. `NOOP_TELEMETRY_PROPAGATION` returns `undefined` from `inject()` and `NOOP_TELEMETRY_CONTEXT` from `extract()`.

To relate spans across separate traces or triggers without a change to parent-child nesting, give `links` in `SpanOptions` at creation. Or call `span.addLink()` while the span is active:

```typescript
await telemetry.startSpan(
  {
    name: "activation",
    links: [{ context: firstGetter, attributes: { reason: "trigger" } }],
  },
  async (activation) => {
    laterGetter.addLink({ context: activation });
    await activate();
  },
);
```

Settled spans remain valid targets for `addLink()` and `inject()`; calling `addLink()` on a settled source span is a no-op.

## Record metrics

Expose optional metrics on `context.metrics` so nested code can record measurements without separate setup. Because `InMemoryTelemetryContext` implements `TelemetryMetrics`, you can create counters, up-down counters, and histograms directly on it or on `context.metrics`:

```typescript
import { InMemoryTelemetryContext } from "@bastani/atomic-telemetry";

const telemetry = new InMemoryTelemetryContext();

const bytes = telemetry.counter("network.bytes", {
  description: "Encoded WebSocket bytes",
  unit: "By",
});
bytes.add(256, { direction: "out" });

const active = telemetry.upDownCounter("calls.active");
active.add(1);
active.add(-1);

const duration = telemetry.histogram("call.duration", {
  unit: "ms",
  boundaries: [1, 10, 100, 1000],
});
duration.record(42, { method: "read" });
```

Supply finite numbers and non-negative counter increments (up-down counters and histograms accept signed values). `histogram.record(value, attributes?, context?)` optionally attaches a span exemplar. Keep metric attributes strictly low-cardinality (such as direction, method, or provider—never request IDs, user IDs, prompts, or arbitrary paths).

### Bind typed metric schemas

Declare metrics under `TelemetrySchemaDefinition.metrics` and bind them with `createTypedMetrics()` to enforce metric names, instrument kinds, and low-cardinality attributes at compile time:

```typescript
import {
  createTypedMetrics,
  defineTelemetrySchema,
} from "@bastani/atomic-telemetry";

const schema = defineTelemetrySchema({
  version: 1,
  spans: {},
  metrics: {
    "network.bytes": {
      kind: "counter",
      description: "Encoded bytes",
      unit: "By",
      attributes: {
        direction: {
          type: "string",
          required: true,
          values: ["in", "out"],
          description: "Direction",
          cardinality: "low",
        },
      },
    },
  },
} as const);

const metrics = createTypedMetrics(telemetry, [schema]);
metrics.counter("network.bytes").add(encodedSize, { direction: "out" });
```

Only `kind: "histogram"` accepts `boundaries`, and metric attributes reject `cardinality: "high"`. `InMemoryTelemetryContext.getMetrics()` returns detached `RecordedTelemetryMeasurement` entries in recording order (unbounded in memory).

## Define typed span schemas

Use `defineTelemetrySchema()` to declare a closed, JSON-serializable vocabulary of spans and events, and bind it to a context with `createTypedSpanStarter()`:

```typescript
import {
  createTypedSpanStarter,
  defineTelemetrySchema,
} from "@bastani/atomic-telemetry";

export const EXAMPLE_TELEMETRY_SCHEMA = defineTelemetrySchema({
  version: 1,
  spans: {
    "example.read": {
      description: "Read one resource",
      parents: { kind: "any" },
      startAttributes: {
        "example.resource": {
          type: "string",
          required: true,
          values: ["account", "project"],
          description: "Resource kind",
        },
      },
      endAttributes: {
        "example.item_count": {
          type: "number",
          description: "Number of returned items",
        },
      },
      events: {
        "example.cache": {
          description: "Cache lookup result",
          attributes: {
            "example.cache.hit": {
              type: "boolean",
              required: true,
              description: "Whether the cache contained the resource",
            },
          },
        },
      },
      status: {
        default: "ok",
        errorWhen: "The read throws or returns an error result",
      },
    },
  },
} as const);

const startSpan = createTypedSpanStarter(telemetryContext, [
  EXAMPLE_TELEMETRY_SCHEMA,
]);

await startSpan(
  "example.read",
  { "example.resource": "account" },
  async (span, startChildSpan) => {
    span.addEvent("example.cache", { "example.cache.hit": true });
    const accounts = await readAccounts();
    span.setAttributes({ "example.item_count": accounts.length });

    await startChildSpan(
      "example.read",
      { "example.resource": "project" },
      async (childSpan) => {
        const projects = await readProjects();
        childSpan.setAttributes({ "example.item_count": projects.length });
      },
    );

    return accounts;
  },
);
```

Always pass the second `attributes` argument to `startSpan()` (pass `{}` when `startAttributes` is empty). `createTypedSpanStarter()` accepts multiple schemas (`[SCHEMA_A, SCHEMA_B] as const`) and rejects duplicate span names, missing required attributes, unknown keys, and invalid closed-set values at compile time. `defineTelemetrySchema()` is a typed identity helper that performs no runtime validation.

The following table compares start and completion attributes in a span schema:

| Schema field | How values are recorded | Requiredness |
| --- | --- | --- |
| `startAttributes` | Passed in the `attributes` argument when calling `startSpan()`. | Explicit `required: true` or `required: false`. |
| `endAttributes` | Added later through `span.setAttributes()` while the callback runs. | Always optional (calling zero times is valid). |

Both attribute sets merge into the same span attribute map, where later defined values overwrite earlier ones and the span ignores `undefined` values. Supported attribute types are `string`, `number`, `boolean`, and homogeneous arrays (`string[]`, `number[]`, `boolean[]`). Optional metadata fields are `values`, `elementValues`, `examples`, `sensitive`, and `cardinality` (`"low"` or `"high"`). Descriptive `parents` rules accept `{ kind: "any" }`, `{ kind: "root_or_external" }`, or `{ kind: "spans", spans: [...] }`.

## Query and render stored telemetry

`TelemetryStore` separates reading settled telemetry from recording it; `InMemoryTelemetryContext` and persistent adapters implement it. It provides three query methods:

- **`findTraces(query?)`:** Returns `Promise<{ traces: readonly StoredTrace[]; cursor?: string }>`, ordered newest trace start first. Supports filtering by `name`, inclusive `startMin` and `startMax`, `errors: true`, scalar `attributes`, `limit` (default `20`), and opaque `cursor`.
- **`getTrace(traceId)`:** Returns `Promise<StoredTrace | undefined>`.
- **`findMetrics({ name, startMin?, startMax?, attributes? })`:** Returns `Promise<readonly StoredMetric[]>`, where each item has `{ intervalMs, name, kind, unit?, attributes, count, sum, min, max }`.

Queries return settled spans only. Each `StoredSpan` records `{ id, traceId, parentId?, name, startedMs, endedMs, attributes, events: [{ name, timeMs, attributes }], links: [{ traceId, spanId, attributes? }], status }` with monotonic durations anchored to epoch milliseconds through `telemetryNow()`.

Use `renderTrace()` from `@bastani/atomic-telemetry/render` to format stored spans into an indented chronological tree:

```typescript
import { renderTrace } from "@bastani/atomic-telemetry/render";

const page = await recorder.findTraces({ errors: true, limit: 10 });
for (const trace of page.traces) {
  console.log(renderTrace(trace.spans));
}
```

## Built-in contexts and adapter contract

The package ships two ready-to-use `TelemetryContext` implementations:

- **`NOOP_TELEMETRY_CONTEXT`:** Shared passive default when telemetry is off. Invokes callbacks synchronously, preserves return values and rejections (converting synchronous throws to rejected promises), exposes `NOOP_TELEMETRY_METRICS` and `NOOP_TELEMETRY_PROPAGATION`, and retains nothing.
- **`InMemoryTelemetryContext`:** Process-local reference adapter for tests and diagnostics with deterministic IDs, JSON-safe cross-process carriers, unbounded in-memory recording, `getSpans()`, `getMetrics()`, and `TelemetryStore` queries. Create a fresh instance per test or recording scope.

### Build a custom adapter

Custom adapters implement `TelemetryContext` to bridge spans and metrics to your observability tool. Typed inputs are trusted, so adapters do not need to validate inputs or suppress exporter errors. Every adapter must satisfy these behaviors:

- Create a child span and invoke the callback synchronously, exactly once.
- Preserve return values and rejections, converting synchronous throws into rejected promises with the same error.
- Keep the span open until any returned promise settles; mark normal completion `ok` and throws or rejections `error` unless the callback called `setStatus()`.
- Make `setStatus()` last-write-wins, merge `setAttributes()` (later defined values replace earlier ones; ignore `undefined` values), keep recording methods synchronous, and ignore calls after settlement.
- Propagate optional `metrics` and `propagation` capabilities onto child spans, extracted parents, and inert fallback spans.

### Verify an adapter with conformance tests {#adapter-conformance}

`@bastani/atomic-telemetry/testing` exports `createTelemetryAdapterConformance()`, a runner-independent suite. It checks these items:

- Capability identity, and synchronous single invocation.
- Return and rejection preservation, and status rules.
- Attribute merging, event ordering, and post-settlement inertness.
- Nested and concurrent parentage, and span links.
- Optional propagation and metrics behavior.

The following example runs the conformance suite in Vitest:

```typescript
import {
  createTelemetryAdapterConformance,
  type TelemetryAdapterFixture,
} from "@bastani/atomic-telemetry/testing";
import { describe, it } from "vitest";

const conformance = createTelemetryAdapterConformance(async () => {
  const adapter = createMyTelemetryAdapter();
  return {
    context: adapter.context,
    getSpans: async () => adapter.normalizedSpans(),
    async [Symbol.asyncDispose]() {
      await adapter.close();
    },
  } satisfies TelemetryAdapterFixture;
});

for (const group of new Set(conformance.map((testCase) => testCase.group))) {
  describe(group, () => {
    for (const testCase of conformance.filter(
      (candidate) => candidate.group === group,
    )) {
      it(testCase.name, () => testCase.run());
    }
  });
}
```

## Use with `@bastani/atomic-ai`

Pass a parent `TelemetryContext` to [`@bastani/atomic-ai`](/libraries/ai) in request options through `telemetryContext`:

```typescript
import { InMemoryTelemetryContext } from "@bastani/atomic-telemetry";

const telemetry = new InMemoryTelemetryContext();
await models.completeSimple(model, context, { telemetryContext: telemetry });
```

## Security and portability

<Warning>
Telemetry is diagnostic data, not durable app state. Never save a `TelemetryContext`, `TelemetrySpan`, or vendor trace object in records, messages, or snapshots. Never record prompts, completions, tool arguments or output, file contents, credentials, or raw headers, unless your schema and data policy explicitly permit them.
</Warning>

You can send an injected `TelemetryCarrier` across a network or process boundary and store it as optional diagnostic correlation data. `@bastani/atomic-telemetry` uses no `AsyncLocalStorage` or runtime-specific globals, so the root package runs in Node.js, Bun, browsers, and workers (individual adapters own their own runtime compatibility).

## API reference

The following table summarizes core exports from `@bastani/atomic-telemetry`:

| Export | Purpose |
| --- | --- |
| `TelemetryContext`, `TelemetrySpan` | Callback-managed span starter and active span handle. |
| `SpanOptions`, `SpanLink`, `SpanAttributes`, `AttributeValue`, `SpanStatus` | Core span creation and recording types. |
| `TelemetryCarrier`, `TelemetryPropagation` | Cross-process opaque carrier and `inject`/`extract` contract. |
| `TelemetryMetrics`, `TelemetryCounter`, `TelemetryUpDownCounter`, `TelemetryHistogram` | Metric instrument factories and recorders. |
| `InstrumentOptions`, `HistogramOptions`, `RecordedTelemetryMeasurement` | Metric metadata, histogram bucket hints, and captured measurement snapshots. |
| `NOOP_TELEMETRY_CONTEXT`, `NOOP_TELEMETRY_METRICS`, `NOOP_TELEMETRY_PROPAGATION` | Shared passive no-op implementations. |
| `InMemoryTelemetryContext` | Deterministic in-memory reference adapter. |
| `RecordedTelemetrySpan`, `RecordedTelemetryEvent`, `RecordedTelemetryLink` | Normalized captured span snapshots. |
| `TelemetryStore`, `StoredSpan`, `StoredTrace`, `StoredMetric`, `TraceQuery`, `MetricQuery` | Vendor-independent settled trace and metric query API. |
| `telemetryNow()` | Gets monotonic-anchored wall-clock milliseconds since the epoch, used by `StoredSpan`. |

The following table lists the subpath entry points and their exports:

| Subpath | Exports |
| --- | --- |
| `@bastani/atomic-telemetry/render` | `renderTrace()` — formats `StoredSpan[]` into an indented chronological trace tree. |
| `@bastani/atomic-telemetry/testing` | `createTelemetryAdapterConformance()` — creates runner-independent adapter conformance test cases; `TelemetryAdapterFixture`, `TelemetryAdapterFixtureFactory`, `TelemetryAdapterConformanceCase`. |

The following table lists the primary schema helpers and types:

| Export | Purpose |
| --- | --- |
| `defineTelemetrySchema()` | Returns the given serializable schema definition unchanged with literal type inference. |
| `createTypedSpanStarter()` | Creates a span starter bound to a parent context and one or more span schemas. |
| `createTypedMetrics()`, `TypedTelemetryMetrics` | Creates typed metric helpers bound to schema names, kinds, metadata, and attributes. |
| `TelemetrySchemaDefinition`, `TelemetrySpanDefinition`, `TelemetryMetricDefinition` | Top-level schema, span, and metric definition shapes. |
| `SchemaTelemetrySpan`, `SchemaTelemetryCounter`, `SchemaTelemetryHistogram` | Schema-constrained span and metric views. |
| `TypedSpanStarter` | Exact span starter type with recursively child-bound callbacks. |

<Accordion title="TypeScript inference utility types">
The following table lists the TypeScript inference utility types exported from `@bastani/atomic-telemetry`:

| Export | Purpose |
| --- | --- |
| `TelemetryAttributeType` | Supported scalar and array attribute type names. |
| `TelemetryAttributeMetadata` | Description, sensitivity, and cardinality metadata. |
| `TelemetryAttributeDefinition` | Attribute type, allowed values, examples, and metadata. |
| `TelemetryStartAttributeDefinition` | Start attribute definition with requiredness. |
| `TelemetryEventAttributeDefinition` | Event attribute definition with requiredness. |
| `TelemetryMetricAttributeDefinition` | Low-cardinality metric attribute definition. |
| `TelemetryEventDefinition` | Event description and attribute definitions. |
| `TelemetryParentDefinition` | Open, external-root, or finite schema-parent rule. |
| `TelemetrySchemaSpanName` | Union of declared span names. |
| `TelemetrySchemaSpanStartAttributes` | Exact inferred start attributes for one span. |
| `TelemetrySchemaSpanEndAttributes` | Optional inferred end attributes for one span. |
| `TelemetrySchemaSpanEventName` | Union of events declared by one span. |
| `TelemetrySchemaSpanEventAttributes` | Exact inferred attributes for one event. |
| `TelemetrySchemaSpanUnion` | Discriminated union of all spans in a schema. |
| `InferStartAttributes` | Required and optional values inferred from start definitions. |
| `InferOptionalAttributes` | Optional values inferred from end definitions. |
| `InferEventAttributes` | Required and optional values inferred from event definitions. |
| `InferRequiredAndOptionalAttributes` | Shared inference utility for definitions with requiredness. |
| `ExactTelemetryAttributes` | Rejects keys outside an expected attribute set. |
</Accordion>

## Troubleshoot `@bastani/atomic-telemetry` {#troubleshooting}

The following table covers common instrumentation issues:

| Symptom | Cause | How to fix |
| --- | --- | --- |
| `span.setAttributes()`, `addEvent()`, or `addLink()` has no effect | The span already settled when its `startSpan()` callback resolved, returned, or threw. | Record attributes, events, and links before the callback returns, or `await` async work inside the callback. |
| `findTraces()` returns empty results even though spans ran | The span is still running, or you queried a different `InMemoryTelemetryContext` instance. | Await the `startSpan()` promise before calling `findTraces()`, and pass the same recorder instance to your code. |
| TypeScript rejects `createTypedSpanStarter()` or `createTypedMetrics()` schemas | Two schemas in the tuple declare the same span or metric name, or a metric attribute uses `cardinality: "high"`. | Make span and metric names unique across composed schemas, and restrict metric attributes to `cardinality: "low"`. |
| Custom adapter fails conformance tests on synchronous throws | `startSpan()` threw synchronously instead of returning a rejected promise. | Wrap callback execution in an `async` function or `try`/`catch` that rejects the returned promise with the same error. |

## Next steps

- Pass a `TelemetryContext` to LLM requests in [`@bastani/atomic-ai`](/libraries/ai).
- Explore Atomic's other packages in [Standalone libraries](/libraries).
