# Subagent orchestration patterns and troubleshooting

## Reusable delegation recipes

### Parallel research (external + local)

Combine `codebase-online-researcher` (official docs, specs, primary sources) with `codebase-locator` / `codebase-analyzer` (local code), `codebase-pattern-finder` (conventions), and `codebase-research-locator` + `codebase-research-analyzer` (prior decisions) in one fresh-context read-only batch. Give each child a distinct angle and ask for citations, confidence, and gaps.

### Parallel context-build

Before planning or implementing a complex change, run 2–4 fresh-context specialists writing to distinct artifacts (`context-build/where-it-lives.md`, `context-build/how-it-works.md`, `context-build/existing-patterns.md`, `context-build/prior-research.md`), then synthesize the handoff in the parent:

```typescript
subagent({
  tasks: [
    { agent: "codebase-locator", task: "Map files, tests, fixtures, and configs touching: ...", output: "context-build/where-it-lives.md" },
    { agent: "codebase-analyzer", task: "Trace current behavior with file:line refs: ...", output: "context-build/how-it-works.md" },
    { agent: "codebase-pattern-finder", task: "Surface analogous conventions to model after: ...", output: "context-build/existing-patterns.md" }
  ],
  context: "fresh"
})
```

### Parallel cleanup review

After implementation, launch two fresh read-only `codebase-analyzer` scouts (`output: false`, `progress: false`): one for AI-slop cleanup and one for verbosity reduction. Pass `deslop` / `verbosity-cleaner` skills if available, else inline criteria. The parent filters findings and, when authorized, launches one `code-simplifier` writer for accepted fixes.

## Parent-led delivery sequence

```text
clarify → validation contract → bounded discovery → one writer → fresh specialist review → one fix writer (if needed) → parent verification
```

1. **Clarify only material unknowns** after reading available code and research.
2. **Define the validation contract** before writing code: expected behavior, checks/commands, user flows, and required handoff evidence. Put evidence requirements directly in the task text (subagent calls do not accept an `acceptance` config field).
3. **Plan complex work** and confirm scope before launching a writer.
4. **Launch one writer** (`worker`, `debugger`, or `code-simplifier`) with the plan, requirements, validation contract, and required handoff (changed files, implemented vs remaining work, commands with exit codes, evidence, risks, and decisions needing approval). Wait for its terminal handoff before review.
5. **Review in fresh context** using distinct specialist angles when risk warrants it:
   ```typescript
   subagent({
     tasks: [
       { agent: "codebase-analyzer", task: "Review the current diff for correctness and regressions. Inspect changed files directly.", output: false },
       { agent: "debugger", task: "Inspect-only failure-mode hunt on the current diff. Do not edit. Report bugs and repro steps.", output: false },
       { agent: "codebase-pattern-finder", task: "Review the current diff for pattern fit against existing conventions.", output: false }
     ],
     concurrency: 3,
     context: "fresh"
   })
   ```
6. **Synthesize and fix:** separate blockers, worthwhile fixes, optional ideas, and items to defer. Ask the user before unapproved scope/architecture changes; launch one fix writer (`debugger` or `code-simplifier`) for approved fixes.
7. **Review loops:** when iterating until clean, repeat writer → fresh reviewers → fix writer until no blockers/must-fixes remain, a user decision is needed, or the round cap is hit (default: 3 rounds). For very large efforts, run serial milestones (one writer per milestone, parallel read-only scouts inside each).

## Suffix-first reasoning levels

Encode thinking effort directly on concrete model strings: `model: claude-sonnet-4:high`, `fallbackModels: [claude-sonnet-4:medium, gpt-5:low, claude-haiku-4:off]` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, subject to model support). Suffixes override the legacy `thinking` field. For `model: "auto"`, keep the effort in the `thinking` field instead of adding a suffix to `auto`.

## Common errors

| Error | Remedy |
| --- | --- |
| `"Unknown agent"` | Run `subagent({ action: "list" })` and check scope/package prefix (`package.name`). |
| A subagent cannot delegate | Check whether the `subagent` tool is enabled and the child is below `subagents.maxDepth`. Otherwise, do the work inline. |
| A subagent cannot resume another chat's task | Use the stopped subagent's exact `childId`, not its `taskId`. Both chats must be open in the same Atomic process, working directory, and session store. Check both depth limits. |
| `Cannot fork subagent session "<id>": no_leaf` | The parent has no settled turn to fork from yet. Fork after the parent's first completed turn, or use `context: "fresh"`. |
| `"Already waiting for a supervisor reply"` | Only one blocking `intercom` `supervisor` request runs at a time per child; ordinary peer asks coexist up to `maxPendingAsks` (default 6). |
| Parallel output-path conflict | Give each parallel task a distinct `output` path or set `output: false`. |
| Worktree launch fails | Start from a clean git working tree with matching `cwd`. |
| Child fails before starting | Inspect `subagent({ action: "status", id })` and child artifact logs for loader errors. |
