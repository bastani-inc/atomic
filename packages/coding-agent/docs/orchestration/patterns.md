---
title: "Orchestration patterns"
sidebarTitle: "Orchestration patterns"
description: "Seven reusable patterns for splitting work across subagents, isolating edits, and verifying results."
---

Use these seven patterns to decide what can run in parallel, what depends on an earlier result, and what proves a step is done. Ask for a pattern in chat for a one-off task, or invoke `/skill:workflow` to turn it into a reusable skill. For orchestration basics and restart recovery, see [Orchestrate multi-step work](/orchestration).

For example, ask Atomic to draft a skill without running it yet:

```text
/skill:workflow Draft a skill that reviews the Linux and Windows install guides in parallel and verifies both reviews before reporting. Don't launch it yet.
```

Give each subagent one deliverable, its inputs, its edit boundaries, and a verification check. When multiple writers might touch the same files, isolate each writer in a separate Git working copy (*worktree*). Run final checks in your main session. If a result goes missing after a restart, check `/tasks` in the original chat before launching the job again.

## Before you begin

Confirm the following before applying these patterns:

- Your Atomic session has `codemode` and `subagent` active (run `/tools` to check).
- For patterns that use named worktrees ([Tournament](#tournament) and [Stacked slices](#stacked-slices)), you are working inside a Git repository.

## Choose a pattern

The following table compares the seven patterns by use case, isolation strategy, and key verification step:

| Pattern | Use when | Isolation | Key check |
| --- | --- | --- | --- |
| [Classify-and-act](#classify-and-act) | Incoming work needs triage before choosing a specialist | Fresh read-only triage, then specialist | Validate the returned label in the main session before dispatch. |
| [Fan-out-and-synthesize](#fan-out-and-synthesize) | Independent angles or platforms can be investigated in parallel | Parallel batch (`group: true` for peers) | Wait for every required subagent and reconcile contradictions against code. |
| [Adversarial verification](#adversarial-verification) | You want an unbiased attempt to break a candidate fix | `context: "fresh"`, read-only | Reproduce reported failing inputs in the main session with real exit codes. |
| [Generate-and-filter](#generate-and-filter) | Multiple candidate edge cases or options need objective filtering | `context: "fresh"`, read-only | Run every parsed candidate through one deterministic check in codemode. |
| [Tournament](#tournament) | Two or more implementation strategies compete on shared fixtures | `context: "fresh"` and separate named worktrees | Compare scores on identical fixtures; never pick a candidate failing checks. |
| [Loop-until-done](#loop-until-done) | A failing test suite needs bounded diagnose-and-repair rounds | Main-session test runs and `debugger` rounds | Cap rounds explicitly and re-run the real suite after each fix. |
| [Stacked slices](#stacked-slices) | Dependent implementation stages build strictly on prior commits | Named worktree branching from prior commit hash (SHA) | Verify each slice against its base and run integration checks at the tip. |

Each snippet on this page is a short [codemode](/codemode) call from the main chat, not a long-lived script. After a restart, reconcile `status` with [saved child IDs](/orchestration#track-subagents-across-runs) from [the codemode store](/codemode#store-values) before launching more subagents.

## Classify-and-act

Triage incoming work with a read-only subagent, validate its label in the main session, and dispatch the matching specialist.

The following script checks the stored triage label before launching a `debugger` or `worker`:

```js
const { label, report } = load("triage");
if (!["bug", "docs"].includes(label)) {
  return "Clarify the report before dispatch.";
}
const r = await tools.subagent({
  agent: label === "bug" ? "debugger" : "worker",
  task: report,
});
store("triage:action", r.tasks);
return r.tasks;
```

After an interruption, run `status` to check whether the action subagent already exists before launching another, then verify the fix against the original report.

## Fan-out-and-synthesize

Split a broad review into one parallel batch so independent investigations run at the same time and share an Intercom group.

The following script launches two platform checks together and stores their launch receipts:

```js
const r = await tools.subagent({
  group: true,
  tasks: ["Linux", "Windows"].map((platform) => ({
    agent: "codebase-analyzer",
    task:
      `Check ${platform} installation commands. ` +
      "Return evidence; don't edit.",
  })),
});
store("platforms", r.tasks);
return r.tasks;
```

Synthesize only after every required subagent settles, and reconcile contradictions against source code. After a restart, recover results by task ID instead of repeating the whole batch.

## Adversarial verification

Give a [fresh](/subagents#fresh-vs-forked-context) read-only subagent the acceptance criteria and candidate code—without the author's conclusion—and ask for a failing input.

The following script launches an independent reviewer to break a proposed date formatter:

```js
const r = await tools.subagent({
  agent: "codebase-analyzer",
  context: "fresh",
  task:
    "Find a failing input for the proposed date formatter in src/date.ts. " +
    "Give the input and expected output; don't edit.",
});
store("date:review", r.tasks);
return r.tasks;
```

Reproduce reported failures in the main session with real exit codes before requesting repairs. With multiple reviewers, collect independent verdicts first, then allow one bounded [Intercom](/intercom) debate. A reproducible failing case outweighs a majority vote. For user interfaces, [exercise the real interface](/computer-use).

## Generate-and-filter

Ask fresh read-only subagents to propose concrete test cases, then filter every candidate with one deterministic check in your main session.

The following script gathers edge-case candidates for two risk categories:

```js
const r = await tools.subagent({
  context: "fresh",
  tasks: ["year-boundary", "leap-day"].map((category) => ({
    agent: "codebase-analyzer",
    task:
      `Inspect src/date.ts for ${category} edge cases. ` +
      "Return a JSON array of up to three { input, expected, line } " +
      "test cases targeting risky branches. Don't edit files.",
  })),
});
store("date:candidates", r.tasks);
return r.tasks;
```

Parse each result as data, drop malformed or duplicate entries, and run every candidate against the real formatter or test harness. Keep only cases that expose a real bug or coverage gap. Returning "none passed" is a valid outcome.

## Tournament

Compare competing approaches on identical fixtures with pre-agreed scoring and tie-breaking rules, isolating each writer in its own [named worktree](/subagents#named-worktrees).

The following script starts two competing implementations on separate branches:

```js
const r = await tools.subagent({
  context: "fresh",
  tasks: ["lookup-table", "parser"].map((strategy) => ({
    agent: "worker",
    task:
      `Implement the ${strategy} approach on your own branch; ` +
      "return the commit and test command.",
    worktree: { branch: `compare/${strategy}` },
  })),
});
store("candidates:round1", r.tasks);
return r.tasks;
```

<Tip>
`worker` defaults to `context: "fork"`, so pass `context: "fresh"` when you want independent attempts without the main chat's prior reasoning (see [Fresh versus forked context](/subagents#fresh-vs-forked-context)). Named worktrees (`worktree: { branch }`) are permanent, and do not symlink `node_modules`. For this reason, tell competitors to install dependencies if necessary. After the tournament ends, remove unused branches and worktrees.
</Tip>

Record child IDs, commit SHAs, scores, and completed rounds. If interrupted, check `/tasks` in the original chat before starting another round. If neither candidate passes all required checks, report no winner. To replace the former tournament built-in, ask `/skill:workflow` to save this pattern and your scoring rules as a skill.

## Loop-until-done

Run your project's real verification command in the main session between bounded repair rounds. Pass a foreground `wait` budget suited to your test suite, and handle the string return value in case the command yields to a [background shell](/background-tasks#background-shells).

The following script runs `npm test` with a 60-second observation budget and dispatches up to three `debugger` rounds on failure:

```js
const check = await tools.bash({
  command: "npm test",
  wait: { kind: "foreground", budgetMs: 60000 },
});
if (typeof check === "string") {
  return (
    "Test suite is still running in the background. " +
    `Wait for completion before repairing.\n${check}`
  );
}
if (check.exit_code === 0) return "Passed";

const round = load("repair:round") ?? 0;
if (round >= 3) return "Still failing after three repair attempts.";

const output =
  typeof check.output === "string" ? check.output.slice(-2000) : "";
const r = await tools.subagent({
  agent: "debugger",
  task: `Repair the test failure; don't suppress the test.\n${output}`,
});
store("repair:round", round + 1);
store("repair:last", r.tasks);
return r.tasks;
```

When `bash` exceeds its foreground observation budget (10 seconds by default), it yields to the background and returns a status string instead of structured output. Raising `budgetMs` and checking `typeof check === "string"` prevents crashes on slower suites.

Start a new repair round only after the previous subagent settles. Stop immediately on refusal, missing prerequisites, or approval gates. After a restart, inspect the checkout and re-run the check before spending another round.

## Stacked slices

Build dependent stages strictly on the verified commit of the previous stage.

The following script starts a CLI slice from the verified commit SHA of an API slice:

```js
const apiCommit = load("verified-api-commit");
if (!apiCommit) return "Verify the API slice and record its commit first.";

const r = await tools.subagent({
  agent: "worker",
  worktree: { branch: "feature/cli", base: apiCommit },
  task:
    `Wire the CLI to the API at ${apiCommit}. ` +
    "Add a CLI test, run it, and return the commit.",
});
store("cli-slice", r.tasks);
return r.tasks;
```

Because `worker` defaults to `context: "fork"`, each slice inherits the main chat's verified decisions unless you pass `context: "fresh"`. Verify each slice against its base and run full integration checks at the tip. Run independent slices in parallel instead.

## Write self-contained subagent prompts

Before you delegate, make each subagent prompt self-contained so it does not rely on unspoken assumptions:

- **Objective and deliverable:** Name the decision or change that depends on the output. Name the exact files to examine, and the edit boundaries. Name the expected output shape: `file:line` citations, an output file, or a verified commit.
- **Done criteria:** Name observable outcomes and proof checks rather than effort. Make a distinction between "checked and found nothing" and "could not verify", and rerun key checks in your main session (see [Verify changes with evidence](/verification)).
- **Stop conditions:** State attempt caps, missing-prerequisite halts, and user-approval gates (such as API breaks, migrations, or publishing) up front. On a failed check, pass the exact observed failure to the next attempt rather than broadening scope.
- **Fit and isolation:** Confirm a single direct command would not be faster. Give parallel writers different worktrees or disjoint files. Give file paths, not raw transcripts. Before you repeat side effects, save child IDs and commit SHAs.

For example, this prompt gives a reviewer exact scope, evidence format, and boundaries:

```text
Check the Windows install instructions in docs/install.md against the CLI flags in this checkout. Report each discrepancy as a command, its documented behavior, and the behavior you observed. Return "no discrepancies" if all commands agree. Do not edit files or install software.
```

## Next steps

<Columns cols={2}>
  <Card title="Orchestrate multi-step work" href="/orchestration">
    Learn how launch receipts, waits, Intercom groups, and restart recovery work.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Explore bundled specialists, worktree flags, and run control.
  </Card>
  <Card title="Verify changes with evidence" href="/verification">
    Choose real checks and capture reproducible proof for delegated work.
  </Card>
  <Card title="Skills" href="/skills#skills-as-workflows">
    Turn a proven pattern into a reusable `/skill:SKILL_NAME` command.
  </Card>
</Columns>
