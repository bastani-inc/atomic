---
name: subagent
description: "Delegate bounded specialist work to builtin or custom subagents through single-agent, parallel, forked-context, worktree-isolated, or Intercom-coordinated background runs, and manage or control running subagents. Apply proactively whenever parallel codebase discovery, independent fresh-context review, isolated bug diagnosis, multi-writer worktrees, custom agent management, or background child control adds speed or isolation while keeping the parent session in control."
---

# Subagent

Delegate only with the `subagent` tool enabled and below `subagents.maxDepth` in `settings.json`. The main session is at depth `0`. The default limit is `3` levels below it. A limit of `1` permits direct children but disables nesting. If you cannot delegate, work inline.

Use bounded specialist delegation when isolation, parallelism, or specialist expertise adds value. Keep interactive, exploratory, conceptual, and conversation-led work inline. For multi-round independent work, coordinate children from codemode and continue from their completion notices.

## When to use

- **Parallel codebase discovery:** combine `codebase-locator`, `codebase-analyzer`, and `codebase-pattern-finder` in fresh context to map files, execution paths, and conventions concurrently.
- **Local research mining:** pair `codebase-research-locator` with `codebase-research-analyzer` to surface prior decisions in `research/` and `specs/`.
- **External research:** use `codebase-online-researcher` for authoritative web sources and docs.
- **Debug and fix:** use `debugger` for actual failures needing reproduction, root-cause diagnosis, and a validated patch.
- **Refinement:** use `code-simplifier` to clean up recently changed code without altering observable behavior.
- **Adversarial review:** compose fresh read-only specialists (`codebase-analyzer`, `codebase-pattern-finder`, `debugger` inspect-only, `codebase-online-researcher`) — there is no generic `reviewer` agent.
- **Run control and authoring:** wait on, inspect, pause, quit, or resume background children, or create/update custom project or user agents.

Use the `subagent(...)` tool for execution, management, status, and control. If the user supplies a URL, issue, PR, plan, file, or screenshot, read or fetch it first and pass the scope explicitly to each fresh-context child.

## Builtin agents

Precedence by parsed runtime name, highest first: project (`.atomic/agents/**`, then `.pi/agents/**`, then `.agents/**`) → user (`~/.atomic/agent/agents/**`, then `~/.agents/**`, then `~/.pi/agent/agents/**`) → builtin. Project agents load only in a trusted project.

| Agent | Purpose | Role | Notes |
| --- | --- | --- | --- |
| `codebase-locator` | Map files, tests, and configs | Read-only | Categorized file map; no analysis. |
| `codebase-analyzer` | Trace how code works (`file:line`) | Read-only | Explains mechanics; does not critique unless asked. |
| `codebase-pattern-finder` | Surface existing patterns/conventions | Read-only | Returns snippets with `file:line` refs. |
| `codebase-research-locator` | Discover prior `research/` & `specs/` | Read-only | Sorts by recency and flags supersession. |
| `codebase-research-analyzer` | Extract active constraints from prior docs | Read-only | Filters for what still applies today. |
| `codebase-online-researcher` | Authoritative web research | Read-only | Returns cited findings. |
| `code-simplifier` | Clean up recent edits | **Writer** | Preserves all observable behavior. |
| `debugger` | Reproduce, diagnose, and fix failures | **Writer** | Has `tdd`, `agent-browser`, `agent-desktop`, `herdr`, and `tmux` skills plus `qlty`, `how`, `why`, `show-me`, `no-comments`, `intercom`, and `todo`; inspect-only requires explicit instruction. |
| `worker` | Implement normal tasks/handoffs | **Writer** | Defaults to forked context; has `tdd`, `agent-browser`, `agent-desktop`, `herdr`, and `tmux` skills plus `qlty`, `no-comments`, `intercom`, and `todo`. |

Each builtin defaults to `model: "auto"`, with no pinned fallback chain (uses your configured default model at its default thinking level, else the launching session's model). Concrete model overrides run as named and fall back only to the agent's own `fallbackModels`. Inspect effective config with `subagent({ action: "get", agent: "debugger" })` or customize persistently under `subagents.agentOverrides` in `~/.atomic/agent/settings.json` or `.atomic/settings.json`.

A fork inherits the parent’s enabled tools, including codemode and MCP. Use `fresh` to apply the agent’s own tool list.

By default (`intercomBridge.mode: "always"`), Atomic enables `intercom` for each subagent. Parent tool restrictions and disabled Intercom still apply.

## Prompt specialist subagents

Write each child prompt as a compact contract covering **Goal**, **Context/evidence**, **Success criteria**, **Hard constraints** (true invariants only, such as "inspect and report only; do not edit"), **Validation**, **Output**, and **Stop rules**. Avoid duplicating the agent's own system prompt or over-specifying every tool call.

## Run subagents

### Single, parallel, forked, and worktree runs

Launch one child, a parallel batch, or writers that each get their own worktree:

```typescript
// Single background child
subagent({ agent: "codebase-analyzer", task: "Trace token verification with file:line refs." })

// Parallel independent batch (distinct output paths; use outputMode: "file-only" for large reports)
subagent({
  tasks: [
    { agent: "codebase-locator", task: "Map auth files", output: "auth-files.md", progress: true },
    { agent: "codebase-pattern-finder", task: "Find API-key validation patterns" }
  ],
  concurrency: 2,
  context: "fresh"
})

// Multiple concurrent writers isolated into temporary worktrees (requires clean git tree)
subagent({
  tasks: [
    { agent: "debugger", task: "Fix failing test in package A" },
    { agent: "code-simplifier", task: "Clean up recent changes in package B" }
  ],
  worktree: true
})
```

- **Context mode:** use `context: "fork"` when a writer needs the settled parent conversation (reuses prompt cache on the same model/thinking level); use `context: "fresh"` for independent reviews and discovery so children do not inherit parent conclusions.
- **Single-threaded writes:** keep one writer per working copy, or isolate concurrent writers with `worktree: true` or named `worktree: { branch, base?, path? }`.
- **Progress files:** `progress: true` tracks a child's `progress.md` under isolated artifact storage without writing into `cwd` (distinct from `includeProgress: true`, which returns runtime telemetry).
- **Non-interactive launches:** settle user questions in the parent first (using `ask_user_question` when available) and pass concrete decisions to the child.

### Background launches, waits, and control

Every subagent runs in the background and returns a launch receipt (`childId`, `taskId`, `intercomTarget`, `intercomGroup`) once admitted. Continue independent parent work while children run, and wait only when the next step depends on a child's result:

```typescript
subagent({ action: "wait", id: taskId })
subagent({ action: "status", id: childId })         // current taskId, intercomTarget, intercomGroup
subagent({ action: "pause", id: childId })          // stop now, hold queued messages until resume
subagent({ action: "quit", id: childId })           // stop gracefully; stays resumable
subagent({ action: "resume", id: childId, message: "Focus on the failing test first." })
```

- Keep `childId`: it names the child for good. `taskId` names one run: a resume, a wake, or a restart runs the child under a new `taskId`, and `wait` reports only the run it names. After a settled result, wake, resume, or restart, read the current `taskId` from `status` before waiting again.
- A launch receipt, an ended wait (timeout or `Esc`), or a settled earlier run never means the child stopped — do not resume or relaunch on that alone; check `status` with the `childId`, then wait on the `taskId` it returns or continue from its completion notice.
- `pause` and `quit` (and `all: true`) leave children resumable under the same ID, Intercom name, and group. Completed, failed, and interrupted children are also resumable; children cancelled for good or gone after restart cannot be resumed (launch a fresh child with handoff context instead). `kill` and `interrupt` were removed; use `quit`.
- Intervene only on real `needs_attention` control signals or user direction — silence during long tests or reasoning is normal. Override thresholds with `control: { needsAttentionAfterMs, notifyOn }` for legitimately quiet runs.

## Intercom and peer coordination

By default, a fork can contact its launching parent immediately, even across groups. The runtime authorizes this route through the typed subagent policy. Call `intercom({ action: "supervisor", reason: "need_decision", message })` directly, not through codemode. Do not pass `to`.

- **Default to peer-to-peer (swarm) coordination:** children in the same parallel batch or named `group` share an Intercom group. Siblings discover each other with `intercom({ action: "list" })` and `send`/`ask` directly to exchange file paths, reproductions, ownership claims, and evidence-backed challenges rather than routing through the supervisor.
- **Escalate decisions upward:** use `need_decision` for a question, `interview_request` with `interview` for structured questions, or `progress_update` for a non-blocking update. Answer inbound asks with `intercom({ action: "reply", message })`.
- **Group isolation & scale:** use `group: true` for a private batch group or a named `group` across launches. The parent isn't added to that group: answer the children's questions with `intercom` `reply`, and `join` their `intercomGroup` before sending them anything else (a parent with a host-set Intercom reach policy already reaches its children's groups and can't join groups outside that reach). Message a child at its `intercomTarget`, never a `taskId`. To scale past 1000 concurrent children, raise `parallel.maxTasks`, `parallel.concurrency`, and `parallel.runningCapacity` in `~/.atomic/agent/extensions/subagent/config.json`.
- **Noninteractive children:** `intercom` `ask` cannot revive a terminated child; use `subagent({ action: "resume", id, message })` or a fresh launch.

## Manage custom agents

Only the main session can create, update, or delete agent definitions. To inspect a definition, use `list` or `get`. In the main session, manage user and project agents with `subagent({ action: "list" | "get" | "create" | "update" | "delete", ... })`. Optional `package` metadata registers the runtime name as `{package}.{name}`. Prefer `subagents.agentOverrides` for small tweaks to builtins.

## Key constraints

- **Task ownership:** Each session receives status and completion notices in its own chat. Use the exact `childId` to resume another open chat's stopped subagent in the same workspace. The new run reports to the chat that resumed it. Both depth limits apply. A fork does not transfer control of tasks from the inherited conversation.
- **Forked history:** a fork requires a settled parent turn. It preserves the parent's project context, skills, and identical tool declarations. The child's tool policy can still narrow permissions. A fresh child has its own tool declarations.

## Bundled reference

- `references/orchestration-patterns.md` — parallel research/context-build/cleanup recipes, the parent-led Clarify → Discover → Implement → Review loop, review-round caps, suffix-first reasoning levels (`model:effort`), and common error remedies. Read when running multi-phase orchestration or troubleshooting subagent errors.
