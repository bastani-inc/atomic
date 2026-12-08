---
title: "Standalone libraries"
sidebarTitle: "All libraries"
description: "Choose and install Atomic's six core @bastani/atomic-* TypeScript libraries and the optional PostgreSQL storage adapter for extensions, SDK apps, and standalone Node.js 24.20+ projects."
---

Use this guide to choose and install Atomic's standalone TypeScript libraries in your own Node.js apps or Atomic extensions. Each package publishes on npm at Atomic's version with every release and works independently outside Atomic.

If you want Atomic's full session lifecycle, built-in tools, compaction, and extensions instead of assembling lower-level libraries yourself, see [TypeScript SDK](/sdk) and [Configure session storage](/sdk/storage). To build custom UI inside Atomic extensions, see [Build TUI components](/tui).

## Before you begin

Every `@bastani/atomic-*` library requires Node.js 24.20 or later.

## Choose a core library

Atomic bundles six core libraries inside `@bastani/atomic` and provides them to extensions automatically. Pick the library that matches your task:

<Columns cols={2}>
  <Card title="@bastani/atomic-ai" href="/libraries/ai">
    Call large language model (LLM) providers through one API with catalogs, auth, streaming, tools, image generation, classification, and reasoning.
  </Card>
  <Card title="@bastani/atomic-agent-core" href="/libraries/agent-core">
    Run a stateful agent loop with tool execution, event streaming, steering, follow-up queues, and browser proxy streaming.
  </Card>
  <Card title="@bastani/atomic-tui" href="/libraries/tui">
    Build interactive terminal interfaces with differential rendering, alternate-screen viewports, overlays, and keyboard or mouse handling.
  </Card>
  <Card title="@bastani/atomic-codemode" href="/libraries/codemode">
    Run model-written JavaScript inside a QuickJS WebAssembly sandbox whose only capability is calling injected tools.
  </Card>
  <Card title="@bastani/atomic-schema" href="/libraries/schema">
    Build and validate JSON Schema drafts 2020-12 and 7 without `eval`, with zero runtime dependencies and optional coercion.
  </Card>
  <Card title="@bastani/atomic-telemetry" href="/libraries/telemetry">
    Instrument spans, metrics, and cross-process trace propagation using vendor-neutral contracts and typed schemas.
  </Card>
</Columns>

## Add the PostgreSQL storage adapter

Atomic does not bundle remote SQL storage in `@bastani/atomic`. Install the optional PostgreSQL storage adapter (`@bastani/atomic-storage-postgres`) when you share sessions and Intercom multi-node routing in a PostgreSQL 16+ database. See [Storage](/storage). Worktree snapshot data is in external object storage (`snapshots.storage`), not in PostgreSQL. See [Store snapshots in the cloud](/worktree-snapshots/cloud-storage).

<Columns cols={2}>
  <Card title="@bastani/atomic-storage-postgres" href="/libraries/storage-postgres">
    Connect Atomic CLI or SDK apps to PostgreSQL 16+ for shared sessions and Intercom. It has connection pooling, cloud Identity and Access Management (IAM) auth, HTTP proxy tunneling, and transaction-pooler auto-detection.
  </Card>
</Columns>

Atomic installs `@bastani/atomic-natives` automatically as an internal Node-API (N-API) runtime dependency of `@bastani/atomic`, with per-platform binaries in its `optionalDependencies`. Do not install or import it directly as a standalone library.

## Install a library

How you install a package depends on where your code runs:

- **Standalone Node.js or SDK app:** Install any core library or storage adapter with npm. The following command installs `@bastani/atomic-ai`:

  ```bash
  npm install @bastani/atomic-ai
  ```

- **Atomic CLI with PostgreSQL storage:** Install `@bastani/atomic-storage-postgres` in user scope (without `-l`) so Atomic can load the adapter across projects:

  ```bash
  atomic install npm:@bastani/atomic-storage-postgres
  ```

- **Atomic extension:** Import any of the six core libraries directly without installing them. The running Atomic process provides them so your extension shares its instances.
- **Published Atomic package:** List any core libraries your [Atomic package](/packages/authoring) imports under `peerDependencies` with a `"*"` range.

## Legacy package names

These libraries began as forks of pi's packages. Existing extensions written for pi continue to run inside Atomic because the extension loader maps legacy specifiers (including subpaths) to their `@bastani/atomic` equivalents:

| Legacy package name | Mapped Atomic package |
| --- | --- |
| `@earendil-works/pi-coding-agent`, `@mariozechner/pi-coding-agent` | `@bastani/atomic` |
| `@bastani/pi-ai`, `@earendil-works/pi-ai`, `@mariozechner/pi-ai` | `@bastani/atomic-ai` |
| `@earendil-works/pi-agent-core`, `@mariozechner/pi-agent-core` | `@bastani/atomic-agent-core` |
| `@earendil-works/pi-tui`, `@mariozechner/pi-tui` | `@bastani/atomic-tui` |
| `@earendil-works/pi-codemode`, `@mariozechner/pi-codemode` | `@bastani/atomic-codemode` |
| `@earendil-works/pi-schema`, `@mariozechner/pi-schema` | `@bastani/atomic-schema` |
| `@earendil-works/pi-telemetry`, `@mariozechner/pi-telemetry` | `@bastani/atomic-telemetry` |

Use the `@bastani/atomic-*` names in your code. Legacy specifiers resolve only inside Atomic; outside Atomic, install the `@bastani/atomic-*` packages directly.

## Next steps

- Open a library guide from [Choose a core library](#choose-a-core-library) or [Add the PostgreSQL storage adapter](#add-the-postgresql-storage-adapter) for quick starts and API details.
- Build on Atomic's full session runtime with the [TypeScript SDK](/sdk) and [Configure session storage](/sdk/storage).
- Write an Atomic extension with [Extensions](/extensions).
