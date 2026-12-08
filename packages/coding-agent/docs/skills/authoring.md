---
title: "Write a custom skill"
sidebarTitle: "Write a skill"
description: "Structure a skill directory or standalone file, write SKILL.md instructions, and follow a complete worked example."
---

This guide is for developers authoring custom Agent Skills in Atomic. This page shows how to structure a skill directory, and reference helper scripts with `skill://` Uniform Resource Identifier (URI) paths. It also shows how to verify that your skill loads and runs cleanly.

To install and invoke existing skills, see [Use and organize skills](/skills). For exact frontmatter constraints and collision qualifiers, see [Skill format reference](/skills/reference).

## Before you begin

Before you create a skill, confirm the following:

- Atomic is installed and available on your `PATH`.
- For project skills under `.atomic/skills/`, your project is trusted (run `/trust` in Atomic or start with `--approve`; see [Security](/security#project-trust)).

## Skill directory structure

Most skills live in a directory containing a required `SKILL.md` file plus optional scripts, reference docs, or static assets:

```text
release-check/
├── SKILL.md              # Required: YAML frontmatter and instructions
├── scripts/              # Optional helper scripts
│   └── validate.sh
├── references/           # Optional detailed docs loaded on demand
│   └── error-codes.md
└── assets/               # Optional templates or static files
    └── manifest-template.json
```

When a directory contains `SKILL.md`, Atomic treats that directory as one skill root and stops recursing inside it. Markdown files under `references/` are never mistaken for separate skills, and subdirectories cannot declare nested skills.

<Note>
You can also save a single-file skill directly inside `~/.atomic/agent/skills/SKILL_NAME.md` or `.atomic/skills/SKILL_NAME.md`. Always set `name:` in frontmatter, so that standalone files do not default to `skills` and collide. In `~/.agents/skills/` and `.agents/skills/`, Atomic ignores root `.md` files—put each skill in its own subdirectory with `SKILL.md`.
</Note>

## Create your first skill

Follow these steps to create, load, and verify a project skill:

<Steps>
  <Step title="Create the skill folder">
    Create a directory named after your skill in your project (`.atomic/skills/release-check`) or your global folder (`~/.atomic/agent/skills/release-check`):

    ```bash
    mkdir -p .atomic/skills/release-check/scripts \
      .atomic/skills/release-check/references
    ```
  </Step>
  <Step title="Write SKILL.md">
    Save `.atomic/skills/release-check/SKILL.md` with YAML frontmatter (`name` and `description`) and concise Markdown instructions. Reference supporting files with relative paths and invoke helper scripts with unquoted `skill://` addresses so commands work from any working directory:

    ````markdown
    ---
    name: release-check
    description: >-
      Validate release manifests with the team checker and report schema
      errors. Use when preparing a release or checking manifest files.
    ---

    # Release check

    ## One-time setup

    If dependencies aren't installed yet, run `npm install` once inside this
    skill's directory (for example
    `cd .atomic/skills/release-check && npm install`).

    ## Usage

    Run the validator from any working directory:

    ```bash
    bash skill://release-check/scripts/validate.sh MANIFEST_PATH
    ```

    Replace the following:

    - `MANIFEST_PATH`: the path to the manifest file to validate.

    Read `references/error-codes.md` for full error code definitions.
    ````
  </Step>
  <Step title="Reload your session">
    Run `/reload` in an active Atomic session so Atomic picks up the skill without restarting.
  </Step>
  <Step title="Verify the skill">
    Type `/skill:release-check` in the editor. Confirm that `release-check` appears in autocomplete with its description and that running `/skill:release-check manifest.json` executes your checklist instructions.
  </Step>
</Steps>

<Warning>
Quote any `description` value that contains a colon followed by a space (for example `description: "Search docs: fast local lookup"`). An unquoted `: ` causes a YAML parse error and prevents the skill from loading.
</Warning>

## Reference files and scripts

Follow these conventions so your skill works from any working directory and stays portable across machines:

- **Reference documents:** Write relative paths from the skill folder in prose, such as `references/error-codes.md`. When Atomic loads a skill, it prepends `Base directory for this skill: skill://SKILL_NAME/`, so the model opens supporting files at `skill://SKILL_NAME/references/error-codes.md` without an absolute filesystem path (see [Skill addresses](/skills#skill-addresses)).
- **Helper scripts:** Invoke scripts with unquoted `skill://` paths—such as `bash skill://release-check/scripts/validate.sh` or `node skill://release-check/scripts/check.js`—so they resolve regardless of the working directory. Make scripts executable (`chmod +x`) or run them with an explicit interpreter (`bash`, `node`, or `python3`).

## Write effective instructions

Keep `SKILL.md` concise and lead with the intended outcome:

- State clear completion and stop conditions so the agent knows when to finish.
- Give a short reason for important constraints instead of relying on blanket `ALWAYS` or `NEVER` rules.
- Provide explicit decision rules for judgment calls.
- Move bulky or model-specific tables into `references/` so they load only when needed.
- Ask for observed tool output or verification results instead of reconstructed reasoning.

## Worked example

The following folder layout shows a complete script-backed skill for web search:

```text
brave-search/
├── SKILL.md
├── package.json
├── search.js
└── content.js
```

Save the following instructions as `brave-search/SKILL.md`:

````markdown
---
name: brave-search
description: >-
  Web search and content extraction using the Brave Search API. Use when
  searching documentation, facts, or web pages.
---

# Brave Search

## One-time setup

Install dependencies once from the skill folder (for example
`cd ~/.atomic/agent/skills/brave-search && npm install`), and set
`BRAVE_API_KEY` in your environment.

## Search

Run a basic search or include extracted page content:

```bash
node skill://brave-search/search.js "QUERY"
node skill://brave-search/search.js "QUERY" --content
```

Replace the following:

- `QUERY`: the search terms to look up.

## Extract a page

Fetch readable text from a single URL:

```bash
node skill://brave-search/content.js PAGE_URL
```

Replace the following:

- `PAGE_URL`: the full `https://` address to extract.
````

## Troubleshoot skill authoring {#troubleshooting}

The following table covers common problems when authoring a skill:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Skill loads with a warning about its name | `name` contains uppercase letters, underscores, consecutive hyphens, or exceeds 64 characters. | Rename `name` using lowercase `a-z`, `0-9`, and single hyphens (`-`). |
| Helper script fails with "No such file or directory" | The `skill://` URI was wrapped in quotes inside a shell command. | Remove quotes around the `skill://` argument so Atomic expands it to the file's real path. |
| Standalone `.md` skill collides with another skill named `skills` | `name:` was omitted from frontmatter, so Atomic fell back to the parent folder name (`skills`). | Add an explicit `name:` field to the file's frontmatter and run `/reload`. |

## Next steps

Review [Frontmatter fields](/skills/reference#frontmatter) and [Validation rules](/skills/reference#validation) before publishing your skill or bundling it in an [Atomic package](/packages/authoring).
