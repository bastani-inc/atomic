---
title: "Migrate an earlier workflow to a skill"
sidebarTitle: "Migrate workflows"
description: "Convert legacy Atomic workflow files into reusable skills without running or modifying the originals."
---

Use this guide to convert an earlier Atomic workflow file into a reusable [skill](/skills#skills-as-workflows), or to replace a removed built-in workflow. Atomic reads legacy workflow files as plain text without running or modifying them. To build a new multi-step workflow from scratch, see [Orchestrate multi-step work](/orchestration).

## Before you begin

Confirm the following before you convert a workflow:

- You are in an interactive Atomic session in a [trusted project](/security#project-trust) (or converting a global workflow under `~/.atomic/agent/workflows/`).
- You know the path to the earlier `.ts`, `.js`, `.mjs`, or `.cjs` workflow file, or the name of the removed built-in you want to replace.

## Convert a workflow file

<Steps>
  <Step title="Start the conversion">
    In chat, ask Atomic to convert the file:

    ```text
    Convert .atomic/workflows/triage.ts into a skill
    ```

    Or invoke `/skill:workflow` directly with the workflow path:

    ```text
    /skill:workflow .atomic/workflows/triage.ts
    ```

    Optional: To run the new skill right after conversion, say so and include its inputs—for example, `Convert .atomic/workflows/triage.ts and run the new skill on reports/april`.
  </Step>
  <Step title="Review the generated skill and scripts">
    Open the generated `SKILL.md` and confirm its steps, inputs, and stop conditions match your workflow. When a step needs deterministic execution, Atomic writes a helper under `scripts/`. Atomic leaves your earlier workflow files untouched and refuses to overwrite an existing skill; choose a different name if the target name is taken.
  </Step>
  <Step title="Reload and verify the new skill">
    Run `/reload` in the same Atomic session, then invoke the new skill with a representative input:

    ```text
    /skill:SKILL_NAME reports/april
    ```

    Replace the following:

    - `SKILL_NAME`: The `name` field from the top of the generated `SKILL.md`.

    Confirm that Atomic runs the skill and produces the expected output.
  </Step>
</Steps>

At startup, Atomic can list up to 20 legacy `.ts`, `.js`, `.mjs`, and `.cjs` files found directly inside workflow directories. It never converts files automatically. If your file is not listed, pass its path directly.

If you saved `/skill:workflow-files` in a prompt or alias, replace it with `/skill:workflow`.

### Where converted skills are saved

Workflow files inside untrusted projects are never offered for conversion, and Atomic never writes into an untrusted project directory. Global workflows still convert. If you supply a trusted external file while inside an untrusted project, Atomic asks before saving the skill globally.

The following table shows where Atomic saves each converted skill:

| Workflow source | Output skill location |
| --- | --- |
| Trusted project `.atomic/workflows/`, `.pi/workflows/`, project settings paths, or project-installed packages | `.atomic/skills/SKILL_NAME/` |
| `~/.atomic/agent/workflows/`, global settings paths, or globally installed packages | `~/.atomic/agent/skills/SKILL_NAME/` (or `skills/` in your agent directory) |
| Package loaded with `-e`, or a trusted external project directory | Current trusted project's `.atomic/skills/SKILL_NAME/` (never the external tree) |

## What conversion preserves

A stage in an earlier workflow was a named job, such as classifying one report. You do not need to write or run the retired TypeScript API to migrate it.

The following table maps each legacy workflow construct to its equivalent in the converted skill:

| Earlier workflow | Equivalent in the converted skill |
| --- | --- |
| `ctx.stage`, `ctx.task`, model, and thinking | Codemode `tools.subagent()` launches in the main chat that preserve prompts, inputs, and model pins. |
| Stage `fallbackModels`, `tools`, or `mcp` | Named [custom subagent](/subagents/authoring) launched without a per-call `model` override (see [Pinned stages](#pinned-stages)). |
| `ctx.parallel`, loops, and retries | `tasks` batches, explicit round caps, and checks between completion notices (plus [Intercom](/intercom) `group` for peers). |
| `ctx.tool` and deterministic helpers | Reviewed files in `scripts/` with validated arguments, timeouts, and exit checks. |
| Inputs, `ctx.ui`, and approvals | Skill arguments and defaults plus `ask_user_question` steps (an unanswered approval never counts as consent). |
| Nested `ctx.workflow` | Separate skill that you call by name. Each session controls only the [subagents it launches](/subagents#delegation-boundaries). |
| Structured outputs, `ctx.exit`, and blocked states | Per-subagent output files validated in codemode, stopping on failure or missing prerequisites. |

Running the converted skill starts fresh work; earlier workflow run IDs cannot resume retired checkpoints. Before repeating external side effects, check what already ran (see [What survives interruption](/orchestration#what-survives-interruption)).

### Before and after example

The following snippet shows a minimal earlier workflow file (`.atomic/workflows/triage.ts`):

```ts
import { workflow } from "@bastani/atomic/workflows";
import { Type } from "typebox";

export default workflow({
  name: "triage",
  description: "Classify a report as bug, feature, or question.",
  inputs: {
    report: Type.String({ description: "Path to the report to classify." }),
  },
  outputs: {
    label: Type.String({ description: "bug, feature, or question." }),
  },
  run: async (ctx) => {
    const report = String(ctx.inputs.report);
    const verdict = await ctx.task("classify", {
      prompt: `Classify ${report} as bug, feature, or question.`,
      context: "fresh",
    });
    return { label: verdict.text };
  },
});
```

A converted skill (`.atomic/skills/triage/SKILL.md`) can look like this:

```markdown
---
name: triage
description: Classify an incoming report as bug, feature, or question with evidence.
---

# Triage a report

1. Launch `codebase-analyzer` in codemode with the report path from the skill arguments.
2. Wait for the completion notice and verify the returned label is `bug`, `feature`, or `question`.
3. Report the label and `file:line` evidence without editing files.
```

### Pinned stages

An earlier stage can pin `fallbackModels`, exact `tools`, or Model Context Protocol (MCP) servers. Then the conversion writes a companion agent file in `.atomic/agents/` (project) or `~/.atomic/agent/agents/` (global). It does not overwrite existing agents. Conversion never copies MCP secrets into agent definitions and asks before adding any MCP server to your config.

The following example shows a companion agent generated for a pinned stage:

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

Both comma-separated strings and YAML lists work for `fallbackModels` and `tools` in agent frontmatter. The converted skill launches the companion agent without a `model` override so the agent's pins apply:

```js
const launch = await tools.subagent({ agent: "triage-reviewer", task: report });
```

If you maintain an Atomic package, ask Atomic to update the source package rather than the installed copy. Declare the skill under `skills` and the companion agent under [`agents`](/packages/authoring#subagents). Packaged agents use their qualified name, for example `acme.triage.triage-reviewer` for `triage-reviewer` in `@acme/triage`.

## Replace a removed built-in workflow {#if-you-used-a-builtin-name}

Removed built-in workflows have no file on disk to convert. Ask `/skill:workflow` to draft a replacement skill—for example:

```text
/skill:workflow Help me replace tournament with a skill that compares two approaches on the same tests
```

Review the scoring rules and isolation in the generated skill before running it. The following list maps each removed built-in to its current equivalent:

- `classify-and-act`, `fan-out-and-synthesize`, `adversarial-verification`, `generate-and-filter`, `tournament`, and `loop-until-done`: Map directly to the matching [orchestration patterns](/orchestration/patterns).
- `ralph`: Maps to a research, implementation, and review loop in the main chat with an explicit round limit.
- `goal`: Maps to combining [loop-until-done](/orchestration/patterns#loop-until-done) with [adversarial verification](/orchestration/patterns#adversarial-verification).
- `open-claude-design`: Maps to `/skill:impeccable` with your design brief and target artifact.

## Clean up old workflow data on disk

Old workflow directories are safe to leave alone. To get disk space back, first make a backup of `~/.atomic/workflows/`, and stop all older Atomic binaries. Then remove only these subdirectories, which only workflows use:

- `~/.atomic/workflows/runs/`
- `~/.atomic/workflows/pool/`
- `~/.atomic/workflows/journal/`

<Warning>
Do not delete `~/.atomic/workflows/journal.sqlite` or its sidecar files (they store your Atomic sessions), the entire `~/.atomic/workflows/` directory, shared databases, or your workflow source files. Custom session storage paths might differ. See [Workflow data from earlier releases](/storage#workflow-data-from-earlier-releases) for what Atomic keeps and ignores.
</Warning>

## Troubleshoot migration

The following table lists common migration issues and how to resolve them:

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/skill:SKILL_NAME` does not appear after `/reload` | The skill name does not match `name` in `SKILL.md`, or the skill lives outside scanned folders. | Check the `name` field in `SKILL.md` and confirm the folder is listed in [Skill locations](/skills#locations). |
| Workflow file is not offered for conversion | The project is untrusted, or the file sits in a nested subfolder or beyond the 20-file startup list. | Trust the project (see [Project trust](/security#project-trust)) or pass the file path directly to `/skill:workflow`. |
| Conversion stops because a skill already exists | Atomic never overwrites an existing skill. | Choose a new skill name or remove the old skill first. |
| A run is interrupted mid-migration | Earlier workflow checkpoints cannot be resumed. | Check `/tasks` in the original chat and verify any files written before restarting the skill. |

## Next steps

<Columns cols={2}>
  <Card title="Orchestrate multi-step work" href="/orchestration">
    Coordinate multi-step jobs and recover cleanly after interruptions.
  </Card>
  <Card title="Orchestration patterns" href="/orchestration/patterns">
    Explore the seven patterns that replace built-in workflows.
  </Card>
  <Card title="Create custom subagents" href="/subagents/authoring">
    Customize companion agents for pinned models, fallbacks, and tools.
  </Card>
  <Card title="Author skills" href="/skills/authoring">
    Refine your converted `SKILL.md` and helper scripts.
  </Card>
</Columns>
