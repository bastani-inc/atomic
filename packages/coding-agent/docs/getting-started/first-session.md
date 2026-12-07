---
title: "Run your first session"
sidebarTitle: "Run your first session"
description: "Complete first-time setup, finish a real task in your repository, verify the saved session, and explore built-in tools and skills."
---

This walkthrough guides you through first-time setup, running a bounded task in a repository, confirming that Atomic saved your session, and trying built-in tools and skills.

## Before you begin

Complete [Authenticate a provider](/getting-started/authentication) so Atomic has at least one working model provider.

## Start Atomic and complete first-time setup

Change into a project repository and start Atomic:

```bash
cd PROJECT_DIR
atomic
```

Replace the following:

- `PROJECT_DIR`: the path to your repository.

### First-time setup

On a fresh install (when using the default `~/.atomic/agent/` directory before `settings.json` exists), interactive mode opens a two-step **First-Time Setup** screen before the editor:

1. **Pick a theme:** Choose **Dark**, **Light**, or **System** (matching your terminal colors). Atomic pre-selects the option matching your detected terminal appearance and updates the theme live as you move through the list.
2. **Choose an analytics preference:** Select **Share anonymous usage data** or **Don't share**. Atomic stores your choice and a random local tracking ID in `~/.atomic/agent/settings.json`. Atomic doesn't transmit analytics data, and you can change this setting anytime in `/settings`.

Use `↑` and `↓` (or `j` and `k`) to move between choices, `Enter` to continue or finish, and `Esc` or `Ctrl+C` to skip setup without writing `settings.json`.

### Your first prompt

After setup finishes on a fresh empty session launched with no CLI prompt, Atomic shows a brief one-time welcome overview above the input box. Returning sessions skip both setup and the welcome overview.

Type any request to start working, run `/login` to connect another provider, or run `/agents` to browse available subagents.

## Run a task and verify the saved session

<Steps>
  <Step title="Ask Atomic to inspect your repository">
    Send a bounded prompt about a repository you know:

    ```text
    List the top-level directories in this repository and explain what each one holds.
    ```

    Atomic streams its answer and calls tools such as `read`, `find`, or `bash` inline, then summarizes your checkout's directories.
  </Step>
  <Step title="Confirm that your session saved">
    Exit Atomic with `/exit`, then open the session picker from the same directory:

    ```bash
    atomic -r
    ```

    Confirm that your completed session appears at the top of the list. Press `Enter` to reopen it, or run `atomic -c` next time to continue your most recent session immediately.
  </Step>
</Steps>

## Explore built-in capabilities

After your first session succeeds, use subagents, skills, and built-in tools as your tasks grow.

### Delegate a larger task {#delegate-a-larger-task}

Ask Atomic to split independent work across background [subagents](/subagents):

```text
Ask one subagent to trace the retry logic and another to find its tests. Compare their findings and show me any gaps.
```

After delegating, monitor or return to saved work with these commands:

- Run `/tasks` to inspect background subagents and shells, read their output, or send them follow-up instructions.
- Run `/resume` to return to any saved session.

### Top skills to invoke directly {#top-skills-to-invoke-directly}

Skills are reusable procedures that you run with `/skill:SKILL_NAME` (replacing `SKILL_NAME` with the skill's name). The following bundled skills cover common engineering tasks:

| Skill | When to use | Example |
| --- | --- | --- |
| `research-codebase` | Write a grounded research summary for one subsystem or question. | `/skill:research-codebase how the rate limiter works in src/middleware/` |
| `create-spec` | Turn research into an implementation plan. | `/skill:create-spec from research/docs/2026-03-rate-limit.md` |
| `no-comments` | Audit and remove unnecessary comments, fix workarounds, and encode real constraints. | `/skill:no-comments` |
| `tdd` | Test-first feature or bug work. | `/skill:tdd` |
| `impeccable` | Critique or refine web and native frontend UI. | `/skill:impeccable` |
| `agent-browser` | Drive a real browser for end-to-end UI checks, screenshots, and proof videos. | `/skill:agent-browser` |
| `agent-desktop` | Drive a native desktop app through its accessibility tree. | `/skill:agent-desktop` |
| `qlty` | Lint, auto-format, and check complexity, duplication, and code smells. | `/skill:qlty check this branch before I hand it off` |
| `liteparse` | Extract text, tables, or values from PDF, DOCX, PPTX, XLSX, and images locally. | `/skill:liteparse` |
| `show-me` | Explain topics visually with diagrams, code sketches, or focused HTML views. | `/skill:show-me` |
| `technical-documentation` | Write, review, or audit a README, guide, API reference, CLI help text, or release notes. | `/skill:technical-documentation review README.md` |

Atomic bundles these skills with every release, and you can add your own user or project skills. `agent-browser`, `agent-desktop`, `qlty`, and `liteparse` require their external CLIs on your machine. See [Use and organize skills](/skills) for discovery and authoring rules.

### Built-in tools {#built-in-tools}

By default, Atomic provides the model with these core coding tools (see [Built-in tools](/tools) for every input and option):

- **`read`:** Read files, directories, images, archives, URLs, and SQLite databases (using table and row selectors).
- **`bash`:** Run shell commands.
- **`kill`:** Stop background shell or history tasks by task ID.
- **`edit`:** Patch files with exact text replacement.
- **`write`:** Create or overwrite files.
- **`find`:** Find files by glob pattern.
- **`search`:** Search file contents with regular expressions.
- **`ask_user_question`:** Prompt you with structured choices or text questions in the terminal UI.
- **`todo`:** Track file-based todos for multi-step work.
- **`codemode`:** Compose permitted tool calls inside a sandboxed JavaScript runtime. See [Codemode](/codemode).

On native Windows, `powershell` is also enabled when a PowerShell executable is available. Built-in integration tools—including `subagent`, `intercom`, `web_search`, and `fetch_content`—are enabled alongside the coding tools by default. Run `/tools` anytime to list every active tool.

<Note>
Atomic runs in your current working directory and edits files or runs shell commands with your OS permissions. Work inside a Git repository (or use [Worktree snapshots](/worktree-snapshots)) for easy rollback, and review [Security](/security) for trust boundaries.
</Note>

## Troubleshoot your first session

Check these common issues if your first session doesn't behave as expected:

- **Atomic gives generic answers instead of reading your repo:** Check that you started `atomic` inside the repository directory (`pwd`), not your home directory. Exit, `cd` into the repository, and run `atomic` again.
- **Session doesn't appear in `atomic -r`:** Confirm you didn't pass `--no-session` and that you ran `atomic -r` from the same folder (or press `Tab` inside `/resume` to show sessions across all folders).

## Next steps

Continue to [Add project instructions](/getting-started/project-instructions).
