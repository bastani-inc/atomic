---
title: "Migrate an earlier workflow to a skill"
sidebarTitle: "Migrate workflows"
description: "Convert legacy Atomic workflow files into reusable skills without executing or modifying the originals."
---

Use the bundled `workflow` skill to turn an earlier Atomic workflow file into a reusable [skill](/skills#skills-as-workflows), or to replace a removed built-in. Atomic reads the old files without running or changing them. For new workflows, start with [Orchestration](/orchestration) instead of writing a legacy workflow file.

<Steps>
  <Step title="Start the conversion">
    Ask Atomic in chat or invoke `/skill:workflow` with the workflow path:

    ```text
    Convert .atomic/workflows/triage.ts into a skill
    ```

    ```text
    /skill:workflow .atomic/workflows/triage.ts
    ```

    If you want Atomic to run the result, say so and include the inputs. For example: `Convert .atomic/workflows/triage.ts and run the new skill on reports/april`.
  </Step>
  <Step title="Review the generated skill and scripts">
    Review the instructions in the new `SKILL.md`. If a step needs a script to run it the same way every time, Atomic places a new helper in `scripts/`. Atomic leaves the earlier files untouched and does not replace an existing skill. If the name is taken, use a different name.
  </Step>
  <Step title="Reload and invoke">
    Run `/reload` in the same Atomic session. Then run the new skill, for example `/skill:triage reports/april`. If the command is missing, compare its name with the `name` at the top of `SKILL.md` and check that Atomic [looks in the folder where you saved it](/skills#locations). If a run is interrupted, check `/tasks` in the original chat before starting it again.
  </Step>
</Steps>

At startup, Atomic can point out old `.ts`, `.js`, `.mjs`, and `.cjs` workflow files. It doesn't convert anything automatically. If your file isn't in the notice, give Atomic its path directly.

If you saved `/skill:workflow-files` in a prompt, replace it with `/skill:workflow`. The bundled skill no longer uses the old name.

Workflow files in untrusted projects are never offered for conversion, and Atomic never writes into an untrusted project directory. Global workflows still convert; for an explicitly supplied trusted external source inside an untrusted project, Atomic asks before saving globally.

| Workflow source | Output skill location |
| --- | --- |
| Trusted project `.atomic/workflows/`, `.pi/workflows/`, project settings paths, project-installed packages | `.atomic/skills/<name>/` |
| `~/.atomic/agent/workflows/`, global settings paths, globally installed packages | `~/.atomic/agent/skills/<name>/` (or `skills/` in your agent directory) |
| Package loaded via `-e`, or a trusted external project directory | Current trusted project's `.atomic/skills/<name>/` (never the external tree) |

## What conversion preserves

Use this table to check that the new skill still does what you need. A stage in the old workflow was a named job, such as reviewing one report. You do not need to write or run the old API to migrate it.

| Earlier workflow | Equivalent in the converted skill |
| --- | --- |
| `ctx.stage`, `ctx.task`, model and thinking | Codemode `tools.subagent()` launches in the main chat that keep prompts, inputs, and model pins. |
| Stage `fallbackModels`, `tools`, `mcp` | Named [custom subagent](/subagents/authoring) launched without per-call `model` ([Pinned stages](#pinned-stages)). |
| `ctx.parallel`, loops, retries | `tasks` batches, explicit round caps, and checks between notices (plus [Intercom](/intercom) `group` for peers). |
| `ctx.tool`, deterministic helpers | Reviewed scripts in `scripts/` with validated args, timeouts, and exit checks. |
| Inputs, `ctx.ui`, approvals | Skill arguments and defaults plus `ask_user_question` steps (an unanswered approval is never a pass). |
| Nested `ctx.workflow` | Separately converted skill called by name (the main session still owns all subagent launches). |
| Structured outputs, `ctx.exit`, blocked states | Per-subagent output files validated by codemode, stopping on failure or missing prerequisites. |

Running the new skill starts fresh work; earlier workflow run IDs cannot resume old checkpoints. Verify which external side effects already ran before repeating them ([What survives interruption](/orchestration#what-survives-interruption)).

### Pinned stages

When a stage pinned `fallbackModels`, exact `tools`, or `mcp` servers, conversion writes a companion agent file in `.atomic/agents/` (project) or `~/.atomic/agent/agents/` (global) without overwriting existing agents. Conversion never copies MCP secrets into agent definitions, and asks before adding any MCP server to config:

```markdown
---
name: triage-reviewer
description: Review one triage report and classify it
model: anthropic/claude-sonnet-4-6:high
fallbackModels: openai/gpt-5:medium
tools: read, search, mcp:issue-tracker
---

Classify the report you are given as bug, feature, or question, with file:line evidence.
```

Both comma-separated strings and YAML lists work for `fallbackModels` and `tools` in agent frontmatter. The skill launches the agent without a `model` override so the agent's pins apply:

```js
const launch = await tools.subagent({ agent: "triage-reviewer", task: report });
```

If you maintain an Atomic package, ask Atomic to update the source package, not the installed copy. List the skill under `skills` and the companion agent under [`agents`](/packages/authoring#subagents). Packaged agents use their full name, for example `acme.triage.triage-reviewer` for `triage-reviewer` in `@acme/triage`.

## Replace a removed built-in workflow

For example, ask `/skill:workflow Help me replace tournament with a skill that compares two approaches on the same tests`. There is no old file to convert. Review the scoring rules and isolation in the new skill before you run it.

- `classify-and-act`, `fan-out-and-synthesize`, `adversarial-verification`, `generate-and-filter`, `tournament`, and `loop-until-done` map to the matching [orchestration patterns](/orchestration/patterns).
- `ralph` maps to a research, implementation, and review loop in the main chat with an explicit round limit.
- `goal` maps to combining [loop-until-done](/orchestration/patterns#loop-until-done) with [adversarial verification](/orchestration/patterns#adversarial-verification).
- `open-claude-design` maps to `/skill:impeccable` with your design brief and target artifact.

## Old data on disk

Old workflow data is safe to leave alone. To reclaim space, back it up and stop any older Atomic binaries first, then remove only workflow-only directories under `~/.atomic/workflows/`:

- Safe to delete if unused: `runs/`, `pool/`, and `journal/`.

<Warning>
Do not delete `~/.atomic/workflows/journal.sqlite` or its sidecar files (they store your Atomic sessions), the entire `~/.atomic/workflows/` directory, shared databases, or your workflow source files. Custom storage paths may differ. See [Workflow data from earlier releases](/storage#workflow-data-from-earlier-releases) for details on what Atomic keeps and ignores.
</Warning>
