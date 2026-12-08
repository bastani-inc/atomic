---
title: "@bastani/atomic-schema"
sidebarTitle: "@bastani/atomic-schema"
description: "Build and validate JSON Schema drafts 2020-12 and 7 without eval, with zero runtime dependencies and optional coercion."
---

Use `@bastani/atomic-schema` to define typed JSON Schemas and validate untrusted data without `eval` or runtime code generation. Each schema compiles once into plain JavaScript closures, so validation runs under a strict Content Security Policy (CSP) with zero runtime dependencies.

Atomic uses `@bastani/atomic-schema` internally to validate tool arguments. To define tool schemas inside an Atomic extension (where `@bastani/atomic-schema` is provided automatically), see [Tool parameter schemas](/extensions#tool-parameter-schemas). For all published libraries, see [Standalone libraries](/libraries).

## Before you begin

Make sure you have Node.js 24.20 or later. Inside an Atomic extension, you can import `@bastani/atomic-schema` without installing it.

## Install the package

Install `@bastani/atomic-schema` with npm:

```bash
npm install @bastani/atomic-schema
```

## Build and validate a schema

Builders return plain JSON Schema objects typed with the values they accept, and compiled checks narrow unknown values to that TypeScript type. The following example defines a `Read` schema, compiles it, checks a valid input, and inspects errors on an invalid input:

```typescript
import {
  compile,
  int,
  obj,
  oneOf,
  opt,
  type Static,
  str,
} from "@bastani/atomic-schema";

const Read = obj({
  path: str({ description: "Path to the file", minLength: 1 }),
  offset: opt(int({ minimum: 1 })),
  mode: oneOf(["text", "binary"]),
});
// Inferred type: { path: string; mode: "text" | "binary"; offset?: number }
type Read = Static<typeof Read>;

const read = compile(Read);
const value: unknown = { path: "README.md", mode: "text" };
if (read.check(value)) {
  console.log(value.path); // narrowed to Read
}

console.log(read.errors({ offset: 0, extra: true }));
```

Confirm that running the preceding script prints the valid path followed by structured JSON Pointer errors:

```text
README.md
[
  { path: "/path", keyword: "required", message: "missing" },
  { path: "/mode", keyword: "required", message: "missing" },
  { path: "/offset", keyword: "minimum", message: "expected >= 1" },
  { path: "/extra", keyword: "additionalProperties", message: "unknown field" }
]
```

`Read` is a plain JSON Schema object (`{ type: "object", properties: {...}, required: ["path", "mode"], additionalProperties: false }`), ready for tool definitions or `JSON.stringify()`. `compile(schema, options?)` accepts any JSON Schema object (built or handwritten), never mutates it (so frozen schemas work), and returns a `Validator<T>` (or `CoercingValidator<T>` when `coerce: true`). It throws an `Error` if the schema is malformed or contains a dangling `$ref` while `unresolvedRefs` is `"throw"`.

A compiled `Validator<T>` exposes three methods:

- **`check(value)`:** Checks whether `value` satisfies the schema and narrows its TypeScript type to `T`. It is a standalone function and stays allocation-free for most schemas.
- **`errors(value)`:** Returns `ValidationError[]` (`{ path, keyword, message }`), or `[]` when `value` is valid. The explainer builds lazily on the first failure, so passing inputs pay no overhead.
- **`validate(value)`:** Returns `ParseResult<T>` (`{ ok: true; value: T } | { ok: false; errors: ValidationError[] }`) without modifying the input.

## Schema builders

The following table lists every builder exported from `@bastani/atomic-schema`, the JSON Schema it produces, and its inferred TypeScript type:

| Builder | Generated schema | Inferred type |
| --- | --- | --- |
| `str({ minLength, maxLength, pattern, format })` | `{ type: "string", ... }` | `string` |
| `num({ minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf })`, `int(...)` | `{ type: "number" }`, `{ type: "integer" }` | `number` |
| `bool()`, `nul()`, `unknown()` | `{ type: "boolean" }`, `{ type: "null" }`, `{}` | `boolean`, `null`, `unknown` |
| `lit(value)` | `{ const: value }` | Literal type of `value` |
| `oneOf(["a", "b"])` | `{ enum: ["a", "b"] }` | `"a" \| "b"` |
| `obj({ a: str(), b: opt(num()) }, { open })` | Closed object (`additionalProperties: false`); `open: true` omits `additionalProperties` | `{ a: string; b?: number }` |
| `arr(items, { minItems, maxItems, uniqueItems })` | `{ type: "array", items }` | `T[]` |
| `tuple([str(), num()])` | `prefixItems`, `items: false`, `minItems` equal to tuple length | `[string, number]` |
| `map(value)` | `{ type: "object", additionalProperties: value }` | `Record<string, T>` |
| `union([...])` | `{ anyOf: [...] }` | Union of branch types |
| `nullable(schema)` | `{ anyOf: [schema, { type: "null" }] }` | `T \| null` |
| `bytes({ minLength, maxLength })` | `{ type: "bytes", ... }` | `Uint8Array` |
| `bigint({ minimum, maximum, exclusiveMinimum, exclusiveMaximum, multipleOf })` | `{ type: "bigint", ... }` with `bigint` bounds | `bigint` |
| `unsafe<T>(schema)` | `schema` as given (`{}` by default) | `T` (unchecked) |
| `recursive<T>(id, (self) => schema)` | `schema` with `$id: id`; `self` is `{ $ref: id }` | `T` |

Every builder accepts the optional annotation fields `title`, `description`, `examples`, `deprecated`, and `default`.

<Note>
`default` is a schema annotation only. Validation and coercion never insert default values into your data.
</Note>

### Discriminated unions and recursive schemas

Unions of objects tagged by a `lit()` property check only the matching branch and report invalid tag values directly:

```typescript
import { compile, int, lit, obj, str, union } from "@bastani/atomic-schema";

const Block = union([
  obj({ kind: lit("text"), text: str() }),
  obj({ kind: lit("image"), width: int({ minimum: 0 }) }),
]);

console.log(compile(Block).errors({ kind: "video" }));
```

The preceding call reports a direct error on `/kind`:

```text
[{ path: "/kind", keyword: "anyOf", message: 'expected one of ["text","image"]' }]
```

Recursive schemas require an explicit TypeScript type argument and a unique `id` within the root schema:

```typescript
import { arr, obj, recursive, str } from "@bastani/atomic-schema";

type Tree = { name: string; children: Tree[] };
const Tree = recursive<Tree>("Tree", (self) =>
  obj({ name: str(), children: arr(self) }),
);
```

## Configure compile options and formats

Give an optional `CompileOptions` object to `compile()` to do these tasks:

- Select a JSON Schema draft.
- Enable format checks.
- Register external `$ref` documents.
- Handle dangling references.
- Enable coercion.

The following example shows the options:

```typescript
import { compile, num, obj, str } from "@bastani/atomic-schema";
import { formats } from "@bastani/atomic-schema/formats";

const pointSchema = obj({ x: num(), y: num() });
const locationSchema = {
  type: "object",
  properties: {
    id: str({ format: "uuid" }),
    point: { $ref: "https://example.com/point.json" },
  },
  required: ["id", "point"],
};

const validator = compile(locationSchema, {
  draft: "7", // "2020-12" (default) or "7"
  formats, // Checks `format`; omit to treat `format` as an annotation
  schemas: { "https://example.com/point.json": pointSchema },
  // Compiles dangling $ref as false (default: "throw")
  unresolvedRefs: "reject",
  coerce: true, // Enables coerce() and parse()
});
```

Importing `formats` from `@bastani/atomic-schema/formats` provides 21 format checks: `date`, `date-time`, `duration`, `email`, `hostname`, `idn-email`, `idn-hostname`, `ipv4`, `ipv6`, `iri`, `iri-reference`, `json-pointer`, `json-pointer-uri-fragment`, `regex`, `relative-json-pointer`, `time`, `uri`, `uri-reference`, `uri-template`, `url`, and `uuid`. You can also pass your own map of custom `(value: string) => boolean` checks.

When you set `unresolvedRefs: "reject"`, a dangling `$ref` compiles as `false` instead of throwing during `compile()`. Only values reaching that branch fail with `unresolved reference`, which helps when compiling external Model Context Protocol (MCP) tool schemas.

## Use TypeBox schemas

TypeBox 1.x schemas are plain JSON Schema objects and compile directly with `compile()`. Inside Atomic extensions and SDK apps, import `Type` from `@bastani/atomic/typebox`; in standalone apps, import `Type` from `typebox`:

```typescript
// Inside Atomic: import { Type } from "@bastani/atomic/typebox";
import Type from "typebox";
import { compile } from "@bastani/atomic-schema";

const userValidator = compile(
  Type.Object({
    name: Type.String(),
    tags: Type.Array(Type.String()),
  }),
);
```

`Static<S>` infers TypeScript types for TypeBox 1.x schemas without a TypeBox import. It supports these kinds: `String`, `Number`, `Integer`, `Boolean`, `Null`, `Literal`, `Array`, `Object` (with `Type.Optional` and `Type.Readonly`), `Union`, `Record`, `Enum`, `Tuple`, `BigInt`, `Undefined`, `Unsafe`, `Unknown`, and `Any`. Other TypeBox kinds (`Intersect`, `Cyclic`, `Ref`) and unbranded plain JSON Schemas infer as `unknown`.

`@bastani/atomic-schema` supports TypeBox's `BigInt` and `Undefined` schemas (see [Values](#values)). It does not support JavaScript-only TypeBox types (`Function`, `Symbol`), refinements, or codecs because they are not JSON Schema.

## Coerce loosely typed inputs

Pass `{ coerce: true }` to `compile()` to get a `CoercingValidator<T>` with `coerce()` and `parse()`, useful for loosely typed inputs such as model tool-call arguments. Without `coerce: true`, `compile()` exposes neither method and builds no coercion logic; with it, coercion compiles lazily on the first call.

The following example coerces a numeric string and parses an invalid input:

```typescript
const read = compile(Read, { coerce: true });

console.log(read.coerce({ path: "notes.txt", offset: "10", mode: "text" }));

const result = read.parse({ path: "notes.txt", offset: "ten", mode: "text" });
if (result.ok) {
  console.log(result.value.offset); // number
} else {
  console.log(result.errors);
}
```

The preceding example prints the coerced object and the validation error for `"ten"`:

```text
{ path: "notes.txt", offset: 10, mode: "text" }
[{ path: "/offset", keyword: "type", message: "expected integer, got string" }]
```

`coerce(value)` returns the converted value without mutating `value`, copying only changed paths and returning `value` unchanged when nothing changes. `parse(value)` coerces first and then validates, returning `{ ok: true, value }` or `{ ok: false, errors }`.

Coercion runs three passes in order:

1. **Drop optional nulls:** Removes `null` from optional object properties whose schema rejects `null`, under `properties`, `patternProperties`, or `additionalProperties`. Then the property is omitted.
2. **Schema-driven conversion:** Follows these keywords:
   - `$ref`.
   - `const`/`enum`: converts to a matching member.
   - `anyOf`/`oneOf`: keeps a value that is already valid, or selects the first branch conversion that satisfies the full schema.
   - `allOf`: converts through each member in order.

   The following table lists the Pass 2 conversions for each target type:

   | Target type | Accepted conversions (Pass 2) |
   | --- | --- |
   | `string` | Converts numbers and booleans to text; converts `null` to `"null"`. |
   | `number` | Converts numeric strings (`""` → `0`), `"true"`/`"false"`, booleans (`true` → `1`, `false` → `0`), and `null` (`0`). |
   | `integer` | Applies `number` conversion, then truncates toward zero (`"3.5"` and `3.5` → `3`). |
   | `boolean` | Converts `"true"`/`"false"` (case-insensitive), `"1"`/`"0"`, `1`/`0`, and `null` (`false`). |
   | `null` | Converts `"null"`, `"undefined"`, `""`, `"0"`, `0`, and `false`. |
   | `bigint` | Converts integer strings (`"12"`, `"12n"`, `"12.9"` → `12n`), truncated numbers, `"true"`/`"false"`, booleans (`1n`/`0n`), and `null` (`0n`). |
   | `undefined` | Converts `"undefined"`, `"null"`, `""`, `"0"`, `0`, `0n`, `false`, and `null`. |
   | `array` | Wraps a non-array value in a single-item array, then converts each item. Tuples (`prefixItems` or draft-7 `items` arrays) convert items in place without wrapping. |
   | `object` | Converts each property using `properties`, `patternProperties`, or `additionalProperties`. |

3. **Type-array scalar fallback:** Applies to values that Pass 2 did not change, mainly multi-type arrays such as `["integer", "null"]`. It does not change a value that already matches one type in the array. It applies these standard scalar conversions:
   - Numeric strings or booleans to numbers.
   - `"true"`/`"false"`/`1`/`0` to booleans.
   - Numbers or booleans to strings.
   - `""`/`0`/`false` to `null`, and `null` to `""`/`0`/`false`.

When Pass 2 and Pass 3 differ, Pass 2 wins (for example, `null` for a required `string` becomes `"null"`, not `""`). Union branches evaluate in order and reuse recursive `$ref` conversions within a call. Unconvertible values remain unchanged so validation reports them accurately. Coercion leaves items beyond a draft-7 `items` tuple (`additionalItems`) unchanged.

## Values

`@bastani/atomic-schema` handles JavaScript runtime values and extensions with the following rules:

- An optional property set to `undefined` counts as absent. A required property set to `undefined` counts as present; it passes only if its schema accepts `undefined`, and reports as missing otherwise.
- `{ type: "bytes", minLength, maxLength }` matches a `Uint8Array` within those byte-length bounds.
- `{ type: "bigint" }` matches a `bigint`; numeric bounds (`minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`) work with both `number` and `bigint` bounds.
- `{ type: "undefined" }` matches `undefined`.
- `equal(a, b)` tests JSON value equality with the same rules used by `const`, `enum`, and `uniqueItems`.

## Supported keywords

`@bastani/atomic-schema` supports the following JSON Schema keywords:

- Every validation keyword of drafts 2020-12 and 7, including draft 7's `dependencies` and `items` arrays with `additionalItems`.
- `$id`, `$anchor`, `$ref` (local, anchor, relative, and remote), `$dynamicRef`, and `$dynamicAnchor`.
- `unevaluatedProperties` and `unevaluatedItems`.
- `pattern` and `patternProperties` evaluated as ECMAScript regular expressions with the `u` flag.

`@bastani/atomic-schema` does not support `$vocabulary` meta-schema switches, optional `contentMediaType` and `contentEncoding` assertions, or draft 2019-09's `$recursiveRef`.

## Troubleshoot `@bastani/atomic-schema` {#troubleshooting}

The following table covers common validation and compilation issues:

| Symptom | Cause | How to fix |
| --- | --- | --- |
| `compile()` throws on an external or missing `$ref` | The referenced schema URI is not registered in `options.schemas`, or the schema contains a broken `$ref`. | Register external schemas in `options.schemas`, or pass `unresolvedRefs: "reject"` so dangling references fail only when reached at validation time. |
| `format` constraints such as `email` or `uuid` do not reject invalid strings | Draft 2020-12 treats `format` as an annotation unless you supply format validators. | Import `formats` from `@bastani/atomic-schema/formats` and pass `{ formats }` to `compile()`. |
| `validator.coerce` or `validator.parse` is `undefined` | Coercion is opt-in so non-coercing schemas do not pay for it. | Pass `{ coerce: true }` to `compile()`. |
| Schema `default` values do not appear in validated output | `default` is metadata only and never mutates or fills input objects. | Apply defaults in your app code after `validate()` or `parse()`. |
| `Static<typeof schema>` resolves to `unknown` for a TypeBox schema | The schema uses a TypeBox kind outside the supported set (`Intersect`, `Cyclic`, `Ref`) or is an unbranded JSON object. | Use `@bastani/atomic-schema` builders (such as `recursive<T>()`) or `unsafe<T>()` to declare the static type. |

## Next steps

- Define validated tool schemas in Atomic extensions with [Tool parameter schemas](/extensions#tool-parameter-schemas).
- Combine schemas with tool execution in [`@bastani/atomic-agent-core`](/libraries/agent-core).
- Browse all packages in [Standalone libraries](/libraries).
