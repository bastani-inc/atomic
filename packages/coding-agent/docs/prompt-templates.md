---
title: "Create prompt templates"
sidebarTitle: "Create prompt templates"
description: "Create reusable Markdown slash commands with bash-style argument placeholders, defaults, and slicing."
---

This guide is for developers turning recurring prompts into reusable `/command` shortcuts with no code or build step. Each prompt template is a Markdown file whose filename (without `.md`) becomes its slash command.

Choose a [skill](/skills) instead when the model should decide when to load instructions automatically, or an [extension](/extensions) when you need TypeScript code.

## Before you begin

Before you add a project template, confirm the following:

- Atomic is installed and available on your `PATH`.
- For project templates under `.atomic/prompts/`, your project is trusted (run `/trust` in Atomic or start with `--approve`; see [Security](/security#project-trust)).

## Create your first template

Follow these steps to create and test a reusable `/review` prompt template:

<Steps>
  <Step title="Save the template file">
    Save the following file as `.atomic/prompts/review.md` for one project, or `~/.atomic/agent/prompts/review.md` (`%USERPROFILE%\.atomic\agent\prompts\review.md` on Windows) for every project:

    ```markdown
    ---
    description: Review staged git changes
    argument-hint: "[focus area]"
    ---
    Review the staged changes (`git diff --cached`).
    Focus: ${1:-correctness, security, and error handling}.
    ```
  </Step>
  <Step title="Reload your session">
    Run `/reload` in an active Atomic session so Atomic picks up the template without restarting.
  </Step>
  <Step title="Invoke and verify">
    Type `/review` or `/review "auth edge cases"` in the editor. Confirm that autocomplete shows `/review`, its `[focus area]` hint, and its description, and that submitting expands the template into the prompt.
  </Step>
</Steps>

## Format and frontmatter

Prompt templates support two optional YAML frontmatter fields:

- **Filename:** Determines the slash command name. Saving `review.md` registers `/review`.
- **`description`:** Optional summary shown in autocomplete. If omitted or set to a non-string YAML value, Atomic uses the first non-empty line of the template body, truncated to 60 characters with `...`.
- **`argument-hint`:** Optional usage hint shown before the description in autocomplete (non-string YAML values are ignored). Use `<angle brackets>` for required arguments and `[square brackets]` for optional arguments.

The following frontmatter declares both a description and a required argument hint:

```markdown
---
description: Review PRs from URLs with structured issue and code analysis
argument-hint: "<PR-URL>"
---
```

Autocomplete renders each command's `argument-hint` ahead of its description:

```text
∀ pr          <PR-URL> — Review PRs from URLs with structured issue and code analysis
  is          <ISSUE-URL> — Analyze GitHub issues (bugs or feature requests)
  wr          [instructions] — Finish the current task end-to-end
  cl          Audit changelog entries before release
```

<Warning>
Invalid YAML frontmatter (such as an unquoted colon in `description: Broken: value`) skips only that template and reports a warning with the filename and parse position. Valid sibling templates still load.
</Warning>

## Use prompt templates

Type `/` followed by the template name and any arguments:

```text
/review
/component Button
/component Button "click handler"
```

Template expansion behaves as follows across modes and views:

- **Multiline arguments:** The command name ends at the first space, tab, or line break. As a result, arguments can start on the next line with `Shift+Enter`. Line breaks in arguments stay intact.
- **Subagent views:** While viewing a subagent, invoking a prompt template expands and sends the prompt to that subagent instead of `main` (see [Commands while viewing a subagent](/background-tasks/reference#commands-while-viewing-a-subagent)).
- **Non-interactive and queued inputs:** Prompt templates also expand in print (`-p`), JSON, and Remote Procedure Call (RPC) modes as well as queued `steer` and `followUp` messages. From extensions, `atomic.sendUserMessage()` expands templates only when you pass `{ expandPromptTemplates: true }`. Skill commands (`/skill:...`) expand before prompt templates.

## Arguments and placeholders

Templates support bash-style positional arguments, defaults, and slicing. Substitution runs in a single pass (not recursively), so argument values containing `$1` or `$@` stay literal text.

The following table lists every supported placeholder:

| Placeholder | Expansion |
| --- | --- |
| `$1`, `$2`, `$10`, … | 1-based positional argument. Missing arguments and `$0` expand to `""`. |
| `$@` or `$ARGUMENTS` | All arguments joined with single spaces. Interchangeable except for slicing. |
| `${N:-default}` | Argument `N` when present and non-empty; otherwise `default`. `${0:-default}` always expands to `default`, and empty defaults like `${1:-}` expand to `""`. |
| `${@:-default}` or `${ARGUMENTS:-default}` | All arguments joined with spaces when present and non-empty; otherwise `default`. `${@:-1}` uses `"1"` as the default rather than negative slicing. |
| `${@:N}` | Arguments from 1-based position `N` to the end, joined with spaces. `N = 0` clamps to `1`, and `N` past the last argument expands to `""`. |
| `${@:N:L}` | Up to `L` arguments starting at 1-based position `N`, joined with spaces. `L = 0` expands to `""`. Works with `@` only (not `${ARGUMENTS:N}`). |

Default values inside `${N:-default}` or `${@:-default}` cannot contain `}`. Defaults longer than 1,024 characters do not match and stay literal text.

The following template combines `$1` and `$@`:

```markdown
---
description: Create a component
---
Create a React component named $1 with features: $@
```

Running `/component Button "onClick handler" "disabled support"` replaces `$1` with `Button` and `$@` with `Button onClick handler disabled support`.

To pass an empty positional argument without shifting later positions, use `""` or `''`. For `Review $2. Focus: ${1:-correctness}.`, running `/review "" src/index.ts` expands to `Review src/index.ts. Focus: correctness.`

### Quote and split arguments {#quoting-and-splitting-rules}

Atomic tokenizes template arguments with the following rules:

- Arguments split on space (` `) and tab (`\t`) only, **not on newlines (`\n`)**. Multiline text without spaces or tabs between lines stays in one argument.
- Quotes (`"` or `'`) start a quoted argument only at the start of a token, so apostrophes inside words (`doesn't`) stay literal. Unquoted characters immediately after a closing quote stay in the same argument (`"hello"world` becomes `helloworld`).
- Atomic treats an unclosed quote as a literal character and tokenizes the remaining text normally.
- Backslash escaping applies only to a matching quote inside a quoted argument (`\"` inside `"..."` or `\'` inside `'...'`). All other backslashes (including `\\` and unquoted backslashes) stay literal.

## Locations and loading rules

Atomic loads prompt templates from the following sources:

- **Global:** `~/.atomic/agent/prompts/*.md` (`%USERPROFILE%\.atomic\agent\prompts\*.md` on Windows).
- **Project** (requires [project trust](/security#project-trust)): `.atomic/prompts/*.md`.
- **Packages:** `prompts/` directories or `atomic.prompts` entries in `package.json`.
- **Settings:** The `prompts` array in global or project `settings.json` ([Resource settings](/settings#resources)). It accepts files, directories, and filter patterns: `!glob`, `+path`, and `-path` with `~` expansion. See [Package filtering](/packages/reference#package-filtering).
- **CLI:** `--prompt-template TEMPLATE_PATH` (repeatable; accepts a `.md` file or a directory and still loads with `--no-prompt-templates` / `-np`; see [CLI resource options](/reference/cli#resource-options)).

Discovery and precedence follow these rules:

- Auto-discovery in `~/.atomic/agent/prompts/` and `.atomic/prompts/` is non-recursive and skips dotfiles, `node_modules`, broken symlinks, and files matched by `.gitignore`, `.ignore`, or `.fdignore` inside `prompts/`. Atomic follows direct symlinks to `.md` files.
- Explicit `--prompt-template TEMPLATE_DIR` paths read all `.md` files in that directory without applying dotfile or `.gitignore` filters. Atomic ignores a non-`.md` file path passed to `--prompt-template` silently.
- Built-in [slash commands](/slash-commands) and extension slash commands always take precedence over prompt templates with the same name. Among templates, this order applies. See [Resource precedence order](/packages/reference#resource-precedence-order).
  1. `-e` packages win first.
  2. Project templates override global templates.
  3. Both override configured and bundled packages.
  4. Explicit `--prompt-template` paths apply last.

<Note>
Legacy `.pi` paths (`~/.pi/agent/prompts/*.md`, `.pi/prompts/*.md`, and `pi.prompts` in `package.json`) continue to load alongside `.atomic` paths. If an inherited legacy `.pi` template collides with a bundled template, the bundled template wins.
</Note>

## Troubleshoot prompt templates {#troubleshooting}

The following table lists common prompt template issues and how to fix them:

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Template does not appear in `/` autocomplete | File sits in a nested subfolder of `.atomic/prompts/`, project is not trusted, or YAML frontmatter has a parse error. | Move the `.md` file directly under `.atomic/prompts/`, grant `/trust` if needed, quote any `: ` in frontmatter values, and run `/reload`. |
| Typing `/name` runs a different command | A built-in slash command, extension command, or higher-precedence template uses the same name. | Rename the template file, or pass `--no-prompt-templates` with `--prompt-template` when overriding another template from the CLI. |
| Default value like `${1:-...}` stays literal in the prompt | The default contains `}` or exceeds 1,024 characters. | Remove `}` from the default text and keep defaults under 1,024 characters. |

## Next steps

<Columns cols={2}>
  <Card title="Use skills" href="/skills">
    Provide instructions that the agent loads automatically when a task matches.
  </Card>
  <Card title="Subagents" href="/subagents">
    Delegate a focused, bounded task to a child agent.
  </Card>
  <Card title="Install and manage packages" href="/packages">
    Bundle prompt templates with skills, themes, and extensions to share with your team.
  </Card>
  <Card title="Build with Atomic" href="/build">
    Compare every customization option in Atomic.
  </Card>
</Columns>
