---
title: "Configure session storage"
sidebarTitle: "Configure storage"
description: "Configure local SQLite, JSONL, in-memory, and PostgreSQL session storage for createAgentSession(), createAgentSessionRuntime(), and SessionManager."
---

This guide is for TypeScript SDK developers who choose where Atomic keeps sessions, or share database pools across sessions. It is also for developers who connect `createAgentSessionRuntime()` and `SessionManager` with explicit stores. With this page, you can do these tasks:

- Configure the four session storage options of Atomic.
- Obey the safe teardown order.
- Branch on typed storage errors.

For CLI commands, PostgreSQL role administration, migrations, and custom drivers, see [Storage](/storage). For [worktree snapshots](/worktree-snapshots) and cross-machine resume, see [Resume on any machine](/guides/resume-on-any-machine).

## Before you begin

Before you configure session storage in the SDK, confirm that you have:

- Node.js 24.20 or newer with `@bastani/atomic` installed.
- Optional: PostgreSQL 16 or newer and `@bastani/atomic-storage-postgres` installed if you want shared multi-machine session storage.

## Choose a session storage option

By default, Atomic persists sessions in local SQLite at `~/.atomic/workflows/journal.sqlite` with session tables named `session_*` (or `<prefix>session_*` when you pass a custom `prefix`). The following table compares the four session storage options available in the SDK:

| Session storage | Package | How to pass it | Best for |
| --- | --- | --- | --- |
| **Local SQLite** (default) | Built into `@bastani/atomic` | `{ kind: "sqlite", path, prefix? }` or caller-owned `openNodeSqliteDatabase()` | Single-machine apps, history search, shared-history forks, zero external services |
| **JSON Lines (JSONL) directory** | Built into `@bastani/atomic` | `{ kind: "jsonl", dir }` or `JsonlSessionStore.open(dir, { exactDirectory: true })` | Human-readable append-only `.jsonl` session files |
| **In-memory** | Built into `@bastani/atomic` | `SessionManager.inMemory()`, `new MemorySessionStore()`, or `{ kind: "memory" }` | Tests, ephemeral runs, or RAM-backed release and rehydrate |
| **PostgreSQL 16 or newer** | [`@bastani/atomic-storage-postgres`](/libraries/storage-postgres) | `openPostgresDatabase()` with `{ kind: "database", database }` or `{ kind: "adapter", ... }` | Concurrent multi-machine writers, managed high availability (HA), connection poolers, cloud Identity and Access Management (IAM) |

Session storage keeps conversations, [snapshot storage](/worktree-snapshots/cloud-storage) (`snapshots.storage`) keeps worktree snapshots, and snapshot data never goes into session storage.

### Choose `@bastani/atomic` or `@bastani/atomic/storage`

`@bastani/atomic` re-exports the full `@bastani/atomic/storage` surface, so host apps can import from either entrypoint. Some custom storage adapters, scripts, or utilities need only SQLite handles, path helpers, or storage errors, without the full agent runtime. In these, import directly from `@bastani/atomic/storage`.

## Configure session storage in `createAgentSession()`

Every recipe in this section closes its session—and any caller-owned store or database handle—inside `try` / `finally`.

### Local SQLite

Pass `{ kind: "sqlite", path, prefix? }` when you want Atomic to open the file and close it on `session.dispose()`. Open the database yourself with `openNodeSqliteDatabase()` when multiple sessions share one connection:

```typescript
import { createAgentSession, SqlSessionStore } from "@bastani/atomic";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";

// Option 1: Session-owned SQLite file (Atomic opens and closes it on dispose())
{
  const { session } = await createAgentSession({
    sessionStore: { kind: "sqlite", path: "./sessions.sqlite", prefix: "app_" },
  });
  try {
    await session.prompt("List the exported modules in src/");
  } finally {
    await session.dispose();
  }
}

// Option 2: Caller-owned SqliteDatabase shared across sessions.
// Atomic closes its internal wrapper on dispose() and leaves `database` open.
{
  const database = await openNodeSqliteDatabase("./shared.sqlite", {
    busyTimeoutMs: 5000,
    lockWaitMs: 30_000,
  });
  try {
    const { session } = await createAgentSession({
      sessionStore: { kind: "database", database, prefix: "app_" },
    });
    try {
      await session.prompt("Summarize recent commits");
    } finally {
      await session.dispose();
    }
  } finally {
    await database.close();
  }
}

// Option 3: Caller-owned SqlSessionStore (close store first, then database)
{
  const database = await openNodeSqliteDatabase("./shared.sqlite");
  try {
    const store = await SqlSessionStore.open(database, { prefix: "app_" });
    try {
      const { session } = await createAgentSession({ sessionStore: store });
      try {
        await session.prompt("Check test coverage");
      } finally {
        await session.dispose();
      }
    } finally {
      await store.close();
    }
  } finally {
    await database.close();
  }
}
```

Confirm that running Option 1 creates `./sessions.sqlite` and exits cleanly after `session.dispose()` settles.

### JSONL directory

Selection objects (`{ kind: "jsonl", dir }`) open `JsonlSessionStore.open(dir, { exactDirectory: true })`, writing flat `<timestamp>_<key>.jsonl` files directly inside `dir` (matching `--session-dir`). Calling `JsonlSessionStore.open(dir)` directly defaults `exactDirectory` to `false`, which creates per-working-directory subdirectories (`--<encoded-cwd>--<cwd-hash>/*.jsonl`, see [File location](/session-format#file-location)). Pass `{ exactDirectory: true }` when you want both paths to read the same layout:

```typescript
import { createAgentSession, JsonlSessionStore } from "@bastani/atomic";

// Option 1: Session-owned flat directory layout (exactDirectory: true)
{
  const { session } = await createAgentSession({
    sessionStore: { kind: "jsonl", dir: "./sessions" },
  });
  try {
    await session.prompt("Explain package.json scripts");
  } finally {
    await session.dispose();
  }
}

// Option 2: Caller-owned JsonlSessionStore.
// Omit `exactDirectory` (or pass `false`) for per-cwd subdirectories.
{
  const store = await JsonlSessionStore.open("./shared-jsonl", {
    exactDirectory: true,
  });
  try {
    const { session } = await createAgentSession({ sessionStore: store });
    try {
      await session.prompt("Audit tsconfig.json");
    } finally {
      await session.dispose();
    }
  } finally {
    await store.close();
  }
}
```

### In-memory

Atomic offers three in-memory configurations with different release and rehydrate behavior:

- **`SessionManager.inMemory()`:** Creates an ephemeral private session with no external store handle. It cannot be released and rehydrated (`not-reopenable`), and combining it with `releaseWhenIdle` rejects immediately in `createAgentSession()`.
- **Caller-owned `new MemorySessionStore()`:** Keeps session history in process RAM across `session.release()` and `runtime.rehydrate()` without writing to disk. You own the store and close it with `await store.close()`.
- **Disk-spilling memory store through `resolveSessionStore(cwd, { agentDir, sessionStore: { kind: "memory" } })`:** Writes released session history to private owner-only files (`0700`/`0600`) under `<agentDir>/released-history/`, to free RAM while idle. It removes the files on close and process exit. If a spill file is missing or corrupt, it throws `SessionSpillError`.

If you give `{ kind: "memory" }` or `storage: { memory: true }` directly to `createAgentSession()`, it makes a session-owned memory store. This store closes and discards data on `dispose()`. As a result, you cannot rehydrate it after release.

The following snippet shows all three in-memory patterns:

```typescript
import {
  createAgentSession,
  getAgentDir,
  MemorySessionStore,
  resolveSessionStore,
  SessionManager,
} from "@bastani/atomic";

// 1. Ephemeral private session (no persistence, not reopenable)
{
  const { session } = await createAgentSession({
    sessionManager: SessionManager.inMemory(),
  });
  try {
    await session.prompt("Return a one-line summary of README.md");
  } finally {
    await session.dispose();
  }
}

// 2. Caller-owned MemorySessionStore (stays in RAM across release/rehydrate)
{
  const store = new MemorySessionStore();
  try {
    const { session } = await createAgentSession({ sessionStore: store });
    try {
      await session.prompt("Inspect src/index.ts");
    } finally {
      await session.dispose();
    }
  } finally {
    await store.close();
  }
}

// 3. Disk-spilling memory store (spills released history to disk)
{
  const store = await resolveSessionStore(process.cwd(), {
    agentDir: getAgentDir(),
    sessionStore: { kind: "memory" },
  });
  try {
    const { session } = await createAgentSession({ sessionStore: store });
    try {
      await session.prompt("Analyze build logs");
    } finally {
      await session.dispose();
    }
  } finally {
    await store.close();
  }
}
```

### PostgreSQL 16 or newer

To use PostgreSQL session storage, install the optional adapter alongside `@bastani/atomic`:

```bash
npm install @bastani/atomic-storage-postgres @bastani/atomic
```

Before connecting from an SDK host, verify these prerequisites:

- **PostgreSQL version:** PostgreSQL 16 or newer.
- **Table prefix rules:** On PostgreSQL, `prefix` must be lowercase and at most 24 characters (`POSTGRES_MAX_STORAGE_PREFIX_LENGTH`). Uppercase or longer prefixes fail with `StoragePrefixError`.
- **Owner-role migrations:** Run `atomic storage migrate` once as the database owner role before connecting with a least-privilege runtime role. See [Set up the database](/storage/postgres#set-up-the-database).

To move libSQL or Turso sessions to a supported store, see [Move off libSQL](/storage#moving-off-libsql). Atomic 0.10.11 removed libSQL support and `@bastani/atomic-storage-libsql`.

#### Option A: Caller-owned `openPostgresDatabase()` (recommended)

Use `openPostgresDatabase()` when your SDK host shares one connection pool across sessions. Give a username-only URL. Embedded passwords reject with `credential-in-url`. Give credentials in one of these ways:

- Give `password` as a string.
- Give `password` as an async callback that Atomic calls for each opened connection, for secret rotation.
- Use cloud IAM with `auth: "azure-entra" | "aws-iam" | "gcp-iam"`, and omit `password`. If you give both, the call fails with `conflicting-token`.

```typescript
import { readFile } from "node:fs/promises";
import { createAgentSession } from "@bastani/atomic";
import { openPostgresDatabase } from "@bastani/atomic-storage-postgres";

// Password auth with a rotated secret file
const database = await openPostgresDatabase({
  url: "postgresql://atomic_runtime@db.example.com:5432/atomic",
  password: async () =>
    (await readFile("/run/secrets/postgres-password", "utf8")).trim(),
});
try {
  const { session } = await createAgentSession({
    sessionStore: { kind: "database", database, prefix: "app_" },
  });
  try {
    await session.prompt("Summarize open pull requests");
  } finally {
    await session.dispose();
  }
} finally {
  await database.close();
}

// Cloud IAM auth (install @azure/identity, @aws-sdk/rds-signer, or
// google-auth-library)
const iamUrl =
  "postgresql://atomic-hosts@atomic.postgres.database.azure.com/atomic" +
  "?sslmode=verify-full";
const iamDatabase = await openPostgresDatabase({
  url: iamUrl,
  auth: "azure-entra", // or "aws-iam" | "gcp-iam"
});
try {
  const { session } = await createAgentSession({
    sessionStore: { kind: "database", database: iamDatabase, prefix: "app_" },
  });
  try {
    await session.prompt("Verify staging migrations");
  } finally {
    await session.dispose();
  }
} finally {
  await iamDatabase.close();
}
```

See [`@bastani/atomic-storage-postgres`](/libraries/storage-postgres) for `maxConnections`, `statementTimeoutMs`, `idleTimeoutMs`, `listenUrl`, `schema`, `proxy`, `socket`, `sdkSearchPaths`, Transport Layer Security (TLS), and cloud IAM role setup.

#### Option B: Adapter selection `{ kind: "adapter", ... }`

Use `{ kind: "adapter", module: POSTGRES_ADAPTER_PACKAGE, ... }` when you want Atomic to open and close the adapter per session, or when reusing the same selection shape as `settings.json`. Pass credentials through `secrets` using `{ env }`, `{ file }`, or SDK-only `inMemorySecret(value)` (whose value serializes as `[redacted]` and that Atomic never passes to child processes):

```typescript
import {
  createAgentSession,
  inMemorySecret,
  POSTGRES_ADAPTER_PACKAGE,
} from "@bastani/atomic";

const { session } = await createAgentSession({
  sessionStore: {
    kind: "adapter",
    module: POSTGRES_ADAPTER_PACKAGE,
    options: { url: "postgresql://atomic_runtime@db.example.com:5432/atomic" },
    secrets: {
      // Choose { env: "PGPASSWORD" }, { file: "postgres-password" },
      // or inMemorySecret(...)
      password: { env: "PGPASSWORD" },
    },
    prefix: "app_",
  },
});
try {
  await session.prompt("Check database health");
} finally {
  await session.dispose();
}

// SDK-only secret held only in memory (never written to disk or child env)
const { session: ephemeralSecretSession } = await createAgentSession({
  sessionStore: {
    kind: "adapter",
    module: POSTGRES_ADAPTER_PACKAGE,
    options: { url: "postgresql://atomic_runtime@db.example.com:5432/atomic" },
    secrets: { password: inMemorySecret(process.env.PGPASSWORD!) },
    prefix: "app_",
  },
});
try {
  await ephemeralSecretSession.prompt("Inspect latest error logs");
} finally {
  await ephemeralSecretSession.dispose();
}
```

<Warning>
`{ kind: "adapter" }` does not search your app's local `node_modules`. Atomic resolves adapter package names from user-scope packages installed with `atomic install` (`~/.atomic/agent/npm`), directories passed in `DefaultResourceLoader({ additionalExtensionPaths: [packageRoot] })`, or paths relative to `agentDir`. If your app installed `@bastani/atomic-storage-postgres` only with `npm install`, do one of these steps:

- Use **Option A** (`openPostgresDatabase()`).
- Install it in user scope (`atomic install npm:@bastani/atomic-storage-postgres`).
- Give its directory through `additionalExtensionPaths`.
- Give a resolved file path (`fileURLToPath(import.meta.resolve(POSTGRES_ADAPTER_PACKAGE))`).
</Warning>

## Wire `createAgentSessionRuntime()` and `SessionManager`

Neither `createAgentSessionRuntime()` nor `createAgentSessionFromServices()` accepts `sessionStore` or `storage` directly. Both accept a pre-opened `sessionManager: SessionManager`, and every later `newSession()`, `switchSession()`, `fork()`, and `rehydrate()` call inherits the store from `sessionManager.getSessionStore()`.

Pass `interactive: true` to `createAgentSessionRuntime()` only when attaching an interactive UI. When omitted (`false`), resuming a worktree snapshot starts the first turn while the blueprint build runs in the background unless `resume.waitForBlueprint` is set. Call `runtime.takeResumeNotices()` after `switchSession()` or `rehydrate()` to retrieve resume warnings once.

Use the following explicit-store `SessionManager` methods to create, open, resume, and list sessions against any `SessionStore` (`SqlSessionStore`, `JsonlSessionStore`, `MemorySessionStore`, or a store from `resolveSessionStore()`):

```typescript
// Create a new session in `store`
const created = await SessionManager.create(store, cwd);

// Open a specific session by ID
const opened = await SessionManager.open(store, sessionId);

// Resume the newest session for `cwd` in `store` (or create one if none exists)
const recent = await SessionManager.continueRecent(store, cwd);

// List sessions for one working directory in `store`
const projectSessions = await SessionManager.list(cwd, store);

// List sessions across all working directories in `store`.
// Pass `store` (or omit the argument for the active resolved store);
// passing a string path like `process.cwd()` scans it as a JSONL directory.
const allSessions = await SessionManager.listAll(store);
```

### Complete runtime recipe with `services` reuse, `release()`, and `rehydrate()`

A host can put sessions to sleep and wake them on new machines, or use services again across `rehydrate()` calls. In such a host, use the `services` argument of your `CreateAgentSessionRuntimeFactory` again. Then rehydrated sessions share the existing `ResourceLoader`, `ModelRuntime`, and `SettingsManager` when `cwd` matches.

Remove resources in strict reverse order: `runtime.dispose()`, then `store.close()`, then `database.close()`:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
  SqlSessionStore,
} from "@bastani/atomic";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";

const cwd = process.cwd();
const agentDir = getAgentDir();

// Swap openNodeSqliteDatabase() for openPostgresDatabase()
// to run the exact same runtime against PostgreSQL.
const database = await openNodeSqliteDatabase("./runtime-sessions.sqlite");
try {
  const store = await SqlSessionStore.open(database, { prefix: "app_" });
  try {
    const sessionManager = await SessionManager.continueRecent(store, cwd);

    const createRuntime: CreateAgentSessionRuntimeFactory = async ({
      cwd: targetCwd,
      agentDir: targetAgentDir,
      sessionManager: targetSessionManager,
      sessionStartEvent,
      services: incomingServices,
    }) => {
      const services =
        incomingServices ??
        (await createAgentSessionServices({
          cwd: targetCwd,
          agentDir: targetAgentDir,
        }));
      return {
        ...(await createAgentSessionFromServices({
          services,
          sessionManager: targetSessionManager,
          sessionStartEvent,
        })),
        services,
        diagnostics: services.diagnostics,
      };
    };

    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd,
      agentDir,
      sessionManager,
    });
    try {
      await runtime.session.prompt("Inspect the failing integration test");

      // Free memory while idle, then restore on demand
      const released = await runtime.session.release();
      const live = await runtime.rehydrate(released.sessionId);
      await live.prompt(
        "Here is the latest CI log; continue from where you stopped.",
      );
      await live.release();
    } finally {
      await runtime.dispose();
    }
  } finally {
    await store.close();
  }
} finally {
  await database.close();
}
```

### Store ownership and teardown rules

Follow these ownership rules to prevent handle leaks and write-after-close errors:

- **Strict close order:** Always close in order: `await runtime.dispose()` (or `await session.dispose()`), then `await store.close()`, then `await database.close()`.
- **`SqlSessionStore.close()` semantics:** Closing a `SqlSessionStore` leaves the underlying caller-owned `SqliteDatabase` open so other stores can keep using it. Calling `store.close()` a second time throws `StoreClosedError`. (Stores opened by `StorageProvider` wrap `close()` idempotently and close provider-owned databases when the last store closes.)
- **Avoid implicit store ownership with `SessionManager.create(cwd)`:** A call to `SessionManager.create(cwd)` or `SessionManager.continueRecent(cwd)` without a `SessionStore` resolves and opens an internal store for you. `createAgentSession()` and `createAgentSessionRuntime()` do not close that store on `dispose()`. In long-lived SDK hosts, always open the `SessionStore` explicitly (or pass `sessionStore` or `storage` directly to `createAgentSession()`).
- **Await every write:** Await every `SessionManager` mutation (`appendMessage`, `appendCustomEntry`, `appendSessionInfo`, and related methods). `SessionManager` has no `flush()` method. See [`SessionManager` API](/session-format#sessionmanager-api).

## Resolve stores with `resolveSessionStore()` and `StorageProvider`

Use these lower-level helpers when you want to open and share stores independently of `createAgentSession()`.

### `resolveSessionStore(cwd, options?)`

`resolveSessionStore(cwd, options?: SessionStorageOptions)` resolves session storage from your options, process environment, settings, or default SQLite and returns an open `SessionStore`. You own the returned store and must call `await store.close()` when finished.

The following table lists the fields on `SessionStorageOptions`:

| Field | Type | Purpose |
| --- | --- | --- |
| `agentDir` | `string` | Overrides the agent directory (default `getAgentDir()`). |
| `settings` | `Settings` | Uses a pre-loaded settings object instead of reading `settings.json`. |
| `sessionStore` | `SessionStore \| StorageSelection` | Uses an explicit store instance (returned as-is) or a tagged selection object. |
| `noSession` | `boolean` | If `true`, opens a disk-spilling in-memory store (`{ kind: "memory" }`). |
| `sessionDir` | `string` | Opens a flat JSONL store (`exactDirectory: true`) at this directory. |
| `sessionStorePath` | `string` | Opens a local SQLite database at this file path. |
| `sessionPrefix` | `string` | Sets an optional table prefix used with `sessionStorePath`. |

### `StorageProvider`

Use `new StorageProvider()` from `@bastani/atomic/storage` to share pools programmatically across matching selections without reading `settings.json`:

```typescript
import { getAgentDir } from "@bastani/atomic";
import { StorageProvider } from "@bastani/atomic/storage";

const provider = new StorageProvider();
const store = await provider.openSessionStore(
  { kind: "sqlite", path: "./shared.sqlite", prefix: "worker_" },
  { agentDir: getAgentDir(), domain: "sessions" },
);
try {
  // Pass `store` to SessionManager.create(store, cwd) or
  // createAgentSession({ sessionStore: store })
} finally {
  // Idempotent; closes the shared database when the last store closes
  await store.close();
}
```

`StorageProvider` follows these handle-sharing rules:

- Matching selections on `StorageProvider` share one opened database handle and close it when the last store closes.
- `StorageProvider` never closes caller-owned `{ kind: "database", database }` handles.
- Opening `{ kind: "memory" }` through `StorageProvider` enables `<agentDir>/released-history/` spilling on `releaseSession()`.

### Selection precedence

When `createAgentSession()` selects a session store, the first configured source wins:

1. `sessionManager` (caller-owned `SessionManager`).
2. `sessionStore` (`SessionStore` instance or tagged `StorageSelection`: `{ kind: "sqlite", path, prefix? }`, `{ kind: "jsonl", dir }`, `{ kind: "memory" }`, `{ kind: "database", database, prefix? }`, or `{ kind: "adapter", module, options?, secrets?, prefix? }`).
3. `storage` (`settings.json` shape: `{ path, prefix? }`, `{ database, prefix? }`, `{ memory: true }`, or `{ adapter, options?, secrets?, prefix? }`. Does not accept `{ dir }`; use `sessionStore: { kind: "jsonl", dir }` for JSONL).
4. Process overrides (`--storage` / `--storage-file`, `ATOMIC_SESSIONS_STORAGE`, `ATOMIC_CODING_AGENT_SESSION_DIR`, then `ATOMIC_STORAGE`; see [Selecting storage per process](/storage#selecting-storage-per-process)).
5. Settings (`sessions.storage`, then top-level `storage`).
6. Default local SQLite (`~/.atomic/workflows/journal.sqlite`).

A configured persistent store never silently falls back to memory when it fails to open.

## Handle storage and session errors

Branch on exported guards and error classes instead of parsing error messages. The following wrapper handles configuration, transient, retryable, claim-conflict, and missing-session failures:

```typescript
import {
  isRetryableStorageError,
  isStorageConfigError,
  isStorageTransientError,
  SessionAlreadyOpenError,
  SessionConflictError,
  SessionNotFoundError,
} from "@bastani/atomic";

async function runWithStorageHandling(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (error) {
    if (isStorageConfigError(error)) {
      // Invalid option, flag, env var, prefix, or privilege; don't retry.
      console.error(
        `Fix ${error.source} field ${error.field}: ${error.reason}`,
        error.hint ?? "",
      );
      throw error;
    }

    if (isStorageTransientError(error)) {
      // Temporary server, network, proxy, or lock failure.
      if (error.outcome === "not-applied") {
        // Nothing was written; safe to retry after backoff.
        console.warn(
          `Transient ${error.code} after ${error.attempts} attempts; retrying`,
        );
      } else {
        // outcome === "unknown"; the write might have committed,
        // so read state back first.
        const hop = error.hop ?? "database";
        console.warn(
          `Ambiguous ${error.code} (${hop}); inspect state before retry`,
        );
      }
      throw error;
    }

    if (isRetryableStorageError(error)) {
      // Walks up to 8 cause levels (catches StorageWriteLockTimeoutError
      // and retryable SessionSpillError).
      console.warn("Retryable storage failure:", error);
      throw error;
    }

    if (error instanceof SessionAlreadyOpenError) {
      // Another live process holds this session claim (CLI exits with code 75).
      console.error(
        `Session ${error.sessionId} is open in pid ${error.pid}` +
          ` on ${error.host}`,
      );
      return;
    }

    if (error instanceof SessionConflictError) {
      // Another writer advanced the session sequence; reopen before writing.
      console.warn(
        `Session ${error.sessionId} advanced from seq ${error.expectedSeq}` +
          ` to ${error.actualSeq}; reopen`,
      );
      throw error;
    }

    if (error instanceof SessionNotFoundError) {
      console.error(
        `Session ${error.sessionId} doesn't exist in this store`,
      );
      return;
    }

    throw error;
  }
}
```

For the full list of storage error classes and cross-process `serializeStorageError()` and `rehydrateStorageError()`, see [Storage errors](/storage#storage-errors) and [Session and storage errors](/sdk/reference#session-and-storage-errors).

## Test custom storage adapters

If you implement a custom `SqliteDatabase` driver or storage adapter, import `registerSqliteDatabaseConformance()` from `@bastani/atomic/storage/testing`. It runs the conformance test suite of Atomic in your own test runner. The suite tests parameter binding, binary blobs, transactions, rollbacks, reopening, and typed error contracts:

```typescript
import { describe, it } from "vitest";
import {
  registerSqliteDatabaseConformance,
} from "@bastani/atomic/storage/testing";

registerSqliteDatabaseConformance(
  { describe, it },
  "CustomSqlAdapter",
  async (body) => {
    const database = await openCustomAdapter();
    try {
      await body({
        database,
        reopen: () => openCustomAdapter(),
        withRollbackFailure: async (cause, fn) => {
          // Inject a rollback failure using `cause` while running `fn`
          await fn();
        },
      });
    } finally {
      await database.close();
    }
  },
);
```

## Troubleshoot SDK storage

Use the following table to resolve common SDK storage issues:

| Error or symptom | Cause | Fix |
| --- | --- | --- |
| `StorageConfigError` with `credential-in-url` | The PostgreSQL `url` includes a password. | Remove the password from the URL and supply it through `password` or `secrets.password`. |
| `StorageConfigError` with `conflicting-token` | You passed both `password` and a cloud IAM `auth` mode to `openPostgresDatabase()`. | Omit `password` when setting `auth` to `"azure-entra"`, `"aws-iam"`, or `"gcp-iam"`. |
| `StoragePrefixError` on PostgreSQL | `prefix` contains uppercase characters or exceeds 24 characters. | Use a lowercase ASCII prefix of 24 characters or fewer. |
| Adapter module not found with `{ kind: "adapter" }` | `{ kind: "adapter" }` does not search your app's local `node_modules`. | Use `openPostgresDatabase()` with `{ kind: "database", database }`, install the adapter with `atomic install`, or pass a resolved file path. |
| `SessionManager.listAll(process.cwd())` misses SQLite sessions | Passing a string path scans that path as a JSONL directory. | Pass the open `SessionStore` (`SessionManager.listAll(store)`) or omit the argument. |
| Open SQLite handles or worker threads leak on shutdown | `SessionManager.create(cwd)` opened an internal store that `dispose()` does not own. | Open the `SessionStore` explicitly and close `runtime.dispose()`, `store.close()`, and `database.close()` in reverse order. |

## Next steps

<Columns cols={2}>
  <Card title="Operator storage setup" href="/storage">
    PostgreSQL roles, TLS, proxies, poolers, migrations, `atomic storage` commands, and custom drivers.
  </Card>
  <Card title="@bastani/atomic-storage-postgres" href="/libraries/storage-postgres">
    PostgreSQL adapter options, PgBouncer auto-detection, cloud IAM, and SQL helpers.
  </Card>
  <Card title="Use the TypeScript SDK" href="/sdk">
    `createAgentSession()`, workspaces, Intercom policies, and lifecycle hooks.
  </Card>
  <Card title="SessionManager API" href="/session-format#sessionmanager-api">
    Entry types, tree navigation, and session append methods, plus [SDK API reference](/sdk/reference).
  </Card>
</Columns>
