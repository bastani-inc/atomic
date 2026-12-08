---
title: "Extension examples"
sidebarTitle: "Examples"
description: "Browse runnable TypeScript extensions shipped in Atomic for custom tools, commands, hooks, UI components, and providers."
---

Use this catalog to find working reference implementations of custom tools, slash commands, lifecycle gates, custom terminal user interface (TUI) components, sandboxes, and custom providers. Every example lives in [examples/extensions/](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions).

## Before you begin

Before running an example, confirm that Git and Atomic are installed and available on your `PATH`.

## Run an example

Follow these steps to try any example for one session without installing it globally:

1. Clone the repository (or download a single file locally):

   ```bash
   git clone https://github.com/bastani-inc/atomic.git
   ```

2. Start Atomic with `-e` pointing to the example file:

   ```bash
   atomic -e ./atomic/packages/coding-agent/examples/extensions/hello.ts
   ```

3. Confirm that Atomic starts with no `[Extension issues]` warnings and exposes the example's tools or slash commands.

<Note>
**Interactive UI compatibility:** Default interactive CLI mode (`atomic`) runs extensions in an isolated worker process. Most examples work immediately with `atomic -e`. The UI examples marked **In-process TUI only** in the [UI components](#ui-components) table are different. They use synchronous TUI callbacks, theme switching, or working-indicator APIs. These need an embedded in-process TUI host made with the SDK. See the [UI API compatibility matrix](/extensions/ui#ui-api-compatibility-matrix).
</Note>

## Tools

The following examples show custom tool registration, truncation, state persistence, and built-in tool overrides:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`hello.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/hello.ts) | Registers a minimal custom tool. | `registerTool` |
| [`question.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/question.ts) | Displays a width-wrapped single-question custom UI with option descriptions and typed answers. | `registerTool`, `ui.custom` |
| [`questionnaire.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/questionnaire.ts) | Displays a width-wrapped multi-step wizard with tab navigation and typed answers. | `registerTool`, `ui.custom` |
| [`todo.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/todo.ts) | Implements a stateful tool with session persistence. | `registerTool`, `appendEntry`, `renderResult`, session events |
| [`dynamic-tools.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/dynamic-tools.ts) | Registers tools dynamically after startup and during commands. | `registerTool`, `session_start`, `registerCommand` |
| [`structured-output.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/structured-output.ts) | Registers an opt-in schema-specific `structured_output` tool using the canonical factory. | `createStructuredOutputTool`, `registerTool`, terminating tool results |
| [`truncated-tool.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/truncated-tool.ts) | Truncates large tool output using built-in limits. | `registerTool`, `truncateHead` |
| [`tool-override.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/tool-override.ts) | Overrides the built-in `read` tool behavior. | `registerTool` (same name as built-in) |
| [`built-in-tool-renderer.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/built-in-tool-renderer.ts) | Replaces rendering of built-in tools (`read`, `bash`, `edit`, and `write`) while delegating execution. | `registerTool`, `create*ToolDefinition`, `renderShell: "self"` |
| [`minimal-mode.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/minimal-mode.ts) | Renders built-in tools in a minimal collapsed style switched with `Ctrl+O`. | `registerTool`, `create*ToolDefinition`, `renderResult` |

## Commands

The following examples register custom slash commands:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`commands.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/commands.ts) | Adds a `/commands` slash command that lists and filters all registered commands by source. | `registerCommand`, `getCommands`, `getArgumentCompletions` |
| [`pirate.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/pirate.ts) | Modifies the system prompt per turn. | `registerCommand`, `before_agent_start` |
| [`summarize.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/summarize.ts) | Adds a conversation summary slash command. | `registerCommand`, `ui.custom` |
| [`handoff.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/handoff.ts) | Runs a cross-provider model handoff command. | `registerCommand`, `ui.editor`, `ui.custom` |
| [`qna.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/qna.ts) | Provides a Q&A helper command with custom UI. | `registerCommand`, `ui.custom`, `setEditorText` |
| [`send-user-message.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/send-user-message.ts) | Injects user messages from a slash command. | `registerCommand`, `sendUserMessage` |
| [`reload-runtime.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/reload-runtime.ts) | Combines a reload slash command with a model tool handoff. | `registerCommand`, `ctx.reload()`, `sendUserMessage` |
| [`shutdown-command.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/shutdown-command.ts) | Adds a graceful shutdown slash command. | `registerCommand`, `ctx.shutdown()` |

## Events and gates

The following examples intercept tool calls, session switches, user input, trust decisions, and provider requests:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`permission-gate.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/permission-gate.ts) | Prompts before dangerous bash commands run. | `on("tool_call")`, `ui.confirm` |
| [`protected-paths.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/protected-paths.ts) | Blocks writes to protected paths. | `on("tool_call")` |
| [`confirm-destructive.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/confirm-destructive.ts) | Confirms session switches and forks before they proceed. | `on("session_before_switch")`, `on("session_before_fork")` |
| [`dirty-repo-guard.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/dirty-repo-guard.ts) | Warns before switching sessions in a dirty Git repository. | `on("session_before_*")`, `exec` |
| [`input-transform.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/input-transform.ts) | Transforms user input before the model sees it. | `on("input")` |
| [`input-transform-streaming.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/input-transform-streaming.ts) | Transforms user input with awareness of streaming queues. | `on("input")`, `streamingBehavior` |
| [`project-trust.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/project-trust.ts) | Decides or defers project trust from a user or CLI extension. | `on("project_trust")`, trust UI |
| [`dynamic-resources/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/dynamic-resources) | Contributes skills, prompt templates, and themes dynamically at startup. | `on("resources_discover")` |
| [`model-status.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/model-status.ts) | Displays active model changes in the status bar. | `on("model_select")`, `setStatus` |
| [`provider-payload.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/provider-payload.ts) | Inspects outgoing request payloads and provider response headers. | `on("before_provider_request")`, `on("after_provider_response")` |
| [`system-prompt-header.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/system-prompt-header.ts) | Displays system prompt summary information. | `on("agent_start")`, `getSystemPrompt` |
| [`claude-rules.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/claude-rules.ts) | Loads rule files and injects them into turns. | `on("session_start")`, `on("before_agent_start")` |
| [`prompt-customizer.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/prompt-customizer.ts) | Adds context-aware tool guidance using `systemPromptOptions`. | `on("before_agent_start")`, `BuildSystemPromptOptions` |
| [`file-trigger.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/file-trigger.ts) | Watches files and sends messages into the session on change. | `sendMessage` |

## Compaction and sessions

The following examples customize compaction and automate Git checkpoints:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`custom-compaction.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/custom-compaction.ts) | Replaces compacted context with custom text without calling a model. | `on("session_before_compact")`, `on("session_compact")` |
| [`trigger-compact.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/trigger-compact.ts) | Triggers compaction at a token threshold or through `/trigger-compact [instructions]`. | `ctx.compact()` |
| [`git-checkpoint.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/git-checkpoint.ts) | Creates Git stashes on turns for rollback. | `on("turn_start")`, `on("session_before_fork")`, `exec` |
| [`git-merge-and-resolve.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/git-merge-and-resolve.ts) | Auto-fetches and merges upstream after each turn, sending conflict blocks to the agent. | `on("agent_end")`, `exec`, `sendMessage` |
| [`auto-commit-on-exit.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/auto-commit-on-exit.ts) | Commits working tree changes on session shutdown. | `on("session_shutdown")`, `exec` |

## UI components

<Warning>
Examples marked **In-process TUI only** have no effect in default interactive CLI mode (`atomic -e ...`). The reason is that they call TUI-process APIs that do nothing or show warnings in the isolated worker. Load them in an embedded in-process TUI session created with the SDK instead.
</Warning>

The following examples demonstrate status indicators, overlays, dialogs, Remote Procedure Call (RPC) UI, custom editors, and theme switching:

| Example | Runtime | Description | Key APIs |
| --- | --- | --- | --- |
| [`status-line.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/status-line.ts) | Default CLI | Displays a footer status indicator. | `setStatus`, session events |
| [`titlebar-spinner.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/titlebar-spinner.ts) | Default CLI | Animates a braille spinner in the terminal title while the agent works. | `setTitle`, `on("agent_start")`, `on("agent_end")` |
| [`widget-placement.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/widget-placement.ts) | Default CLI | Places widgets above or below the editor. | `setWidget` |
| [`overlay-test.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/overlay-test.ts) | Default CLI | Demonstrates overlay positioning. | `ui.custom` with overlay options |
| [`overlay-qa-tests.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/overlay-qa-tests.ts) | Default CLI | Exercises overlay positioning, visibility, and resize behavior. | `ui.custom`, all overlay options |
| [`notify.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/notify.ts) | Default CLI | Sends a native terminal notification (OSC 777, Kitty OSC 99, or a Windows Terminal toast) when the agent is ready for input. | `on("agent_settled")` |
| [`timed-confirm.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/timed-confirm.ts) | Default CLI | Opens confirmation dialogs with countdown timeout and abort signal. | `ui.confirm` with `timeout` and `signal` |
| [`rpc-demo.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/rpc-demo.ts) | RPC / Default CLI | Exercises all RPC-supported UI dialogs, status, widgets, title, and editor prefill. | `select`, `confirm`, `input`, `editor`, `setStatus`, `setWidget`, `setTitle`, `setEditorText` |
| [`working-indicator.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/working-indicator.ts) | **In-process TUI only** | Customizes the streaming working indicator. | `setWorkingIndicator`, `registerCommand` |
| [`working-message-test.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/working-message-test.ts) | **In-process TUI only** | Keeps a custom working message and indicator across turns. | `setWorkingMessage`, `setWorkingIndicator`, `on("session_start")` |
| [`hidden-thinking-label.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/hidden-thinking-label.ts) | **In-process TUI only** | Customizes the placeholder label for collapsed thinking blocks with `/thinking-label`. | `setHiddenThinkingLabel`, `registerCommand` |
| [`github-issue-autocomplete.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/github-issue-autocomplete.ts) | **In-process TUI only** | Layers `#1234` GitHub issue completions onto built-in autocomplete. | `addAutocompleteProvider`, `on("session_start")`, `exec` |
| [`custom-footer.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/custom-footer.ts) | **In-process TUI only** | Replaces the footer component. | `registerCommand`, `setFooter` |
| [`custom-header.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/custom-header.ts) | **In-process TUI only** | Replaces the startup header component. | `on("session_start")`, `setHeader` |
| [`border-status-editor.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/border-status-editor.ts) | **In-process TUI only** | Draws aligned left and right status labels inside a custom editor border. | `setEditorComponent`, `setWorkingVisible`, `setFooter`, `CustomEditor` |
| [`modal-editor.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/modal-editor.ts) | **In-process TUI only** | Implements a Vim-style modal editor. | `setEditorComponent`, `CustomEditor` |
| [`rainbow-editor.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/rainbow-editor.ts) | **In-process TUI only** | Applies custom border styling to the editor. | `setEditorComponent` |
| [`mac-system-theme.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/mac-system-theme.ts) | **In-process TUI only** | Switches the theme based on macOS appearance. | `setTheme`, `exec` |

## Complete extensions

The following end-to-end extensions combine events, commands, shortcuts, flags, and UI:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`plan-mode/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/plan-mode) | Implements a read-only planning and step-tracked execution workflow (see its [README](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/plan-mode/README.md)). | Lifecycle events, `registerCommand`, `registerShortcut`, `registerFlag`, `setStatus`, `setWidget`, `sendMessage`, `setActiveTools` |
| [`preset.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/preset.ts) | Saves and applies presets for model, active tools, and thinking level. | `registerCommand`, `registerShortcut`, `registerFlag`, `setModel`, `setActiveTools`, `setThinkingLevel`, `appendEntry` |
| [`tools.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/tools.ts) | Provides an interactive menu to turn tools on and off. | `registerCommand`, `setActiveTools`, `SettingsList`, session events |

## Remote execution and sandboxes

The following examples route built-in tools and shell commands to remote hosts, persistent shells, micro-VMs, or child agents:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`ssh.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/ssh.ts) | Runs built-in tools and `!` commands over SSH. | `registerFlag`, `on("user_bash")`, `on("before_agent_start")`, tool operations |
| [`interactive-shell.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/interactive-shell.ts) | Maintains a persistent shell session for user bash commands. | `on("user_bash")` |
| [`gondolin/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/gondolin) | Routes built-in tools and `!` commands into a Gondolin micro-VM. | Tool operations, built-in tool overrides, `on("user_bash")` |
| [`subagent/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/subagent) | Spawns child agents from a custom tool. | `registerTool`, `exec` |

## Games

The following interactive examples exercise keyboard loops, overlays, and sequential tool execution:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`snake.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/snake.ts) | Runs a Snake game inside custom UI. | `registerCommand`, `ui.custom`, keyboard handling |
| [`space-invaders.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/space-invaders.ts) | Runs Space Invaders inside custom UI. | `registerCommand`, `ui.custom` |
| [`doom-overlay/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/doom-overlay) | Runs Doom inside an overlay component. | `ui.custom` with overlay |
| [`tic-tac-toe.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/tic-tac-toe.ts) | Implements interactive Tic-Tac-Toe demonstrating `executionMode: "sequential"` on stateful sibling tool calls. | `registerTool` (`executionMode: "sequential"`), `registerCommand`, `ui.custom` |

## Providers

The following examples register custom providers, OAuth flows, and numbered account aliases:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`custom-provider-anthropic/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/custom-provider-anthropic) | Registers a custom Anthropic proxy provider. | `registerProvider` |
| [`custom-provider-gitlab-duo/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/custom-provider-gitlab-duo) | Registers a GitLab Duo provider with OAuth login. | `registerProvider` with OAuth |
| [`provider-accounts.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/provider-accounts.ts) | Registers multiple numbered OpenAI account aliases (`openai-1` through `openai-7`). | `registerProviderAlias` |

## Messages, metadata, and utilities

The following examples demonstrate custom message renderers, event buses, session metadata, and npm dependencies:

| Example | Description | Key APIs |
| --- | --- | --- |
| [`message-renderer.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/message-renderer.ts) | Registers a custom renderer for extension messages. | `registerMessageRenderer`, `sendMessage` |
| [`debug-provider.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/debug-provider.ts) | Captures raw provider stream events per assistant message with `/debug-provider`. | `on("provider_stream_event")`, `registerEntryRenderer`, `appendEntry` |
| [`event-bus.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/event-bus.ts) | Sends messages between extensions on the shared event bus. | `atomic.events` |
| [`session-name.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/session-name.ts) | Names sessions for display in the session picker. | `setSessionName`, `getSessionName` |
| [`bookmark.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/bookmark.ts) | Bookmarks session entries for `/tree`. | `setLabel` |
| [`inline-bash.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/inline-bash.ts) | Expands inline bash expressions inside tool calls. | `on("tool_call")` |
| [`bash-spawn-hook.ts`](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/examples/extensions/bash-spawn-hook.ts) | Customizes bash command, `cwd`, and `env` before spawn. | `createBashTool`, `spawnHook` |
| [`with-deps/`](https://github.com/bastani-inc/atomic/tree/main/packages/coding-agent/examples/extensions/with-deps) | Bundles an extension package with third-party npm dependencies. | Package layout with `package.json` |

## Next steps

Use the [Extension API reference](/extensions/api-reference) to check the context properties and method contracts used by these examples.
