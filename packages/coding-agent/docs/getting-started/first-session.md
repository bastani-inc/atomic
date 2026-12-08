---
title: "Run your first session"
sidebarTitle: "Run your first session"
description: "Complete first-time setup, finish a real task in your repository, verify the saved session, and explore built-in tools and skills."
---

Use this walkthrough to complete the first-time setup and do a small task in a repository. Then make sure that Atomic saved your session, and try the built-in tools and skills.

## Before you begin

Complete [Authenticate a provider](/getting-started/authentication). Atomic must have at least one model provider that works.

## Start Atomic and complete first-time setup

Start Atomic in a project repository:

```bash
cd PROJECT_DIR
atomic
```

Replace the following:

- `PROJECT_DIR`: the path to your repository.

### First-time setup

Atomic shows the first-time setup screen before the editor when two conditions are true:

- You use the default `~/.atomic/agent/` directory.
- `~/.atomic/agent/settings.json` does not exist.

The setup screen has two steps:

1. **Select a theme:** Select **Dark**, **Light**, or **System (matches your terminal colors)**. Atomic selects the option that matches the terminal appearance that it found. When you move through the list, the theme changes immediately.
2. **Select an analytics preference:** Select **Share anonymous usage data** or **Don't share** (the default). Atomic stores your choice in `~/.atomic/agent/settings.json`. If you share, Atomic also stores a random local tracking ID. If you share, it also sends one anonymous [version ping](/settings#telemetry-and-update-checks) after an install or an update.

   If you share, Atomic also tells model providers such as OpenRouter that requests come from Atomic. Atomic sends no other analytics data. To change this choice later, edit `enableAnalytics` in `~/.atomic/agent/settings.json`.

To use the setup screen, use these keys:

- `↑` and `↓`, or `j` and `k`: move between choices.
- `Enter`: go to the next step, or complete the setup.
- `Esc` or `Ctrl+C`: skip the setup. Atomic does not write `settings.json`.

### Your first prompt

After the setup, Atomic shows a short welcome overview above the input box. This overview appears only one time, in a new empty session that you started with no CLI prompt. Later sessions do not show the setup or the welcome overview.

Type a request to start work. To connect a different provider, run `/login`. To see the available subagents, run `/agents`.

## Run a task and verify the saved session

<Steps>
  <Step title="Ask Atomic to examine your repository">
    Send a small prompt about a repository that you know:

    ```text
    List the top-level directories in this repository and explain what each one holds.
    ```

    Atomic streams its answer. During the answer, it calls tools such as `read`, `find`, or `bash`. Then it gives a summary of the directories in your checkout.
  </Step>
  <Step title="Make sure that your session is saved">
    To exit Atomic, run `/exit`. Then, in the same directory, open the session picker:

    ```bash
    atomic -r
    ```

    Make sure that your completed session is at the top of the list. To open it again, press `Enter`. Next time, you can run `atomic -c` to continue your most recent session immediately.
  </Step>
</Steps>

## Explore built-in capabilities

After your first session, use subagents, skills, and built-in tools for larger tasks.

### Delegate a larger task {#delegate-a-larger-task}

Ask Atomic to divide independent work among background [subagents](/subagents):

```text
Ask one subagent to trace the retry logic and another to find its tests. Compare their findings and show me any gaps.
```

After you give work to subagents, use these commands to monitor the work or to return to saved work:

- `/tasks`: examine background subagents and shells, read their output, or send them more instructions.
- `/resume`: return to a saved session.

### Top skills to invoke directly {#top-skills-to-invoke-directly}

Skills are reusable procedures. To run a skill, use `/skill:SKILL_NAME`. Replace `SKILL_NAME` with the name of the skill. The following table shows the bundled skills for frequent engineering tasks:

| Skill | When to use | Example |
| --- | --- | --- |
| `research-codebase` | Write a research summary, based on the code, for one subsystem or question. | `/skill:research-codebase how the rate limiter works in src/middleware/` |
| `create-spec` | Make an implementation plan from research. | `/skill:create-spec from research/docs/2026-03-rate-limit.md` |
| `no-comments` | Audit and remove comments that are not necessary, fix workarounds, and encode real constraints. | `/skill:no-comments` |
| `tdd` | Do test-first work on a feature or a bug. | `/skill:tdd` |
| `impeccable` | Critique or improve a web or native frontend UI. | `/skill:impeccable` |
| `agent-browser` | Control a real browser for end-to-end UI checks, screenshots, and proof videos. | `/skill:agent-browser` |
| `agent-desktop` | Control a native desktop app through its accessibility tree. | `/skill:agent-desktop` |
| `qlty` | Lint, format, and check complexity, duplication, and code smells. | `/skill:qlty check this branch before I hand it off` |
| `liteparse` | Extract text, tables, or values from PDF, DOCX, PPTX, XLSX, and image files on your machine. | `/skill:liteparse` |
| `show-me` | Explain a topic visually with diagrams, code sketches, or focused HTML views. | `/skill:show-me` |
| `technical-documentation` | Write, review, or audit a README, a guide, an API reference, CLI help text, or release notes. | `/skill:technical-documentation review README.md` |

Each Atomic release includes these skills. You can also add your own user skills or project skills. `agent-browser`, `agent-desktop`, `qlty`, and `liteparse` need their external CLIs on your machine. For the rules about how Atomic finds skills and how to write them, see [Use and organize skills](/skills).

### Built-in tools {#built-in-tools}

By default, Atomic gives the model these core coding tools. For all inputs and options, see [Built-in tools](/tools).

- **`read`:** Reads files, directories, images, archives, URLs, and SQLite databases. For databases, it uses table and row selectors.
- **`bash`:** Runs shell commands.
- **`kill`:** Stops background shell tasks or history tasks by task ID.
- **`edit`:** Changes files through exact text replacement.
- **`write`:** Creates or overwrites files.
- **`find`:** Finds files by glob pattern.
- **`search`:** Searches file contents with regular expressions.
- **`ask_user_question`:** Asks you questions with structured choices or text in the terminal UI.
- **`todo`:** Keeps a file-based list of todos for multi-step work.
- **`codemode`:** Runs permitted tool calls together in a sandboxed JavaScript runtime. For more information, see [Codemode](/codemode).

On native Windows, Atomic also enables `powershell` when a PowerShell executable is available. By default, Atomic also enables built-in integration tools, for example `subagent`, `intercom`, `web_search`, and `fetch_content`. To list all active tools, run `/tools`.

<Note>
Atomic runs in your current working directory. It edits files and runs shell commands with the permissions of your OS user. Work in a Git repository, or use [Worktree snapshots](/worktree-snapshots), so that you can return to an earlier state. For the trust boundaries, see [Security](/security).
</Note>

## Troubleshoot your first session

If your first session does not work as you expect, examine these frequent problems:

- **Atomic gives general answers and does not read your repository:** Make sure that you started `atomic` in the repository directory, not in your home directory. To see the current directory, run `pwd`. Exit Atomic, go to the repository with `cd`, and run `atomic` again.
- **The session is not in `atomic -r`:** Make sure that you did not use `--no-session`. Also make sure that you ran `atomic -r` from the same folder. To see the sessions from all folders, press `Tab` in `/resume`.

## Next steps

Continue to [Add project instructions](/getting-started/project-instructions).
