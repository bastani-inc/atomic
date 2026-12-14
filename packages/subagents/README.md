# @bastani/subagents

`@bastani/subagents` is Atomic's bundled extension for delegating bounded work to focused child agents, singly or in parallel. Use it for code review, codebase analysis, debugging, implementation, and parallel audits while the parent session stays in control.

Keep interactive, exploratory, and conversation-led work in the parent session. For multi-step work, coordinate children from the parent session with codemode. Every subagent runs in the background, and `subagent({ action: "wait", id })` waits when the next step needs a child's result.

For full walkthroughs and configuration details, see [Subagents](https://docs.bastani.ai/subagents), [Author custom subagents](https://docs.bastani.ai/subagents/authoring), and [Subagents reference](https://docs.bastani.ai/subagents/reference).

## Setup

Atomic bundles `@bastani/subagents` with `@bastani/atomic` ([Install Atomic](https://docs.bastani.ai/getting-started/installation)), so no separate installation is required.

## Try this first

You don't need to create custom agents, write config, or memorize slash commands. Ask Atomic to delegate in plain language.

To review the active diff:

```text
Use codebase-analyzer to check what this diff actually changes.
```

To locate relevant files before clarifying requirements:

```text
Use codebase-locator to find the files behind the auth flow, then ask me clarification questions.
```

To recover an earlier decision from local specs or research notes:

```text
Ask codebase-research-analyzer what we already decided about retries, and why.
```

To run several independent review passes in parallel:

```text
Run parallel reviewers on this diff: codebase-analyzer for correctness, debugger for failure modes, and code-simplifier for unnecessary complexity.
```

## How delegation works

Atomic is the parent session, and each subagent is a focused child Atomic session with its own task and context.

Every launch runs in the background, returns immediately after starting, and later delivers its result to the parent session as a completion notice. When the next step depends on a child's output in the same turn, wait for its task ID explicitly with `subagent({ action: "wait", id })`.

Subagents don't trigger automatic reviews on their own; the extension gives Atomic the `subagent` tool. To require a review after every implementation, say so in your prompt or add an instruction to your project's `AGENTS.md`:

```text
When you finish implementing, run codebase-analyzer over the diff before summarizing.
```

## Common workflows

The following table shows natural-language prompts for common delegation workflows:

| Goal | Natural prompt |
| --- | --- |
| Understand unfamiliar code | "Use codebase-locator to find the auth files, then codebase-analyzer to explain them." |
| Recover a past decision | "Use codebase-research-analyzer to tell me what we decided about retries." |
| Check an external fact | "Use codebase-online-researcher to confirm this API's current contract." |
| Review a diff | "Use codebase-analyzer to review this diff for correctness." |
| Run parallel reviewers | "Run reviewers for correctness, failure modes, and cleanup." |
| Implement then review | "Implement this, then review it." |
| Review until clean | "Run a review loop on this change with a max of 3 rounds." |
| Execute a plan | "Have worker implement this approved plan, then run reviewers and apply the feedback." |
| Diagnose a failure | "Use debugger to reproduce this test failure and fix it." |
| Simplify after landing | "Use code-simplifier to clean up the change." |
| Browse agents | "Show me the available subagents." |
| Check running children | "Show the current subagent status." |

## Built-in agents

The following table lists the nine bundled subagent definitions:

| Agent | Purpose |
| --- | --- |
| `codebase-locator` | Find the files, directories, and components behind a task so another agent knows where to start. |
| `codebase-analyzer` | Explain how code behaves today with `file:line` references. Good default for correctness review. |
| `codebase-pattern-finder` | Find existing implementations, usage examples, and conventions to follow. |
| `codebase-research-locator` | Discover prior notes, tickets, and specs under `research/` and `specs/`. |
| `codebase-research-analyzer` | Extract decisions, constraints, and trade-offs from local research documents. |
| `codebase-online-researcher` | Gather official docs, specs, release notes, and upstream source through Atomic's bundled `@bastani/web-access` tools (`web_search`, `fetch_content`, and `get_search_content`). |
| `worker` | Implement bounded tasks and approved orchestrator handoffs, validate changes, and escalate unapproved decisions. Defaults to `defaultContext: fork`, `inheritProjectContext: true`, and `defaultProgress: true`. |
| `debugger` | Reproduce failures, isolate root cause, apply the smallest fix, and rerun the failing scenario. |
| `code-simplifier` | Refine and simplify recent changes without altering behavior. |

There is no generic `reviewer` or `planner` built-in. Pick the specialist whose angle matches the question.

## Change a built-in agent's model

Every built-in agent defaults to `model: "auto"`, with no pinned fallback chain. `auto` runs your configured default model (the model last picked with `/model`) at its default thinking level, or the launching session's model when no default model is configured. See [Automatic model selection](https://docs.bastani.ai/subagents/reference#automatic-model-selection).

When `enabledModels` is configured, subagent model selection uses the same matching rules as the main session (exact matches, `*`/`?`/`[...]` globs, fuzzy matching, and case-insensitive `:thinking` suffixes).

To override the model for a single call, pass `model`:

```typescript
subagent({
	agent: "codebase-analyzer",
	task: "Review this diff",
	model: "anthropic/claude-sonnet-4-6:high",
})
```

To set a persistent override, edit `~/.atomic/agent/settings.json` (user) or `.atomic/settings.json` (project):

```json
{
  "subagents": {
    "agentOverrides": {
      "codebase-analyzer": {
        "model": "anthropic/claude-sonnet-4-6:high",
        "fallbackModels": ["openai/gpt-5-mini"]
      }
    }
  }
}
```

The `agentOverrides` block can also override `tools`, `skills`, `systemPromptMode`, `inheritProjectContext`, `inheritSkills`, `defaultContext`, `systemPrompt`, or `disabled`. Use overrides instead of copying the bundled Markdown file.

### Orchestrator model and group defaults

When orchestrating named agents that declare a model or fallback policy, omit the per-call `model` argument unless you requested a specific model or the task has a documented model requirement.

When a task needs a specific model, inspect the available catalog with `subagent({ action: "models" })` and pass only a returned `fullId` and a supported thinking level. If no catalog entry fits, leave the child unpinned instead of inventing a model ID.

Children inherit the launching session's current Intercom group unless `group` is specified on the call or task. With `group: true` or a `group` name, the launching session isn't added to the children's group: launch and `status` results report it as `intercomGroup`, and the parent calls `intercom({ action: "join", group })` before sending the children more than replies. Under a host-set Intercom reach policy, the children's group is the parent's home group or a subgroup of it, which the parent already reaches. The `supervisor` action crosses group boundaries only for the authorized parent-child pair.

## View and control running subagents

Background agents appear in the compact count under the prompt in the parent chat. Run `/tasks` to open the grouped inspector; background updates don't open `/tasks` automatically. Parallel receipts identify individual siblings. Completion posts one unshaded notice line with an outcome glyph and task title, followed by the first result line. Press `Ctrl+O` to expand the full retained result. Run `/agents` to browse agent definitions, or call `subagent({ action: "list" })` from the model.

To stop a task, select it in `/tasks` and press `x` twice within 3 seconds. A stopped subagent stays resumable. After termination finishes, the owning chat receives a `quit · awaiting resume` notice line and the parent model receives the quit context, even when the child produced no final response. Repeated stop requests don't duplicate the notice or alter an already-settled result. Closing the parent session suppresses late notifications.

### Launch, then wait when needed

Every subagent runs in the background. Keep immediately blocking work local unless specialist focus or context isolation adds value. Continue independent work after launching, and call `action: "wait"` only when the next step depends on the child's result. The launch returns the child's `childId`, `taskId`, `intercomTarget`, and `intercomGroup`:

```typescript
subagent({ agent: "codebase-analyzer", task: "Trace authentication." })
subagent({ action: "wait", id: taskId, budgetMs: 120000 })
subagent({ action: "status", id: childId })
subagent({ action: "pause", id: childId })
subagent({
	action: "resume",
	id: childId,
	message: "Focus on the failing test.",
})
subagent({ action: "quit", id: childId })
```

`childId` names the child for good. `taskId` names one run: a resume, a wake, or a restart runs the same child under a new `taskId`, and a `wait` reports only the run it names. Read the current `taskId` from `status` before you wait again, and message the child at its `intercomTarget`, never a `taskId`.

`action: "wait"` uses the session's agent wait budget (default 30 seconds) unless `budgetMs` overrides it. Pressing **Escape**, or a message for your session, ends the wait immediately without stopping the child. Legacy calls that pass `wait` on a launch still run in the background. Custom SDK sessions without background task support wait for the child directly.

For shell examples, output retention, keyboard controls, and session lifetimes, see [Background tasks](https://docs.bastani.ai/background-tasks).

## Recommended orchestration loop

A standard implementation loop runs in five steps:

1. Clarify requirements in the parent chat.
2. Gather context with read-only specialists.
3. Implement with `worker`.
4. Run fresh-context reviewers on the diff.
5. Apply needed fixes with `worker`.

Packaged `worker` defaults to forked context when a launch omits `context`. Every other built-in runs with fresh context. Pass `context: "fresh"` when you want a fresh `worker` run.

A fresh or forked subagent can delegate only if it has the `subagent` tool and its depth is below `subagents.maxDepth`. The default permits three levels below the main session. To disable nesting but keep direct children, set `subagents.maxDepth` to `1` in `~/.atomic/agent/settings.json` or `.atomic/settings.json`.

Each session receives status and completion notices in its own chat. Use the exact `childId` to resume another open chat's stopped subagent in the same workspace. The new run reports to the chat that resumed it. Both depth limits apply. Subagents cannot create, update, or delete agent definitions. See [Delegation boundaries](https://docs.bastani.ai/subagents#delegation-boundaries).

## Intercom coordination

Atomic bundles `@bastani/intercom` alongside `@bastani/subagents`, so no separate install is needed for parent-child or sibling coordination. For full group and messaging rules, see [Intercom](https://docs.bastani.ai/intercom).

By default, a forked or fresh subagent can contact its launching parent immediately when Intercom is active. The typed subagent policy authorizes this route. Neither session needs to join a group or send a message first.

Call `intercom({ action: "supervisor", reason: "need_decision", message })` directly, never from a codemode script. Omit `to`. Choose the reason for the request:

- `reason: "need_decision"`: Asks the supervisor for a blocking decision when the child is blocked or faces an unapproved scope or API choice (include a clear `message` explaining the decision).
- `reason: "interview_request"`: Sends the structured questions in `interview` to the supervisor and waits for a JSON reply.
- `reason: "progress_update"`: Sends a short non-blocking update when a discovery changes the plan.

If review-only instructions conflict only with progress or artifact updates, do not ask for clarification. Leave the files unchanged. For routine completion, return the child's normal final result instead of sending a supervisor request.

In interactive and standard sessions, blocking `supervisor` requests wait only in the requesting child. The supervisor replies through `intercom({ action: "reply", message: "..." })`, and that same child continues with its original context and run identity while siblings keep working. A parent's `subagent({ action: "wait", id })` yields when a child asks so the parent can respond without cancelling any child or worktree. In custom SDK sessions without background task support, a blocking supervisor request ends the child with a `[TASK_CONTEXT]` handoff.

Children launched in one parallel set (or with the same explicit `group`) also share an Intercom group and coordinate peer-to-peer. Siblings call `intercom({ action: "list" })` and use `send` or `ask` directly to pass file paths, claim files or test suites, reuse reproductions, or challenge findings with evidence. Each sibling still returns its own result. For large parallel runs, organize swarms into named team groups; see [Scaling a swarm](https://docs.bastani.ai/subagents#scaling-a-swarm).

Parent-side Atomic can also deliver grouped completion results and needs-attention notices over Intercom. Check connection status with `intercom({ action: "status" })`, or customize bridge behavior under [`intercomBridge`](#intercombridge).

## Non-interactive execution

Every subagent launch starts immediately without opening a preview prompt or waiting for terminal input. Gather needed context and ask questions in the parent conversation before launching.

## Agents

Agents are Markdown files with YAML frontmatter and a system prompt body. They define the specialist that runs in a child Atomic session.

The following table lists agent discovery precedence from lowest to highest:

| Scope | Path |
| --- | --- |
| Built-in | Bundled with `@bastani/atomic`. |
| User | `~/.atomic/agent/agents/**/*.md`. |
| Project | `.atomic/agents/**/*.md`. |

Installed Atomic packages can also contribute read-only agents declared under `agents` in `package.json`, registered as `<namespace>.<name>`. Package agents never replace built-in, user, or project agents with the same full name.

Project discovery also checks `.agents/**/*.md` and legacy `.pi/agents/**/*.md` recursively, with `.atomic/agents/` winning project-scope name conflicts. User discovery also checks `~/.agents/**/*.md`, plus legacy `~/.pi/agent/agents/**/*.md` when neither `ATOMIC_CODING_AGENT_DIR` nor `PI_CODING_AGENT_DIR` is set, with `~/.atomic/agent/agents/` (or the `agents` folder of `ATOMIC_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`) winning user-scope name conflicts across execution, `list`, `update`, and `delete`. Pass `agentScope: "user" | "project" | "both"` to control discovery (`both` is the default, and project definitions win collisions).

### Built-in overrides

Override selected built-in fields in `~/.atomic/agent/settings.json` (user) or `.atomic/settings.json` (project) without copying the bundled agent file. Legacy `~/.pi/agent/settings.json` (when neither `ATOMIC_CODING_AGENT_DIR` nor `PI_CODING_AGENT_DIR` is set) and `.pi/settings.json` files are also read for compatibility, with `.atomic` taking precedence. The following example disables project context inheritance for `codebase-analyzer`:

```json
{
  "subagents": {
    "agentOverrides": {
      "codebase-analyzer": {
        "inheritProjectContext": false
      }
    }
  }
}
```

Supported override fields are `model`, `fallbackModels`, `thinking`, `systemPromptMode`, `inheritProjectContext`, `inheritSkills`, `defaultContext`, `disabled`, `skills`, `tools`, and `systemPrompt`. Set `defaultContext: false` to clear an inherited context default. Project overrides beat user overrides.

Set `disabled: true` on one agent to hide it from discovery and `subagent({ action: "list" })`, or set `subagents.disableBuiltins: true` to disable all built-ins.

### Prompt assembly

Custom agents start with a focused system prompt and only the context you opt into. By default they don't inherit Atomic's full base prompt, project instruction files, or discovered skills catalog. Any agent with the `read` tool keeps Atomic's session memory guidance so it can recall prior project sessions through `history://`.

The following frontmatter fields control what a fresh child inherits:

| Field | Effect |
| --- | --- |
| `systemPromptMode: append` | Append the agent prompt to Atomic's normal base prompt. |
| `inheritProjectContext: true` | Include inherited project instruction files such as `AGENTS.md` and `CLAUDE.md`. |
| `inheritSkills: true` | Include Atomic's discovered skills catalog. |
| `defaultContext: fork` | Default to forked session context when a launch omits `context` (explicit `context: "fresh"` still wins). |

A fresh child has its own tool declarations and uses `inheritProjectContext` and `inheritSkills`. A fork preserves the parent's project context, skills, and identical tool declarations so it can reuse the parent's prompt cache. The child's tool policy can still narrow its permissions in either context. Packaged `worker` sets `defaultContext: fork`, `inheritProjectContext: true`, and `defaultProgress: true`; other built-ins leave project instruction files out of fresh runs.

### Agent frontmatter

The following example shows a complete agent file with YAML frontmatter and a system prompt body:

```yaml
---
name: api-auditor
# Optional: registers as code-analysis.api-auditor while keeping
# name: api-auditor
package: code-analysis
description: Fast codebase recon
tools: read, search, find, ls, bash, mcp:chrome-devtools
extensions:
model: anthropic/claude-haiku-4-5
fallbackModels: openai/gpt-5-mini, anthropic/claude-sonnet-4-6:high
systemPromptMode: replace
inheritProjectContext: false
inheritSkills: false
skills: safe-bash, chrome-devtools
output: context.md
defaultReads: context.md
defaultProgress: true
---

Your system prompt goes here.
```

Frontmatter is parsed with a strict YAML parser. Invalid YAML (such as an unquoted colon-space inside a value, duplicate keys, or tab-indented lists) skips the file with a recorded diagnostic message. List fields (`tools`, `fallbackModels`, `skills`/`skill`, `defaultReads`, and `extensions`) accept both comma-separated strings and YAML arrays (`[a, b]` or block lists).

The following table describes each frontmatter field:

| Field | Description |
| --- | --- |
| `package` | Optional namespace prefix. A file with `name: api-auditor` and `package: code-analysis` registers as `code-analysis.api-auditor`. |
| `tools` | Tool allowlist as a comma-separated string or YAML list. `mcp:<server>` and `mcp:<server>/<tool>` entries expose direct tools from Atomic's bundled MCP integration. |
| `extensions` | Omitted loads normal extensions; empty disables optional extensions; comma-separated paths or a YAML list allowlist specific optional extensions. |
| `model` | Default model (`provider/id[:effort]` or `auto`). When omitted with no `fallbackModels` and no per-call override, the child inherits the parent session's model and thinking level. |
| `fallbackModels` | Ordered backup models for retryable provider errors (quota, auth, timeouts, 5xx, content-filter refusals, or incompatible payloads). A concrete pinned model falls back only through these entries. For unpinned and `auto` children, the user-selected model is appended as the final fallback. Ordinary task failures never trigger fallback. |
| `thinking` | Default thinking level. It applies only when a model candidate has no `:effort` suffix. Use it when the agent has no `model`, or when `model` is `auto`. |
| `systemPromptMode` | `replace` by default, or `append` to keep Atomic's base prompt. |
| `inheritProjectContext` | Keep or omit project instruction files on fresh runs. |
| `inheritSkills` | Keep or omit Atomic's discovered skills catalog on fresh runs. |
| `defaultContext` | Optional `fresh` or `fork` default launch context. |
| `skills` | Inject specific skills directly, regardless of `inheritSkills`. |
| `output` | Default output file path for single-agent runs. |
| `defaultReads` | Files to read before starting. |
| `defaultProgress` | Enable run-scoped `progress.md` tracking under isolated artifact storage. |
| `interactive` | Parsed for compatibility and not enforced. |

### Tool and extension selection

When `tools` is omitted, the child receives Atomic's normal built-in tools. When `tools` is present, regular names form a built-in allowlist, `mcp:` entries select direct MCP tools, and `.ts`/`.js` paths load tool extensions without restricting built-in tools by themselves.

For example:

- Omitting `tools` and `extensions` loads normal built-in tools and normal extensions.
- Setting `tools: mcp:chrome-devtools` keeps normal built-in tools and adds direct tools from the `chrome-devtools` MCP server.
- Setting `tools: read, bash, mcp:chrome-devtools` restricts built-in tools to `read` and `bash` and adds direct tools from the `chrome-devtools` MCP server.

Direct `mcp:` selections work with servers configured in Atomic's bundled `@bastani/mcp` extension (`~/.atomic/agent/mcp.json` or trusted `.atomic/mcp.json`; see [MCP servers](https://docs.bastani.ai/mcp-servers)), promoting matching non-hidden server tools to direct exposure in that child session.

`extensions` controls child extension loading and takes precedence over extension paths implied by `tools`:

```yaml
# Omitted: load normal extensions

# Empty: skip optional extensions
extensions:

# Explicit allowlist
extensions: EXT_A_PATH, EXT_B_PATH
```

Replace the following:

- `EXT_A_PATH`: Absolute path to the first extension file to load in the child session.
- `EXT_B_PATH`: Absolute path to the second extension file to load in the child session.

## Skills

Skills are `SKILL.md` files injected into a child's system prompt. Children resolve skill names from the same skill catalog as the parent session, including qualified selectors such as `review@project`. Atomic discovers skills from `.atomic/skills/`, `.agents/skills/`, `~/.atomic/agent/skills/`, `~/.agents/skills/`, settings `skills` entries, and installed packages declaring `atomic.skills` or legacy `pi.skills`. Legacy `.pi/skills/` and `~/.pi/agent/skills/` (when neither `ATOMIC_CODING_AGENT_DIR` nor `PI_CODING_AGENT_DIR` is set) are also read for compatibility, with `.atomic` taking precedence. For discovery and project-trust rules, see [Skills](https://docs.bastani.ai/skills).

Override or disable skills per launch:

```typescript
{ agent: "codebase-locator", task: "Find the auth middleware." }
{
	agent: "codebase-locator",
	task: "Find the auth middleware.",
	skill: "tmux, tdd",
}
{ agent: "codebase-locator", task: "Find the auth middleware.", skill: false }
```

Injected skills appear inside `<skill name="...">...</skill>` blocks with frontmatter stripped. Missing skills emit a warning in the result summary without failing the launch.

### Bundled skills

This package ships 21 of Atomic's 22 bundled skills (covering research, specs, TDD, browser and desktop automation, terminal control, code quality, comment audits, visual explanations, technical documentation, and workflow migration; `@bastani/intercom` ships the `intercom` skill). Atomic omits the `subagent` skill from fresh child prompts. A fork retains the skills in the inherited conversation, but they grant no tools or control over inherited tasks.

## Programmatic tool usage

Use the following examples and parameter tables when invoking the `subagent` tool from scripts or skills.

### Execution examples

The following calls show single-agent, forked-context, parallel, and temporary-worktree launches:

```typescript
// Single agent
{ agent: "worker", task: "Refactor auth token refresh" }
{
	agent: "codebase-locator",
	task: "Find TODO comments",
	maxOutput: { lines: 1000 },
}
{ agent: "codebase-locator", task: "Investigate caching", output: false }
{
	agent: "codebase-locator",
	task: "Write a full report",
	output: "reports/audit.md",
	outputMode: "file-only",
}
{
	agent: "codebase-locator",
	task: "Review the design",
	cwd: "packages/api",
	reads: ["docs/design.md", "../shared.md"],
}

// Forked context and isolated progress tracking
{ agent: "worker", task: "Continue this thread", context: "fork" }
{ agent: "worker", task: "Implement the approved fix", progress: true }

// Parallel tasks
{
	tasks: [
		{ agent: "codebase-locator", task: "Map auth" },
		{ agent: "codebase-analyzer", task: "Trace refresh" },
	],
}
{ tasks: [{ agent: "codebase-locator", task: "Audit endpoints", count: 3 }] }
{
	tasks: [
		{ agent: "codebase-locator", task: "Audit frontend" },
		{ agent: "codebase-analyzer", task: "Audit backend" },
	],
	context: "fork",
}

// Temporary git worktree isolation (parallel tasks only)
{ tasks: [
  { agent: "worker", task: "Implement auth" },
  { agent: "worker", task: "Implement API" }
], worktree: true }
```

### Sibling execution bursts

When one assistant message emits several execution-mode `subagent` calls synchronously, Atomic collects the burst before launching any child and runs it as one indexed parallel set. Each original call receives only its own children's results, updates, and errors in source order, while the TUI renders one aggregate widget.

In a burst, a call's top-level `agent` task runs before its `tasks` array, `count` expands in place, and `parallel.maxTasks` applies to the flattened total. Per-call `cwd` and `group` values stay attached to their children (a task-level `group` wins). For `worktree: true`, every call-level `cwd` must resolve to the same path. Shared run-wide options (`concurrency`, `worktree: true`, `context`, `control`, `sessionDir`, `maxOutput`, `artifacts`, `includeProgress`, and `agentScope`) must agree across sibling calls; mismatches reject the burst before launch and name the conflicting field. Prefer one explicit `{ tasks: [...] }` call when planning parallel work.

### Management actions

Agent definitions are loaded on demand through management actions:

```typescript
{ action: "models" }
{ action: "list" }
{ action: "list", agentScope: "project" }
{ action: "get", agent: "codebase-locator" }
{ action: "get", agent: "code-analysis.api-auditor" }

{ action: "create", config: {
  name: "api-auditor",
  package: "code-analysis",
  description: "Scans codebases for patterns and issues",
  scope: "user",
  systemPrompt: "You audit API handlers for validation gaps.",
  systemPromptMode: "replace",
  inheritProjectContext: false,
  inheritSkills: false,
  model: "anthropic/claude-sonnet-4-6:high",
  fallbackModels: ["openai/gpt-5-mini", "anthropic/claude-haiku-4-5"],
  tools: "read, bash, mcp:github/search_repositories",
  extensions: "",
  skills: "tdd",
  output: "context.md",
  reads: "shared-context.md",
  progress: true
}}

{
	action: "update",
	agent: "code-analysis.api-auditor",
	config: { model: "openai/gpt-5-mini" },
}
{ action: "delete", agent: "code-analysis.api-auditor" }
```

`create` reads `config.scope` (`"user"` or `"project"`), not `agentScope`. `update` and `delete` apply to user and project agents (pass `agentScope` only when the same runtime name exists in both scopes). Set optional string fields, including `package`, to `false` or `""` to clear them.

### Parameter reference

The following table lists the parameters for the `subagent` tool:

| Parameter | Type | Default | Description |
| --- | --- | --- | --- |
| `agent` | string | None | Agent name for single mode or management actions. |
| `task` | string | None | Task prompt for single mode. |
| `action` | string | None | `models`, `list`, `get`, `create`, `update`, `delete`, `status`, `wait`, `pause`, `resume`, or `quit`. Removed actions `kill` and `interrupt` fail with an error naming `quit`. |
| `config` | object or JSON string | None | Agent definition for `create` or `update`. |
| `id` | string | None | Target ID for `wait` (task ID; `wait` reports only that task), `status` (run ID or child ID), or `pause`, `resume`, and `quit` (child ID `<runId>:<index>`, any task ID the child has run as, Intercom name, or single-child run ID; the action applies to the child's current task). `runId` remains a legacy alias. |
| `budgetMs` | number | Session wait budget | Observation budget in milliseconds for `action: "wait"`; not a child execution deadline. |
| `heartbeatMs` | number | `900000` (15 min) | Heartbeat cadence in milliseconds while a child runs (`0` disables, minimum `60000`). |
| `message` | string | None | Optional prompt steer for `action: "resume"`. |
| `all` | boolean | `false` | With `pause` or `quit`, target every running child this session launched (`quit` also covers paused children). |
| `output` | `string \| false` | Agent default | Output file path for single mode, or `false` to disable. |
| `outputMode` | `"inline" \| "file-only"` | `"inline"` | Return saved output inline or as a short saved-file reference (`file-only` requires `output`). |
| `reads` | `string[] \| false` | Agent default | Files to read before single-agent execution, or `false` to disable. Relative paths resolve against child `cwd`. |
| `progress` | boolean | Agent default | Enable or disable run-scoped `progress.md` tracking under isolated artifact storage without writing into child `cwd`. Suppressed by default on read-only tasks unless `progress: true`. |
| `skill` | `string \| string[] \| false` | Agent default | Override injected skills or disable all with `false`. |
| `model` | string | Agent default | Override model (`provider/id[:effort]` or `"auto"`). |
| `group` | `string \| boolean` | Parent group | Intercom group name, or `true` for a fresh shared UUID group per parallel set. |
| `tasks` | array | None | Parallel tasks supporting `agent`, `task`, `cwd`, `worktree` (named), `count`, `output`, `outputMode`, `reads`, `progress`, `skill`, `model`, `group`, and `heartbeatMs`. |
| `concurrency` | number | Config or no separate per-launch cap | Maximum concurrent tasks for this parallel launch (overrides `parallel.concurrency`). |
| `worktree` | `boolean \| { branch, base?, path? }` | `false` | `true` creates temporary Git worktrees for parallel `tasks` (or coalesced bursts; ignored on a standalone single-agent call, so use `worktree: { branch }` for single-agent isolation). `{ branch, base?, path? }` checks out a named worktree; see [Named worktrees](#named-worktrees). |
| `context` | `"fresh" \| "fork"` | Agent default or `"fresh"` | `fork` branches from the parent's current leaf. Packaged `worker` defaults to `fork`; every other built-in defaults to `fresh`. |
| `agentScope` | `"user" \| "project" \| "both"` | `"both"` | Agent discovery scope. Project wins on name collisions. |
| `cwd` | string | Runtime cwd | Working directory override. |
| `maxOutput` | `{ bytes?, lines? }` | 200 KB, 5,000 lines | Truncation limits for returned output. |
| `artifacts` | boolean | `true` | Write debug artifacts under artifact storage. |
| `includeProgress` | boolean | `false` | Include runtime progress telemetry in waited tool results. Independent of file-based `progress`. |
| `control` | object | Config defaults | Attention-tracking thresholds and notification channels for the run. |

`context: "fork"` fails fast if the parent session isn't persisted, its leaf is missing, or the branch can't be created. It never downgrades silently to `fresh`. If any agent in a launch declares `defaultContext: fork` and the call omits `context`, the whole launch uses forked context.

With `outputMode: "file-only"`, successful runs return a compact reference such as `Output saved to: /abs/report.md (48.2 KB, 2847 lines). Read this file if needed.` Failed runs and write errors still return inline output for debugging.

### Status and run control

Use the following actions to inspect, pause, resume, or stop running subagents:

```typescript
subagent({ action: "status" })
subagent({ action: "status", id: "RUN_ID" })
subagent({ action: "pause", id: "CHILD_ID" })
subagent({ action: "pause", all: true })
subagent({
	action: "resume",
	id: "CHILD_ID",
	message: "Focus on the failing test.",
})
subagent({ action: "quit", id: "CHILD_ID" })
subagent({ action: "quit", all: true })
```

Replace the following:

- `RUN_ID`: The run ID returned when the subagent run started.
- `CHILD_ID`: A child ID (`<runId>:<index>`), any task ID the child has run as, Intercom name, or single-child run ID.

`status` lists the children this session launched that remain active in this process, formatted as `<run-id>/<agent>_<n> — <state> (loaded|cold) · id <child-id>`, followed by the failure or interruption cause when applicable. Children launched by other sessions are not listed. A child that fails to start within `sessionStartTimeoutMs` (default 5 minutes) fails with a `SessionStartTimeoutError` whose `phase` names what blocked it (`admission`, `setup`, `dispatch`, or `event-loop`); see [subagent start timeouts](https://docs.bastani.ai/subagents#subagent-start-timeouts).

`pause` stops a child and holds its queued messages until `resume`. `quit` stops a running or paused child gracefully while keeping it resumable. `resume` reopens the child's saved session under the same ID and Intercom name. Paused, quit, and interrupted children receive `message` once as their next prompt before continuing; completed and failed children receive `message` as a fresh turn. Omitting `message` prompts any resumable child to continue where it left off. Permanently cancelled children and children reported gone after a restart cannot be resumed and require a fresh launch.

## Worktree isolation

`worktree: true` gives each parallel task an isolated Git worktree under `<main-root>/.atomic/worktrees/<flattened-name>` on branch `worktree-<flattened-name>` (`/` flattened to `+`), anchored at the canonical main repository root even when launched inside another linked worktree. The base ref is `origin/<default-branch>` when available, else `HEAD`. The default branch comes from `origin/HEAD`; when that isn't set, Atomic queries the `origin` remote and reuses its answer until it exits or `origin` points to another URL. In single-agent mode, pass `worktree: { branch }` instead of `worktree: true`.

The following example runs parallel tasks in isolated temporary worktrees:

```typescript
{ tasks: [
  { agent: "worker", task: "Implement auth", count: 2 },
  { agent: "worker", task: "Implement API" }
], worktree: true }
```

Requirements and behavior:

- Must run inside a clean Git repository.
- `node_modules/` is symlinked from the main root when present.
- Task-level `cwd` overrides must be omitted or match the shared root.
- Configured `worktreeSetupHook` must output valid JSON before timeout.
- `.atomic/settings.local.json` and untracked `.atomic/settings.json` are copied without overwriting tracked files.
- Main repository hooks (Husky or populated `.git/hooks`) are shared through `core.hooksPath`.
- Gitignored files matched by `.worktreeinclude` are copied into each worktree; if Git can't list them, creation succeeds with a warning naming the worktree and reason.

When a temporary worktree batch finishes, Atomic appends per-agent diff stats and saves full patch files directly from Git into artifacts. Any worktree whose diff couldn't be captured is left on disk with a warning instead of deleted. Worktrees and temporary `worktree-*` branches are removed only after all executions finish, or after post-creation setup fails.

### Named worktrees

`worktree: { branch, base?, path? }` runs a single child, a parallel call, or an individual task in a named Git worktree. Atomic opens `branch` at `path` (relative to the call's `cwd`, defaulting to `<main-root>/.atomic/worktrees/<branch>` with `/` flattened to `+`). A new branch starts from `base`, else the current branch's upstream, else `HEAD`. Unused existing branches open as-is, and a branch already checked out at `path` is reused. Launches fail fast if the branch is checked out elsewhere or `path` holds something else.

A named worktree belongs to the caller. Atomic never deletes the worktree or its branch, saves no patch, and doesn't link `node_modules`. Restore notices record the path so `resume` continues in the same checkout. Named worktrees can't be combined with `worktree: true`.

## Configuration

Optional JSON configuration lives at `~/.atomic/agent/extensions/subagent/config.json`. When that file is absent and neither `ATOMIC_CODING_AGENT_DIR` nor `PI_CODING_AGENT_DIR` is set, Atomic also checks legacy `~/.pi/agent/extensions/subagent/config.json`.

### `parallel`

Set parallel dispatch and concurrency limits in `config.json`:

```json
{
  "parallel": {
    "maxTasks": 2000,
    "concurrency": 2000,
    "runningCapacity": 2000
  }
}
```

The `parallel` object supports the following optional fields:

- `maxTasks`: Unbounded by default; set a positive integer to enforce a per-call cap after `count` expansion (a single call still caps eager expansion at 10,000 tasks and `worktree: true` or distinct named worktrees at 64; split larger swarms across multiple calls).
- `concurrency`: No separate per-launch cap by default; set a positive integer to cap simultaneous dispatches per parallel set (per-call `concurrency` overrides it).
- `runningCapacity`: Unset by default, so running subagents have no limit. Queued subagents start in batches sized from the machine's CPU, memory, V8 heap, and (on Linux) open-file limits. They start in FIFO order within a session, and sessions take turns. A queued subagent starts after one ahead of it begins its first turn. It never waits for a running subagent to finish. Under heavy load, subagents start one at a time. Set a positive integer to cap how many subagents of one call run at once: past it, a subagent waits until one of them finishes. Subagents still start in batches.

### `control`

Set default attention-tracking thresholds and notification channels (`"event"`, `"intercom"`) for runs that don't override `control` per call:

```json
{
  "control": {
    "enabled": true,
    "needsAttentionAfterMs": 120000,
    "activeNoticeAfterMs": 300000,
    "failedToolAttemptsBeforeAttention": 3,
    "notifyOn": ["needs_attention", "active_long_running"],
    "notifyChannels": ["event", "intercom"]
  }
}
```

`control` also supports `activeNoticeAfterTurns`, `activeNoticeAfterTokens`, and `progressScores`.

### `resumeInFlight`

Configure how startup and `/resume` recover paused and quit children launched by the session being opened (doesn't run on `/reload`, `/new`, or `/fork`):

```json
{ "resumeInFlight": "ask" }
```

`resumeInFlight` accepts the following values:

- `"never"` (default): Keeps them listed under **Awaiting resume** for manual `resume`.
- `"ask"`: Prompts once with each child's name and ID (acts like `"never"` without a UI).
- `"auto"`: Resumes each child from its saved session automatically.

Any other `resumeInFlight` value is reported and treated as `"never"`.

### `sessionStartTimeoutMs`

Set the startup timeout budget per child in milliseconds (default `300000`, 5 minutes):

```json
{ "sessionStartTimeoutMs": 600000 }
```

### `intercomBridge`

Use `intercomBridge` to control coordination instructions, automatic `intercom` access, and the authorized route to the launching parent:

```json
{
  "intercomBridge": {
    "mode": "always",
    "instructionFile": "./intercom-bridge.md"
  }
}
```

Setting `mode` to `"off"` disables the bridge. Adding `intercom` to a tool list alone does not authorize the `supervisor` action. The `intercomBridge` object supports the following fields:

- `mode`: Accepts `"always"` (default), `"fork-only"`, or `"off"`.
- `instructionFile`: Points to an optional Markdown template that replaces the default instructions. Atomic interpolates `{orchestratorTarget}`, and relative paths resolve from `~/.atomic/agent/extensions/subagent/`.

### `worktreeSetupHook`

Configure a setup script that runs once per newly created temporary worktree (default timeout `30000` ms):

```json
{
  "worktreeSetupHook": "./scripts/setup-worktree.mjs",
  "worktreeSetupHookTimeoutMs": 45000
}
```

Paths must be absolute, `~/...`, or repository-relative (bare command names are rejected). stdin receives a JSON object containing `version` (`1`), `repoRoot`, `worktreePath`, `agentCwd`, `branch`, `index`, `runId`, `baseCommit`, and `agent`. stdout must be a single JSON object, for example:

```json
{ "syntheticPaths": [".venv", ".env.local"] }
```

`syntheticPaths` entries must be relative to the worktree root and must not name tracked files; they are removed before diff capture so setup helpers don't pollute patches.

## Artifacts, sessions, and live progress

Debug artifacts are written under `{parent-session-dir}/subagent-artifacts/` (or a user-scoped temp artifact directory):

```text
{parent-session-dir}/subagent-artifacts/
  {runId}_{agent}_input.md
  {runId}_{agent}_output.md
  {runId}_{agent}_meta.json
  run-history.jsonl
```

Metadata records timing, usage, status, termination cause, final model, attempted models, and fallback outcomes.

Both fresh and forked child sessions stored in the parent's database are marked internal and omitted from `/resume` and `history://sessions` (you can still read a child session directly by ID through `history://sessions/<sessionId>`). Forked child sessions branch from the parent's current leaf and share parent history in SQLite and PostgreSQL storage. Completions post an unshaded notice line with an outcome glyph and task title, followed by the first result line. Press `Ctrl+O` to expand the full retained result (up to 8,000 characters), or open `/tasks`.

Subagents report live progress for single and parallel runs, including current tool, recent output, token counts, duration, and artifact paths. File-based tracking (`progress: true`, creating a run-scoped `progress.md` under isolated artifact storage) and returned runtime telemetry (`includeProgress: true`) are independent.

Subagent runs preserve child output as returned; put required test commands, checks, and evidence requirements directly in the task prompt.

## Suffix-first reasoning levels

Configure reasoning effort directly on `model` and `fallbackModels` entries with `model_name:effort` syntax, such as `anthropic/claude-sonnet-4-6:high` or `openai/gpt-5-mini:low`. Valid efforts are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` (case-insensitive).

A child runs at the requested effort when the model supports it. When the model doesn't support that effort (or the suffix is unknown), the child runs at that model's default effort (`modelThinkingLevels`, else `defaultThinkingLevel`). If the base model before an unknown suffix doesn't exist, launch fails with `Unknown model "<model>"`.

For a named model, write the effort on the model string instead of in the `thinking` field:

```diff
-model: openai/gpt-5.5
-fallbackModels: anthropic/claude-opus-4-8
-thinking: xhigh
+model: openai/gpt-5.5:xhigh
+fallbackModels: anthropic/claude-opus-4-8:xhigh
```

<a id="troubleshooting"></a>

## Troubleshoot subagents

Use these checks to diagnose common launch, model, and worktree issues:

- **`context: "fork"` fails immediately:** Forked subagents require a persisted parent session. Remove `--no-session` or pass `context: "fresh"`.
- **`worktree: true` is ignored or rejected:** Temporary worktrees apply to parallel `tasks` (or coalesced bursts) in a clean Git repository. For a single isolated agent, pass `worktree: { branch: "<branch>" }`.
- **Launch fails with `Unknown model "<model>"`:** Inspect available models with `subagent({ action: "models" })` and pass an exact returned `fullId` (plus a valid `:effort` suffix if needed).
- **Child fails to start with `SessionStartTimeoutError`:** Check the reported `phase` (`admission`, `setup`, `dispatch`, or `event-loop`) and raise `sessionStartTimeoutMs` in `~/.atomic/agent/extensions/subagent/config.json` if startup work legitimately takes longer than 5 minutes.
- **Child shows `awaiting resume` after a pause or stop:** Continue it with `subagent({ action: "resume", id: "<child-id>" })`, or configure `resumeInFlight` (`"ask"` or `"auto"`) to recover paused and quit children on startup.

## License

MIT. See the repository [LICENSE](https://github.com/bastani-inc/atomic/blob/main/LICENSE).
