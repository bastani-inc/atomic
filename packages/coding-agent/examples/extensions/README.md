# Extension examples

Runnable TypeScript extension examples for developers customizing Atomic. Browse these files to see how to hook lifecycle events, register custom tools and commands, customize the terminal user interface (TUI), or add custom providers. For full authoring concepts and API details, see [Extensions](../../docs/extensions.md).

## Before you begin

Before you run an example, confirm you have the following:

- Atomic installed on your `PATH` (see [Install Atomic](../../docs/getting-started/installation.md))
- Provider credentials configured with `/login` or an API key environment variable

## Try an example

Pass any example file or directory to `atomic --extension` to test it for a single run, or copy it into `~/.atomic/agent/extensions/` for automatic loading on startup:

```bash
# Load an example for one session
atomic --extension examples/extensions/permission-gate.ts

# Copy into your global extensions directory for auto-discovery
cp examples/extensions/permission-gate.ts ~/.atomic/agent/extensions/
```

Confirm that the extension appears in the startup header's loaded extensions list (or type `/` in the editor to view any slash commands it registered in autocomplete). To load an example inside a single project instead, copy it into `.atomic/extensions/` and run `/trust` in that project.

## Examples

Browse the shipped examples by category:

### Lifecycle and safety

The following examples intercept tool calls, guard destructive actions, or isolate execution:

| Extension | Description |
| --- | --- |
| `permission-gate.ts` | Prompts for confirmation before risky shell commands such as `rm -rf` and `sudo`. |
| `protected-paths.ts` | Blocks writes to protected paths (`.env`, `.git/`, `node_modules/`). |
| `confirm-destructive.ts` | Confirms before destructive session actions (clear, switch, fork). |
| `dirty-repo-guard.ts` | Prevents session changes when the Git working tree has uncommitted edits. |
| `project-trust.ts` | Demonstrates the `project_trust` event for user, global, and CLI extensions. |
| `bash-spawn-hook.ts` | Adjusts shell command, `cwd`, and `env` before execution through `createBashTool()`. |
| `gondolin/` | Routes built-in tools and `!` shell commands into a Gondolin micro-VM. |

For isolation setup and limitations, see [Containerization](../../docs/containerization.md).

### Custom tools

The following examples register new tools, wrap built-in tools, or change how tools render:

| Extension | Description |
| --- | --- |
| `todo.ts` | Todo list tool and `/todos` command with custom rendering and session state persistence. |
| `hello.ts` | Minimal custom tool example. |
| `question.ts` | Width-wrapped custom UI for a single question with option descriptions and typed answers. |
| `questionnaire.ts` | Width-wrapped multi-question input with a tab bar between questions. |
| `tool-override.ts` | Overrides a built-in tool (for example, adding logging or access control to `read`). |
| `dynamic-tools.ts` | Registers tools on `session_start` and at runtime with a command, including prompt snippets and guidelines. |
| `structured-output.ts` | Opt-in schema-specific `structured_output` tool using Atomic's terminating output factory. |
| `built-in-tool-renderer.ts` | Custom compact rendering for built-in tools (`read`, `bash`, `edit`, `write`) while keeping default behavior. |
| `minimal-mode.ts` | Minimal built-in tool rendering (shows tool calls without output when collapsed). |
| `truncated-tool.ts` | Wraps ripgrep with output truncation (50 KB / 2,000 lines). |
| `ssh.ts` | Delegates built-in tools to a remote machine over SSH using pluggable operations. |
| `subagent/` | Standalone example extension that spawns subprocess subagents with isolated context windows. |

### Commands and UI

The following examples add slash commands, shortcuts, custom editors, widgets, overlays, and status indicators:

| Extension | Description |
| --- | --- |
| `commands.ts` | Lists available slash commands using `atomic.getCommands()`, with optional source filtering. |
| `preset.ts` | Named presets for model, thinking level, tools, and instructions using `--preset` and `/preset`. |
| `plan-mode/` | Read-only exploration mode with `/plan`, `/todos`, a bash command allowlist, and step tracking. |
| `tools.ts` | Interactive `/tools` command to turn tools on or off with session persistence. |
| `handoff.ts` | Transfers context to a new focused session with `/handoff <goal>`. |
| `qna.ts` | Extracts questions from the last response into the editor using `ctx.ui.setEditorText()`. |
| `status-line.ts` | Shows turn progress in the footer using `ctx.ui.setStatus()` with themed colors. |
| `github-issue-autocomplete.ts` | Adds `#1234` issue completions by stacking an autocomplete provider preloaded from `gh issue list`. |
| `widget-placement.ts` | Places widgets using `ctx.ui.setWidget()` placement (`"aboveEditor"` and `"belowEditor"`). |
| `hidden-thinking-label.ts` | Customizes the collapsed thinking label using `ctx.ui.setHiddenThinkingLabel()`. |
| `working-indicator.ts` | Customizes the working indicator from prompt startup through active turns using `ctx.ui.setWorkingIndicator()`. |
| `working-message-test.ts` | Verifies custom working messages and indicators persist across turns. |
| `model-status.ts` | Shows model changes in the status bar using the `model_select` event. |
| `snake.ts` | Interactive Snake game with custom UI, keyboard handling, and session persistence. |
| `space-invaders.ts` | Space Invaders game (`/invaders`) using Kitty keyboard press/release events. |
| `tic-tac-toe.ts` | Tic-tac-toe against the agent with `executionMode: "sequential"` tools to avoid cursor races. |
| `send-user-message.ts` | Demonstrates `atomic.sendUserMessage()` for sending user messages from extensions. |
| `timed-confirm.ts` | Uses `AbortSignal` to auto-dismiss `ctx.ui.confirm()` and `ctx.ui.select()` dialogs. |
| `rpc-demo.ts` | Exercises all Remote Procedure Call (RPC) extension UI methods; pair with [`examples/rpc-extension-ui.ts`](../rpc-extension-ui.ts). |
| `modal-editor.ts` | Custom Vim-style modal editor using `ctx.ui.setEditorComponent()`. |
| `border-status-editor.ts` | Custom editor that displays status metadata in the editor border. |
| `rainbow-editor.ts` | Animated rainbow text effect using a custom editor. |
| `notify.ts` | Sends desktop notifications using Operating System Command (OSC) 777 when the agent finishes (Ghostty, iTerm2, WezTerm). |
| `titlebar-spinner.ts` | Animates a Braille spinner in the terminal title while the agent works. |
| `summarize.ts` | Summarizes the conversation and displays it in a transient UI. |
| `custom-footer.ts` | Custom footer with Git branch and token stats using `ctx.ui.setFooter()`. |
| `custom-header.ts` | Custom header using `ctx.ui.setHeader()`. |
| `overlay-test.ts` | Tests overlay compositing with inline text inputs and edge cases. |
| `overlay-qa-tests.ts` | Comprehensive overlay QA suite covering anchors, margins, stacking, overflow, and animation. |
| `doom-overlay/` | Plays DOOM in an overlay at 35 FPS to demonstrate real-time rendering. |
| `shutdown-command.ts` | Adds a `/quit` command demonstrating `ctx.shutdown()`. |
| `reload-runtime.ts` | Adds `/reload-runtime` and a `reload_runtime` tool showing safe runtime reload. |
| `interactive-shell.ts` | Runs interactive commands (`vim`, `htop`) with full terminal access using the `user_bash` hook. |
| `inline-bash.ts` | Expands `!{command}` patterns in prompts with an `input` event handler. |
| `input-transform.ts` | Intercepts and rewrites prompts or handles instant local commands using the `input` event. |
| `input-transform-streaming.ts` | Skips expensive input preprocessing for mid-stream steering by checking `streamingBehavior`. |

### Git integration

The following examples automate Git checkpoints, commits, and branch merges:

| Extension | Description |
| --- | --- |
| `git-checkpoint.ts` | Creates Git stash checkpoints at each turn for code restoration on fork. |
| `auto-commit-on-exit.ts` | Auto-commits on exit using the last assistant message as the commit message. |
| `git-merge-and-resolve.ts` | Fetches and merges upstream after each turn and prompts the agent to resolve any conflicts. |

### System prompt and compaction

The following examples inspect or modify the system prompt and customize compaction:

| Extension | Description |
| --- | --- |
| `pirate.ts` | Demonstrates modifying the system prompt dynamically on `before_agent_start`. |
| `claude-rules.ts` | Scans `.claude/rules/` and injects matching rules into the system prompt. |
| `prompt-customizer.ts` | Adapts system-prompt guidance to active tools and skills using `systemPromptOptions`. |
| `system-prompt-header.ts` | Displays the effective system prompt length in the status bar using `ctx.getSystemPrompt()`. |
| `custom-compaction.ts` | Replaces context with custom text during compaction without a model call. |
| `trigger-compact.ts` | Triggers compaction above 100k tokens and adds `/trigger-compact [instructions]`. |

### System integration

The following example integrates with host OS preferences:

| Extension | Description |
| --- | --- |
| `mac-system-theme.ts` | Syncs the Atomic theme with macOS dark and light mode. |

### Resources

The following example registers skills, prompts, and themes dynamically:

| Extension | Description |
| --- | --- |
| `dynamic-resources/` | Loads skills, prompts, and themes using the `resources_discover` event. |

### Messages and communication

The following examples customize message rendering, inspect provider payloads, or pass events between extensions:

| Extension | Description |
| --- | --- |
| `message-renderer.ts` | Custom message rendering with colors and expandable details using `registerMessageRenderer()`. |
| `debug-provider.ts` | Turns raw provider stream capture on or off with `/debug-provider` and records a TUI-only entry. |
| `provider-payload.ts` | Logs or transforms outgoing provider request bodies in a `before_provider_request` handler. |
| `event-bus.ts` | Inter-extension communication using `atomic.events`. |

### Session metadata

The following examples tag and name sessions programmatically:

| Extension | Description |
| --- | --- |
| `session-name.ts` | Names sessions for the session picker using `setSessionName()`. |
| `bookmark.ts` | Bookmarks entries with labels for `/tree` navigation using `setLabel()`. |

### Custom providers

The following examples register custom providers or provider account aliases:

| Extension | Description |
| --- | --- |
| `custom-provider-anthropic/` | Custom Anthropic provider with OAuth support and custom streaming. |
| `custom-provider-gitlab-duo/` | GitLab Duo provider using `@bastani/atomic-ai` Anthropic/OpenAI streaming through a proxy. |
| `provider-accounts.ts` | Registers multiple account aliases for a built-in provider using `registerProviderAlias()`. |

### External dependencies

The following examples show third-party package resolution and external triggers:

| Extension | Description |
| --- | --- |
| `with-deps/` | Extension with its own `package.json` and dependencies demonstrating `jiti` module resolution. |
| `file-trigger.ts` | Watches a trigger file and injects its contents into the conversation. |

## Write an extension

For the full authoring guide and event reference, see [Extensions](../../docs/extensions.md). You can give the factory parameter any name; older extensions and examples call it `pi`.

The following example subscribes to `tool_call`, registers a custom `greet` tool, and adds a `/hello` slash command:

```typescript
import type { ExtensionAPI } from "@bastani/atomic";
import { Type } from "typebox";

export default function (atomic: ExtensionAPI) {
  // Subscribe to lifecycle events
  atomic.on("tool_call", async (event, ctx) => {
    if (event.toolName === "bash" && event.input.command?.includes("rm -rf")) {
      const ok = await ctx.ui.confirm("Dangerous command", "Allow rm -rf?");
      if (!ok) return { block: true, reason: "Blocked by user" };
    }
  });

  // Register a custom tool
  atomic.registerTool({
    name: "greet",
    label: "Greeting",
    description: "Generate a greeting",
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
    handler: async (_args, ctx) => {
      ctx.ui.notify("Hello!", "info");
    },
  });
}
```

## Key patterns

Follow these two patterns so your extensions stay compatible across providers and session branching:

- **Use `StringEnum` for string enum parameters (required for Google API compatibility):** Atomic's export keeps schemas compatible with Google models while composing cleanly with TypeBox:

  ```typescript
  import { StringEnum } from "@bastani/atomic";

  // Recommended
  action: StringEnum(["list", "add"] as const)

  // Avoid — unsupported by Google's schema validator
  action: Type.Union([Type.Literal("list"), Type.Literal("add")])
  ```

- **Persist state in tool result `details` for clean `/tree` and `/fork` support:** Store state snapshots on tool results and reconstruct state from `ctx.sessionManager.getBranch()` on `session_start`:

  ```typescript
  // Save state in tool result details
  return {
    content: [{ type: "text", text: "Done" }],
    details: { todos: [...todos], nextId },
  };

  // Reconstruct state when a session loads or branches
  atomic.on("session_start", async (_event, ctx) => {
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "message" && entry.message.toolName === "my_tool") {
        const details = entry.message.details;
        // Restore state from details
      }
    }
  });
  ```
