# Examples

Runnable TypeScript examples for developers embedding Atomic with the SDK or customizing the Atomic CLI with extensions. For everyday CLI usage without writing code, see [Using Atomic](../docs/usage.md).

## Directories

Choose the directory that matches what you want to build:

### [sdk/](sdk/)

Programmatic examples using `createAgentSession()` and `createAgentSessionRuntime()`. See how to customize models, system prompts, tools, extensions, settings, and session storage.

### [extensions/](extensions/)

Extension examples showing how to build the following customizations:

- Lifecycle event handlers (tool interception, safety gates, context modifications)
- Custom tools (todo lists, questions, subagents, output truncation)
- Slash commands and keyboard shortcuts
- Custom UI (footers, headers, editors, widgets, overlays)
- Git integration (checkpoints, auto-commit, merge resolution)
- System prompt modifications and custom compaction
- External integrations (SSH, file watchers, system theme sync)
- Custom providers (Anthropic with custom streaming, GitLab Duo, provider aliases)

## Documentation

For full guides and API references, see the following pages:

- [SDK examples README](sdk/README.md)
- [TypeScript SDK](../docs/sdk.md)
- [Extensions](../docs/extensions.md)
- [Skills](../docs/skills.md)
