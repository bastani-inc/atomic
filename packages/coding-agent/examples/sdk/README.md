# SDK examples

Runnable TypeScript examples showing how to embed Atomic programmatically through `createAgentSession()` and `createAgentSessionRuntime()`.

The runtime example (`13-session-runtime.ts`) shows how to build a recreate function that closes over process-global inputs and recreates `cwd`-bound services and sessions as the active working directory changes.

For full SDK guides and session storage recipes, see [TypeScript SDK](../../docs/sdk.md), [SDK session storage](../../docs/sdk/storage.md), and [Worktree snapshots](../../docs/worktree-snapshots.md).

## Examples

The following table lists every example script in order of complexity:

| File | Description |
| --- | --- |
| `01-minimal.ts` | Minimal session with all defaults. |
| `02-custom-model.ts` | Select a specific model and thinking level. |
| `03-custom-prompt.ts` | Replace or append to the system prompt. |
| `04-skills.ts` | Discover, filter, or replace skills. |
| `05-tools.ts` | Apply tool allowlists and exclusions. |
| `06-extensions.ts` | Log, block, or modify tool results with inline extensions. |
| `07-context-files.ts` | Load or override `AGENTS.md` context files. |
| `08-prompt-templates.ts` | Load file-based prompt templates. |
| `09-api-keys-and-oauth.ts` | Resolve API keys and configure OAuth credentials. |
| `10-settings.ts` | Override compaction, retry, and terminal settings. |
| `11-sessions.ts` | Use in-memory, persistent, continued, and listed sessions. |
| `12-full-control.ts` | Replace every default loader with no filesystem discovery. |
| `13-session-runtime.ts` | Manage runtime-backed session replacement across directories. |

## Before you begin

Before you run an example, confirm you have the following:

- Bun 1.4.5 or later installed on your `PATH`
- Provider credentials configured (for example, export `ANTHROPIC_API_KEY` or sign in with `atomic auth login`)

## Run an example

From `packages/coding-agent`, run any script with Bun:

```bash
cd packages/coding-agent
bun examples/sdk/01-minimal.ts
```

Confirm that the script streams the model's response to stdout and exits with status `0`.

## Quick reference

The following snippets show common `createAgentSession()` configurations. Always call `await session.dispose()` when finished so open resources and storage handles close cleanly:

```typescript
import { getModel } from "@bastani/atomic-ai/compat";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@bastani/atomic";

// Credential and model setup
const modelRuntime = await ModelRuntime.create();

// Minimal (omitting modelRuntime uses the active agent directory)
const { session } = await createAgentSession();

// Custom model and thinking level
const model = getModel("anthropic", "claude-opus-4-5");
const { session } = await createAgentSession({
  model,
  thinkingLevel: "high",
  modelRuntime,
});

// Modify system prompt
const loader = new DefaultResourceLoader({
  systemPromptOverride: (base) => `${base}\n\nBe concise.`,
});
await loader.reload();
const { session } = await createAgentSession({
  resourceLoader: loader,
  modelRuntime,
});

// Read-only tools
const { session } = await createAgentSession({
  tools: ["read", "search", "find", "ls"],
  modelRuntime,
});

// Default tools minus one tool
const { session } = await createAgentSession({
  excludedTools: ["ask_user_question"],
  modelRuntime,
});

// In-memory session storage
const { session } = await createAgentSession({
  sessionManager: SessionManager.inMemory(),
  modelRuntime,
});

// Full control without filesystem discovery
const customRuntime = await ModelRuntime.create({
  authPath: "AUTH_JSON_PATH",
  modelsPath: "MODELS_JSON_PATH",
});
const providerId = "anthropic";
const authController = new AbortController();
await customRuntime.setRuntimeApiKey(
  providerId,
  process.env.PROVIDER_API_KEY_ENV!,
  { signal: authController.signal },
);
await customRuntime.refresh({
  providers: [providerId],
  signal: authController.signal,
});
const resourceLoader = new DefaultResourceLoader({
  systemPromptOverride: () => "You are helpful.",
  extensionFactories: [myExtension],
  skillsOverride: () => ({ skills: [], diagnostics: [] }),
  agentsFilesOverride: () => ({ agentsFiles: [] }),
  promptsOverride: () => ({ prompts: [], diagnostics: [] }),
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  model,
  modelRuntime: customRuntime,
  resourceLoader,
  tools: ["read", "bash", "my_tool"],
  customTools: [myTool],
  sessionManager: SessionManager.inMemory(),
  settingsManager: SettingsManager.inMemory(),
});

// Stream output and run a prompt
session.subscribe((event) => {
  if (
    event.type === "message_update" &&
    event.assistantMessageEvent.type === "text_delta"
  ) {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});
try {
  await session.prompt("Hello");
} finally {
  await session.dispose();
}
```

Replace the following:

- `AUTH_JSON_PATH`: The path to your app's `auth.json` file.
- `MODELS_JSON_PATH`: The path to your app's `models.json` file.
- `PROVIDER_API_KEY_ENV`: The environment variable name holding your provider API key (for example `ANTHROPIC_API_KEY`).

## Options

The following table summarizes common `CreateAgentSessionOptions` fields:

| Option | Default | Description |
| --- | --- | --- |
| `modelRuntime` | Runtime created from the active agent directory | Credential and model runtime override. |
| `cwd` | `process.cwd()` | Working directory for project-local discovery. |
| `agentDir` | `~/.atomic/agent` (legacy `~/.pi/agent` also works) | Global config directory. |
| `model` | From settings, else first available | Model to use. |
| `thinkingLevel` | From settings, else `"medium"` (clamped to model capabilities) | Thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. |
| `tools` | Default active built-ins | Allowlist of tool names or `*` patterns across built-in, extension, and custom tools. |
| `excludedTools` | `[]` | Blocklist of tool names or `*` patterns applied after `tools`. |
| `customTools` | `[]` | Additional tool definitions. |
| `resourceLoader` | `DefaultResourceLoader` | Loader for extensions, skills, prompts, and themes. |
| `sessionStore` | Resolved settings or local SQLite session storage | Session storage selection or `SessionStore` instance (SQLite, JSONL, in-memory, or PostgreSQL). |
| `storage` | Process storage selection | Shorthand session-storage selection (`path`, `database`, `memory`, or `adapter`). |
| `sessionManager` | `await SessionManager.create(cwd)` | Explicit session manager override (outranks `sessionStore` and `storage`). |
| `snapshots` | From settings | Per-session [worktree snapshot](../../docs/worktree-snapshots.md) overrides. |
| `settingsManager` | `SettingsManager.create(cwd, agentDir)` | Settings overrides. |

## Events

Subscribe to session events with `session.subscribe()` to stream model output, monitor tool calls, and detect completion:

```typescript
session.subscribe((event) => {
  switch (event.type) {
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        process.stdout.write(event.assistantMessageEvent.delta);
      }
      break;
    case "tool_execution_start":
      console.log(`Tool: ${event.toolName}`);
      break;
    case "tool_execution_end":
      console.log(`Result: ${event.result}`);
      break;
    case "agent_settled":
      console.log("Done");
      break;
  }
});
```
