---
title: "Use and organize skills"
sidebarTitle: "Use skills"
description: "Install, discover, and invoke reusable Agent Skills instructions, scripts, and reference documents in Atomic."
---

This guide is for developers using and organizing reusable skills in Atomic. Skills bundle specialized procedures, helper scripts, and reference documents that load on demand instead of filling the context window on every turn.

This page tells you how to do these tasks:

- Run bundled skills.
- Organize global and project skill folders.
- Refer to bundled files with `skill://` Uniform Resource Identifier (URI) addresses.
- Troubleshoot common loading errors.

To write a custom skill from the start, see [Write a custom skill](/skills/authoring). To check every frontmatter field and validation rule, see [Skill format reference](/skills/reference).

Atomic implements the [Agent Skills standard](https://agentskills.io/specification). It reports validation warnings while still loading valid skills leniently.

<Columns cols={2}>
  <Card title="Write a custom skill" href="/skills/authoring">
    Structure a skill folder, invoke helper scripts with `skill://`, and follow a complete example.
  </Card>
  <Card title="Skill format reference" href="/skills/reference">
    Check `SKILL.md` frontmatter fields, validation rules, collision qualifiers, and XML expansion format.
  </Card>
  <Card title="SDK skills reference" href="/sdk/reference#skills">
    Load, filter, or override skills programmatically from `@bastani/atomic`.
  </Card>
  <Card title="Install and manage packages" href="/packages">
    Install, update, and filter skill collections distributed as Atomic packages.
  </Card>
</Columns>

## Before you begin

Before adding or running project skills, confirm the following:

- Atomic is installed and available on your `PATH`.
- For project skills under `.atomic/skills/` or `.agents/skills/`, you have granted [project trust](/security#project-trust) with `/trust` or `--approve`.

## Quick start

Invoke any bundled skill directly in chat with `/skill:SKILL_NAME` (replacing `SKILL_NAME` with the skill's name). For example, to start a test-driven bug fix, enter the following prompt:

```text
/skill:tdd Write a failing regression test before fixing the parser bug.
```

To add your own project skill, complete these steps in a [trusted project](/security#project-trust):

<Steps>
  <Step title="Create the skill file">
    Save the following file as `.atomic/skills/release-check/SKILL.md`:

    ```markdown
    ---
    name: release-check
    description: Check release readiness before tagging
    ---

    Run `npm run check` and report any failing checks with file paths.
    ```
  </Step>
  <Step title="Reload your session">
    Run `/reload` in an active Atomic session so Atomic picks up the skill without restarting.
  </Step>
  <Step title="Verify the skill">
    Type `/skill:release-check` in the editor. Confirm that autocomplete lists `release-check` with its description and submitting the command runs the checklist.
  </Step>
</Steps>

For multi-file layouts, helper scripts, and reference folders, see [Write a custom skill](/skills/authoring).

## Locations

<Warning>
Skills can instruct the model to run shell commands and can bundle executable scripts. Review third-party skills before you enable them. Project skills load only after you grant [project trust](/security#project-trust).
</Warning>

Atomic loads skills from the following sources:

- **Global directories:** `~/.atomic/agent/skills/` (`%USERPROFILE%\.atomic\agent\skills\` on Windows; legacy `~/.pi/agent/skills/` is also read) and `~/.agents/skills/`.
- **Project directories** (trusted projects only): `.atomic/skills/` (Atomic also reads legacy `.pi/skills/`), and `.agents/skills/` in `cwd` and its ancestor directories. The search stops at the Git repository root. Outside a repository, it stops at the file system root.
- **Packages:** `skills/` directories, `atomic.skills`, or legacy `pi.skills` entries in `package.json`.
- **Settings:** The `skills` array in global or project [`settings.json`](/settings), which accepts files, directories, and filter patterns (`!glob`, `+path`, and `-path` with `~` expansion; see [Package filtering](/packages/reference#package-filtering)).
- **CLI:** `--skill SKILL_PATH`, which can be repeated and still loads when `--no-skills` (`-ns`) is set (see [CLI resource options](/reference/cli#resource-options)).

### Discovery rules

Atomic applies the following rules when scanning skill directories:

- **Skill directories (`SKILL.md`):** Atomic scans all skill locations recursively for directories that contain `SKILL.md`. When a directory contains `SKILL.md`, Atomic uses it as one skill root, and does not scan further in it.

  Never put a `SKILL.md` directly in a top-level skills directory, such as `~/.atomic/agent/skills/SKILL.md`. This makes the full directory one skill, and hides all sibling `.md` files and subfolders.
- **Standalone `.md` files:** Root `.md` files with valid skill frontmatter load as individual skills in these directories:
  - `~/.atomic/agent/skills/`.
  - `.atomic/skills/`, and legacy `.pi/skills/`.
  - Directories that you give with `--skill` or the `skills` array of `settings.json`.

  Set `name:` explicitly in the frontmatter. If you do not, standalone files use the default name `skills`, and their names collide.
- **`.agents/skills/` directories:** Atomic ignores root `.md` files in `~/.agents/skills/` and `.agents/skills/`. Place each skill in its own subdirectory with `SKILL.md`. Inside subdirectories that do not contain `SKILL.md`, other `.md` files with valid skill frontmatter also load.
- **Filtering and symlinks:** Atomic silently ignores Markdown files that are not skills, such as a `README.md` without a `description` in its frontmatter. The scan has these rules:
  - It obeys `.gitignore`, `.ignore`, and `.fdignore`.
  - It skips dotfiles, dot-directories, and `node_modules`.
  - It follows symlinks, and skips broken symlinks.
  - It keeps only one of many symlinks that point to the same real file.

  If you give a file that is not `.md` to `--skill`, Atomic shows a `"skill path is not a markdown file"` warning.

To disable default and bundled skill discovery, pass `--no-skills` (`-ns`). Skills from `-e` packages and explicit `--skill SKILL_PATH` flags still load.

### Precedence

Many different skill files can declare the same name. Then bare `/skill:SKILL_NAME` runs the first match in this order:

1. Packages that you give with `-e`.
2. Project skills.
3. Global skills.
4. Configured and bundled packages.
5. Explicit CLI `--skill` paths.

To let a `--skill` path win bare `/skill:SKILL_NAME` over an existing or bundled skill, pass `--no-skills` (`-ns`) alongside `--skill`. See [Resource precedence order](/packages/reference#resource-precedence-order) for the complete eight-level precedence list.

<div id="using-skills-from-other-harnesses" />

### Use skills from other tools

To reuse skills stored for other coding agents, add their directories to `~/.atomic/agent/settings.json`:

```json
{
  "skills": [
    "~/.claude/skills",
    "~/.codex/skills"
  ]
}
```

To share a skill directory at the project level, add a relative path to `.atomic/settings.json` (legacy `.pi/settings.json` is also supported):

```json
{
  "skills": ["../.claude/skills"]
}
```

<Note>
To do these tasks from Node.js, see [SDK skills](/sdk/reference#skills):

- Load, filter, or override skills programmatically.
- Disable the 22 bundled `@bastani/subagents` skills (`builtins: { subagents: false }`).
- Keep the bundled skills, but do not expose the `subagent` tool (`excludedTools: ["subagent"]`).
</Note>

## How skills work

Only skill names and descriptions stay in context by default; full instructions load on demand. At runtime, Atomic follows these steps:

1. At startup, Atomic scans every skill location and reads each skill's name and description.
2. Atomic adds the available skills to the system prompt in XML format, as the [Agent Skills integration specification](https://agentskills.io/integrate-skills) tells. It does not add skills with `disable-model-invocation: true`.
3. When a task matches a description, the model opens the `skill://` address of the skill with `read`. If `read` is disabled, it uses `bash`. Models do not always load a skill automatically. To get a specific skill, ask for it explicitly, or run `/skill:SKILL_NAME`.
4. When the skill references a supporting file such as `references/guide.md`, the model reads it at `skill://SKILL_NAME/references/guide.md`.

<Note>
If `read` and `bash` are both disabled, for example with `--no-tools` or `--tools edit,write`, Atomic does not put `<available_skills>` in the system prompt. The reason is that the model has no tool to open `skill://` files. Manual `/skill:SKILL_NAME` invocation still expands into your prompt.
</Note>

## Skill addresses

Every loaded skill receives a short `skill://SKILL_NAME` address, such as `skill://tdd`. Using `skill://` addresses keeps the system prompt concise, hides local home paths from model context, and keeps sessions portable across machines.

### What the model sees

When `read` is enabled and one skill is installed, Atomic adds the following XML block to the system prompt:

```xml
The following skills provide specialized instructions for specific tasks.
When the task matches a skill's description, use the read tool on the skill's location, skill://<name>, to load it.
A file the skill references relative to its own directory is skill://<name>/<relative path>. Shell commands accept an unquoted skill:// URI in place of the file's path, for example to run a script the skill includes.

<available_skills>
  <skill>
    <name>tdd</name>
    <description>Test-driven development with a red-green-refactor loop.</description>
    <location>skill://tdd</location>
  </skill>
</available_skills>
```

When `read` is disabled and `bash` is active, the instruction tells the model to run `cat skill://SKILL_NAME` instead.

### Read a skill or files inside it

Use `skill://` addresses with `read`, `search`, and `find`. The following table lists common address patterns:

| Goal | Address or call |
| --- | --- |
| Read the skill's instructions (`SKILL.md`) | `skill://tdd` |
| Read another file inside the skill folder | `skill://tdd/references/mocking.md` |
| Read a specific line range | `skill://tdd:10-40` or `skill://tdd/references/mocking.md:1-20` |
| Search matching lines inside a skill | `search` with path `skill://tdd` |
| List files in the skill folder | `find` with pattern `skill://tdd/references/*.md` |

Reading a full skill (`skill://SKILL_NAME` with no subpath or line range) prepends `Base directory for this skill: skill://SKILL_NAME/` so relative paths inside the instructions resolve against that folder.

### Run a skill's scripts

Shell commands accept an unquoted `skill://` address wherever a file path is expected. Atomic replaces each unquoted address with the file's real path before running the command:

```bash
bash skill://release-check/scripts/check.sh
python3 skill://release-check/scripts/report.py --summary
```

Keep the following shell expansion rules in mind:

- Write the address as a separate unquoted word; quoted strings (`"skill://..."`) stay literal.
- `bash` also expands `skill://` addresses inside its `cwd` and `env` arguments.
- If `skill://SKILL_NAME` is not in the loaded skill catalog, Atomic falls back to `CWD/.agents/skills/SKILL_NAME/...` and `CWD/packages/subagents/skills/SKILL_NAME/...`. In `bash`, an address that still does not resolve passes through as literal text instead of failing.

### Two skills with the same name

When only one file declares a name, its address is `skill://SKILL_NAME`.

Two or more different files can have the same name. An example is your own `tdd` skill and the bundled `tdd` skill of Atomic. Then Atomic gives them source-qualified addresses, such as `skill://tdd@user` and `skill://tdd@builtin`. These addresses agree with the [`/skill:` commands](#skill-commands). The bare address `skill://tdd` still opens the precedence winner.

A qualified address must match exactly one skill. If two project directories both define `tdd`, Atomic refuses `skill://tdd@project` and lists the disambiguating addresses. Characters that would break a URI (such as `:`, `/`, or spaces) are percent-encoded (for example `skill://acme%3Adeploy`); the skill list always shows the ready-to-use address.

### Read-only containment

`skill://` addresses are read-only. Atomic refuses writes and edits through `skill://` and rejects traversal paths that leave the skill folder (such as `skill://tdd/../other`). Containment checks are lexical, so symlinks that a skill author places inside the skill folder are followed. To modify a skill, edit its files on disk.

### Subagents and older sessions

Subagents receive their assigned skills with the same `skill://` addresses and resolve supporting files the same way. Older sessions that recorded absolute skill file paths remain readable when you resume them.

### Skills as workflows

Save a repeatable multi-step routine as a skill when you expect to run the same steps again. For a one-off job, ask in chat instead. A workflow skill can tell the main session to use codemode for short tool calls, and subagents for separate background jobs. But a skill does not give extra tools or permissions.

In a [trusted project](/security#project-trust), save the following example as `.atomic/skills/review-guide/SKILL.md`:

```markdown
---
name: review-guide
description: Check Linux and Windows installation instructions without editing.
---

Take the path to the installation guide as input. Ask if no path was given.

1. Give one read-only subagent the Linux steps and another the Windows steps.
2. Wait for both results. Verify conflicting claims against the CLI yourself.
3. Return a table of discrepancies and the commands you checked. If a review
   couldn't finish, name the missing platform instead of calling it verified.
```

Run `/reload`, then invoke the skill with a target path:

```text
/skill:review-guide GUIDE_PATH
```

Replace the following:

- `GUIDE_PATH`: the path to the guide you want reviewed, for example `docs/install.md`.

If a run is interrupted, open the original chat and check `/tasks` before retrying because a subagent might still be running. For launch and recovery patterns, see [Orchestration](/orchestration).

Ask `/skill:workflow` to help design a workflow skill, explain how orchestration pieces fit together, or [convert an older workflow file or removed built-in](/orchestration/migrating-workflows).

## Bundled skills

Atomic ships 23 bundled skills: 22 from `@bastani/subagents` and `intercom` from `@bastani/intercom`. The model can load any bundled skill automatically when a task matches, or you can invoke it directly with `/skill:SKILL_NAME`.

The following table lists every bundled skill:

| Skill | Invocation | Purpose |
| --- | --- | --- |
| `agent-browser` | Auto or `/skill:agent-browser` | Automate Chrome, Chromium, Mobile Safari in iOS Simulator, Electron apps, and cloud browsers with `agent-browser`. |
| `agent-desktop` | Auto or `/skill:agent-desktop` | Operate native macOS, Windows, and Linux desktop graphical user interfaces (GUIs) with `agent-desktop`. |
| `bro` | Auto or `/skill:bro` | Restate the last message in plain human language with no jargon. |
| `create-spec` | Auto or `/skill:create-spec` | Draft a detailed implementation specification or product requirements document (PRD) around codebase entrypoints. |
| `feedback` | Auto or `/skill:feedback` | Draft, privacy-scrub, and post an Atomic bug report or enhancement with `gh`. |
| `herdr` | Auto or `/skill:herdr` | Inspect or control Herdr panes, tabs, workspaces, and commands inside a Herdr pane. |
| `how` | Auto or `/skill:how` | Walk through how a subsystem works, its runtime flow, and package ownership. |
| `impeccable` | Auto or `/skill:impeccable` | Design, audit, polish, and harden frontend web and mobile interfaces. |
| `intercom` | Auto or `/skill:intercom` | Coordinate messages and tasks across live Atomic sessions with Intercom. |
| `liteparse` | Auto or `/skill:liteparse` | Extract text, tables, and data from PDF, Office documents, and images locally with `lit`. |
| `no-comments` | Auto or `/skill:no-comments` | Audit and remove unnecessary comments, fix underlying workarounds, and encode real constraints. |
| `qlty` | Auto or `/skill:qlty` | Run linting, formatting, complexity metrics, and code-smell checks with the `qlty` CLI. |
| `research-codebase` | Auto or `/skill:research-codebase` | Document a codebase as-is into a research directory for historical context. |
| `rex` | Auto or `/skill:rex` | Manage Rex sessions, tabs, and panes, run commands, and read terminal output inside a Rex terminal. |
| `show-me` | Auto or `/skill:show-me` | Explain a topic visually with diagrams, code sketches, and focused HTML artifacts. |
| `skill-creator` | Auto or `/skill:skill-creator` | Create, edit, benchmark, and optimize custom skills and their trigger descriptions. |
| `subagent` | Auto or `/skill:subagent` | Delegate focused work to built-in or custom subagents within [the depth limit](/subagents#delegation-boundaries). |
| `tdd` | Auto or `/skill:tdd` | Follow red-green-refactor test-driven development and audit existing test suites. |
| `teach` | Auto or `/skill:teach` | Combine `how` and `why` analysis to explain a change or subsystem plainly. |
| `technical-documentation` | Auto or `/skill:technical-documentation` | Write, review, or audit developer docs (READMEs, guides, tutorials, API references, CLI help, and release notes) with Google's developer documentation style guide. |
| `tmux` | Auto or `/skill:tmux` | Control `tmux` (or `psmux` on Windows) sessions, windows, and panes for interactive CLIs. |
| `why` | Auto or `/skill:why` | Explain design rationale, regressions, and tradeoffs from commits, pull request discussions, and other records, with citations. |
| `workflow` | Auto or `/skill:workflow` | Explain or organize multi-step work, and convert earlier workflows into reusable skills. |

### Setup notes for specific bundled skills

Some bundled skills require external CLIs or permissions. The following table lists their prerequisites and behavior notes:

| Skill | External prerequisites and notes |
| --- | --- |
| `qlty` | Install the `qlty` CLI separately (`curl https://qlty.sh \| sh` on macOS or Linux, or `powershell -c "iwr https://qlty.sh \| iex"` on Windows) and keep `~/.qlty/bin` on `PATH`. Run `qlty init` per repository. `qlty metrics` and `qlty smells` run offline; `qlty check` and `qlty fmt` need network access on first use to download plugins. |
| `liteparse` | Requires Node.js 18 or later and `@llamaindex/liteparse` (`npm i -g @llamaindex/liteparse`), plus LibreOffice for Office files, ImageMagick for images, and `uv` for local search helpers. |
| `agent-browser`, `agent-desktop`, `herdr`, `rex`, `tmux` | See [Computer use](/computer-use) for install commands, readiness checks, coverage limits, and safety rules. `agent-desktop` leaves OS accessibility permissions to you (`agent-desktop permissions --guide` on macOS). `herdr` runs only inside a Herdr-managed pane (`HERDR_ENV=1`) when requested. `rex` needs the `rex` CLI and follows the guide `rex skill show` prints; you do not need to run `rex skill setup` for Atomic. |
| `feedback` | Run `/skill:feedback SUMMARY` to draft a bug report (runs a debugger pass) or enhancement (no subagent) and review the privacy-scrubbed Markdown before posting through your authenticated `gh` CLI login. Redaction strips recognized tokens, keys, emails, and home paths, though custom secrets or business details can remain and content already sent to your model provider cannot be undone. |
| `why` | Reads commit history with `git`. To read pull request discussions too, sign in to the GitHub CLI (`gh auth login`) or connect a GitHub MCP server; without either, `why` answers from local commits alone. |
| `skill-creator` | Evaluates skill trigger descriptions in isolated non-interactive `atomic -p` runs (pass `--model provider/id` to test a specific model) and generates a browser review viewer. On Windows, configure an API key or non-interactive credential because evaluation runs cannot accept interactive sign-in prompts. |

## Skill commands

Every loaded skill registers a `/skill:SKILL_NAME` slash command. For example, run a skill alone or pass extra instructions after its name:

```text
/skill:brave-search
/skill:pdf-tools extract all invoice tables
```

When two or more distinct skill files share the same name, bare `/skill:SKILL_NAME` runs the precedence winner and Atomic adds source-qualified commands for each candidate:

```text
/skill:review                 # Precedence winner
/skill:review@project         # Project candidate
/skill:review@user            # User candidate
/skill:review@builtin         # Bundled candidate
```

Source-qualified aliases exist only while a name collision exists. If only one skill defines `tdd`, `/skill:tdd` exists and `/skill:tdd@builtin` does not. Aliases recalculate on `/reload`.

Keep these selection rules in mind:

- **Qualified selection is exact:** An unknown or ambiguous qualified selector (such as `/skill:review@missing`) reports an error and never falls back to the bare winner. Atomic leaves the original `/skill:...` text unexpanded and sends it verbatim to the model.
- **Subagent overrides:** Subagent definitions and per-call `skills` overrides accept the same selectors. They resolve them against the loaded skills of the child. The child result reports missing or ambiguous selectors. Atomic excludes `subagent` from skill injection, even with `subagent@builtin`. A child needs the `subagent` tool, not the skill, to [delegate work](/subagents#delegation-boundaries).
- **Technical format:** For tie-breaking qualifier rules, the `<skill>` XML wrapper format, and programmatic inspection from extensions and Remote Procedure Call (RPC) clients, see [Collision qualifiers and expansion](/skills/reference#collision-qualifiers-and-expansion).

To turn `/skill:` autocomplete suggestions on or off, use `/settings` or set `enableSkillCommands` in [`settings.json`](/settings) (default `true`):

```json
{
  "enableSkillCommands": true
}
```

Setting `enableSkillCommands` to `false` hides `/skill:` suggestions from autocomplete only. Manually typed `/skill:SKILL_NAME` commands still expand in both the main chat and subagent views.

### Use skills while viewing a subagent

When you select a subagent from the agent panel or `/tasks`, these features use the skills and the working directory of that subagent:

- `/skill:` suggestions.
- `@` and `Tab` path completions.
- `/skill:SELECTOR` expansion.

Subagents that are complete keep the skills and the directory that they had when they ended.

Skill commands inside a subagent view follow these rules:

- Press **Enter** to start a turn when idle or steer a streaming turn. Press `app.message.followUp` (`Alt+Enter`, or `Ctrl+Q` on Windows and Windows Subsystem for Linux (WSL)) to queue the expanded skill as a follow-up.
- Unknown bare selectors pass through as plain text. Unknown or ambiguous qualified selectors and file-read errors display diagnostics under the subagent transcript without falling back to another skill.
- If a skill command was queued while the session was paused, restore it to the editor and submit it again after resuming so it expands.
- Inside an interactive dialog or custom UI prompt, text starting with `/skill:` is treated as plain text. Skills never grant extra tools, workspace access, or permission to start subagents.

## Troubleshoot skills {#troubleshooting}

The following table lists common skill loading and invocation issues and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Project skill does not appear after `/reload` | Project is not trusted yet, or `SKILL.md` is missing a `description` field. | Grant trust with `/trust` (or start with `--approve`), confirm `description` is non-empty in YAML frontmatter, and run `/reload`. |
| Sibling skills in a folder disappeared | A `SKILL.md` file was placed directly inside `~/.atomic/agent/skills/` or `.atomic/skills/`. | Move that `SKILL.md` into its own named subdirectory (for example `.atomic/skills/my-skill/SKILL.md`) and run `/reload`. |
| YAML parse warning on `SKILL.md` | An unquoted `: ` appears inside `description`, such as `description: Search docs: local`. | Wrap the value in double quotes (`description: "Search docs: local"`) and run `/reload`. |
| `/skill:SKILL_NAME@SOURCE` sends verbatim text instead of expanding | Only one skill has that name (no collision exists), or the qualifier is misspelled or ambiguous. | Use bare `/skill:SKILL_NAME` when there is no collision, or pick an exact qualified command from autocomplete. |
| Model never loads a skill automatically | `disable-model-invocation: true` is set, both `read` and `bash` are disabled, or the description is too vague. | Invoke `/skill:SKILL_NAME` directly, make `description` specific about when to trigger, and confirm `read` or `bash` is active. |

## Skill repositories

Browse compatible Agent Skills collections in the following repository:

- [Anthropic Skills](https://github.com/anthropics/skills) — document processing (`docx`, `pdf`, `pptx`, and `xlsx`) and web development examples compatible with the Agent Skills standard.

## Next steps

Continue customizing skills with these guides:

- Follow a step-by-step layout and worked example in [Write a custom skill](/skills/authoring).
- Check every frontmatter field and collision qualifier rule in [Skill format reference](/skills/reference).
- Bundle skills for your team in [Create and publish packages](/packages/authoring).
