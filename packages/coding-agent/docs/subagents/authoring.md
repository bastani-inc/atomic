---
title: "Create custom subagents"
sidebarTitle: "Create custom subagents"
description: "Define custom Markdown subagents, configure YAML frontmatter fields, manage agents with the subagent tool, and override or disable built-ins."
---

Use this guide to define custom Markdown subagents, configure YAML frontmatter, manage agent files with the `subagent` tool, and override or disable bundled agents. For running subagents, worktrees, and run control, see [Run subagents](/subagents). For discovery precedence, model resolution, and `config.json`, see [Subagent reference](/subagents/reference).

## Before you begin

Confirm the following before you add a custom subagent:

- For project-scoped agents (`.atomic/agents/`), your project is trusted (see [Project trust](/security#project-trust)).
- After you create or edit an agent file on disk, run `/reload` in your Atomic session so Atomic picks up the change.

## Where agent files live {#custom-agents}

Atomic discovers `.md` files recursively (`**/*.md`, following symlinks and sorted lexicographically) across four scopes. Later scopes and later directories inside a scope override earlier ones on matching names. Project scopes resolve from the nearest ancestor directory containing `.atomic/`, `.pi/`, or `.agents/` (not necessarily the Git root). See [Agent discovery](/subagents/reference#agent-discovery) for complete rules.

The following table lists each scope and its search paths in increasing precedence order:

| Scope | Locations (increasing precedence) |
| --- | --- |
| Package | `agents` field in an installed package, qualified as `NAMESPACE.AGENT_NAME` (see [Package subagents](/packages/authoring#subagents)) |
| Built-in | Bundled with Atomic |
| User | `~/.pi/agent/agents/**/*.md` (omitted when `ATOMIC_CODING_AGENT_DIR` or legacy `PI_CODING_AGENT_DIR` is set), then `~/.agents/**/*.md`, then `~/.atomic/agent/agents/**/*.md` (or `ATOMIC_CODING_AGENT_DIR/agents/**/*.md`) |
| Project (trusted only) | Nearest ancestor project root: `.agents/**/*.md`, then `.pi/agents/**/*.md`, then `.atomic/agents/**/*.md` |

## Create a custom agent file

A custom subagent is a Markdown file with YAML frontmatter and a self-contained system prompt body.

<Steps>
  <Step title="Create the Markdown file">
    Save the following read-only inspection agent as `.atomic/agents/strict-inspector.md` (or in `~/.atomic/agent/agents/` to make it available across all projects):

    ```markdown
    ---
    name: strict-inspector
    description: Inspect code for correctness and regressions
    tools:
      - read
      - search
      - bash
      - mcp:issue-tracker/get_issue
    model: anthropic/claude-sonnet-4-6:high
    fallbackModels:
      - openai/gpt-5-mini:medium
      - anthropic/claude-haiku-4-5:off
    skills:
      - tdd
    inheritProjectContext: true
    defaultContext: fresh
    ---

    ## Role and goal
    Inspect the current diff for correctness and regressions without editing files.

    ## Success criteria
    Cite each actionable issue with file:line evidence and the observed failure or risk.

    ## Output and stop rule
    Return only issues worth fixing now. Stop when the relevant diff and affected call paths have been inspected, or name the evidence you couldn't access.
    ```
  </Step>
  <Step title="Reload and verify">
    Run `/reload` in your Atomic session, then run `/agents strict-inspector`. Confirm that `strict-inspector` appears under **Project** (or **User**) with the expected model, tools, and prompt.
  </Step>
</Steps>

## Frontmatter reference

The following table lists every supported YAML frontmatter field:

| Field | Required | Type or format | Default | Behavior |
| --- | --- | --- | --- | --- |
| `name` | Yes | Plain string | None | Agent identifier. Files missing `name` (or setting it to a YAML list) are skipped. Sanitized to `[a-z0-9-]` when created with the `subagent` tool. Package agent names cannot contain `.`. |
| `description` | Yes | Plain string | None | Short summary shown in `/agents` and `subagent({ action: "list" })`. Files missing `description` (or setting it to a YAML list) are skipped. |
| `package` | No | Namespace string (`a-z`, `0-9`, `-`, `.`) | None | Optional namespace for user or project agents. Runtime name becomes `PACKAGE.AGENT_NAME` to override an installed package agent. Invalid values silently skip the file with no diagnostic. Ignored inside installed packages where the manifest sets the namespace. |
| `model` | No | `"auto"`, `PROVIDER/MODEL`, `PROVIDER/MODEL:EFFORT`, or bare `MODEL` | Inherit | Selects the primary model. `"auto"` uses your default model (`/model`) or the launching session's model. Omitting both `model` and `fallbackModels` inherits the launching session's model and thinking level. Effort suffixes are case-insensitive. |
| `fallbackModels` | No | Comma-separated string or YAML list | None | Ordered fallback models tried on retryable provider errors, with optional `:EFFORT` suffixes (for example `[openai/gpt-5:medium, anthropic/claude-haiku-4-5:off]`). |
| `tools` | No | Comma-separated string or YAML list | Inherit | Restricts the subagent to named tools. Supports built-in tools plus `mcp:SERVER` and `mcp:SERVER/TOOL`. Omitting `tools` inherits tools from the launching session. |
| `defaultContext` | No | `"fresh"` or `"fork"` | `"fresh"` | Controls whether the subagent starts clean or forks the main conversation when `context` is omitted at launch. |
| `systemPromptMode` | No | `"replace"` or `"append"` | `"replace"` | Controls whether the Markdown body replaces or appends to the base system prompt. |
| `inheritProjectContext` | No | Boolean | `false` | Includes `AGENTS.md` project context files in a `fresh` subagent. Has no effect on `fork`. |
| `inheritSkills` | No | Boolean | `false` | Includes active skills from the launching session in a `fresh` subagent. Has no effect on `fork`. |
| `skills` (or `skill`) | No | Comma-separated string or YAML list | None | Injects named skills into the subagent. If both `skill` and `skills` appear, `skill` wins. The bundled `subagent` skill (`subagent` / `subagent@QUALIFIER`) is blocked from subagent injection and reported as missing. |
| `extensions` | No | Comma-separated string or YAML list | Inherit | Restricts loaded extensions by name. Setting `extensions:` (empty / YAML `null`), `extensions: ""`, or `extensions: []` disables all extensions; omit the key to inherit parent extensions. |
| `output` | No | File path string | None | Default output file path for results, resolved relative to the subagent's `cwd`. |
| `defaultReads` | No | Comma-separated string or YAML list | None | Prepends `[Read from: ABS_PATH, ...]` (resolved relative to child `cwd`) to the task prompt so the subagent reads those files with its own tools—never inlines file contents. Applies in parallel `tasks[]` runs (unless overridden by `reads: false` or an array); ignored in single-agent mode (pass `reads` on the call instead). |
| `defaultProgress` | No | Boolean | `false` | Enables isolated run-scoped `progress.md` tracking in an isolated artifacts directory. Suppressed automatically when the prompt includes read-only phrasing (`review-only`, `no edits`, `do not edit`, `leave files unchanged`) unless `progress: true` is passed at launch. |

### Thinking level and compatibility fields

The following table lists the `thinking` field and a compatibility field:

| Field | Status | Behavior |
| --- | --- | --- |
| `thinking` | Supported | The thinking level of the agent, such as `high`. It applies only when the model candidate has no `:effort` suffix. Use it when the agent has no `model`, or when `model` is `auto`. For a named model, write the level on the model string. |
| `interactive` | Compatibility no-op | Accepted in frontmatter and preserved across tool-based updates, but not enforced. |

<Warning>
If you omit `context` on a parallel `tasks` launch and **any** requested agent declares `defaultContext: fork`, the **entire batch** runs in forked context. Keep `defaultContext: fresh` on review and research agents unless you want forked history.
</Warning>

### YAML syntax rules

Atomic parses frontmatter with a strict YAML parser:

- **Quote colons followed by a space.** Write `description: "Deploy: verify staging first"` instead of `description: Deploy: verify staging first`. Invalid YAML (unquoted `: `, duplicate keys, unclosed brackets, or tab-indented lists) skips the entire agent file and records a load diagnostic.
- **Lists or comma-separated strings.** `tools`, `fallbackModels`, `skills`/`skill`, `defaultReads`, and `extensions` accept comma-separated strings (`read, search, bash`), YAML flow lists (`[read, search, bash]`), and YAML block lists.
- **Extra and legacy keys.** Nested YAML objects are ignored. Unknown scalar or string-array fields survive tool-based updates, while removed legacy fields (`completionGuard`, `maxSubagentDepth`, `modelConstraints`, and `taskNeeds`) are stripped automatically on update. An agent file that still has `fallbackThinkingLevels` does not load. Its diagnostic names the fix: write each level on its `fallbackModels` entry, such as `fallbackModels: openai/gpt-5:high`. Keep a level that an entry already has.

## Tool and MCP allowlists {#tool-and-mcp-allowlists}

Use `context: "fresh"` to apply the agent’s `tools` list. A fork always gets the parent’s tools. For example, a reviewer with `tools: read, search` can still edit files in a fork if its parent can edit.

- **Built-in tools.** List tool names such as `read`, `search`, `find`, `ls`, `edit`, `write`, `bash`, `todo`, `web_search`, `fetch_content`, or `intercom`.
- **Nested delegation.** If you specify `tools`, include `subagent` to let the agent delegate within [the depth limit](/subagents#delegation-boundaries). This does not grant permission to create, update, or delete agent definitions.
- **MCP tools.** Use `mcp:SERVER` to allow every tool on an MCP server, or `mcp:SERVER/TOOL` to allow a single tool.
- **Parent restrictions still apply.** An agent's `tools` list can narrow what the subagent can use, never re-enable tools or packages excluded by the launching session.
- **Tool declarations.** A fork preserves the parent's tool declarations, even when `tools` restricts which tools the child can call. A fresh subagent has its own declarations.
- **Automatic Intercom access.** By default, the bridge enables `intercom` even when the agent omits it from `tools`. Parent exclusions still apply. Only the launching parent can authorize the [supervisor action](/intercom#escalate-subagent-decisions-with-intercom).

## Manage agents with the `subagent` tool

You can examine, create, update, and delete user and project agents without manual edits of Markdown files. `config` accepts an object or a valid JSON string.

The following examples show each management action:

```ts
// List agents across scopes (hides overridden package agents)
subagent({ action: "list" });

// Inspect one agent definition (returns all matching definitions across scopes)
subagent({ action: "get", agent: "strict-inspector" });

// Create a project-scoped agent
subagent({
  action: "create",
  config: {
    name: "strict-inspector",
    description: "Inspect diffs for regressions without editing",
    scope: "project",
    model: "auto",
    tools: "read, search, bash",
    systemPrompt: "Inspect the diff and return file:line evidence.",
  },
});

// Update an existing agent
subagent({
  action: "update",
  agent: "strict-inspector",
  agentScope: "project",
  config: {
    model: "anthropic/claude-sonnet-4-6:high",
    output: false,      // Clears output
    // Clears extensions so the agent inherits parent extensions
    extensions: false,
  },
});

// Delete a user or project agent
subagent({
  action: "delete",
  agent: "strict-inspector",
  agentScope: "project",
});
```

Keep these management rules in mind:

- **`action: "list"` versus `/agents`.** `action: "list"` deduplicates in user directories and in project directories. It does not include overridden package agents. It still lists separate entries when a project agent shadows a user or built-in agent. Interactive `/agents` deduplicates across all four scopes, and hides all shadowed definitions.
- **`create` target directory.** `scope` defaults to `"user"`. With `scope: "user"` and an unset `ATOMIC_CODING_AGENT_DIR`, `create` writes into `~/.agents/` when `~/.agents` already exists. It writes into `~/.atomic/agent/agents/` only when `~/.agents` does not exist. This applies although `~/.atomic/agent/agents/` has a higher discovery precedence. Pass `scope: "project"` to write into `.atomic/agents/`.
- **Clearing fields versus disabling `extensions`.** On `update`, passing `false` or `""` clears most optional fields (`model`, `fallbackModels`, `tools`, `skills`, `thinking`, `defaultContext`, `output`, `reads`, `systemPrompt`). **`extensions` is different:** `extensions: false` clears the field to inherit parent extensions, while `extensions: ""` sets `extensions: []` (disabling all extensions).
- **Comma-separated strings versus arrays.** In `config`, `tools`, `skills`, `reads` (mapped to `defaultReads`), and `extensions` accept only comma-separated strings (or `false`/`""`) and reject string arrays. Only `fallbackModels` accepts both comma-separated strings and string arrays. `progress` maps to `defaultProgress`.
- **Disambiguation and package overrides.** If an agent exists in both user and project scopes, pass `agentScope: "user"` or `"project"` to `update` or `delete`. To override an installed package agent with `create`, pass `package` separately in `config` (for example `{ name: "reviewer", package: "acme.review-kit", ... }`); dots inside `config.name` are stripped during sanitization.
- **Built-in and package agents.** `update` and `delete` refuse built-in and package agents. Override built-ins in `settings.json` or by creating a user or project Markdown file with the same name.

## Override or disable built-in agents {#overriding-or-disabling-built-in-agents}

You can change the model, fallbacks, tools, or default context of a bundled agent, or disable bundled agents, without a copy of Markdown files. To do this, configure `subagents` in `~/.atomic/agent/settings.json` (user) or `.atomic/settings.json` (trusted project).

The following configuration pins `worker` to a specific model with fresh context and disables `code-simplifier`:

```json
{
  "subagents": {
    "disableBuiltins": false,
    "agentOverrides": {
      "worker": {
        "model": "anthropic/claude-sonnet-4-6:high",
        "fallbackModels": ["openai/gpt-5:medium"],
        "defaultContext": "fresh"
      },
      "code-simplifier": {
        "disabled": true
      }
    }
  }
}
```

Precedence and validation work as follows:

- **Project overrides replace user overrides.** Defining `subagents.agentOverrides.AGENT_NAME` in trusted project `.atomic/settings.json` replaces the entire user override object for that agent instead of merging individual fields.
- **`disableBuiltins` precedence.** `disableBuiltins: true` in user settings disables bundled agents. The exception is an agent that also has a user-level `agentOverrides.AGENT_NAME` entry. That entry enables the agent again, unless it sets `disabled: true`. Setting `disableBuiltins: true` in trusted project settings disables all bundled agents and suppresses all user-level `agentOverrides` unless overridden again in project `agentOverrides`.
- **Strict validation.** Unlike `config.json` (which drops invalid fields), invalid field types in `subagents.disableBuiltins` or `subagents.agentOverrides` throw an error when loading settings.

`subagents.agentOverrides.AGENT_NAME` supports 11 fields:

- `model`: `string`, or `false` to clear a built-in's `model: "auto"` so it inherits the launching session's model and thinking level.
- `fallbackModels`: `string[]`, or `false` to clear.
- `thinking`: `string`. Set `false` to clear it and use the thinking level of the session that starts the agent. Set `""` to stop that, so the model or settings default applies.
- `systemPromptMode`: `"replace"` or `"append"`.
- `inheritProjectContext`: `boolean`.
- `inheritSkills`: `boolean`.
- `defaultContext`: `"fresh"`, `"fork"`, or `false` to clear.
- `disabled`: `boolean`.
- `systemPrompt`: `string`.
- `skills`: `string[]`, or `false` to clear.
- `tools`: `string[]` supporting `mcp:SERVER` and `mcp:SERVER/TOOL`, or `false` to clear.

## Write effective agent prompts

Follow these practices when writing the Markdown body of a custom subagent:

- Lead with the role, goal, and observable success criteria.
- Specify edit permissions, tool rules, output shape, and an explicit stop rule.
- Reserve strict wording for rules that must always hold. Ask for evidence and conclusions rather than private reasoning or repeated self-checks.
- Set `model: auto` to run the agent on your default model (`/model`). See [Automatic model selection](/subagents/reference#automatic-model-selection) for the exact resolution chain.

## Troubleshoot custom agents

The following table lists common authoring issues and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| New agent file does not appear in `/agents` | You have not reloaded, the project is untrusted, or YAML frontmatter is invalid (such as an unquoted `: ` or missing `name`/`description`). | Run `/reload`, confirm [project trust](/security#project-trust), and quote strings containing `: `. |
| `subagent({ action: "update" })` disables all extensions unexpectedly | Passing `extensions: ""` sets `extensions: []`, disabling all extensions. | Pass `extensions: false` to clear the field and inherit parent extensions. |
| `subagent({ action: "create" })` rejects `tools` or `skills` | `config.tools`, `config.skills`, `config.reads`, and `config.extensions` require comma-separated strings, not arrays. | Pass `"read, search, bash"` instead of `["read", "search", "bash"]`. |
| Package override created with `create` has wrong name | Dots in `config.name` are stripped during sanitization. | Pass `{ name: "reviewer", package: "acme.review-kit" }` separately in `config`. |
| `update` or `delete` fails on a built-in agent | Built-in and package agents cannot be modified or deleted by the tool. | Override built-ins under `subagents.agentOverrides` in `settings.json`, or create a user or project file with the same name. |

## Next steps

<Columns cols={2}>
  <Card title="Run subagents" href="/subagents">
    Launch custom subagents, isolate edits in Git worktrees, and control running tasks.
  </Card>
  <Card title="Subagent reference" href="/subagents/reference">
    Complete discovery precedence, fallback chains, `config.json` keys, and tool parameters.
  </Card>
  <Card title="Author packages" href="/packages/authoring#subagents">
    Ship reusable custom subagents inside an Atomic package.
  </Card>
  <Card title="Orchestration patterns" href="/orchestration/patterns">
    Combine custom specialists into repeatable multi-step workflows.
  </Card>
</Columns>
