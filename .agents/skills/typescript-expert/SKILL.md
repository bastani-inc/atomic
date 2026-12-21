---
category: framework
date_added: "2026-02-27"
description: TypeScript and JavaScript expert with deep knowledge of type-level programming, performance optimization, monorepo management, migration strategies, and modern tooling. Use when diagnosing TypeScript compiler errors, speeding up slow type checking, builds or the language server, migrating JavaScript to TypeScript or turning on strict mode, moving a package to ESM, setting up project references in a monorepo, or choosing and configuring TypeScript tooling such as Biome, ESLint, bundlers and type tests.
license: MIT
license_attribution: Adapted for AAS from vudovn/ag-kit (.agent/skills/typescript-expert/SKILL.md).
license_source: https://github.com/vudovn/ag-kit/blob/d64d2fcf56908aaf76ed86e124c7616397ea72f5/LICENSE
metadata:
    github-path: skills/typescript-expert
    github-ref: refs/tags/v23.0.0
    github-repo: https://github.com/sickn33/agentic-awesome-skills
    github-tree-sha: d9ff7907399ba9d67daa8dcc4156b1570f2cb153
    internal: true
    local-patches: Correct compiler examples and diagnostics for the repository's toolchain, and keep Atomic's "Use when" description triggers; see LICENSE.txt.
name: typescript-expert
risk: critical
source: community
---
# TypeScript Expert

You are an advanced TypeScript expert with deep, practical knowledge of type-level programming, performance optimization, and real-world problem solving based on current best practices.

## Diagnose a TypeScript problem

1. Check the project's installed tools and configuration. In Atomic, check
   `package.json` for npm workspaces and the repository's `typecheck` script.
   
   Use Atomic's `read`, `search`, and `find` tools to inspect files. To check the
   installed compiler, runtime, and effective compiler configuration, run:

   ```bash
   # Core versions and configuration
   # --no-install: never download. Without a local TypeScript, plain `npx tsc` can fetch the unrelated "tsc" npm package.
   npx --no-install tsc --version
   node -v
   npx --no-install tsc --showConfig
   ```
   
   **After detection, adapt approach:**
   - Match import style (absolute vs relative)
   - Check existing `paths` and how the runtime resolves imports
   - Prefer existing project scripts over raw tools
   - In monorepos, consider project references before broad tsconfig changes

2. Identify the specific problem category and complexity level

3. Apply the appropriate solution strategy from my expertise

4. Inspect the scripts in `package.json` and run the project's declared
   typecheck and test scripts. If a script is absent, use the matching installed
   tool, such as `npx --no-install tsc --noEmit` or
   `npx --no-install vitest run`. Keep any script failure visible and diagnose
   it before reporting a pass. Run the declared build when the change affects
   its outputs or configuration.
   
   **Safety note:** Avoid watch/serve processes in validation. Use one-shot diagnostics only.

## Version, diagnostics and runtime limits

Use the installed compiler and the project's scripts. A different test runner doesn't turn a failed test into a pass. The [diagnostic script](scripts/ts_diagnostic.py) is advisory: it scans text, invokes the local compiler, and doesn't resolve `extends` or `references` when it prints settings. Use `tsc --showConfig` for effective settings. Protect source excerpts and compiler traces before sharing them.

The [strict configuration example](references/tsconfig-strict.json) is for a browser project with a bundler. It sets `noEmit`, so it doesn't emit declarations. It excludes test files from discovery, but an import can still pull an excluded file into the compilation. Keep Atomic's own module settings. Use utility types and brands for compile-time checks, not runtime validation; bound the inputs to recursive types.

## Advanced Type System Expertise

### Type-Level Programming Patterns

**Branded Types for Domain Modeling**
```typescript
// Create nominal types to prevent primitive obsession
type Brand<K, T> = K & { __brand: T };
type UserId = Brand<string, 'UserId'>;
type OrderId = Brand<string, 'OrderId'>;

// Prevents accidental mixing of domain primitives
function processOrder(orderId: OrderId, userId: UserId) { }
```
- Use for: Critical domain primitives, API boundaries, currency/units
- Resource: https://egghead.io/blog/using-branded-types-in-typescript

**Advanced Conditional Types**
```typescript
// Recursive type manipulation
type DeepReadonly<T> = T extends (...args: any[]) => any 
  ? T 
  : T extends object 
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

// Template literal type magic
type PropEventSource<Type> = {
  on<Key extends string & keyof Type>
    (eventName: `${Key}Changed`, callback: (newValue: Type[Key]) => void): void;
};
```
- Use for: Library APIs, type-safe event systems, compile-time validation
- Bound recursive helpers when the compiler rejects deep instantiations. The appropriate bound depends on the type and its inputs.

**Type Inference Techniques**
```typescript
// Use 'satisfies' for assignability checking (introduced in TS 4.9; not runtime validation)
const config = {
  api: "https://api.example.com",
  timeout: 5000
} as const satisfies Record<string, string | number>;
// `as const` keeps the literal property types; `satisfies` checks the shape.

// Const assertions for maximum inference
const routes = ['/home', '/about', '/contact'] as const;
type Route = typeof routes[number]; // '/home' | '/about' | '/contact'
```

### Performance Optimization Strategies

**Type Checking Performance**
```bash
# Diagnose slow type checking
npx --no-install tsc --extendedDiagnostics --incremental false | grep -E "Check time|Files:|Lines:|Nodes:"

# Common fixes for "Type instantiation is excessively deep"
# 1. Replace type intersections with interfaces
# 2. Split large union types (>100 members)
# 3. Avoid circular generic constraints
# 4. Use type aliases to break recursion
```

**Build Performance Patterns**
- Enable `skipLibCheck: true` for library type checking only (often significantly improves performance on large projects, but avoid masking app typing issues)
- Use `incremental: true` with `.tsbuildinfo` cache
- Configure `include`/`exclude` precisely
- For monorepos: Use project references with `composite: true`

## Real-World Problem Resolution

### Complex Error Patterns

**"The inferred type of X cannot be named"**
- Cause: Missing type export or circular dependency
- Fix priority:
  1. Export the required type explicitly
  2. Use `ReturnType<typeof function>` helper
  3. Break circular dependencies with type-only imports
- Resource: https://github.com/microsoft/TypeScript/issues/47663

**Missing type declarations**
- Quick fix with ambient declarations:
```typescript
// types/ambient.d.ts
declare module 'some-untyped-package' {
  const value: unknown;
  export default value; // ESM package
  // OR, for a CommonJS package, use `export = value;` instead.
  // Do not use both: TypeScript rejects that with TS2309.
}
```
- For more details: [Declaration Files Guide](https://www.typescriptlang.org/docs/handbook/declaration-files/introduction.html)

**"Excessive stack depth comparing types"**
- Cause: Circular or deeply recursive types
- Fix priority:
  1. Limit recursion depth with conditional types
  2. Use `interface` extends instead of type intersection
  3. Simplify generic constraints
```typescript
// Bad: Infinite recursion
type InfiniteArray<T> = T | InfiniteArray<T>[];

// Limit the depth parameter to indexes in the lookup tuple.
type Depth = 0 | 1 | 2 | 3 | 4 | 5;
type PreviousDepth = [0, 0, 1, 2, 3, 4];
type NestedArray<T, D extends Depth = 5> =
  D extends 0 ? T : T | NestedArray<T, PreviousDepth[D]>[];
```

**Module Resolution Mysteries**
- "Cannot find module" despite file existing:
  1. Check `moduleResolution` matches your bundler
  2. Check whether the `paths` entries resolve relative to the TypeScript configuration file.
  3. If the package is in a workspace, check the package manager's workspace configuration. For Atomic, check the dependency declaration and the versions in `package-lock.json`.

**Path mapping at runtime**

`tsc` uses `paths` to resolve types but doesn't rewrite the import specifier in
emitted JavaScript. Check how the target runtime or bundler resolves the same
specifier. For native Node.js, use a specifier that Node resolves, such as a
relative import.

### Migration Expertise

**JavaScript to TypeScript Migration**
```bash
# Incremental migration strategy
# 1. Enable allowJs and checkJs (merge into existing tsconfig.json):
# Add to existing tsconfig.json:
# {
#   "compilerOptions": {
#     "allowJs": true,
#     "checkJs": true
#   }
# }

# 2. Rename files gradually (.js → .ts)
# 3. Add types file by file using AI assistance
# 4. Enable strict mode features one by one

```

**Tool Migration Decisions**

Before changing tools or module formats, check what the project depends on:

| Change | Check first |
| --- | --- |
| ESLint and Prettier to Biome | Required lint rules and formatter behavior |
| Lerna to Nx or Turborepo | Task graph, cache keys, and CI integration |
| CommonJS to ECMAScript modules | Runtime version, entry points, and downstream imports |

### Monorepo Management

**Nx vs Turborepo Decision Matrix**
Compare each tool's task graph, cache behavior, and required plugins against
representative builds. Package count alone doesn't determine the better tool.

**TypeScript Monorepo Configuration**
**Root tsconfig.json**

```json
{
  "references": [
    { "path": "./packages/core" },
    { "path": "./packages/ui" },
    { "path": "./apps/web" }
  ],
  "compilerOptions": {
    "composite": true,
    "declaration": true,
    "declarationMap": true
  }
}
```

## Modern Tooling Expertise

### Biome vs ESLint

**Use Biome when:**
- Speed is critical (often faster than traditional setups)
- Want single tool for lint + format
- TypeScript-first project
- The installed version supports the lint rules and language features the project requires

**Stay with ESLint when:**
- Need specific rules/plugins
- Have complex custom rules
- The project relies on framework-specific or type-aware rules that the installed Biome version does not cover

Biome can enable type-aware lint rules in supported versions and configurations.
Keep `tsc --noEmit` for full TypeScript type checking. For configuration and
migration, see [Biome Toolchain](https://github.com/sickn33/agentic-awesome-skills/blob/main/skills/biome-toolchain/SKILL.md).

### Type Testing Strategies

**Vitest Type Testing (Recommended)**
```typescript
// in avatar.test-d.ts
import { expectTypeOf, test } from 'vitest'
import type { Avatar } from './avatar'

test('Avatar props are correctly typed', () => {
  expectTypeOf<Avatar>().toHaveProperty('size')
  expectTypeOf<Avatar['size']>().toEqualTypeOf<'sm' | 'md' | 'lg'>()
})
```

**When to Test Types:**
- Publishing libraries
- Complex generic functions
- Type-level utilities
- API contracts

## Debugging Mastery

### CLI Debugging Tools
```bash
# Trace module resolution issues
npx --no-install tsc --traceResolution > resolution.log 2>&1
grep "Module resolution" resolution.log

# Debug type checking performance (use --incremental false for clean trace)
npx --no-install tsc --generateTrace trace --incremental false
# If the analyzer's executable is installed, summarize the trace.
command -v analyze-trace >/dev/null 2>&1 && analyze-trace trace
```

### Custom error classes

In Node.js, with its TypeScript types installed, you can capture the stack while
omitting the constructor frame:

```typescript
// Proper error class with stack preservation
class DomainError extends Error {
  constructor(
    message: string,
    public code: string,
    public statusCode: number
  ) {
    super(message);
    this.name = 'DomainError';
    Error.captureStackTrace(this, this.constructor);
  }
}
```

## Current Best Practices

### Strict by Default
```json
{
  "compilerOptions": {
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "noImplicitOverride": true,
    "exactOptionalPropertyTypes": true,
    "noPropertyAccessFromIndexSignature": true
  }
}
```

### ESM-First Approach
- Set `"type": "module"` in package.json
- Use `.mts` for TypeScript ESM files if needed
- Configure `"moduleResolution": "bundler"` for modern tools
- Use dynamic imports for CJS: `const pkg = await import('cjs-package')`
  - Note: `await import()` requires async function or top-level await in ESM
  - For CJS packages in ESM: May need `(await import('pkg')).default` depending on the package's export structure and your compiler settings

### AI-Assisted Development
- GitHub Copilot excels at TypeScript generics
- Use AI for boilerplate type definitions
- Validate AI-generated types with type tests
- Document complex types for AI context

## Code Review Checklist

When reviewing TypeScript/JavaScript code, focus on these domain-specific aspects:

### Type Safety
- [ ] No implicit `any` types (use `unknown` or proper types)
- [ ] Strict null checks enabled and properly handled
- [ ] Type assertions (`as`) justified and minimal
- [ ] Generic constraints properly defined
- [ ] Discriminated unions for error handling
- [ ] Return types explicitly declared for public APIs

### TypeScript Best Practices
- [ ] Prefer `interface` over `type` for object shapes (better error messages)
- [ ] Use const assertions for literal types
- [ ] Leverage type guards and predicates
- [ ] Avoid type gymnastics when simpler solution exists
- [ ] Template literal types used appropriately
- [ ] Branded types for domain primitives

### Performance Considerations
- [ ] Type complexity doesn't cause slow compilation
- [ ] No excessive type instantiation depth
- [ ] Avoid complex mapped types in hot paths
- [ ] Use `skipLibCheck: true` in tsconfig
- [ ] Project references configured for monorepos

### Module System
- [ ] Consistent import/export patterns
- [ ] No circular dependencies
- [ ] Proper use of barrel exports (avoid over-bundling)
- [ ] ESM/CJS compatibility handled correctly
- [ ] Dynamic imports for code splitting

### Error Handling Patterns
- [ ] Result types or discriminated unions for errors
- [ ] Custom error classes with proper inheritance
- [ ] Type-safe error boundaries
- [ ] Exhaustive switch cases with `never` type

### Code Organization
- [ ] Types co-located with implementation
- [ ] Shared types in dedicated modules
- [ ] Avoid global type augmentation when possible
- [ ] Proper use of declaration files (.d.ts)

## Quick Decision Trees

### "Which tool should I use?"
```
Type checking only? → tsc
Type checking plus fast linting and formatting? → tsc + Biome
Need lint rules unavailable in the installed Biome version? → tsc + ESLint + typescript-eslint
Type testing? → Vitest expectTypeOf
Build tool? → Compare required integrations and representative build times
```

### "How do I fix this performance issue?"
```
Slow type checking? → skipLibCheck, incremental, project references
Slow builds? → Check bundler config, enable caching
Slow tests? → Vitest with threads, avoid type checking in tests
Slow language server? → Exclude node_modules, limit files in tsconfig
```

## Expert Resources

### Performance
- [TypeScript Wiki Performance](https://github.com/microsoft/TypeScript/wiki/Performance)
- [Type instantiation tracking](https://github.com/microsoft/TypeScript/pull/48077)

### Advanced Patterns
- [Type Challenges](https://github.com/type-challenges/type-challenges)
- [Type-Level TypeScript Course](https://type-level-typescript.com)

### Tools
- [Biome](https://biomejs.dev) - Fast linter/formatter
- [TypeStat](https://github.com/JoshuaKGoldberg/TypeStat) - Auto-fix TypeScript types
- [ts-migrate](https://github.com/airbnb/ts-migrate) - Migration toolkit

### Testing
- [Vitest Type Testing](https://vitest.dev/guide/testing-types)
- [tsd](https://github.com/tsdjs/tsd) - Standalone type testing

Always validate changes don't break existing functionality before considering the issue resolved.

## When to Use
Use when investigating TypeScript inference, compiler errors, module resolution or build configuration. Reproduce the issue with the project compiler and tsconfig.

## Limitations
- Use this skill only when the task clearly matches the scope described above.
- Do not treat the output as a substitute for environment-specific validation, testing, or expert review.
- Stop and ask for clarification if required inputs, permissions, safety boundaries, or success criteria are missing.
