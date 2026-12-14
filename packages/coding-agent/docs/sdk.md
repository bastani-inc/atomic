---
title: "Use the TypeScript SDK"
sidebarTitle: "Use the SDK"
description: "Embed Atomic agent sessions in Node.js 24.20 or newer apps with programmatic control over models, tools, session storage, workspaces, and human input."
---

This guide is for Node.js and TypeScript developers embedding Atomic inside custom UIs, backend services, or automated pipelines. With this page, you can do these tasks:

- Make and control an `AgentSession`.
- Configure workspaces, session storage, and human input.
- Release idle sessions for a later wake-up.
- Handle SDK lifecycle errors.

If you want to drive Atomic from another language or isolate it in a subprocess, see [Drive Atomic over RPC](/rpc). To compare all programmatic modes, see [Choose an integration mode](/programmatic). For complete option lists and export signatures, see [SDK API reference](/sdk/reference).

Working examples live in [examples/sdk/](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/sdk).

<Columns cols={2}>
  <Card title="SDK API reference" href="/sdk/reference">
    Full options, `AgentSession` and `AgentSessionRuntime` methods, loaders, run modes, task supervision, error classes, and exports.
  </Card>
  <Card title="Configure session storage" href="/sdk/storage">
    Recipes for SQLite, JSONL, in-memory, and PostgreSQL session storage, `StorageProvider`, ownership rules, and `StorageError` handling.
  </Card>
  <Card title="Make structured decisions" href="/sdk/structured-decisions">
    Run typed classifier or chat decisions with `decide()`, `generateStructuredOutput()`, and `structured_output`.
  </Card>
  <Card title="Stream from a web server" href="/sdk/web-server">
    Build a streaming newline-delimited JSON (NDJSON) HTTP endpoint with Next.js App Router and `createAgentSession()`.
  </Card>
</Columns>

## Before you begin

Before you write your first SDK script, confirm that you have:

- Node.js 24.20.0 or newer (`node --version`).
- A provider credential configured in your environment (such as `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`) or saved with `atomic auth login` (see [Authentication](/getting-started/authentication)).
- Optional: Git 2.33 or newer if you plan to bind sessions to repositories with `workspace()`.

## Quick start

Follow these steps to install `@bastani/atomic` and run your first in-process session:

<Steps>
  <Step title="Install @bastani/atomic">
    Install the package with your package manager. Dependency install scripts are not required:

    ```bash
    npm install @bastani/atomic
    ```
  </Step>
  <Step title="Configure TypeScript ESM">
    In `package.json`, set `"type": "module"` for ECMAScript Modules (ESM). In `tsconfig.json`, set `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`, and `"strict": true`.
  </Step>
  <Step title="Create a session, stream deltas, and dispose cleanly">
    Save the following script and run it with your TypeScript runner or compiled ESM output:

    ```typescript
    import {
      createAgentSession,
      ModelRuntime,
      SessionManager,
    } from "@bastani/atomic";

    const modelRuntime = await ModelRuntime.create();

    const { session } = await createAgentSession({
      sessionManager: SessionManager.inMemory(),
      modelRuntime,
    });

    session.subscribe((event) => {
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent.type === "text_delta"
      ) {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
    });

    try {
      await session.prompt("What files are in the current directory?");
    } finally {
      await session.dispose();
    }
    ```

    Confirm that the response streams to stdout and the process exits cleanly after `session.dispose()` settles, for example:

    ```text
    The current directory contains package.json, tsconfig.json, and src/.
    ```
  </Step>
</Steps>

Keep these runtime building blocks in mind as you expand your host:

- **`ModelRuntime`:** Async runtime for credentials, native providers, and dynamic catalogs. Accepts `authPath`, `modelsPath`, `credentials`, runtime auth overrides, and catalog options (`allowModelNetwork`, `modelRefreshTimeoutMs`, `modelsStorePath`, `modelsStore`; see [Model catalog persistence and refresh](/sdk/reference#model-catalog-persistence-and-refresh)). Legacy synchronous facades `ModelRegistry` and `AuthStorage` remain available, and `readStoredCredential(provider, authPath?)` reads one stored credential.
- **Exact model restoration:** Call `await resolveRestoredModelReference(provider, modelId, modelRuntime)` to resolve an authenticated saved model (including custom or dynamic IDs) or receive `undefined` without falling back to a default.
- **Context helpers:** Root exports include `InlineExtension`, `buildContextEntries`, `sessionEntryToContextMessages`, `CompactionEntry`, and `sessionManager.buildContextEntries()`.

### Share Atomic's TypeBox registry {#sharing-atomics-typebox-registry}

Atomic ships its own TypeBox instance. If your app imports `typebox` directly, custom formats, settings, or locales will not reach Atomic's tool validation.

Import TypeBox from `@bastani/atomic/typebox` or its subpaths instead:

- `@bastani/atomic/typebox`
- `@bastani/atomic/typebox/compile`
- `@bastani/atomic/typebox/error`
- `@bastani/atomic/typebox/format`
- `@bastani/atomic/typebox/guard`
- `@bastani/atomic/typebox/schema`
- `@bastani/atomic/typebox/system`
- `@bastani/atomic/typebox/type`
- `@bastani/atomic/typebox/value`

## Core concepts

The following sections cover the core capabilities for configuring, isolating, and driving SDK sessions.

### Create a session

`createAgentSession()` makes an `AgentSession`. By default, bundled subagents, Model Context Protocol (MCP), web access, and Intercom are enabled. Standard user, project, and package discovery also applies, unless you give a custom `resourceLoader`.

The following example shows default creation alongside a custom tool and session storage selection:

```typescript
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
} from "@bastani/atomic";

// Defaults with DefaultResourceLoader
const { session } = await createAgentSession();

// Custom selection
const modelRuntime = await ModelRuntime.create();
const model = modelRuntime.getModel("anthropic", "claude-opus-4-5");
const { session: custom } = await createAgentSession({
  model,
  modelRuntime,
  tools: ["read", "bash"],
  // Or keep defaults and remove specific tools:
  // excludedTools: ["ask_user_question"],
  sessionManager: SessionManager.inMemory(),
});
```

Control startup behavior with these options:

- **Disable builtins or tools:** Pass `builtins: { "web-access": false, intercom: false }` to disable bundled packages. Passing `tools: []` or `noTools: "all"` disables every tool, including Intercom. `excludedTools` always wins and survives `/reload`. See [Tools](/sdk/reference#tools) for wildcard matching and MCP retention rules.
- **Startup hooks and rebinding:** `createAgentSession()` runs extension `session_start` hooks before resolving. Pass `extensionBindings` here if startup hooks need them; later `session.bindExtensions(...)` calls update bindings without replaying `session_start`.
- **Explicit recovery:** Opening a session never recovers interrupted work automatically. After your UI or logger is ready to display output, call `await session.startPendingRecovery("resume")`; it returns `{ replayed, dropped, completions, notices }`.

### Bind a Git workspace {#workspaces}

Bind a session to a Git repository, branch, and worktree with `workspace({ ... })` (requires Git 2.33 or newer). The following example creates a writable session and a read-only reviewer session on the same workspace:

```typescript
import { createAgentSession, workspace } from "@bastani/atomic";

const api = workspace({
  repo: "github.com/acme/product-service",
  base: "origin/main",
  branch: "feat/ticket-123",
});

const { session, workspace: binding } = await createAgentSession({
  workspace: api,
});
const reviewer = await createAgentSession({
  workspace: api.readOnly(),
});
```

Workspace bindings follow these rules:

- **Resolution:** A local `repo` must point to a repository root. Remote repositories clone once under `<storageHome>/repos/` (see [Storage home](/storage#storage-home)) and create worktrees after fetching. Missing branches start from `base`; existing worktrees must match the repository and branch. Explicit `cwd` must stay inside the worktree, and an explicit `sessionManager` must already point inside it (otherwise Atomic throws `WorkspaceConfigError`).
- **Interrupted setup:** If Atomic stopped while creating a worktree, retry `createAgentSession({ workspace: api })` with the same workspace. Atomic recreates the incomplete checkout and clears the stale branch lock it left behind, while leaving unrelated Git locks untouched. If another Git operation is running, wait for it to finish before retrying.
- **Read-only mode (`api.readOnly()`):** Removes and blocks `write`, `edit`, and `todo` even if listed in `tools`. Child sessions stay read-only even with their own workspace.
- **Persistence and pull requests:** Bindings persist as a `workspace_binding` entry and restore on reopen. Call `bindSessionWorkspace(workspace, sessionManager, signal?)` beforehand if you need the resolved path early. Inspect commits with `workspaceChangeSet(binding)` and open pull requests with `publishPullRequest(changeSet, { draft: true })`.
- **Errors:** Invalid options throw `WorkspaceConfigError`. Binding failures throw `WorkspaceBindingError` with `code` set to `wrong-repository`, `wrong-branch`, `conflicting-worktree-input`, `invalid-repository`, `unknown-base`, `cwd-outside-worktree`, `git-unavailable`, `git-failed`, `filesystem-failed`, `drift`, `writer-conflict`, or `incomplete-worktree`. See [Workspace](/sdk/reference#workspace) for the full helper and error-class list.

<Warning>
Read-only workspaces are not an OS sandbox. Shell tools (`bash`, `powershell`) can still run and change files. To prevent this, disable them with `tools` or `excludedTools`, or isolate the process in a container or VM.
</Warning>

### Enforce shared resource admission {#shared-resource-admission}

To enforce host-wide session and process capacity limits, pass a `resourceAdmission` service to `createAgentSession()`:

```typescript
import type { ResourceAdmission } from "@bastani/atomic";

const resourceAdmission: ResourceAdmission = {
  async acquire(kind, signal, request) {
    // Replace `capacity` with your host's semaphore or permit pool.
    if (request?.delegated) {
      const permit = capacity.tryAcquire(kind);
      if (!permit) {
        throw new Error("No capacity left for a delegated child session");
      }
      return async () => permit.release();
    }
    const permit = await capacity.acquire(kind, { signal });
    return async () => permit.release();
  },
};
const { session } = await createAgentSession({ resourceAdmission });
```

Follow these rules when implementing `ResourceAdmission`:

- **Kind and cancellation:** `kind` is `"session"` or `"process"`. Honor `signal` inside `acquire()` (`resourceAdmissionSignal` cancels a session wait; children inherit the service, not that signal) and keep release callbacks idempotent.
- **Avoid deadlocks on `request.delegated`:** Parent sessions hold their session permit while children run, so never queue `request.delegated` acquisitions. Grant immediately or throw, and size capacity above your maximum concurrent parents.
- **Permit lifetime and crash recovery:** Session permits release on clean `dispose()`; managed command permits release after confirmed process cleanup. On Unix, implement `permit.bindProcess({ kind: "unix-process-group", id })` to record process-group IDs for crash reconciliation (Windows reports no process-group identity).
- **Scoping:** Wrap async flows with `withResourceAdmission(service, fn)`. An explicit session service wins, and `resourceAdmission: null` opts out. Child sessions always use their own or parent service rather than a sender's scope.

### Share provider limits across processes

Each process tracks its own provider rate limits. To share limits across processes on one host (such as workers in a pool), broadcast each recorded limit to peers and apply incoming observations:

```typescript
import {
  applyProviderRateLimitObservation,
  observeProviderRateLimits,
  providerRateLimitObservations,
} from "@bastani/atomic";

const stopSharing = observeProviderRateLimits((observation) => {
  pool.broadcast(observation);
});
pool.onLimit((observation) => {
  applyProviderRateLimitObservation(observation);
});
pool.onJoin((worker) => {
  for (const observation of providerRateLimitObservations()) {
    pool.sendTo(worker, observation);
  }
});
pool.onClose(stopSharing);
```

These three functions coordinate rate limits without echo loops:

- `observeProviderRateLimits(listener)` calls `listener` each time the process records or extends a limit, and returns a function that stops observing.
- `providerRateLimitObservations()` returns active limits that have not ended yet, so newly started processes can catch up.
- `applyProviderRateLimitObservation(observation)` applies a limit from another process. It only extends a limit, ignores expired limits, counts no failure, and does not notify observers (preventing echo loops).

The following table lists the fields on `ProviderRateLimitObservation`:

| Field | Meaning |
| --- | --- |
| `provider` | The provider ID. |
| `model` | Set when the limit covers only this model. |
| `account` | A hash of the endpoint and credential, when known. |
| `origin` | For an account-wide wait, the model whose HTTP `429` set it when the response named no model. Only requests to that model are refused for it. |
| `cause` | `"server-error"` when a server error's retry advice set the wait. Requests it refuses fail with HTTP `503` instead of HTTP `429`. |
| `kind` | `"cooldown"` holds or refuses requests; `"unavailable"` marks an exhausted quota so fallbacks skip the account. |
| `untilEpochMs` | When the limit ends, in milliseconds since the Unix epoch. |

Pass observations unchanged. Without `origin`, a wait covers every model on the account, and without `cause`, it counts as a rate limit. Older Atomic versions ignore both fields and apply such waits to every model as a rate limit.

### Choose session storage

By default, sessions save to local SQLite at `~/.atomic/workflows/journal.sqlite` with the `session_` table prefix. Override session storage per session with `sessionStore`, `storage`, or an explicit `sessionManager`. For more information, see these pages:

- [Storage](/storage): CLI session storage setup.
- [Worktree snapshots](/worktree-snapshots): repository snapshots.
- [Configure session storage](/sdk/storage): complete recipes for all four session storage options, `createAgentSessionRuntime()` wiring, `SessionManager` operations, `JsonlSessionStore` `exactDirectory` behavior, adapter resolution, ownership rules, and `StorageError` handling.

The following table summarizes the four session storage options:

| Session storage | Package | How to pass it to `createAgentSession()` |
| --- | --- | --- |
| Local SQLite (default) | Built into `@bastani/atomic` (`@bastani/atomic/storage`) | `{ kind: "sqlite", path, prefix? }` or caller-owned `openNodeSqliteDatabase()` and `SqlSessionStore.open()` |
| JSON Lines (JSONL) directory | Built into `@bastani/atomic` | `{ kind: "jsonl", dir }` or caller-owned `JsonlSessionStore.open()` |
| In-memory | Built into `@bastani/atomic` | `new MemorySessionStore()` (caller-owned) or `{ kind: "memory" }` (discarded on `dispose()`) |
| PostgreSQL 16 or newer | [`@bastani/atomic-storage-postgres`](/libraries/storage-postgres) | `{ kind: "adapter", module: POSTGRES_ADAPTER_PACKAGE, ... }` or caller-owned `openPostgresDatabase()` |

To open a local SQLite session that Atomic opens and closes in `dispose()`, pass `sessionStore`:

```typescript
import { createAgentSession } from "@bastani/atomic";

const { session } = await createAgentSession({
  sessionStore: {
    kind: "sqlite",
    path: "./sessions.sqlite",
    prefix: "project_",
  },
});
try {
  await session.prompt("Summarize recent commits");
} finally {
  await session.dispose();
}
```

To share a caller-owned PostgreSQL pool across sessions (`npm install @bastani/atomic-storage-postgres`), pass `{ kind: "database", database }`:

```typescript
import { readFile } from "node:fs/promises";
import { createAgentSession } from "@bastani/atomic";
import { openPostgresDatabase } from "@bastani/atomic-storage-postgres";

// Pass a username-only URL (embedded passwords reject with credential-in-url).
const pgDb = await openPostgresDatabase({
  url: "postgresql://atomic_runtime@db.example.com:5432/atomic",
  password: async () =>
    (await readFile("/run/secrets/postgres-password", "utf8")).trim(),
});
try {
  const { session } = await createAgentSession({
    sessionStore: { kind: "database", database: pgDb, prefix: "project_" },
  });
  try {
    await session.prompt("Summarize recent commits");
  } finally {
    await session.dispose();
  }
} finally {
  await pgDb.close();
}
```

Keep these session storage rules in mind:

- **`sessionStore` versus `storage`:** `sessionStore` accepts a `SessionStore` instance (`SqlSessionStore`, `JsonlSessionStore`, `MemorySessionStore`) or a tagged selection (`{ kind: "sqlite" | "jsonl" | "memory" | "database" | "adapter", ... }`). `storage` uses the `settings.json` shape (`{ path, prefix? }`, `{ database, prefix? }`, `{ memory: true }`, or `{ adapter, options?, secrets?, prefix? }`) and does not support JSONL.
- **Precedence:** Atomic resolves session storage in order from `sessionManager`, `sessionStore`, `storage`, process flags and variables (`ATOMIC_SESSIONS_STORAGE` and `ATOMIC_STORAGE`), settings (`sessions.storage` before `storage`), and default SQLite. Memory is never an automatic fallback.
- **Ownership and mutations:** Atomic closes stores it opened from selection objects during `dispose()`, while leaving caller-owned `SessionStore`, `SessionManager`, and `database` instances open. Await every `SessionManager` write and every `atomic.appendEntry`, `setSessionName`, `setLabel`, `setThinkingLevel`, and `cycleThinkingLevel` call; there is no `flush()` method. `ExtensionContext.sessionSignal` aborts when reload or shutdown starts so extensions can cancel waits while finishing in-flight writes.

For CLI session commands, the full `SessionManager` method list, operator setup, and cross-machine resume, see [Sessions](/sessions), [SessionManager API](/session-format#sessionmanager-api), [Storage](/storage), and [Resume on any machine](/guides/resume-on-any-machine).

### Handle human input without a terminal

Pass `extensionBindings.humanInput` implementing all five `HostInput` methods (`confirm`, `select`, `input`, `editor`, `questionnaire`; `QuestionParams` and `QuestionnaireResult` are exported from `@bastani/atomic`). The following example attaches, withdraws, and reattaches a host input adapter:

```typescript
import { createAgentSession, type HostInput } from "@bastani/atomic";

async function attachApplication(humanInput: HostInput) {
  const { session } = await createAgentSession({
    extensionBindings: {
      humanInput,
      onDiagnostic: ({ level, source, message, sessionId }) => {
        console.log({ level, source, message, sessionId });
      },
    },
  });

  await session.abort(); // Cancels active work and pending questions
  await session.bindExtensions({ humanInput: null }); // Withdraws input adapter
  await session.bindExtensions({ humanInput }); // Reattaches callbacks
  return session;
}
```

Implement `HostInput` according to these contracts:

- **Routing and cancellation:** Every method receives `{ requestId, sessionId, signal, timeout? }`. Route prompts by `sessionId` (child sessions inherit explicit `humanInput`; see [Session-local task prompts](/sdk/reference#session-local-task-prompts)) and dismiss UI immediately when `signal` aborts. Abort, reload, and disposal invalidate pending replies, including late replies from callbacks that ignored `signal`.
- **Return contracts:**
  - `confirm` returns a boolean.
  - `select` returns one of the supplied options, or `undefined`.
  - `input` and `editor` return a string or `undefined`. They keep whitespace and empty strings.

  Malformed replies reject with an `Error` tagged with `code: "InvalidHostInput"`; `false`, cancellation, and errors never approve.
- **Omission rules:** Omitting `humanInput` at creation leaves no input handler unless `uiContext` supplies dialogs. Without either, dialogs reject with an `Error` tagged with `code: "HumanInputUnavailable"`, and `ask_user_question` returns `{ answers: [], cancelled: true, error: "no_ui" }`. Omitting `humanInput` on `bindExtensions()` keeps the active adapter; passing `null` withdraws it. `ui.custom` is not part of `HostInput`.
- **Diagnostics and caches:** `onDiagnostic` receives session-attributed notices (it does not intercept `console.*`). MCP OAuth Proof Key for Code Exchange (PKCE) state and web-provider config caches remain session-local, while durable MCP tokens persist by server name.

### Read stored session summaries

Read `session.sessionSummary` (`summary` and `summarizedThroughId`) or inspect `SessionManager.list()` and `SessionManager.listAll()`. Stored summaries stay readable when `sessionSummary.enabled` is `false`. `SessionManager.inMemory()` never generates summaries.

### Save and restore worktree snapshots {#worktree-snapshots}

Worktree snapshots are opt-in and off by default on fresh installs and after upgrading from 0.10.x. When you request them on with a valid `snapshots.storage` URL, give `snapshots` to `createAgentSession({ sessionManager, snapshots })`. Then it restores the disk-image snapshot of the session on the same OS, and returns `snapshotRestore` with `session`.

In these cases, `createAgentSession()` still opens only the conversation of the session, with a plain notice, and writes no snapshot data:

- Snapshots are off.
- Storage is not configured, or Atomic cannot reach it.
- The snapshot came from a different OS.

The following example reopens a saved session with disk-image snapshots enabled and saves a final release snapshot on close:

```typescript
import { createAgentSession, SessionManager } from "@bastani/atomic";

const sessionManager = await SessionManager.open(store, "SESSION_ID");
const { session, snapshotRestore } = await createAgentSession({
  sessionManager,
  snapshots: {
    on: true,
    storage: "az://ACCOUNT_NAME/atomic-snapshots/team-a",
  },
});

// Inspect status or save explicitly when idle:
const status = await session.snapshots.status();
await session.close({ snapshots: "save" });
```

Replace the following:

- `SESSION_ID`: The ID of a stored session in `store`.
- `ACCOUNT_NAME`: Your Azure storage account name.

Configure snapshot and blueprint behavior with these options:

- **Background blueprint builds:** By default in the SDK (`resume.waitForBlueprint: "tools"`), `createAgentSession()` returns immediately while blueprint setup runs in the background and gates tool calls. Call `await blueprintBuildSettled(sessionId)` to wait explicitly, register `onBlueprintBuildFinished(listener)` for warnings, or set `resume.waitForBlueprint: "prompt"` to block startup (see [Start the first turn while the build runs](/guides/resume-on-any-machine#start-the-first-turn-while-the-build-runs)).
- **Standalone and session helpers:** Use `prepareSnapshotBase()`, `initSnapshotWorktree()`, `saveSnapshot()`, `restoreSnapshot()`, `rollbackSnapshot()`, `forkSnapshot()`, `listSnapshots()`, `snapshotHead()`, `snapshotStatus()`, `session.snapshots`, `latestResumeTimings()`, `formatResumeTimings()`, and `session.exportToJsonl()`.

For snapshot setup, mount helpers, error codes, and retention details, see these pages:

- [Save and restore worktree snapshots](/worktree-snapshots)
- [Store snapshots in the cloud](/worktree-snapshots/cloud-storage)
- [Worktree snapshots reference](/worktree-snapshots/reference)
- [Resume sessions on any machine](/guides/resume-on-any-machine)

### Isolate Intercom groups and reach {#intercom-group-and-reach}

To isolate multi-session hosts in one process, pass broker-enforced `intercom` policies to `createAgentSession()` or `createAgentSessionFromServices()`:

```typescript
const { session } = await createAgentSession({
  intercom: { group: "doc-1842", reachable: ["doc-1907"] },
});

await session.intercom.setReachable(["doc-1907", "doc-2011"]);
```

Intercom policies follow these rules:

- **Home group and one-way reach:** `group` sets the session's home group, overriding `ATOMIC_INTERCOM_GROUP`, Intercom config, and project groups. `reachable` lists up to 1,000 one-way target groups (targets can reply to asks, not initiate messages). Subagents with `group: "x"` live under `<group>/x` and never inherit `reachable`.
- **Validation:** Atomic trims surrounding whitespace from group names. Names cannot be empty, cannot exceed 1,024 characters, and cannot use the reserved names `"auto"` or `"true"` (case-insensitively). Atomic removes duplicates and self-references in `reachable` automatically.
- **Live updates:** `setReachable()` updates live policy on the broker and leaves newly unreachable groups. Calling it on a session created without `intercom`, or passing an invalid group name or more than 1,000 reachable groups, throws `IntercomPolicyError` (which extends `TypeError`).

### Launch a subagent {#launch-a-subagent}

Use `session.subagents` to delegate work without asking the parent model to launch a child. The session that starts or resumes a run owns it and receives its heartbeats and completion notice. Keep that session open while the child works.

For an independent review, start without the parent conversation. This example waits up to 10 seconds for the review:

```typescript
const { childId, taskId } = await session.subagents.launch({
  agent: "codebase-analyzer",
  context: "fresh",
  task: "Check the README install command against package.json.",
});

const { outcome, result, currentTaskId } =
  await session.subagents.wait(taskId, 10_000);
if (outcome === "settled" && !currentTaskId) {
  if (result?.status === "completed") console.log(result.output);
  else console.error(result?.status, result?.reason);
} else {
  const [child] = await session.subagents.status(childId);
  console.log(child?.state, child?.taskId);
}
```

Save `childId` for control and recovery. A `taskId` identifies only one run. If the wait ends before the review finishes, wait again instead of launching another reviewer. See [Track subagents across runs](/orchestration#track-subagents-across-runs).

If you omit `context`, Atomic uses the agent's default. The bundled `worker` defaults to `"fork"`. A fork includes the conversation through the last completed turn and all enabled parent tools. For a review with fewer tools, use `context: "fresh"` with a restricted agent.

Teammates in the same Intercom group can [send findings directly](/subagents#peer-coordination), even if different sessions launched them. Use the recipient's `intercomTarget`, not its `taskId`. Group membership does not transfer ownership.

For all methods and wait outcomes, see [Subagent client](/sdk/reference#subagent-client).

### Configure subagent children {#subagent-children}

Subagent child sessions inherit the parent's `ModelRuntime`, settings, `agentDir`, `scopedModels`, `fallbackModels`, `customTools`, `resourceAdmission`, `humanInput`, and diagnostics. Working directory resolves in order: child `workspace`, child `cwd`, child `sessionManager.getCwd()`, then parent `cwd` or worktree.

Subagent child sessions follow these additional rules:

- **Tools:** Every [fork](/subagents#fresh-vs-forked-context) inherits all enabled parent tools. Only fresh subagents apply their own tool lists. Both modes respect the parent's `builtins`, `excludedTools`, `tools: []`, and `noTools: "all"` restrictions.
- **Nested delegation:** Children need the `subagent` tool and a depth below `subagents.maxDepth`. The chat that starts or resumes a run gets its updates. See [Delegation boundaries](/subagents#delegation-boundaries).
- **Human input overrides:** Pass explicit child `extensionBindings.humanInput` to override the parent adapter, or pass `null` to withdraw it. Shared callbacks distinguish children by `sessionId`.

### Drive a session {#driving-a-session}

`AgentSession` is the primary handle for prompting, queueing, model switching, events, compaction, and disposal. The following interface shows its core members:

```typescript
interface AgentSession {
  prompt(text: string, options?: PromptOptions): Promise<void>;
  steer(
    text: string,
    images?: ImageContent[],
    options?: Pick<PromptOptions, "source" | "expandPromptTemplates">,
  ): Promise<"handled" | "queued">;
  followUp(
    text: string,
    images?: ImageContent[],
    options?: Pick<PromptOptions, "source" | "expandPromptTemplates">,
  ): Promise<"handled" | "queued">;
  readonly queuedMessagesPaused: boolean;
  pauseQueuedMessages(): void;
  resumeQueuedMessages(): Promise<boolean>;

  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  subscribe(
    source: EventSource,
    handler: SessionEventHandler,
    options?: SessionSubscribeOptions,
  ): Subscription;

  sessionFile: string | undefined;
  sessionId: string;
  setModel(
    model: Model<Api>,
    options?: { persist?: boolean; thinkingLevel?: ThinkingLevel },
  ): Promise<void>;
  setThinkingLevel(
    level: ThinkingLevel,
    options?: { persist?: boolean },
  ): Promise<void>;
  cycleModel(
    direction?: "forward" | "backward",
    options?: { persist?: boolean },
  ): Promise<ModelCycleResult | undefined>;
  cycleThinkingLevel(
    options?: { persist?: boolean },
  ): Promise<ThinkingLevel | undefined>;
  setCompactionModel(
    model: string,
    scope?: "global" | "project",
    options?: { persist?: boolean },
  ): void;
  setDecisionModel(
    model: string,
    scope?: "global" | "project",
    options?: { persist?: boolean },
  ): void;

  agent: Agent;
  sessionManager: SessionManager;
  refreshContext(): void;
  model: Model<Api> | undefined;
  thinkingLevel: ThinkingLevel;
  messages: AgentMessage[];
  isStreaming: boolean;

  navigateTree(
    targetId: string,
    options?: {
      summarize?: boolean;
      customInstructions?: string;
      replaceInstructions?: boolean;
      label?: string;
    },
  ): Promise<{
    editorText?: string;
    cancelled: boolean;
    aborted?: boolean;
    summaryEntry?: BranchSummaryEntry;
  }>;
  compact(options?: SessionCompactOptions): Promise<VerbatimCompactionResult>;
  abortCompaction(): void;
  abort(options?: { pauseQueuedMessages?: boolean }): Promise<void>;
  dispose(): Promise<void>;
}
```

`AgentSession` also exposes `stopTurns()`, `sendUserMessage()`, `sendCustomMessage()`, `executeBash()`, `abortBash()`, `exportToJsonl()`, `exportToHtml()`, `getSessionStats()`, `getContextUsage()`, `setActiveToolsByName()`, `setScopedModels()`, `reload()`, and cache-warming controls (`cacheWarmingStatus`, `setCacheWarmingMode()`). See [AgentSession and AgentSessionRuntime](/sdk/reference#agentsession-and-agentsessionruntime) for every method.

Always `await session.dispose()` in `finally` (60-second drain limit). If any cleanup step fails or stalls, `dispose()` rejects with an `AggregateError` tagged with `code: "ShutdownFailed"` (inspect `error.errors` for the individual causes). Pass `{ pauseQueuedMessages: true }` when aborting before disposal so arriving background notices do not start another turn:

```typescript
try {
  await session.prompt("Refactor the parser");
} finally {
  await session.abort({ pauseQueuedMessages: true });
  await session.dispose();
}
```

Keep these model and extension rules in mind while driving a session:

- **Model and thinking updates:** `setModel(model, { thinkingLevel: "high", persist: true })` clamps unsupported thinking levels and optionally writes global defaults (project overrides still win at startup).
- **Live compaction and decision model switches:** `setCompactionModel(model, scope?, options?)` and `setDecisionModel(model, scope?, options?)` update the active session immediately without restarting or running `/reload`, saving to `"global"` or `"project"` settings unless you pass `{ persist: false }`. For compaction, pass `""` or `"auto"` for automatic memory compaction or an exact compactor `provider/model` ID. For decisions, pass an exact registered classifier `provider/model` ID or `""` to unset it (when you omit `scope`, a trusted project override updates in place). Invalid values throw `CompactionConfigError`, `DecisionConfigError`, or `DecisionModelUnavailableError` synchronously without mutating the active setting. See [Compaction](/compaction) and [Make structured decisions](/sdk/structured-decisions).
- **Closed-session rejections:** Extension APIs reject new actions with an `Error` tagged with `code: "SessionClosed"` after close or reload starts. Give `atomic.exec()` calls timeouts or abort signals. Custom messages with `persistWhenStreaming: true` survive reload.

#### Subscribe to external event streams

To subscribe a session to external event streams without extra content in the main conversation context, give an `EventSource` to `session.subscribe()`. `maxConcurrent` is `4` by default. `name` and `maxRate` are optional:

```typescript
import { githubReviews } from "@bastani/atomic";

const subscription = session.subscribe(
  githubReviews({ repo: "acme/api", pr: 42 }),
  async (_event, child) => {
    await child.task({
      prompt:
        "Report a review only if it requests changes, with the files it names.",
    });
  },
  { maxConcurrent: 2 },
);
// Later: await subscription.close();
```

Event subscriptions follow these rules:

- **Child tasks:** `child.task({ prompt, model?, thinkingLevel?, tools?, noTools?, excludedTools? })` runs a short-lived child session (`<name>#<index>/<eventId>`) equipped with `report_to_subscriber` (call `child.report()` directly when `noTools: "all"`), returning `{ text, sessionId }`. Disposing of the parent aborts children (`AbortError`, with cleanup errors in `cleanupCause`). Sessions not created with `createAgentSession()` fail with `SubscriptionChildUnavailableError`.
- **Reporting and deduplication:** `child.report(text)` sends an `event_report` custom message (`details: { subscriptionId, eventId, child }`), persisted before returning if streaming. Atomic records processed event IDs in `event_subscription_processed` entries and finished child answers (up to 500 characters) in `event_subscription_child` entries. Persistence failures reject `subscription.done` with `SubscriptionRecordError`. Pass `subscription.id` to `publishEvent()` to bridge custom webhooks.

#### Drain work on reload and shutdown {#finishing-admitted-work}

Disposal and reload drain admitted callbacks, model refreshes, and `atomic.exec()` subprocesses. Follow these rules:

- Register cleanup before you get resources.
- Give timeouts or abort signals to subprocesses.
- Unsubscribe `atomic.events.on()` listeners when you are done.
- Never await disposal from inside a cleanup handler.

Keep these shutdown details in mind:

- **`runtime.dispose()`:** Rejects new replacements, drains pending work, waits up to 3 seconds for in-flight OAuth token refreshes, and stops Intercom broker startup. Pass `{ fromSignal: true }` on `SIGTERM` or `SIGHUP` so `session_shutdown` handlers receive the signal flag.
- **Unrecovered settings and bash IDs:** Unrecovered `persist: true` settings write failures cause `dispose()` to reject with `AggregateError` (`code: "ShutdownFailed"`). `executeBash()` IDs are correlation IDs: `abortBash(id)` cancels all active calls sharing that ID.
- **Reload effects:** For `publishExtensionContextEffect` and `registerExtensionContextRetirementEffect`, see [Reload lifecycle and resource ownership](/sdk/reference#reload-lifecycle-and-resource-ownership).

#### Compact context and navigate the session tree {#compaction-and-tree-navigation}

`session.compact({ query?, compactionModel? })` does these steps:

1. Stops active runs.
2. Clears the context, or replaces it with output from a configured compactor model, such as `morph/morph-compactor`.
3. Appends a `verbatim-lines` `compaction` entry.
4. Returns `VerbatimCompactionResult` (`form: "cleared" | "compacted"`).

To trigger compaction with a focus query, run:

```typescript
const result = await session.compact({ query: "keep the auth decisions" });
console.log(result.form, result.history?.boundaryEntry);
```

Compaction and tree navigation behave as follows:

- `session.compact()` rejects with `CompactionStateError` (`code: "nothing-to-compact"`) when nothing new has entered context since the last boundary; concurrent calls coalesce.
- Call `session.setCompactionModel(model, scope?, options?)` to change the configured compactor live. A chat, classifier, or unknown `compactionModel` ID clears the context with a notice instead of failing. See [Compaction errors](/compaction/reference#compaction-errors), [Compaction](/compaction), and [Session format](/session-format#compactionentry).
- `session.navigateTree()` rejects if the session is streaming, compacting, or summarizing a branch, leaving the active branch unchanged.

### Replace and rehydrate sessions

When your app displays progress while opening a session, see [Show your own loading indicator](/sessions#show-your-own-loading-indicator) to wire progress events from `runtime.subscribe()`.

Use `createAgentSessionRuntime()` and `AgentSessionRuntime` when your host needs session replacement (`newSession()`, `switchSession()`, `fork()`, cloning with `fork(entryId, { position: "at" })`, `importFromJsonl()`) with rebuilt working-directory services:

```typescript
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from "@bastani/atomic";

const createRuntime: CreateAgentSessionRuntimeFactory = async ({
  cwd,
  sessionManager,
  sessionStartEvent,
}) => {
  const services = await createAgentSessionServices({ cwd });
  return {
    ...(await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
    })),
    services,
    diagnostics: services.diagnostics,
  };
};

const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  sessionManager: await SessionManager.create(process.cwd()),
});
```

After any replacement, `runtime.session` points to the new session. Re-subscribe to events, call `bindExtensions()` again, call `runtime.takeResumeNotices()` to display resume warnings, and call `startPendingRecovery("resume")` after `switchSession()`. Give `interactive: true` to `createAgentSessionRuntime()` only when you attach an interactive UI. The default is `false`. As a result, resumed worktree blueprint builds run behind the first turn, unless `resume.waitForBlueprint` is set.

### Release idle sessions {#releasing-idle-sessions}

A host can put sessions to sleep and wake them on new machines. A long-lived server can manage many idle conversations. In these hosts, use these calls:

- `session.release()` releases in-memory resources: the agent loop, extensions, tools, timers, MCP, and Intercom connections.
- `runtime.rehydrate(sessionId)` restores them when you need them.



```typescript
const released = await session.release(); // { sessionId, cwd, sessionFile? }
const live = await runtime.rehydrate(released.sessionId);
await live.prompt("Here is the CI result you were waiting for.");
await live.release();
```

Release and rehydration follow these rules:

- **Auto-release:** Pass `releaseWhenIdle: { afterMs }` (`0` to `2,147,483,647` ms; invalid values throw `AgentReleaseConfigError`) to `createAgentSession()` or `createAgentSessionFromServices()`. Combining `releaseWhenIdle` with `SessionManager.inMemory()` rejects immediately in `createAgentSession()` with `AgentRehydrateError` (`code: "not-reopenable"`) before constructing the session. If the session is busy when the timer fires, Atomic reschedules for another `afterMs` instead of failing. Wakes are coordinated by the process-wide `agentWakeDispatcher()` (`handle`, `deliver`, `onUnobservedFailure`, `whenIdle`, `stats()`).
- **Lifecycle:**
  - `release()` emits `session_released` before it closes. It rejects with retryable `session-busy` if the session streams, compacts, runs shells or background tasks, or holds queued messages.
  - `rehydrate()` opens at the active context window. `readHistory()` and `readEntry()` get older entries. It shares `services` with a matching `cwd`, and runs with `runtime.session` without replacing it. It combines concurrent calls into one, and closes on `runtime.dispose()`.
- **Memory:** After `release()` resolves, Atomic no longer holds the live session. When your code drops its own references to the session, its agent loop, loaded context, extensions, tools, and listeners are released.
  - The history stays where the session store keeps it. This is on disk for SQLite, JSONL, and PostgreSQL. It is in RAM for a directly constructed `MemorySessionStore`, or when a spill to disk fails (see the next rule).
  - Each `rehydrate()` loads the same context again. As a result, when you release and rehydrate a session many times, the JavaScript heap of the engine does not grow.

  One exception: shared `services` keep the first session that loaded their extensions. Create that session first and keep it open, as `runtime.session` is.
- **In-memory store spilling:** A directly constructed `new MemorySessionStore()` keeps released session history in RAM. A memory store that you open through `resolveSessionStore(cwd, { agentDir, sessionStore: { kind: "memory" } })` enables disk spilling:
  - It spills to private owner-only files (`0700`/`0600`) under `<agentDir>/released-history/`, with integrity checks. Missing or corrupt files cause `SessionSpillError`. See [Storage errors](/storage#storage-errors).
  - Atomic removes spill files on exit, and on restart after crashes.

  Hosts that run in worker threads must close stores before `worker.terminate()`. Custom stores can implement `releaseSession(id)`, `readEntryRange(id, query)`, and `readForkWindow(id, entryId)`.

Release and wake errors throw `AgentRehydrateError` (guards `isAgentRehydrateError`, `isAgentReleaseConfigError`, `isRetryableAgentRehydrateError`; cross-process `serializeAgentRehydrateError` and `rehydrateAgentRehydrateError`). The following table lists every error code:

| Class | `code` | When | Fields | What to do |
| --- | --- | --- | --- | --- |
| `AgentReleaseConfigError` | `invalid-release-policy` | Invalid `releaseWhenIdle.afterMs` (must be `0` to `2,147,483,647`). | `source`, `field`, `value` | Fix the option value. |
| `AgentRehydrateError` | `session-busy` | `release()` called while active work or queued messages remain (`retryable: true`). | `sessionId`, `activity` | Wait for `agent_settled` or background tasks, then retry. |
| `AgentRehydrateError` | `not-reopenable` | Session uses private `SessionManager.inMemory()` or a session-owned memory store. | `sessionId`, `storage` | Use SQLite, JSONL, PostgreSQL, or a caller-owned `MemorySessionStore`. |
| `AgentRehydrateError` | `session-not-found` | Session is missing in this node's session storage. | `sessionId`, `storage`, `localOnly` | Verify the ID, or join shared session storage (`atomic storage join`). |
| `AgentRehydrateError` | `no-wake-handler` | Wake delivered to an unregistered namespace. | `wakeKey`, `namespace` | Register a handler with `handle()` first. |
| `AgentRehydrateError` | `wake-handler-conflict` | Duplicate handler registered for a namespace. | `namespace` | Dispose of the existing handler first. |
| `AgentRehydrateError` | `wake-failed` | Wake handler failed (`cause` has detail). | `wakeKey`, `wakes` | Fix the cause and redeliver. |
| `AgentRehydrateError` | `release-failed` | Clean close failed during release or runtime dispose (memory still released). | `sessionId`, `storage` | Rehydrate and inspect recent entries before continuing. |

### Send prompts and queue messages

`session.prompt()` accepts the following `PromptOptions`:

```typescript
interface PromptOptions {
  expandPromptTemplates?: boolean;
  images?: ImageContent[];
  streamingBehavior?: "steer" | "followUp";
  startTurnOnly?: boolean;
  source?: InputSource;
  preflightResult?: (
    success: boolean,
    disposition?: "handled" | "queued" | "started",
  ) => void;
}
```

Prompt and queue methods behave as follows:

- **Basic versus streaming prompts:** `prompt()` expands file-based prompt templates and runs extension commands immediately, even while streaming. Calling `prompt()` while streaming without `streamingBehavior` throws `AgentSessionBusyError` (`code: "agent_session_busy"`, guard `isAgentSessionBusyError`). Prompts arriving during compaction queue automatically.
- **`startTurnOnly`:** When `true`, `prompt()` starts a turn only if the session is idle and queued messages are not paused. Otherwise it sends and queues nothing, calls `preflightResult(true, "handled")`, and resolves with `undefined`.
- **`preflightResult(success, disposition?)`:** Fires once before `prompt()` settles (`true` with `"handled"`, `"queued"`, or `"started"`; `false` on preflight rejection).
- **`steer()` and `followUp()`:** Accept `(text, images?, options?)` and return `Promise<"handled" | "queued">`. During streaming, they queue. If the session is idle and has messages, they start a turn immediately. On empty or aborted sessions, they stay queued. They expand templates, and reject extension commands.
- **Queue control:** `clearQueue()` returns `{ steering, followUp, typed?, images? }` (`typed` preserves pre-hook text so re-submitting does not rerun hooks). `pauseQueuedMessages()` holds queues across an abort boundary; `resumeQueuedMessages()` releases the hold once (returning `true` if held work existed) without starting a turn.

### Inspect `Agent` and `AgentState`

Access the underlying [`@bastani/atomic-agent-core`](/libraries/agent-core) `Agent` through `session.agent` (`state.messages`, `model`, `thinkingLevel`, `systemPrompt`, `tools`, `streamingMessage`, `errorMessage`, and `waitForIdle()`).

`session.sessionManager` is the source of truth for model context (see [SessionManager API](/session-format#sessionmanager-api)). Never mutate `session.agent.state.messages` directly to restore history. Instead, pass entries to `SessionManager.inMemory(cwd, { id }, entries)` before `createAgentSession()`, call `session.navigateTree()`, or append with `session.sessionManager.appendMessage()` followed by `session.refreshContext()`.

### Collect transcripts from events

Use `session.subscribe((event) => ...)` to subscribe to these events:

- `message_start`, `message_update`, and `message_end`.
- `tool_execution_start`, `tool_execution_update`, and `tool_execution_end`.
- `agent_start`, `agent_end`, `agent_settled`, `turn_start`, `turn_end`, and `queue_update`.
- `compaction_start`, `compaction_end`, and `session_storage_reconnect`.
- `delivery_overdue` and `delivery_recovered`. See [Delivery reports](/json#delivery-reports).
- Retry or fallback events.

Never change the live partial object of `message_start`. For subscribers that start during a turn, use `session.agent.state.streamingMessage` as the initial value.

To reduce events into ordered JSON-serializable parts (`text`, `thinking`, and `toolCall` paired with its `result`), use `createTranscript()`:

```typescript
import { createTranscript } from "@bastani/atomic";

const transcript = createTranscript();
session.subscribe((event) => transcript.apply(event));

await session.prompt("List the files here");
console.log(JSON.stringify(transcript.parts()));
```

Pass `toolResult: (name) => "details" | "content"` to prefer structured `details` over text. `createTranscript()` omits redacted thinking and ignores nested tool events (`parentToolCallId`). A `toolCall` part gains its `result` (`isError`, `isPartial`) when the tool emits progress or finishes, with `isPartial: true` until completion. If the message fails or aborts, unfinished tool calls receive an error result carrying the error message.

## Complete example

The following end-to-end example configures `ModelRuntime`, registers a custom tool using `@bastani/atomic/typebox`, applies in-memory settings, overrides the system prompt, streams text deltas, and disposes cleanly:

```typescript
import { join } from "node:path";
import { Type } from "@bastani/atomic/typebox";
import {
  AuthStorage,
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@bastani/atomic";

const agentDir = "AGENT_DIR";
const authStorage = AuthStorage.create(join(agentDir, "auth.json"));
const modelRuntime = await ModelRuntime.create({
  credentials: authStorage,
  modelsPath: null,
});

if (process.env.ANTHROPIC_API_KEY) {
  const providerId = "anthropic";
  const authController = new AbortController();
  await modelRuntime.setRuntimeApiKey(
    providerId,
    process.env.ANTHROPIC_API_KEY,
    { signal: authController.signal },
  );
  await modelRuntime.refresh({
    providers: [providerId],
    signal: authController.signal,
  });
}

const statusTool = defineTool({
  name: "status",
  label: "Status",
  description: "Get system status",
  parameters: Type.Object({}),
  execute: async () => ({
    content: [{ type: "text", text: `Uptime: ${process.uptime()}s` }],
    details: {},
  }),
});

const model = modelRuntime.getModel("anthropic", "claude-opus-4-5");
if (!model) throw new Error("Model not found");

const settingsManager = SettingsManager.inMemory({
  compaction: { enabled: false },
  retry: { enabled: true, maxRetries: 2 },
});

const loader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir,
  settingsManager,
  systemPromptOverride: () => "You are a minimal assistant. Be concise.",
});
await loader.reload();

const { session } = await createAgentSession({
  cwd: process.cwd(),
  agentDir,
  model,
  thinkingLevel: "off",
  modelRuntime,
  tools: ["read", "bash", "status"],
  customTools: [statusTool],
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(),
  settingsManager,
});

session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

try {
  await session.prompt("Get status and list files.");
} finally {
  await session.dispose();
}
```

Replace the following:

- `AGENT_DIR`: The directory where Atomic stores auth and config files for this host, for example `"/var/lib/payments-agent"`.

## Runtime notes and upgrades

Use these sections when handling SDK errors, upgrading in place, or moving off older Node.js releases.

### Error classes versus `.code`-tagged errors

<Note>
`NativeModuleUnavailableError` is an exported class (`code: "NativeModuleUnavailable"`). `ShutdownFailed`, `HumanInputUnavailable`, `InvalidHostInput`, `BuiltinUnavailable`, and `SessionClosed` are not exported classes. They are standard `Error` instances, or `AggregateError` for `ShutdownFailed`, with string `.code` properties. Branch on `(error as { code?: string }).code` instead of `instanceof`.
</Note>

### Update Atomic while your process runs

`npm install`, `pnpm add`, or `bun add` can replace `@bastani/atomic` while a Node.js host runs. Then the modules that are already loaded stay in memory, and new imports load from disk.

`createAgentSession()` verifies `@bastani/atomic-natives` before opening a session and throws `NativeModuleUnavailableError` when it cannot load or does not match the running release:

- If the native module was missing on disk, later calls retry after it is installed.
- If a native module from a different release was already loaded, `createAgentSession()` continues to throw `NativeModuleUnavailableError` until the process restarts. After you install the matching release again, the error message changes.

Restart the host process after an in-place update if it launched on an older Atomic release or before importing `@bastani/atomic/rpc-entry`.

### Upgrade from Node.js 22 hosts {#node-22-hosts}

Atomic requires Node.js 24.20.0 or newer and does not run on Node.js 22. To upgrade a Node.js 22 host:

1. Check your installed version with `node --version`.
2. Install Node.js 24.20.0 or newer from [nodejs.org](https://nodejs.org/en/download), or with `nvm install 24`, `fnm install 24`, or `mise use -g node@24`.
3. Reinstall project dependencies with `npm install`.
4. If you used `--experimental-async-context-frame` on Node.js 22, remove it from your startup command. Node.js 24 does not start with that flag.

See [Node.js version](/getting-started/installation#nodejs-version) for details.

### Migrate from earlier Atomic releases

When upgrading an older Node.js host, apply these changes:

- **Builtins load automatically:** Remove manual registration of shipped builtin extensions. Disable them selectively with `builtins` and restrict tools with `tools` or `excludedTools` (`tools: []` excludes Intercom too).
- **Host input:** Supply all five `HostInput` methods (`confirm`, `select`, `input`, `editor`, `questionnaire`) on `extensionBindings.humanInput`, honoring abort signals and returning literal `true` only on explicit approval. Omission rejects with `code: "HumanInputUnavailable"`.
- **Removed `workflows` builtin:** Remove `workflows` from `builtins`; Atomic removed workflow SDK exports. Convert older workflow files into skills (see [Migrating workflows](/orchestration/migrating-workflows)).
- **Async disposal:** Always `await session.dispose()` in `finally`. Disposal can reject with `AggregateError` (`code: "ShutdownFailed"`) after attempting all cleanup; do not swallow it or call `process.exit()`.
- **Diagnostics and packaging:** Capture operational events through `extensionBindings.onDiagnostic`. If creation fails with `code: "BuiltinUnavailable"`, reinstall the full package instead of copying only `dist/index.js`.
- **Removed experimental client:** Atomic removed `@bastani/atomic/client`. Embed `createAgentSession()` directly or drive [RPC mode](/rpc) (`--mode rpc` or `@bastani/atomic/rpc-entry`).

## Troubleshoot SDK issues {#troubleshooting}

Use the following table to resolve common SDK errors:

| Error or symptom | Cause | Fix |
| --- | --- | --- |
| `AgentSessionBusyError` (`code: "agent_session_busy"`) | You called `session.prompt()` while a turn was streaming without `streamingBehavior`. | Wait for the active prompt to finish, or pass `{ streamingBehavior: "steer" }` or `{ streamingBehavior: "followUp" }`. |
| `Error` with `code: "HumanInputUnavailable"` | An extension or tool opened a dialog without `extensionBindings.humanInput` or `uiContext`. | Supply all five `HostInput` methods in `extensionBindings.humanInput`, or exclude `ask_user_question` in headless services. |
| `AggregateError` with `code: "ShutdownFailed"` | One or more cleanup steps failed or stalled during `dispose()` or reload. | Inspect `error.errors`, ensure `atomic.exec()` calls use timeouts or abort signals, and abort with `{ pauseQueuedMessages: true }` before disposal. |
| `NativeModuleUnavailableError` | `@bastani/atomic-natives` is missing or mismatched after an in-place package update. | Reinstall `@bastani/atomic` and restart the Node.js process. |
| Custom TypeBox formats do not apply to tools | Your app imported `typebox` directly instead of Atomic's bundled instance. | Import TypeBox from `@bastani/atomic/typebox` and its subpaths. |
| `AgentRehydrateError` (`code: "not-reopenable"`) | You enabled `releaseWhenIdle` or called `release()` on `SessionManager.inMemory()`. | Use SQLite, JSONL, PostgreSQL, or a caller-owned `MemorySessionStore`. |

## Next steps

<Columns cols={2}>
  <Card title="SDK API reference" href="/sdk/reference">
    Find all factory options, `AgentSession` and `AgentSessionRuntime` methods, run modes, and exports.
  </Card>
  <Card title="Configure session storage" href="/sdk/storage">
    Wire SQLite, JSONL, in-memory, and PostgreSQL session storage with explicit ownership and error handling.
  </Card>
  <Card title="Make structured decisions" href="/sdk/structured-decisions">
    Evaluate typed classifier and chat decisions with `decide()` and `generateStructuredOutput()`.
  </Card>
  <Card title="Stream from a web server" href="/sdk/web-server">
    Expose an `AgentSession` behind a Next.js App Router endpoint with NDJSON streaming.
  </Card>
</Columns>
