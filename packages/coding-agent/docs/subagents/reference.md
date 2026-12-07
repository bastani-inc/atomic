---
title: "Subagent reference"
sidebarTitle: "Subagents"
description: "Agent discovery precedence, model and fallback resolution, config.json keys, worktree hook contract, tool parameters, and integration events."
---

This reference specifies subagent discovery precedence, model and fallback resolution, `config.json` keys, the worktree setup hook contract, `subagent` tool parameters, and `@bastani/atomic` SDK integration points. For daily usage, worktrees, and run control, see [Run subagents](/subagents). For writing custom agent files, see [Create custom subagents](/subagents/authoring). For programmatic child configuration, see [Subagent children in the SDK](/sdk#subagent-children).

## Agent discovery {#agent-discovery}

Atomic loads agent definitions recursively (`**/*.md`, sorted lexicographically, following symlinks) from four sources. When two definitions share the same full name, the later source wins:

1. **Package:** Declared under `agents` in an installed package's `package.json`, qualified as `<namespace>.<name>` (for example `acme.review-kit.reviewer`). The namespace derives from `package.json` `name` (`@scope/pkg` becomes `scope.pkg`, lowercased and sanitized) or falls back to the package directory name. Package agents have the lowest precedence and never shadow built-ins because built-in names contain no dots (see [Package subagents](/packages/authoring#subagents)).
2. **Built-in:** Bundled with Atomic under unqualified names without dots.
3. **User:** Loaded in increasing precedence from `~/.pi/agent/agents/**/*.md` (omitted when `ATOMIC_CODING_AGENT_DIR` or legacy `PI_CODING_AGENT_DIR` is set), then `~/.agents/**/*.md`, then `~/.atomic/agent/agents/**/*.md` (or `<ATOMIC_CODING_AGENT_DIR>/agents/**/*.md`).
4. **Project:** Loaded only in trusted projects from the nearest ancestor directory containing `.atomic/`, `.pi/`, or `.agents/` (not necessarily the Git root), in increasing precedence: `.agents/**/*.md`, then `.pi/agents/**/*.md`, then `.atomic/agents/**/*.md`.

Discovery follows these precedence and scope rules:

- **Package collisions.** When multiple packages declare the same full name, the first wins in order: `-e` packages, project-installed packages, globally installed packages. Skipped package agents (collisions, dotted `name`, or unusable package name) appear under **Package agents not offered** in `subagent({ action: "list" })`.
- **Overriding a package agent.** Define a user or project agent with the matching full name (for example `name: reviewer` with `package: acme.review-kit`). With `subagent({ action: "create" })`, pass `{ name: "reviewer", package: "acme.review-kit", ... }` in `config`; dots inside `config.name` are stripped during sanitization.
- **Untrusted projects.** Project agents and project-installed package agents are skipped. Packages passed with `-e` still load.
- **Scopes and reload.** `agentScope` defaults to `"both"` (project overrides user, and both override built-in and package). `agentScope: "user"` loads built-ins, user agents, and global or `-e` packages. `agentScope: "project"` loads built-ins, project agents, and project or `-e` packages. Run `/reload` to apply disk changes; running subagents keep the definition they started with.
- **Inspecting and editing.** `list`, `update`, and `delete` deduplicate within user directories (`~/.atomic/agent/agents` > `~/.agents` > `~/.pi/agent/agents`) and within project directories. `list` hides overridden package agents and labels remaining package agents with their source; unlike `/agents` (which hides every shadowed definition), `list` shows separate rows when a project agent shadows a user or built-in agent. `get` returns scope details and every matching definition across scopes. `update` and `delete` apply only to user and project agents and refuse built-in and package agents.

## Automatic model selection {#automatic-model-selection}

Built-in agents default to `model: "auto"`. You can also set `model: "auto"` in a custom agent or per-call launch:

```ts
subagent({
  agent: "worker",
  task: "Implement the approved fix and run its focused regression tests.",
  model: "auto",
});
```

Model selection follows these rules:

- **Resolution.** `auto` resolves to `defaultProvider` and `defaultModel` from [Settings](/settings#models-and-thinking) (the model last chosen with `/model`) when credentials exist and the active model scope allows it. Reasoning effort resolves in order: agent `thinking` (ignoring invalid strings), `modelThinkingLevels`, `defaultThinkingLevel`, then `medium`. If no default model is configured or available, `auto` uses the launching session's model (skipped if outside active `enabledModels`) and thinking level unless the agent sets `thinking`. Unsupported levels clamp automatically.
- **Deterministic selection.** No router model runs, and task wording doesn't change selection. An explicit per-call `model` overrides `auto`.
- **Inheritance when `model` is omitted.** If a custom agent omits both `model` and `fallbackModels` (or a built-in override sets `model: false`) and no per-call `model` is passed, it inherits the launching session's current model and thinking level. If it declares `fallbackModels` without `model`, it starts from its first fallback candidate and thinking configuration.
- **Fallbacks.** An `auto` subagent falls back through the agent's `fallbackModels`, then the launching session's model (see [Fallback models](#fallback-models)).
- **Legacy fields.** Deprecated `taskNeeds` and `modelConstraints` are ignored and automatically cleaned from saved built-in overrides in global and trusted project settings on startup with a one-time notice.

To override a built-in agent's model, effort, tools, or default context persistently in `settings.json` (or set `subagents.disableBuiltins: true`), add a `subagents.agentOverrides` entry. Set `model: false` to clear `model: "auto"` so it inherits the session model; set `thinking: false` to clear and inherit the session's thinking level, or `thinking: ""` to prevent inheriting the session's thinking level so the model or settings default applies (see [Override or disable built-in agents](/subagents/authoring#overriding-or-disabling-built-in-agents)):

```json
{
  "subagents": {
    "agentOverrides": {
      "worker": {
        "model": "anthropic/claude-sonnet-4-6:high"
      }
    }
  }
}
```

## Fallback models {#fallback-models}

Define ordered `fallbackModels` to recover from retryable provider errors.

When no concrete model is pinned, the fallback chain tries candidates in this order:

1. Primary model (for `model: "auto"`, your resolved default model).
2. Configured `fallbackModels`, in order.
3. Launching session's current model, when available.

A subagent launched with a concrete `model` (per call or in agent frontmatter) uses strict pinning: it tries only that model and the agent's own `fallbackModels`, never step 3 or global settings `fallbackModels`.

If no candidate is available or all fail at launch, mid-task, or on unrecoverable context overflow, the subagent fails and names the model and provider reason. Restored subagents stay on their active fallback if available, or return to the pinned model. A subagent whose last turn ends in a model error is always reported as failed.

When fallback occurs, the subagent keeps its prompt, role, and tools, and receives a notice of its active model. The result, completion notice, status, and heartbeat report both models (for example `Model: ran on anthropic/claude-opus-4-6, not the requested openai/gpt-5.4:high.`).

The following failures trigger fallback:

- **Retryable provider errors.** Rate limits, quota exhaustion (`The usage limit has been reached`, `usage_limit_reached`, `insufficient_quota`), auth failures, unavailable models, timeouts, and 5xx errors.
- **Request-incompatible candidates.** HTTP `400`, `413`, and `422` payload or parameter errors, unsupported tools, and context-window overflows. Context-window overflow advances to the launching session's model only when not pinned.
- **Content-filter refusals.** Advances without retrying the refusing model (OpenAI HTTP `422` `cyber_policy`, Anthropic refusal stop, or `content_filter` finish reason). Set `retry.fallbackOnContentFilter: false` in settings to stay on the refusing model.
- **Missing credentials.** Before launching a concrete-model subagent, Atomic skips known providers without credentials while still trying unknown or custom providers. If every candidate is skipped, launch fails and names each missing provider.
- **Same-account credential and quota limits.** A rejected key rules out every fallback sharing that account for the rest of the turn. An active account-wide quota or spending limit—or an account-wide rate-limit wait beyond `retry.provider.maxRetryDelayMs`—skips same-account fallbacks while a later fallback uses another account. A model-only access restriction blocks only that model.
- **Same-account rate-limit waits and backup accounts.** When only fallbacks on that account remain, the subagent tries the next one once if the rate limit came from another model's HTTP `429` that didn't name its model. Other subagents and the parent session keep using the account's other models unless the wait came from a server error's retry advice. For backup capacity when an account is unavailable, place a separate account in `fallbackModels` (see [how Atomic matches accounts](/settings#fallbackmodels)).
- **Session model scope (`enabledModels`, `--models`, `/scoped-models`).** Subagents enforce the launching session's model scope with the same matcher as the main session (`minimatch` `*`/`?`/`[...]` globs, literal bracketed IDs, fuzzy substring matching, case-insensitive `:thinking` suffixes, and Azure compatibility). `subagent({ action: "models" })`, `model: "auto"`, pre-launch filtering, and mid-run fallbacks all honor that allowlist. Bare model IDs prefer in-scope matches before falling back to the full catalog for error reporting. Out-of-scope candidates are skipped with a reason naming `enabledModels`, and explicit launches targeting a disallowed model fail. If `enabledModels` matches zero available models, all subagent launches are rejected; only an unset or empty `enabledModels` allows all models.

Refused tool calls, ordinary tool or task errors, validation errors, and cancellations never trigger fallback. There is no per-attempt idle watchdog or wall-clock kill cap.

<Warning>
**Data handling:** Fallback sends the same prompt and context to another provider. Choose fallback models that meet your cost and privacy requirements.
</Warning>

## Model effort levels {#reasoning-levels}

Attach `:effort` directly to `model` and each `fallbackModels` entry. Valid levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max` (`xhigh` and `max` require model support). Suffix matching is case-insensitive (`:HIGH` matches `high`).

The following frontmatter configures distinct effort levels for a primary model and two fallbacks:

```markdown
---
name: deep-reviewer
description: Adversarial reviewer for risky diffs
tools: read, search, bash
model: anthropic/claude-sonnet-4-6:high
fallbackModels: openai/gpt-5:medium, anthropic/claude-haiku-4-5:off
---
```

Reasoning level resolution follows these rules:

- **Clamping and defaults.** When a model supports the requested effort, it runs at that exact effort. Unsupported levels (such as `xhigh` or `max` on a model supporting up to `high`) clamp to the model's supported level. When no level is requested, the model's `modelThinkingLevels` entry or `defaultThinkingLevel` applies.
- **Unknown `:effort` suffixes.** If a candidate ends in an unrecognized `:word` (such as `openai/gpt-5.5:extreme`) that isn't part of a real model ID, Atomic strips the unknown suffix and runs the base model at its default effort if that base model resolves—or fails launch if it doesn't (never falling back to a different model).
- **Fallback inheritance.** Fallback entries use their own `:effort` suffix if present, or inherit the launch effort without drifting silently. Attempt metadata records the resolved model and effective effort.
- **Explicit `:off`.** Explicit `model: provider/id:off` preserves `:off`, while the deprecated `thinking: "off"` frontmatter field doesn't append `:off` automatically.

The separate `thinking:` frontmatter field and index-aligned `fallbackThinkingLevels` are deprecated and apply only when an entry has no suffix. Prefer suffixed model strings:

```diff
-model: openai/gpt-5.4
-fallbackModels: anthropic/claude-opus-4-6
-thinking: xhigh
+model: openai/gpt-5.4:xhigh
+fallbackModels: anthropic/claude-opus-4-6:xhigh
```

## Subagent `config.json` reference {#subagent-config-json-reference}

Global subagent runtime configuration lives at `~/.atomic/agent/extensions/subagent/config.json` (falling back to `~/.pi/agent/extensions/subagent/config.json` when the Atomic file is absent). Invalid `resumeInFlight` or `sessionStartTimeoutMs` values drop only that field and log a warning while loading the rest; invalid JSON falls back to `{}`.

The following table lists every supported `config.json` key:

| Key | Default | Description |
| --- | --- | --- |
| `parallel.maxTasks` | Unbounded | Optional maximum tasks allowed in one parallel launch (counted after `tasks[].count` expansion). When omitted, excess tasks wait in FIFO order within a session (single calls cap eager expansion at 10,000 tasks regardless of `parallel.maxTasks`, and cap `worktree: true` or distinct named worktrees at 64 per call; split larger swarms across multiple calls). |
| `parallel.concurrency` | No separate per-launch cap | Optional maximum concurrent tasks per parallel launch. Overridden by per-call `concurrency`. When omitted, tasks use the shared machine-sized slot pool (or `parallel.runningCapacity` when set). |
| `parallel.runningCapacity` | Automatic (machine-sized) | Optional override for simultaneously running subagents across this session (also caps concurrent released-subagent wakes). When omitted, Atomic automatically bounds active subagents and startup waves to the machine's CPU, memory, heap, and (on Linux) file-descriptor limits and queues extra subagents in FIFO order within a session (while sharing slots across sessions). |
| `resumeInFlight` | `"never"` | Controls how startup and `/resume` handle paused or quit subagents awaiting resume: `"never"`, `"ask"` (one confirmation prompt; falls back to `"never"` without a UI), or `"auto"`. |
| `sessionStartTimeoutMs` | `300000` | Startup budget per attempt in milliseconds (`1` to `2147483647`). Queue wait under `parallel.runningCapacity` doesn't count. |
| `worktreeSetupHook` | None | Executable script path (absolute, `~/...`, or repo-relative containing `/` or `\`) run after creating each `worktree: true` temporary worktree (see [Worktree setup hook contract](#worktree-setup-hook-contract)). |
| `worktreeSetupHookTimeoutMs` | `30000` | Positive integer timeout in milliseconds (`> 0`) for `worktreeSetupHook`. |
| `intercomBridge.mode` | `"always"` | Controls automatic injection of `intercom`, `contact_supervisor`, and Intercom orchestration prompt instructions into subagents: `"always"` (all subagents), `"fork-only"` (forked subagents only), or `"off"` (frontmatter tool lists only). |
| `intercomBridge.instructionFile` | None | Optional custom Markdown file replacing the default Intercom instructions injected into subagents. Supports `{orchestratorTarget}` placeholder substitution. Relative paths resolve against `~/.atomic/agent/extensions/subagent/` (`~/` expands to home); unreadable files warn and fall back to the default template. |
| `control.enabled` | `true` | Enables subagent attention and long-running activity tracking (separate from 15-minute [task heartbeats](/background-tasks#task-heartbeats)). |
| `control.needsAttentionAfterMs` | `60000` | Milliseconds without observed activity before raising `needs_attention`. |
| `control.activeNoticeAfterMs` | `240000` | Elapsed milliseconds before raising `active_long_running`. |
| `control.activeNoticeAfterTurns` | Disabled | Optional turn-count threshold for `active_long_running`. |
| `control.activeNoticeAfterTokens` | Disabled | Optional total-token threshold for `active_long_running`. |
| `control.failedToolAttemptsBeforeAttention` | `3` | Consecutive mutating-tool failures before raising `needs_attention`. |
| `control.progressScores` | None | Optional numeric array tracking progress scores; halves `needsAttentionAfterMs` and `activeNoticeAfterMs` when scores trend downward or stay flat at `<= 8`. |
| `control.notifyOn` | `["active_long_running", "needs_attention"]` | Control event types that emit parent notices. |
| `control.notifyChannels` | `["event", "intercom"]` | Delivery channels for control notices: `"event"` renders an accented `⚠ Subagent needs attention` / `active long running` notice box in chat (with `Nudge`, `Status`, and `Quit` hints) and emits `subagent:control-event`; `"intercom"` sends an Intercom notice to the supervisor. |

### Deprecated `config.json` fields

The following `config.json` field is deprecated:

- **`defaultSessionDir`:** Deprecated: remove this key because subagent sessions always stay in the launching session's [session storage](/storage). Ignored with a one-time warning.

### Worktree setup hook contract {#worktree-setup-hook-contract}

When `worktreeSetupHook` is configured, Atomic runs the hook once for each temporary worktree created by `worktree: true` before starting its subagent:

- **Execution.** Runs directly with `cwd: worktreePath`, `shell: false` (must be an executable binary or script with a shebang, not a shell command string), and a 64 MiB output buffer limit.
- **Stdin JSON payload.** Atomic passes the following JSON object on stdin:

```json
{
  "version": 1,
  "repoRoot": "/home/user/api",
  "worktreePath": "/home/user/api/.atomic/worktrees/a1b2c3d4-0",
  "agentCwd": "/home/user/api/.atomic/worktrees/a1b2c3d4-0/packages/cli",
  "branch": "worktree-a1b2c3d4-0",
  "index": 0,
  "runId": "a1b2c3d4",
  "baseCommit": "9f8e7d6c5b4a3210fedcba9876543210abcdef12",
  "agent": "worker"
}
```

- **Required stdout.** Must print a non-empty valid JSON object (for example `{}` or `{ "syntheticPaths": ["dist", ".cache"] }`). Empty stdout or non-object JSON fails launch.
- **`syntheticPaths` validation.** Every entry must be a relative path strictly inside `worktreePath` (not empty, not `.`, not absolute, and not escaping with `..`) and can't match any Git-tracked path. Synthetic paths are excluded from diff capture and unlinked before worktree removal.
- **Failure rollback.** Any nonzero exit code, timeout (`worktreeSetupHookTimeoutMs`), invalid stdout, or invalid `syntheticPaths` entry removes the created worktree and branch and fails the parallel launch.

## Tool parameters and actions

The following table lists every `subagent` tool parameter and its scope:

| Parameter | Scope | Description |
| --- | --- | --- |
| `action` | Management or control | Omit for launch mode. Valid actions: `"list"`, `"get"`, `"create"`, `"update"`, `"delete"`, `"models"`, `"status"`, `"wait"`, `"pause"`, `"resume"`, `"quit"`. Removed actions `"kill"` and `"interrupt"` fail and point to `"quit"`. |
| `agent` | Single launch or management | Agent name for single-agent launch, or target name for `get`, `update`, and `delete`. |
| `task` | Single launch | Task prompt (optional in single mode for self-contained agents). |
| `tasks` | Parallel launch | Array of `{ agent, task, count?, cwd?, worktree?, output?, outputMode?, reads?, progress?, model?, skill?, group?, heartbeatMs? }`. |
| `config` | `create` or `update` | Agent configuration object or valid JSON string (`name`, `package`, `description`, `scope`, `systemPrompt`, `systemPromptMode`, `inheritProjectContext`, `inheritSkills`, `defaultContext`, `model`, `fallbackModels`, `tools`, `extensions`, `skills`, `thinking`, `output`, `reads` → `defaultReads`, `progress` → `defaultProgress`). `tools`, `skills`, `reads`, and `extensions` accept comma-separated strings (or `false`/`""`), not arrays; `extensions: ""` disables all extensions while `extensions: false` clears to inherit. |
| `id` | Control or inspect | Target for `status`, or for `wait`, `pause`, `resume`, and `quit`: a task ID, the child ID `<runId>:<index>`, the Intercom name, or a single-child run ID. A `wait` on a task ID reports only that task; with any other ID it follows the subagent's latest task. `pause`, `resume`, and `quit` take any task ID the subagent has run as and apply to its current task. |
| `all` | `pause` or `quit` | If true, acts on every running subagent launched by this session (`quit` also covers paused subagents). If false or omitted, targets only `id`. Not valid with `resume` or `id`. |
| `message` | `resume` | Optional. A prompt delivered once when resuming a subagent. |
| `budgetMs` | `wait` | Optional. The wait duration in milliseconds (`0` polls immediately; omitted uses session default `30000` ms). Accepts a finite non-negative number or a plain decimal string such as `"2000"`. |
| `context` | Launch | Optional. `"fresh"` or `"fork"`. If omitted and any requested agent has `defaultContext: "fork"`, the entire launch runs forked. |
| `worktree` | Launch | Optional. `true` (parallel mode only: isolated temporary Git worktrees) or `{ branch, base?, path? }` (single or parallel: permanent named worktree). |
| `concurrency` | Parallel launch | Optional. The maximum concurrent tasks for this batch, overriding `parallel.concurrency`. |
| `group` | Launch or task | Optional. A named Intercom group string, or `true`, `"true"`, or `"auto"` for one shared auto-generated universally unique identifier (UUID) group per launch call. Defaults to the launching session's current group (after an Intercom `join`, the group joined last). The launching session isn't added to the group; launch and `status` results report it as `intercomGroup`. Under a host-set Intercom [reach policy](/intercom/reference#reach-policies), the group is the session's home group or a subgroup of it. |
| `heartbeatMs` | Launch or task | Optional. The heartbeat interval in milliseconds (`0` disables; minimum `60000`). Per-task value wins over top-level. |
| `model` | Single launch or task | Optional. A concrete model override (`provider/id[:effort]`) or `"auto"`. |
| `skill` | Single launch or task | Optional. A skill override: comma-separated string, string array, `true` (agent default), or `false` (disable). |
| `output` and `outputMode` | Single launch or task | Optional. `output`: path string, `true`/`"true"` (use agent frontmatter default), or `false`/`"false"` (disable). Atomic injects a write instruction, reads the file if modified by the subagent, or writes the final assistant text there automatically. `outputMode`: `"inline"` (default) or `"file-only"` (requires an `output` path; falls back to inline on failure or save error). |
| `reads` | Single launch or task | Optional. Prepends `[Read from: <abs-path>, ...]` (resolved relative to child `cwd`) rather than inlining file contents. Single-agent mode accepts an array of paths or `false` (rejects `true`; ignores `defaultReads`). Parallel `tasks[]` accepts an array, `true` (use `defaultReads`), or `false` (disable `defaultReads`). |
| `progress` | Launch or task | Optional. If true, enables isolated run-scoped `progress.md` in an isolated artifacts directory. If false, disables it. If omitted, inherits `defaultProgress` (suppressed for prompts with read-only phrasing). |
| `includeProgress` | Launch | Optional. If true, populates `details.progress` on direct blocking runs without a background task host; has no effect on standard background launches. If false, omits `details.progress`. Default: `false`. |
| `cwd` | Launch or task | Optional. The working directory override (validated as an existing directory before launch). Must match across all tasks when `worktree: true`. |
| `agentScope` | Launch or management | Optional. The discovery scope: `"user"`, `"project"`, or `"both"`. Default: `"both"`. |
| `artifacts` | Launch | Optional. If true, writes `*_input.md`, `*_output.md`, and `*_meta.json` (`includeJsonl` defaults `false`) under `<session-dir>/subagent-artifacts/` (or a private temporary directory for sessionless runs), auto-cleaned every 24 hours after 7 days. If false, skips artifacts and deletes transient `progress.md` on exit. Default: `true`. |
| `maxOutput` | Launch | Optional. The output truncation limits `{ bytes?, lines? }`. Defaults to `{ bytes: 204800, lines: 5000 }` (200 KiB / 5,000 lines), prepending `[TRUNCATED: showing first ... - full output at ...]`. |
| `control` | Launch | Optional. Per-run overrides for any `config.json` `control.*` field (including `progressScores`). |

### Launch and status results {#launch-and-status-results}

Launch results and `status` results identify each subagent by the following fields:

| Field | Type | Description |
| --- | --- | --- |
| `childId` | string | The subagent's permanent ID, `<runId>:<index>` (for example `1a2b3c4d:0`). The same across every run, resume, and restart. Pass it to `status`, `pause`, `quit`, and `resume`. |
| `taskId` | string | The ID of one run of the subagent (for example `task-1-0-2`). A resume, a wake, or a relaunch after a restart starts a new run with a new `taskId`. `wait` takes it and reports only that run. |
| `intercomTarget` | string | The subagent's Intercom address (for example `subagent-codebase-analyzer-1a2b3c4d-1`). Present when the subagent has Intercom. |
| `intercomGroup` | string | The Intercom group the subagent registered in. Present when the subagent has Intercom and its launch passed `group` or inherited a group the launching session joined (or a host reach policy set). When `intercomTarget` is present and this field is absent, the subagent joined the launching session's own home group. |

Each surface reports them as follows:

- **Direct launch.** The JSON result has `childId`, `intercomTarget`, and `intercomGroup` at the top level, and `taskId` under `observation`.
- **Script launch.** Each entry of `tasks` has `childId`, `taskId`, `intercomTarget`, and `intercomGroup`, plus `agent` and `state`.
- **Direct `status` with an `id`.** A **Children** section lists one line per subagent the `id` names: `childId`, `agent`, state (`starting`, `running`, `finishing`, `released`, `awaiting-resume`, `completed`, `failed`, `cancelled`, or `gone`), current `taskId`, `intercomTarget`, `intercomGroup`, and the `resume` call when resumable. `status` without an `id` omits this section.
- **Startup and resume states in `status`.** Because the **Children** section reads saved records, it answers while a subagent starts and after you reopen the session. A new subagent shows `starting` until its first turn begins (without a background task host—see [Subagent children in the SDK](/sdk#subagent-children)—only while waiting for a concurrency slot); a resumed or woken subagent shows `running` after its saved session is set up.
- **Script `status`.** Each entry of `children` has the four fields, plus `agent`, `state`, and `resumable` (with `resumeCall` when resumable).
- **Script `pause`, `quit`, and `resume`.** Each entry of `children` has the four fields and the subagent's state after the call. `resume` reports the new `taskId`, which the direct `resume` result also names.

### Deprecated and legacy tool parameters

The following tool parameters are deprecated:

- **`runId`:** Deprecated: use `id` instead. Legacy alias of `id` for `status`, `pause`, `resume`, and `quit`; accepted in direct tool calls and rejected in codemode scripts (`"Use id instead of runId in subagent scripts."`).
- **`sessionDir`:** Deprecated: remove this parameter because subagent sessions always stay in the launching session's session storage. Ignored with a one-time warning.
- **`share`:** Deprecated: remove this parameter; it is a no-op and nothing is uploaded or shared.

## SDK integration and errors {#sdk-integration-and-errors}

For programmatic child inheritance, startup timeout errors, and task supervision in embedded hosts, see [Subagent children in the SDK](/sdk#subagent-children), [Session start errors](/sdk/reference#session-start-errors), and [Owner-bound task supervisor](/sdk/reference#owner-bound-task-supervisor).

Import `OwnerTaskStore`, `bindOwnerTaskStore`, `SessionStartError`, and `SessionStartTimeoutError` from `@bastani/atomic`.

### Released subagent error codes

When tracking or waking a [released subagent](/subagents#released-subagents) fails, `status` output and failure notices report serialized `ReleasedChildError` fields (`name: "ReleasedChildError"`, `code`, `subject`, `hint`, `retryable`, and `fields`). `ReleasedChildError` isn't exported as a top-level class from `@bastani/atomic`; inspect those serialized fields or notice codes when troubleshooting.

The following table lists every `ReleasedChildError` code:

| Code | Cause | Action |
| --- | --- | --- |
| `child-record-missing` | Current session has no record of this subagent. | Wake from the launching session. |
| `child-record-unreadable` | The subagent's latest record lives in a session not open here. | Open the launching session and retry. |
| `child-unrestorable` | Saved session or agent definition is missing or invalid. | Fix the reported cause and `resume`, or launch a new subagent. |
| `record-append-failed` | Could not persist subagent state to session storage (retryable). | Check session storage before relying on restart recovery. |
| `hold-failed` | Intercom broker could not reserve the released subagent (retryable; verified against restored reservations on reconnect, up to 5 seconds delay). | Confirm Intercom connectivity; until held, sends fail as not found. |
| `completion-not-held` | A subagent's shell finished after the subagent resumed or ended. | No action needed. The notice is saved in the subagent's own session and reaches it on its next run. |
| `wake-failed` | Wake failed for another reason (retryable). | Results are preserved; call `resume` to retry. |

### Subagent lifecycle events

Extensions can subscribe to subagent lifecycle events on `atomic.events`:

- **`subagent:finishing`:** Emitted before `worktree: true` Git teardown runs, carrying `{ runId, index, taskId, cwd, status }`, so external file watchers can release handles before cleanup.
- **`subagent:child-stopped`:** Emitted when an idle (released or paused) subagent stops, carrying `{ childId, taskId?, sessionId?, sessionFile?, status }`.

### Owner-bound task projection

Custom SDK frontends bind background task observation to a live session using `OwnerTaskStore` and `bindOwnerTaskStore` from `@bastani/atomic` (see [Owner-bound task supervisor](/sdk/reference#owner-bound-task-supervisor) for creating the supervisor and owner lease):

1. Construct an `OwnerTaskStore` from the supervisor and owner lease.
2. Connect the store with `store.connect()`.
3. Call `bindOwnerTaskStore(session, store)`.

Binding projects active and recent background task state into the session's task UI without creating or closing the owner: disposing the view leaves tasks running, reattaching preserves task identities and foreground-versus-background state, and session replacement clears previous rows. Binding handles state projection only and doesn't provide the interactive `/tasks` transcript viewer.
