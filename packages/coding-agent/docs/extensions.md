---
title: "Build extensions"
sidebarTitle: "Overview"
description: "Build TypeScript extensions that add custom tools, slash commands, lifecycle hooks, and terminal UI to Atomic."
---

This guide is for developers extending Atomic with TypeScript or JavaScript modules. With this page, you can make and test an extension that adds custom tools, slash commands, lifecycle hooks, or terminal user interface (TUI) components. You do not need a separate build step.

If an extension is heavier than you need, compare skills, prompt templates, and themes on [Build with Atomic](/build). Before enabling project-local extensions in an unfamiliar repository, review Atomic's project-trust boundary in [Security](/security).

<Columns cols={2}>
  <Card title="Write an extension" href="/extensions/authoring">
    Structure an extension, manage state across reloads, register custom tools, and customize terminal rendering.
  </Card>
  <Card title="Extension events" href="/extensions/events">
    Find all lifecycle events, payload shapes, handler chaining rules, and return contracts.
  </Card>
  <Card title="Build custom UI" href="/extensions/ui">
    Build dialogs, widgets, host-native pickers and forms, custom components, overlays, and message renderers.
  </Card>
  <Card title="Extension API reference" href="/extensions/api-reference">
    Reference `ExtensionContext`, `ExtensionToolContext`, `ExtensionCommandContext`, `ExtensionAPI` methods, and typed errors.
  </Card>
  <Card title="Extension examples" href="/extensions/examples">
    Browse runnable extensions shipped with Atomic for tools, gates, UI, sandboxes, and providers.
  </Card>
  <Card title="SDK extensions" href="/sdk/reference#extensions">
    Load extensions programmatically with `DefaultResourceLoader`, pass inline factories, or register standalone `customTools`.
  </Card>
</Columns>

## What extensions can do

The following table maps common customization goals to the main extension APIs:

| Goal | Primary API |
| --- | --- |
| Add or override model-callable tools | `atomic.registerTool()` |
| Gate tool calls, edit context, or customize compaction | `atomic.on("tool_call" \| "context" \| "session_before_compact", ...)` |
| Prompt for input or show status and widgets | `ctx.ui.select()`, `confirm()`, `input()`, `custom()`, `setStatus()`, `setWidget()` |
| Add interactive slash commands and keyboard shortcuts | `atomic.registerCommand()`, `atomic.registerShortcut()` |
| Persist durable data or keep objects alive across `/reload` | `atomic.appendEntry()`, `sessionScopedExtensionState()` |
| Register custom model providers or runtime Model Context Protocol (MCP) servers, and call your servers' tools | `atomic.registerProvider()`, `atomic.registerMcpServer()`, `atomic.callMcpTool()` |

## Before you begin

Before building your first extension, confirm the following:

- Atomic is installed and available on your `PATH`.
- For project extensions under `.atomic/extensions/`, you have granted [project trust](/security#project-trust) with `/trust` or `--approve`.

## Quick start

Follow these steps to create and test your first extension:

<Steps>
  <Step title="Create the extension file">
    Save the following TypeScript module as `./my-extension.ts` (the factory parameter can have any name; older extensions and examples call it `pi`):

    ```typescript
    import type { ExtensionAPI } from "@bastani/atomic";
    import { Type } from "typebox";

    export default function (atomic: ExtensionAPI) {
      // React to lifecycle events
      atomic.on("session_start", async (_event, ctx) => {
        ctx.ui.notify("Extension loaded!", "info");
      });

      atomic.on("tool_call", async (event, ctx) => {
        if (
          event.toolName === "bash" &&
          event.input.command?.includes("rm -rf")
        ) {
          const ok = await ctx.ui.confirm("Dangerous command", "Allow rm -rf?");
          if (!ok) return { block: true, reason: "Blocked by user" };
        }
      });

      // Register a custom tool
      atomic.registerTool({
        name: "greet",
        label: "Greet",
        description: "Greet someone by name",
        parameters: Type.Object({
          name: Type.String({ description: "Name to greet" }),
        }),
        async execute(_toolCallId, params) {
          return {
            content: [{ type: "text", text: `Hello, ${params.name}!` }],
            details: {},
          };
        },
      });

      // Register a slash command
      atomic.registerCommand("hello", {
        description: "Say hello",
        handler: async (args, ctx) => {
          ctx.ui.notify(`Hello ${args || "world"}!`, "info");
        },
      });
    }
    ```
  </Step>
  <Step title="Run Atomic with the extension">
    Test the file for one session without installing it globally by passing `-e` (`--extension`):

    ```bash
    atomic -e ./my-extension.ts
    ```
  </Step>
  <Step title="Verify the extension loaded">
    Confirm that the `Extension loaded!` notification appears at startup, then run `/hello Atomic` to verify the slash command responds with `Hello Atomic!`. To keep the extension loaded in every session, move it into `~/.atomic/agent/extensions/`.
  </Step>
</Steps>

### Load extensions in the SDK

Embedded apps can load extension files, pass inline factories through `DefaultResourceLoader`, or register standalone tools directly with `createAgentSession({ customTools })`:

```typescript
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
} from "@bastani/atomic";
import { Type } from "@bastani/atomic/typebox";

const loader = new DefaultResourceLoader({
  additionalExtensionPaths: ["./my-extension.ts"],
  extensionFactories: [
    (atomic) => {
      atomic.on("agent_start", () => console.log("Starting run"));
    },
  ],
});
await loader.reload();

const pingTool = defineTool({
  name: "ping",
  label: "Ping",
  description: "Return pong",
  parameters: Type.Object({}),
  async execute() {
    return { content: [{ type: "text", text: "pong" }], details: {} };
  },
});

const { session } = await createAgentSession({
  resourceLoader: loader,
  customTools: [pingTool],
});
```

See [SDK extensions](/sdk/reference#extensions), [SDK custom tools](/sdk/reference#custom-tools), and [Structured decisions](/sdk/structured-decisions).

## Extension locations

<Warning>
Extensions run with your full system permissions and can run arbitrary code. Install and trust extensions only from sources you control or verify.
</Warning>

Atomic auto-discovers extensions from the locations listed in the following table (`%USERPROFILE%\.atomic\agent\extensions\` on Windows):

| Location | Scope |
| --- | --- |
| `~/.atomic/agent/extensions/*.{ts,js}` | Global single-file extensions (all projects). |
| `~/.atomic/agent/extensions/*/index.{ts,js}` | Global subdirectory extensions. |
| `~/.atomic/agent/extensions/*/package.json` | Global subdirectories declaring `atomic.extensions` (or legacy `pi.extensions`). |
| `.atomic/extensions/*.{ts,js}` | Project single-file extensions (trusted projects only). |
| `.atomic/extensions/*/index.{ts,js}` | Project subdirectory extensions (trusted projects only). |
| `.atomic/extensions/*/package.json` | Project subdirectories declaring `atomic.extensions` (or legacy `pi.extensions`; trusted projects only). |

Extension discovery follows these rules:

- Scanning respects `.gitignore`, `.ignore`, and `.fdignore` inside extension directories, and skips dotfiles, dot-directories, and `node_modules`.
- Pass `--no-extensions` (`-ne`) to load no extension from these locations, the packages and `extensions` entries in `settings.json`, or legacy configuration. Explicit `-e` sources and Atomic's built-in extensions still load. To leave out the optional built-in extensions as well, add `--no-builtin-extensions`; the mandatory Intercom extension loads with either flag.
- Atomic also discovers extensions and packages inherited from legacy `~/.pi/agent` and `.pi` directories. An inherited legacy extension can register the same tool, command, prompt, flag, or shortcut name as a bundled Atomic extension. Then Atomic keeps the bundled registration, and skips only the registration that conflicts. Interactive startup shows a summary in yellow. Extensions configured under `.atomic` or passed with `-e` follow normal override rules.

To load extra local paths or remote packages automatically, add them to `settings.json`:

```json
{
  "packages": [
    "npm:@acme/review-kit@1.0.0",
    "git:github.com/acme/review-kit@v1"
  ],
  "extensions": [
    "./tools/deploy-guard.ts",
    "./tools/team-extension"
  ]
}
```

Relative paths resolve from the directory that holds that `settings.json` (`~/.atomic/agent/` or `.atomic/`). To share extensions over npm or Git, see [Install and manage packages](/packages).

### Built-in extension resources

Atomic ships two kinds of built-in extensions:

- **Built-in extension resources:** `builtin:llama.cpp` ([llama.cpp](/llama-cpp)), `builtin:codemode` ([Codemode](/codemode)), and `builtin:tool-search` (which registers the [`tool_search`](/tools#tool_search) tool). They are resources instead of filesystem paths.
- **Bundled packages:** `subagents`, `mcp`, `web-access`, and the mandatory `intercom`.

`--no-extensions` loads both kinds. `--no-builtin-extensions` loads neither, except Intercom. Turn a built-in extension resource on or off interactively in `atomic config`, or disable one in `settings.json`:

```json
{ "extensions": ["-builtin:codemode"] }
```

In global `settings.json`, `extensions` entries follow operator precedence (`!` < `+` < `-`). In a trusted project's `settings.json`, override entries evaluate in array order (last match wins), so `"+builtin:codemode"` re-enables a globally excluded built-in.

To load one built-in extension alongside `--no-builtin-extensions`, pass it with `-e`. `-e builtin:NAME` takes either kind:

```bash
atomic --no-builtin-extensions -e builtin:codemode -e builtin:subagents
```

`-e builtin:NAME` also loads a built-in extension resource that the `extensions` setting disables. It does not override `--no-mcp`. A name that Atomic does not recognize fails to load with `Unknown built-in extension: builtin:NAME`, followed by the names that `-e builtin:` takes. It is the same as all extensions that fail to load:

- It ends a print (`-p`) or standalone RPC (`--mode rpc`) run with exit code 1.
- The interactive UI lists it under `[Extension issues]`, and starts.

See [Reload behavior and startup errors](#reload-behavior-and-startup-errors).

When a built-in resource loads, it registers its tool. `codemode` is enabled in the default tool list. As a result, a custom `--tools` list must name it. `tool_search` is opt-in.

You can replace `codemode` and `tool-search`. A custom extension that registers the same tool, command, or flag replaces it, and Atomic reports the replacement. Disable that extension in `atomic config` to restore the built-in version.

`atomic config` and the `extensions` setting list only the built-in extension resources. Configure the bundled packages through package settings and [MCP servers](/mcp-servers), and load one for a single run with `-e builtin:subagents`, `-e builtin:mcp`, `-e builtin:web-access`, or `-e builtin:intercom`.

## Available imports

Extensions can import Atomic's bundled packages without installing them in `node_modules`. The following table lists every host-provided package:

| Package | Purpose |
| --- | --- |
| [`@bastani/atomic`](/sdk) | Extension types (`ExtensionAPI`, `ExtensionContext`, events), helpers (`StringEnum`, `defineTool`, `boundOversizedText`, `installReactiveWidget`), and built-in tool factories. |
| [`@bastani/atomic/storage`](/sdk/storage) | Storage adapter interfaces, `createSqliteDatabase()`, and storage errors. |
| `@bastani/atomic/typebox` | Atomic's copy of TypeBox plus subpaths (`/compile`, `/error`, `/format`, `/guard`, `/schema`, `/system`, `/type`, and `/value`). |
| `typebox` and `@sinclair/typebox` | Direct schema imports (including `typebox/*`, `@sinclair/typebox/compile`, and `@sinclair/typebox/value`) resolve to Atomic's copy so formats registered with `Format.Set()` apply to tool validation. |
| [`@bastani/atomic-ai`](/libraries/ai) | AI utilities, provider APIs, image generation, and subpaths (`/compat`, `/oauth`, `/models`, and `/providers/all`). |
| [`@bastani/atomic-tui`](/libraries/tui) | Terminal UI components and layout helpers for custom rendering. |
| [`@bastani/atomic-agent-core`](/libraries/agent-core) | Agent loop types and helpers. |
| [`@bastani/atomic-codemode`](/libraries/codemode) | Codemode sandbox and declaration helpers (`@bastani/atomic-codemode/*`). |
| [`@bastani/atomic-schema`](/libraries/schema) | JSON Schema builders, validation, and `/formats`. |
| [`@bastani/atomic-telemetry`](/libraries/telemetry) | Telemetry contracts and `/render`. |

Atomic maintains these packages directly; see [Standalone libraries](/libraries) for details on each one. Legacy import names (`@earendil-works/pi-*`, `@mariozechner/pi-*`, and `@bastani/pi-ai`) resolve to the same modules, including in release-archive installs. Import the `@bastani/atomic-*` names in your extensions.

Node.js built-ins (`node:fs`, `node:path`, and the rest of `node:*`) are always available.

<Tip>
**Sharing TypeBox from separate dependencies or SDK apps:** Direct `typebox` imports inside an extension file map to Atomic's copy automatically. A separate dependency or SDK app can register custom TypeBox formats, settings, or locales that the tool validation of Atomic must get. In that case, import from `@bastani/atomic/typebox`, not from an independent `typebox` dependency. See [Sharing Atomic's TypeBox registry](/sdk#sharing-atomics-typebox-registry).
</Tip>

To use third-party npm packages, add a `package.json` next to your extension, or in a parent directory. Then install dependencies with `npm install`, or with your package manager. Imports from `node_modules/` resolve automatically.

For distributed packages that you install with `atomic install`, declare runtime dependencies in `dependencies`. By default, Atomic does not install `devDependencies`. For `npmCommand` details, see [Install and manage packages](/packages).

### Tool parameter schemas

The `parameters` of a tool can be a TypeBox schema, or a plain JSON Schema object. Atomic first coerces loosely typed values in the arguments from the model. For example, it changes a numeric string to a number, or `"true"` to `true`, or it drops `null` on an optional property. Then it validates the arguments:

- **TypeBox schemas:** Validated by TypeBox, so TypeBox features outside JSON Schema (such as `Type.Refine()` and formats registered with `Format.Set()`) apply and errors use TypeBox's format.
- **Plain JSON Schema:** `@bastani/atomic-schema` coerces and checks schemas from MCP servers or `@bastani/atomic-schema`. These rules apply:
  - When the schema expects an array, a single value becomes an array with one item.
  - Atomic checks the `url` and `json-pointer-uri-fragment` formats.
  - An unresolved `$ref` rejects only that field, not all calls.
  - Errors use the format of `@bastani/atomic-schema`, such as `- path: missing` or `- limit: expected number, got string`.

## Mode behavior

Extensions run in every Atomic mode, though UI availability differs across modes. The following table compares UI support in interactive, Remote Procedure Call (RPC), JSON, and print runtimes:

| Mode | Display UI (`notify`, `setStatus`, `setWidget`, `setTitle`) | Prompts (`select`, `confirm`, `input`, `editor`) and `custom()` | Notes |
| --- | --- | --- | --- |
| Interactive CLI (default) | Supported (isolated worker) | Supported (isolated worker) | Extensions run in a background worker; some synchronous TUI APIs are not available. See [UI API compatibility matrix](/extensions/ui#ui-api-compatibility-matrix). |
| Embedded in-process TUI (SDK) | Full TUI | Full TUI | Extensions share the terminal UI process, enabling every `ctx.ui` API. |
| RPC (`--mode rpc`) | JSON protocol requests | Dialogs over JSON protocol; `custom()` resolves `undefined` | Host handles UI; component-factory `setWidget()` throws. See [RPC mode](/rpc). |
| JSON (`--mode json`) | No-op | Rejects with `HumanInputUnavailable` (unless a `humanInput` adapter is attached) | Event stream to stdout; `setTheme()` returns `{ success: false, error: "UI not available" }`. See [JSON mode](/json). |
| Print (`-p`) | No-op | Rejects with `HumanInputUnavailable` (unless a `humanInput` adapter is attached) | Single-run non-interactive execution; `setTheme()` returns `{ success: false, error: "UI not available" }`. |

Check `ctx.hasUI` (or `ctx.mode === "tui"`) before showing terminal UI, and check `ctx.hasHumanInput` before calling dialog methods in extensions that might run in print or JSON modes.

## Reload behavior and startup errors

Auto-discovered extensions hot-reload when you run `/reload`. Atomic transpiles each extension file, and the local TypeScript, JavaScript (`.mjs`, `.cjs`, `.js`), and JSON files that it imports by relative path. As a result, changes to those local files apply on `/reload`.

Reloading and startup error handling follow these rules:

- **Module format:** ESM files keep `import.meta.url`, strict mode, top-level `await`, and package or Node built-in imports. CommonJS files keep `require`, `module.exports`, `__filename`, and `__dirname`.
- **Caching on `/reload`:** Atomic loads named npm packages, files under `node_modules` outside the extension's own package, and modules loaded through `createRequire()` once per process. Restart Atomic after editing those files.
- **Load failures:** An optional extension can fail to import or initialize during interactive startup or `/reload`. Then Atomic skips it, lists its path and error under `[Extension issues]`, and keeps the session open. Fix the issue and run `/reload`. In print (`-p`) and standalone RPC (`--mode rpc`) modes, any extension load failure prints the error and exits with code 1. Required built-in failures and cleanup failures stop startup in every mode.
- **Cleanup failures on `/reload`:** If a retiring extension's `session_shutdown` handler fails during `/reload`, Atomic reports the failing handler while keeping the replacement extensions and updated settings active. Fix the cleanup error before reloading again.

<Note>
Inside a [Herdr](/herdr) pane, Atomic reports parent session status automatically with its built-in integration. See [Herdr setup](/herdr#setup) if you previously installed a separate Herdr status extension.
</Note>

<div id="interactive-callback-isolation" />

## Responsive UI and crash recovery

In default interactive CLI mode, Atomic runs extensions in a separate background worker process. As a result, slow or stuck extension code does not stop keyboard input or terminal spinners.

### Cancellation and Ctrl+C safety

Atomic protects keyboard responsiveness with the following cancellation rules:

- **Escape** asks the active turn or tool to cancel cooperatively and waits until it finishes. Escape never terminates the worker process, so in-flight tool state is not discarded mid-operation.
- **Ctrl+C while custom UI is open:**
  - If a `ctx.ui.custom()` component sets `{ handlesCtrlC: true }`, it receives the first `Ctrl+C` press for its own skip, close, or cancel behavior. If the same component still holds input on a second `Ctrl+C`, Atomic closes it so no extension can trap your keyboard.
  - Without `handlesCtrlC: true`, the first `Ctrl+C` closes the component immediately, and resolves its `ctx.ui.custom()` promise with `undefined`. The focus goes back to the editor, and the session continues to run.
  - Set `handlesCtrlC: true` whenever your component displays a `ctrl+c` hint. Built-in selectors, dialogs, input forms, and session pickers handle `Ctrl+C` directly.
- **Ctrl+C when the worker is hung:** In these cases, `Ctrl+C` stops and restarts the worker, and has priority over custom UI bindings:
  - The extension worker stops responding.
  - An abort or restart waits longer than one second.
  - A prior restart failed.

  `Escape` and `Ctrl+C` both match physical keys. As a result, a new binding for `app.clear` cannot disable recovery.

The following example mounts a custom overlay that handles its own first `Ctrl+C`:

```typescript
await ctx.ui.custom<string | undefined>(
  (tui, theme, keybindings, done) => new PromptCard(tui, theme, done),
  { overlay: true, handlesCtrlC: true },
);
```

### Automatic restart and queued messages

If the extension worker crashes unexpectedly, Atomic closes open custom UI and attempts one automatic restart. A clean restart stays quiet unless messages were still queued:

- Queued main-chat messages return to the editor (steering messages first) with a warning such as `Engine restarted; 2 queued messages weren't sent and are back in the editor`.
- Queued subagent messages that Atomic confirms it did not send go back before the draft in the editor of that subagent. This occurs immediately if the editor is open and writable, or when you open it again. If the subagent view is read-only, Atomic shows a notice. Atomic never puts these messages in the main chat editor, and never sends them two times.
- Drafts that never started are restored verbatim; work that already started is not retried automatically. If a saved tool call has no recorded result, reopening the session marks its result unavailable. **Inspect affected files or external systems before retrying because the tool might already have had side effects.**
- If you spawn child processes from an extension, derive an explicit `env` object from `process.env`; internal startup variables are not exported there.

### UI APIs in default interactive mode

Dialogs, `ctx.ui.custom()` components, widget factories, status text, notifications, `setTitle()`, `setEditorText()`, and host-native pickers and forms (`hostSessionPicker()`, `hostInputForm()`) all work in default interactive CLI mode. Values returned from `ctx.ui.custom()` must be JSON-serializable because they cross the worker boundary.

Because extensions run outside the terminal UI process in default interactive mode, several `ctx.ui` APIs behave differently:

- **Warn and skip:** `onTerminalInput()`, `getEditorText()`, `setEditorComponent()`, `addAutocompleteProvider()`, `setHeader()`, and `setFooter()`.
- **Silent no-ops or stubs:** `setWorkingMessage()`, `setWorkingVisible()`, `setWorkingIndicator()`, `setHiddenThinkingLabel()`, `getAllThemes()`, `getTheme()`, `setTheme()` (returns `{ success: false, error: "Theme switching not supported in RPC mode" }`), and `atomic.registerMarkdownTransformer()`.
- **Degraded behavior:**
  - `pasteToEditor()` uses `setEditorText()` as a fallback. It replaces text without paste collapse.
  - `getToolsExpanded()` and `setToolsExpanded()` track only a boolean that is local to the extension worker.
  - `editor()` does not show `timeout` countdowns.
  - `getChatRenderSettings()` uses static values for `hiddenThinkingLabel` and `markdownTransformers`.

See the complete [UI API compatibility matrix](/extensions/ui#ui-api-compatibility-matrix) before designing interactive UI, and prefer [Host-native pickers and forms](/extensions/ui#host-native-pickers-and-forms) for fast lists and structured input.

## Troubleshoot extensions {#troubleshooting}

The following table lists common extension startup and runtime issues and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Project extension does not load | Project is not trusted yet, or `--no-extensions` (`-ne`) was passed. | Run `/trust` (or start with `--approve`) and `/reload`, or start without `--no-extensions`. |
| `subagent`, `codemode`, or `web_search` is missing | `--no-builtin-extensions` was passed, or the `extensions` setting turns the built-in off. | Start without `--no-builtin-extensions`, add `-e builtin:NAME` for the one you need, or enable it in `atomic config`. |
| Extension shows under `[Extension issues]` on startup | Syntax error, missing dependency, or exception thrown inside the factory function. | Fix the reported file and line, install any missing dependencies in `node_modules`, and run `/reload`. |
| `setFooter()`, `setHeader()`, or `setEditorComponent()` warns and has no effect | Running in default interactive CLI mode, where extensions run in an isolated worker process. | Use `setStatus()`, `setWidget()`, or `ctx.ui.custom()`, or run an embedded in-process TUI with the SDK. |
| Interactive crash names an extension | Uncaught error originated in a loaded extension. | Run `atomic config` to disable the extension. To confirm the cause, start with `atomic -ne` for an extension you installed, or `atomic --no-builtin-extensions` for a built-in one. |

## Next steps

Continue building extensions with these guides:

- Learn extension layouts, state management, and custom tool patterns in [Write an extension](/extensions/authoring).
- Check every lifecycle event and return contract in [Extension events](/extensions/events).
- Add dialogs, widgets, and custom components in [Build custom UI](/extensions/ui).
- Find all context methods and error classes in the [Extension API reference](/extensions/api-reference).
