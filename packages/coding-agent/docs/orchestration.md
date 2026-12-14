---
title: "Orchestrate multi-step work"
sidebarTitle: "Orchestrate multi-step work"
description: "Delegate multi-step work in plain language or codemode scripts, handle background results as they settle, and recover cleanly after interruptions."
---

Use this guide to coordinate multi-step tasks and parallel reviews with Atomic, recover cleanly after restarts, and pick the right coordination pattern. For single-agent options and worktree flags, see [Run subagents](/subagents). For turning a recurring workflow into a reusable command, see [Skills](/skills#skills-as-workflows).

The following table matches each orchestration task to the right entry point:

| What you want | Use this |
| --- | --- |
| Run a one-off multi-step task or parallel review | Ask in plain language; Atomic coordinates subagents for you. |
| Monitor, steer, or answer running subagents | Run `/tasks` or focus the [agent panel](/background-tasks#the-agent-panel) (`↓` on an empty prompt). |
| Save a repeatable multi-step procedure | Ask `/skill:workflow` to draft a [skill](/skills#skills-as-workflows) with inputs, steps, and checks. |
| Pick a proven coordination structure | Start from the seven [orchestration patterns](/orchestration/patterns). |
| Convert an earlier workflow file or replace a removed built-in | Run `/skill:workflow` and follow [Migrate an earlier workflow to a skill](/orchestration/migrating-workflows). |

## Before you begin

Confirm the following in your Atomic session before coordinating multi-step work:

- Both `codemode` and `subagent` are active (run `/tools` to check).
- For parallel edits in the same repository, your repository is a Git checkout so writers can run in isolated worktrees.

## Start in plain language

For one-off tasks, give Atomic three things in chat: your goal, how to verify the result, and any limits on edits, cost, or time. Atomic can answer directly, run checks in [codemode](/codemode), or delegate independent jobs to [subagents](/subagents).

For example, send this prompt to split a documentation check across two read-only reviewers:

```text
Review the installation guide for Linux and Windows. Give each platform to a separate read-only subagent. Check disputed commands against the CLI, then report discrepancies by platform. Do not edit files.
```

Atomic launches both subagents in the background, collects their findings as they finish, and reports a combined summary.

<Note>
**Who writes codemode JavaScript?** During ordinary chat, Atomic writes and runs the following [codemode](/codemode) snippets for you. Write `tools.subagent(...)` calls yourself only when authoring a custom [skill](/skills#skills-as-workflows) or prompt template for a repeatable workflow.
</Note>

## Launch now, use the result later

Three pieces work together when Atomic orchestrates multi-step work:

- **Main session:** Decides what to run next and verifies final results.
- **Subagent:** A separate background session assigned one focused job, such as checking Linux installation steps.
- **Codemode:** Short JavaScript steps that call Atomic tools. One step can launch background jobs, and a later step can act on their results. Run `/tools` if `codemode` or `subagent` is not available.

The following script starts two independent reviews in one parallel batch and stores their launch entries for later steps:

```js
const launch = await tools.subagent({
  tasks: ["Linux", "Windows"].map((platform) => ({
    agent: "codebase-analyzer",
    task:
      `Check the ${platform} installation guide against the CLI. ` +
      "Return commands and file:line evidence; don't edit.",
  })),
});
store("guide-review", launch.tasks);
return launch.tasks;
```

The launch call returns at admission with one entry per subagent:

```json
[
  {
    "taskId": "task-1-0-2",
    "childId": "a1b2c3d4:0",
    "agent": "codebase-analyzer",
    "state": "admitted",
    "intercomTarget": "subagent-codebase-analyzer-a1b2c3d4-1"
  },
  {
    "taskId": "task-1-0-3",
    "childId": "a1b2c3d4:1",
    "agent": "codebase-analyzer",
    "state": "admitted",
    "intercomTarget": "subagent-codebase-analyzer-a1b2c3d4-2"
  }
]
```

Each field in the launch response serves a specific purpose:

- `agent`: The role assigned to the job.
- `state`: Whether the job started (`admitted`), is waiting for a slot (`queued`), or was rejected (`refused`, with a `reason`).
- `childId`: The subagent's permanent ID. Store it, and pass it to `status`, `pause`, `quit`, and `resume`, including after you reopen the main session.
- `taskId`: The ID of the subagent's current run, shown in `/tasks` and passed to `wait`. The subagent gets a new task ID each time it starts again (see [Track subagents across runs](#track-subagents-across-runs)).
- `intercomTarget`: The exact address other sessions use to message this subagent over [Intercom](/intercom). Never send Intercom messages to a `taskId`.
- `intercomGroup`: The Intercom group the subagent joined, when the launch passed `group` or the main session had joined a group. After `group: true`, the main session is not in this group (see [Message subagents in another group](#message-subagents-in-another-group)). The preceding entries have an `intercomTarget` but no `intercomGroup` because their subagents joined the main session's own home group. A subagent without an `intercomTarget` has no Intercom, so it has neither field.

A launch response only confirms admission, not success. Wait for the completion notice, or check `/tasks` or the [agent panel](/background-tasks#the-agent-panel), and confirm that every required subagent settles and passes your checks.

### Rules for scripted orchestration

Follow these rules when writing codemode orchestration snippets:

- **Batch parallel launches explicitly.** Atomic does not merge separate `tools.subagent()` calls inside one script. Pass `tasks: [...]` to run jobs in parallel.
- **Wait on the current `taskId` instead of relaunching.** When a later step needs a result immediately, read the current `taskId` of the subagent from `status`. Then give it to `action: "wait"` as `id`. Codemode refuses the legacy `runId` alias.
  - `budgetMs` sets the wait window in milliseconds. The default is `30000` ms. `2000` and `"2000"` both wait a maximum of two seconds.
  - Use a `// @options` comment to set per-script [codemode options](/codemode) such as `timeout_ms`:

  ```js
  // @options: {"timeout_ms": 10000}
  const saved = load("guide-review")?.find((t) => t.childId);
  if (!saved) return "No review was started.";
  const { children } = await tools.subagent({
    action: "status",
    id: saved.childId,
  });
  if (!children[0]?.taskId) return children[0];
  return await tools.subagent({
    action: "wait",
    id: children[0].taskId,
    budgetMs: 2000,
  });
  ```

- **Follow the run in the chat that started it.** A subagent can delegate if it has the `subagent` tool and its depth is below `subagents.maxDepth`. By default, Atomic permits three levels below the main session. A value of `1` disables nesting. Each launching session receives status and completion notices in its own chat. Use the exact `childId` to resume another open chat's stopped subagent in the same workspace. The new run reports to the chat that resumed it. Both depth limits apply. See [Delegation boundaries](/subagents#delegation-boundaries).
- **Coordinate peers through Intercom groups.** Pass `group: true` to give a batch its own shared [Intercom](/intercom) group, or reuse a named `group` across launches. Address each peer by its exact `intercomTarget`, not its `taskId`. The main session is not added to these groups (see [Message subagents in another group](#message-subagents-in-another-group)). Keep independent reviewers ungrouped until each reaches an independent verdict.
- **Track long runs with progress files.** Pass `progress: true` to give a long-running writer an isolated `progress.md` outside your checkout. Progress notes help with handoffs, not as proof that checks passed.
- **Stop subagents explicitly.** Ending a wait or hitting a script timeout leaves launched subagents running. To stop a subagent, call `quit` with its `childId` (both `pause` and `quit` report `result.status: "paused"` on settled non-released waits):

  ```js
  await tools.subagent({ action: "quit", id: "CHILD_ID" });
  ```

  Replace the following:

  - `CHILD_ID`: The `childId` value returned at launch (for example `a1b2c3d4:0`).

## Track subagents across runs

A subagent keeps one `childId` for its whole life, but each time it starts again it runs as a new task with a new `taskId`. A subagent starts again in these cases:

- You resume it.
- It wakes from [waiting on a long-running call](/subagents#released-subagents), or from an Intercom message.
- Atomic starts it again after you open the main session again.

Task numbers also start again in each Atomic process, so an old `taskId` cannot identify a subagent after a restart.

Follow these rules to keep track of a subagent:

- **Store `childId`, not `taskId`.** `status`, `pause`, `quit`, and `resume` all take the `childId`.
- **Refresh `taskId` before you wait again.** Do this after a `wait` returns a settled result, and after a wake, a `resume`, or a restart. Call `status` with the `childId`, and replace the stored `taskId` with the one that it returns.
- **Check `status` before you resume or relaunch.** A settled result for an earlier `taskId` does not mean the subagent stopped: a wake may already run it under a newer task. Resume a subagent only when `status` shows `resumable: true` and its work still needs doing. A `released` subagent wakes by itself, so leave it. Never launch a second subagent for the same work.
- **Expect `wait` to report one run.** A `wait` on an earlier `taskId` reports that run's own result. It never follows the subagent to a newer task. When the subagent already runs again, a settled script `wait` adds `currentTaskId` and `currentState`.
  - A wake or a reopened session can start that newer run. Then the main session also gets a notice that names the new `taskId` and the one that it replaces. See [Released subagents](/subagents#released-subagents).
  - A `resume` that you call adds no notice. Its result names both task IDs.

The following script reads where each stored subagent stands now and saves its current `taskId`:

```js
const saved = load("guide-review") ?? [];
const { children } = await tools.subagent({ action: "status" });
const current = saved.flatMap(({ childId }) =>
  children.filter((child) => child.childId === childId),
);
store("guide-review", current);
return current.map(({ childId, state, taskId }) => ({ childId, state, taskId }));
```

Each entry in `children` has the same `childId`, `taskId`, `intercomTarget`, and `intercomGroup` fields as a launch entry, plus `state` and `resumable`. A `resumable` entry includes the exact `resumeCall` to pass back to `tools.subagent`.

## Message subagents in another group

By default, subagents join the main session's current Intercom group, so you and they can message each other directly. When you pass `group: true`, Atomic creates a new group for the subagents of that launch call. When you pass a `group` name, the subagents join that group. Atomic does not add the main session to either group.

The following table lists which messages pass between the main session and a subagent in a group the main session has not joined:

| Message | Without joining the group |
| --- | --- |
| Direct `intercom` calls with `action: "supervisor"` from an authorized subagent | Reach the launching parent. Codemode scripts cannot use this action. |
| Your answer to its question with `intercom({ action: "reply", ... })` | Delivered. |
| Completion notices | Arrive in the main session. |
| `subagent({ action: "resume", id, message })` for a paused or finished subagent | Delivered as its next prompt. |
| Your `intercom` `send` or `ask` to the subagent | Up to 3 messages within 30 minutes of the subagent's latest message to you. Refused otherwise. |
| The subagent's `intercom` `send` or `ask` to you | Up to 3 messages within 30 minutes of your latest message to it. Refused otherwise. |

To message such a subagent freely, join its group:

1. Read the group from `intercomGroup` in the launch or `status` result.
2. Join the group with a direct `intercom` tool call (codemode scripts cannot join or leave groups):

   ```js
   intercom({ action: "join", group: "INTERCOM_GROUP" });
   ```

   Replace `INTERCOM_GROUP` with the `intercomGroup` value, for example `f82b1934-e28c-4990-85dd-8e60c6d428ac`.

3. Send your message to the subagent's `intercomTarget`.

Confirm that the join result lists the group under `Memberships`, and that the send reports the message as sent.

Joining adds a membership; the main session stays in its other groups. Subagents you launch later without a `group` join the group you joined most recently. To keep later subagents in your original group, pass `group` explicitly, or leave the group when you no longer need it with `intercom({ action: "leave", group: "INTERCOM_GROUP" })`.

When an SDK host gives the main session an Intercom [reach policy](/intercom/reference#reach-policies), different rules apply:

- Its subagents' groups are the main session's home group or subgroups of it, and the main session reaches them without joining.
- The main session never uses return paths.
- The main session can join only its home group and the groups its host lists as reachable. Knowing a group's name does not let it join a group outside that reach.

Supervisor questions and your replies to them work the same way under a reach policy.

## What survives interruption

Subagents are saved sessions; codemode scripts are not checkpointed programs. If Atomic closes or restarts mid-run, know what survives:

- **Running subagents relaunch automatically.** Reopening the original main session relaunches subagents that were running. Paused and quit subagents stay awaiting manual resume in `/tasks` or through `tools.subagent({ action: "resume", id: "<childId>" })` unless you change `resumeInFlight` in [subagent `config.json`](/subagents/reference#subagent-config-json-reference).
- **Forks and unsaved sessions do not restore subagents.** Forking a session (`/fork` or `--fork`) never restores the original session's subagents. Sessions started with `--no-session` are not saved, so their subagents cannot be restored after exit.
- **Codemode store values persist per branch on success.** Save small handoff state—child IDs, round counts, and next checks—with [the codemode store](/codemode#store-values). `store()` writes persist only when the script finishes without throwing or timing out, even though admitted subagents keep running.
- **Reconcile before relaunching.** After a restart, run `await tools.subagent({ action: "status" })`, match `children` against stored `childId` values, and replace stored task IDs with the ones `status` returns before starting new work. Collect settled results, resume paused work that is still needed, and inspect `/tasks`, chat, and modified files before repeating side effects.

## Troubleshoot orchestration

The following table lists common issues when coordinating multi-step work and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| A subagent keeps running after a wait or script timeout | Ending a wait or timing out a script never stops an admitted subagent. | Check `/tasks` or wait again on the same `taskId`; call `tools.subagent({ action: "quit", id: "CHILD_ID" })` to stop it. |
| `wait` reports a released, paused, or cancelled result, but `/tasks` shows the subagent running | The `taskId` names an earlier run; the subagent runs again under a newer task. | Call `tools.subagent({ action: "status", id: "CHILD_ID" })` and wait on the `taskId` it returns. Do not resume or relaunch it. |
| `TARGET is live in group GROUP_NAME; join it to send` | The subagent is in an Intercom group the main session has not joined, for example after `group: true`. | Run `intercom({ action: "join", group: "GROUP_NAME" })`, then send again. |
| `Group "GROUP_NAME" is outside this session's Intercom reach` | The host gave the main session a reach policy, and the group is not its home group or one of its reachable groups. | Do not join. Under a reach policy, the main session already reaches its own subagents' groups; ask the SDK host to add any other group to `reachable`. |
| `TARGET is outside your intercom groups and its return path has closed` | The subagent's group does not include the main session, and more than 30 minutes passed since its latest message to you, or you already sent it 3 messages. | Run `intercom({ action: "join", group: "GROUP_NAME" })`, then send again. |
| `load(...)` returns `undefined` after a failed script | `store()` writes discard if the script throws or hits `timeout_ms`. | Run `await tools.subagent({ action: "status" })` to recover the running `childId` and `taskId` values before launching again. |
| `codemode` or `subagent` tool is unavailable | The session excluded one of those tools. | Run `/tools` to check active tools, and verify `--tools`, `--exclude-tools`, or `defaultTools` in settings. |

## Choose a pattern

Pick a coordination pattern that matches your task, or ask `/skill:workflow` to draft a reusable skill or [migrate an earlier workflow](/orchestration/migrating-workflows):

<Columns cols={2}>
  <Card title="Classify-and-act" href="/orchestration/patterns#classify-and-act">
    Triage input with a read-only subagent, validate the label, then dispatch the matching specialist.
  </Card>
  <Card title="Fan-out-and-synthesize" href="/orchestration/patterns#fan-out-and-synthesize">
    Split a broad review or investigation across parallel subagents and reconcile their evidence.
  </Card>
  <Card title="Adversarial verification" href="/orchestration/patterns#adversarial-verification">
    Ask a fresh read-only subagent to find a concrete failing input against a candidate fix.
  </Card>
  <Card title="Generate-and-filter" href="/orchestration/patterns#generate-and-filter">
    Gather candidate inputs or cases from fresh subagents and filter them with a deterministic check.
  </Card>
  <Card title="Tournament" href="/orchestration/patterns#tournament">
    Compare competing implementations in isolated named worktrees against shared fixtures.
  </Card>
  <Card title="Loop-until-done" href="/orchestration/patterns#loop-until-done">
    Run verification checks in the main session between bounded repair rounds.
  </Card>
  <Card title="Stacked slices" href="/orchestration/patterns#stacked-slices">
    Branch each dependent slice from the verified commit of the previous slice.
  </Card>
  <Card title="Skills as workflows" href="/skills#skills-as-workflows">
    Save repeatable multi-step instructions as a skill, or migrate legacy workflow files.
  </Card>
</Columns>
