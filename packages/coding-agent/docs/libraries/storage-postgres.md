---
title: "@bastani/atomic-storage-postgres"
sidebarTitle: "@bastani/atomic-storage-postgres"
description: "Connect Atomic CLI or TypeScript SDK apps to PostgreSQL 16+ for shared sessions, worktree snapshots, and Intercom routing. Includes pooling, cloud IAM auth, HTTP proxies, and pooler auto-detection."
---

Use `@bastani/atomic-storage-postgres`—Atomic's optional PostgreSQL storage adapter—to store sessions, worktree snapshots, and Intercom multi-node routing in one shared [PostgreSQL](https://www.postgresql.org) database across multiple machines or SDK hosts. Unlike the six core libraries in [Standalone libraries](/libraries), Atomic does not bundle this storage adapter into `@bastani/atomic`; install it only when you use PostgreSQL.

This page covers these subjects:

- The package install, and the connection from the TypeScript SDK.
- `PostgresDatabaseOptions` configuration.
- Cloud Identity and Access Management (IAM) auth, Transport Layer Security (TLS), and proxies.
- CLI setup.

For database role creation SQL, migrations, and server administration, see [PostgreSQL setup](/storage/postgres). For all four SDK session stores and `createAgentSessionRuntime()`, see [Configure session storage](/sdk/storage). For repository snapshots, see [Worktree snapshots](/worktree-snapshots).

## Before you begin

Make sure your environment meets these requirements:

- **PostgreSQL 16 or later.** Atomic requires PostgreSQL 16+.
- **Node.js 24.20 or later.** The package ships plain JavaScript ECMAScript modules (ESM) with bundled TypeScript declarations and needs no TypeScript loader.
- **Database roles and schema migrations.** Create your owner and runtime roles and run `atomic storage migrate` before connecting from your app. See [Set up the database](/storage/postgres#set-up-the-database).

## Install the package

Install the package based on how you run Atomic.

For the Atomic CLI, install in user scope without `-l` so Atomic finds the adapter across projects:

```bash
atomic install npm:@bastani/atomic-storage-postgres
```

For a TypeScript SDK app, install the adapter alongside `@bastani/atomic`:

```bash
npm install @bastani/atomic-storage-postgres @bastani/atomic
```

If you use [cloud IAM authentication](#cloud-iam-authentication), also install the optional peer dependency for your cloud provider (`@azure/identity`, `@aws-sdk/rds-signer`, or `google-auth-library`).

## Connect from the TypeScript SDK

After you create your database roles and run `atomic storage migrate`, open a pooled database with `openPostgresDatabase()` and pass it to `createAgentSession()` or `SqlSessionStore.open()`:

```typescript
import { readFile } from "node:fs/promises";
import { createAgentSession } from "@bastani/atomic";
import { openPostgresDatabase } from "@bastani/atomic-storage-postgres";

const database = await openPostgresDatabase({
  url: "postgresql://RUNTIME_USER@DB_HOST:5432/DATABASE_NAME",
  // Accepts a string or an async callback called for each new connection.
  password: async () =>
    (await readFile("PASSWORD_FILE_PATH", "utf8")).trim(),
});

try {
  const { session } = await createAgentSession({
    // PostgreSQL prefixes must be lowercase and at most 24 characters.
    sessionStore: { kind: "database", database, prefix: "app_" },
  });
  try {
    await session.prompt("Summarize the open tasks in this repository");
  } finally {
    await session.dispose();
  }
} finally {
  await database.close();
}
```

Replace the following:

- `RUNTIME_USER`: your runtime PostgreSQL role, for example `atomic_runtime`.
- `DB_HOST`: your PostgreSQL server hostname.
- `DATABASE_NAME`: your target database name, for example `atomic`.
- `PASSWORD_FILE_PATH`: path to a mode-0600 file containing your runtime role password, for example `/run/secrets/postgres-password`.

Confirm that `session.prompt()` completes without throwing a connection or privilege error. `session.dispose()` leaves caller-owned database handles open so multiple sessions can share one handle. Always call `await database.close()` in your outer `finally` block.

## Configure `PostgresDatabaseOptions`

The following table lists every option accepted by `openPostgresDatabase(options)`:

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `url` | `string` (required) | Required | A `postgres://` or `postgresql://` URL with a username and no embedded password. Any password in the URL or a `password=` query parameter throws `StorageConfigError` (`credential-in-url`). |
| `password` | `string \| (() => Promise<string>)` | None | Password string or async callback called for each new connection and once on open to key the shared pool. Omit when using cloud `auth`; combining cloud `auth` with `password` throws `conflicting-token`. |
| `auth` | `"password" \| "azure-entra" \| "aws-iam" \| "gcp-iam"` | `"password"` | Credential strategy. Cloud modes fetch short-lived tokens per new connection through the matching cloud SDK. |
| `maxConnections` | `number` | `8` (`DEFAULT_MAX_CONNECTIONS`) | Maximum connections in the process's main pool (positive integer). Handles opened in the same process with identical connection, auth, schema, transport, and pool options share one main pool, one reader pool, and one `LISTEN` connection, closing them when the last handle closes. See [Tune for many concurrent agents](/storage/postgres#tuning-for-many-concurrent-agents). |
| `readerMaxConnections` | `number` | `2` (`DEFAULT_READER_MAX_CONNECTIONS`) | Maximum connections in the shared reader pool for `openReader()` handles, capped at `maxConnections`. Pass `0` to disable the separate reader pool so reads share the main pool. |
| `statementTimeoutMs` | `number` | `30000` (`DEFAULT_STATEMENT_TIMEOUT_MS`) | Maximum duration one SQL statement can run before PostgreSQL cancels it, in milliseconds (positive integer). |
| `connectTimeoutMs` | `number` | `10000` (`DEFAULT_CONNECT_TIMEOUT_MS`) | Maximum time to open a connection or wait for a free pooled connection, in milliseconds (positive integer). |
| `idleTimeoutMs` | `number` | `300000` (`DEFAULT_IDLE_TIMEOUT_MS`) | How long a pool's last connection stays open while idle, in milliseconds. Burst connections close after `SURGE_IDLE_TIMEOUT_MS` (`10000`) idle, or `idleTimeoutMs` if shorter. |
| `keepAliveIdleMs` | `number` | `60000` (`DEFAULT_KEEPALIVE_IDLE_MS`) | Idle time before TCP keepalive probes start on pooled connections, in milliseconds. |
| `maxPreparedStatements` | `number` | `256` (`DEFAULT_MAX_PREPARED_STATEMENTS`) on direct connections and PgBouncer 1.21+ with `max_prepared_statements > 0`; `0` behind other transaction poolers (auto-detected on the first connection) | Maximum statements each pooled connection keeps prepared so PostgreSQL parses and plans them once per connection. Pass `0` to force unnamed statements, or pass a positive integer to override auto-detection or change the cap. |
| `listenUrl` | `string` | Value of `url` | Direct session-mode endpoint for `LISTEN`/`NOTIFY` wake-ups when `url` connects through a transaction pooler. |
| `schema` | `string` | `"atomic"` (`DEFAULT_SCHEMA`) | Lowercase schema holding Atomic's tables. Databases whose existing tables live in `public` without an `atomic` schema keep using `public` until `atomic storage migrate` moves them. Every transaction runs `SET LOCAL search_path`. |
| `sdkSearchPaths` | `readonly string[]` | None | Extra npm prefix directories to search when loading a cloud IAM SDK not found beside the adapter. CLI adapter loading passes `<agentDir>/npm`, where `<agentDir>` is your Atomic agent directory (`~/.atomic/agent` by default). |
| `proxy` | `string` | Environment proxy variables | An `http://` or `https://` proxy URL for `CONNECT` tunneling (the adapter sends credentials in `Proxy-Authorization` and redacts them from errors), or `"none"` to connect directly. Overrides environment proxy variables for TCP hosts. |
| `socket` | `PostgresSocketFactory` | None | Custom transport callback `(target: ProxyTarget) => Duplex \| Promise<Duplex>` carrying PostgreSQL wire traffic, where `target` has `{ host, port }`. Atomic negotiates TLS over it as it does over a normal socket. Combining `socket` with `proxy` throws `conflicting-transport`. Unix socket directories always connect directly. |

## Exported API

The package exports the following runtime functions, constants, types, and default adapter module:

- **`openPostgresDatabase(options: PostgresDatabaseOptions): Promise<SqliteDatabase>`:** Opens and returns a pooled PostgreSQL-backed `SqliteDatabase` compatible with Atomic's session store APIs. It throws `StorageConfigError` when `url`, `auth`, `schema`, `proxy`, `socket`, or TLS options are invalid, or when cloud credentials are not available. It throws `StorageTransientError` or `StorageUnavailableError` when it cannot reach the server.
- **Default constants:** `DEFAULT_MAX_CONNECTIONS` (`8`), `DEFAULT_READER_MAX_CONNECTIONS` (`2`), `DEFAULT_STATEMENT_TIMEOUT_MS` (`30000`), `DEFAULT_CONNECT_TIMEOUT_MS` (`10000`), `DEFAULT_IDLE_TIMEOUT_MS` (`300000`), `SURGE_IDLE_TIMEOUT_MS` (`10000`), `DEFAULT_KEEPALIVE_IDLE_MS` (`60000`), `DEFAULT_MAX_PREPARED_STATEMENTS` (`256`), and `DEFAULT_SCHEMA` (`"atomic"`).
- **Types:** `PostgresDatabaseOptions`, `PostgresSocketFactory`, and `ProxyTarget`.
- **Default export:** `StorageAdapterModule` (`{ atomicStorageAdapter: 1, liveSecrets, openDatabase }`) used by Atomic CLI settings and `{ kind: "adapter" }` selections.

<Note>
**Low-level SQL translation helpers:** The package also exports these helpers:

- `numberPlaceholders(sql)` returns `sql` with positional `?` parameters numbered `$1`, `$2`, and so on. It does not number them in literals, quoted identifiers, and comments.
- `physicalIdentifiers(sql)` returns `sql` with unquoted identifiers longer than 63 bytes replaced by deterministic PostgreSQL physical names.

Standard apps do not need to call these helpers directly. They are for custom adapters or tools that translate Atomic SQLite queries to PostgreSQL.
</Note>

## Cloud IAM authentication

On Azure, AWS, and Google Cloud, set `auth` and omit `password` (and `secrets.password` in CLI settings). The adapter loads only the selected cloud provider's SDK on the first connection.

Tokens stay in memory, and never appear in settings or errors. They time out after 8 seconds. If the server rejects them (`28P01`, or Azure `28000`), Atomic clears them and tries again one time. Cloud tokens require TLS (`sslmode=verify-full` or `require`).

The following table lists the supported cloud `auth` modes, optional peer SDKs, CLI install commands, and credential sources:

| `auth` | Optional peer SDK | CLI user-scope install | Credential source |
| --- | --- | --- | --- |
| `azure-entra` | `@azure/identity` | `atomic install npm:@azure/identity` | `DefaultAzureCredential` for `https://ossrdbms-aad.database.windows.net/.default` (reused until 5 minutes before expiry) |
| `aws-iam` | `@aws-sdk/rds-signer` | `atomic install npm:@aws-sdk/rds-signer` | RDS `Signer` using the AWS default credential chain (`AWS_*`, profiles, IAM Roles for Service Accounts (IRSA), or instance profile) |
| `gcp-iam` | `google-auth-library` | `atomic install npm:google-auth-library` | `GoogleAuth` for `https://www.googleapis.com/auth/sqlservice.login` (Application Default Credentials (ADC), or Google Kubernetes Engine (GKE), Compute Engine (GCE), or Cloud Run metadata) |

For Azure, Amazon RDS/Aurora, and Google Cloud SQL role-grant SQL, see [Cloud identities](/storage/postgres#cloud-identities).

## TLS, HTTP proxies, and connection poolers

The adapter applies secure defaults for remote connections and adapts automatically to common proxy and pooler setups:

- **TLS defaults:** When `url` omits `sslmode`, Atomic applies `sslmode=verify-full` for remote hosts (checking `PGHOST` if the URL omits a host). For private certificate authorities (CAs), add `sslrootcert=CA_CERT_PATH` to the URL, where `CA_CERT_PATH` is the path to your CA certificate file. Without `sslrootcert`, `sslmode=require` verifies both certificate and hostname like `verify-full`, which is stricter than libpq. TLS query parameter names are case-sensitive, and unknown `sslmode` values fail immediately.
- **HTTP `CONNECT` proxies:** When `proxy` is omitted, remote TCP hosts check `https_proxy`/`HTTPS_PROXY`, then `all_proxy`/`ALL_PROXY` (when HTTP or HTTPS), then `http_proxy`/`HTTP_PROXY`, respecting `no_proxy`/`NO_PROXY`. Loopback hosts and Unix socket directories connect directly. Keep `sslmode=verify-full` (or `verify-ca` with a private CA) so TLS runs end to end through the tunnel.
- **Transaction poolers and wake-ups:** The adapter works with transaction-mode poolers (PgBouncer, Azure port `6432`, Supabase Supavisor, and Neon `-pooler`) with no session-level state. On the first connection, Atomic probes the server. It keeps prepared statements enabled (a maximum of `256`) on direct connections, and on PgBouncer 1.21+ with `max_prepared_statements > 0`. Behind other transaction poolers, it disables them automatically. Set `maxPreparedStatements` only to override auto-detection, or to change the per-connection limit.

  A process that listens for wake-ups, such as an Intercom broker, opens one extra `LISTEN` connection outside its pools. When `url` uses a transaction pooler, set `listenUrl` to a direct endpoint. If not, Atomic falls back to polling. See the [PgBouncer guide](/storage/postgres/pgbouncer).

## Configure the CLI

After you install the adapter in user scope and run `atomic storage migrate`, connect a machine to the shared database:

<Steps>
  <Step title="Write the runtime password to a mode-0600 file">
    Save the runtime password in a temporary owner-only file:

    ```bash
    (
      umask 077
      printf 'Runtime password: '
      read -rs password
      printf '\n'
      printf '%s' "$password" > ~/atomic-db-password
    )
    ```
  </Step>
  <Step title="Join the shared database">
    Register the database URL with Atomic (`atomic storage join` keeps its own copy of the password):

    ```bash
    atomic storage join \
      'postgresql://RUNTIME_USER@DB_HOST:5432/DATABASE_NAME' \
      --password-file ~/atomic-db-password
    ```

    Replace the following:

    - `RUNTIME_USER`: your runtime PostgreSQL role, for example `atomic_runtime`.
    - `DB_HOST`: your PostgreSQL server hostname.
    - `DATABASE_NAME`: your target database name, for example `atomic`.
  </Step>
  <Step title="Remove the temporary password file">
    Delete the temporary file after `atomic storage join` finishes:

    ```bash
    rm ~/atomic-db-password
    ```
  </Step>
  <Step title="Restart Intercom">
    Restart the local Intercom broker so it connects to the shared database:

    ```bash
    atomic intercom restart
    ```
  </Step>
  <Step title="Verify connectivity">
    Check the active storage status:

    ```bash
    atomic storage status
    ```

    Confirm that `atomic storage status` reports your PostgreSQL database as healthy and reachable.
  </Step>
</Steps>

## Troubleshoot `@bastani/atomic-storage-postgres` {#troubleshooting}

The following table maps common errors to their cause and fix:

| Error or SQLSTATE | Cause | How to fix |
| --- | --- | --- |
| `StorageConfigError` (`credential-in-url`) | Your `url` embeds a password or includes a `password=` query parameter. | Remove the password from `url` and pass it through `options.password` or `--password-file`. |
| `StorageConfigError` (`conflicting-token`) | You passed both `password` and a cloud `auth` mode. | Omit `password` when using `azure-entra`, `aws-iam`, or `gcp-iam`. |
| `StorageConfigError` (`conflicting-transport`) | You passed both `proxy` and `socket`. | Choose either `proxy` or a custom `socket` factory, not both. |
| `StorageConfigError` (`tls-parameter-case`) | Your `url` writes a TLS query parameter (such as `sslmode` or `sslrootcert`) with uppercase letters. | Write `sslmode`, `sslrootcert`, and other TLS parameter names in lowercase. |
| `StorageConfigError` (`unsupported-sslmode`) | Your `url` sets `sslmode` to an unrecognized value. | Use one of the six supported modes: `disable`, `allow`, `prefer`, `require`, `verify-ca`, or `verify-full`. |
| `StorageConfigError` (`auth-unavailable`) | The cloud IAM peer SDK is not installed or returned no credentials within 8 seconds. | Install the matching peer SDK (`@azure/identity`, `@aws-sdk/rds-signer`, or `google-auth-library`) and verify your cloud identity environment. |
| `StorageConfigError` (`missing-privilege`, SQLSTATE `42501`) | Your PostgreSQL role lacks a required table, schema, or extension privilege. | Run the exact `GRANT` or `atomic storage migrate` command shown in the error message. |
| `StorageTransientError` (`40001`, `40P01`, `55P03`, `57014`, or dropped connection) | A lock conflict, statement timeout, or transient network disconnect occurred. | Read-only and unwritten calls retry automatically; handle `StorageTransientError` for idempotent retries or raise `statementTimeoutMs`. |
| Auth (`28P01`), missing database (`3D000`), or TLS certificate failure | Invalid credentials, nonexistent database, or untrusted CA certificate. | Verify credentials and database name, or pass `sslrootcert=CA_CERT_PATH` (where `CA_CERT_PATH` is your CA certificate file path) for a private CA. |

## Next steps

- Configure roles, migrations, and cloud identities in the [PostgreSQL operator guide](/storage/postgres).
- Compare local SQLite, JSONL, in-memory, and PostgreSQL stores in [Configure session storage](/sdk/storage).
- Explore Atomic's other packages in [Standalone libraries](/libraries).
