---
title: "Quickstart"
sidebarTitle: "Quickstart"
description: "Install Atomic, connect a model provider, run your first session, and add project instructions."
---

This guide takes you from a fresh terminal to a working Atomic setup. By the end, Atomic is installed, connected to a model provider, has completed a task in your repository, and reads your project instructions.

For full install options, see [Install Atomic](/getting-started/installation). For programmatic or CI integration, see [Run Atomic non-interactively](/guides/non-interactive).

## Before you begin

Make sure you have:

- **macOS, Linux, or Windows Subsystem for Linux (WSL):** `curl` and `tar` available in your shell.
- **Windows:** PowerShell.
- **A model provider:** A supported subscription or account login for `/login`, a provider API key, or a local `llama.cpp` server.

## Install and run your first task

<Steps>
  <Step title="Install Atomic with the native installer">
    Run the command for your operating system. On WSL, run the macOS, Linux, and WSL command inside your WSL terminal:

    <Tabs>
      <Tab title="macOS, Linux, WSL">
        ```bash
        curl -fsSL \
          https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh \
          | sh
        ```
      </Tab>
      <Tab title="Windows PowerShell">
        ```powershell
        (irm `
          https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1
        ) | iex
        ```
      </Tab>
    </Tabs>

    Open a new terminal and confirm that `atomic` is on your `PATH`:

    ```bash
    atomic --version
    ```

    The command prints the installed Atomic version.

    If you already installed Atomic with npm, pnpm, or Bun, [switch to the native installer](/getting-started/installation#switch-to-the-native-installer). If you need a package manager, see [Advanced installation options](/getting-started/installation#advanced-installation-options).
  </Step>

  <Step title="Sign in to a model provider">
    Connect a subscription, sign in from your shell, or export an API key:

    <Tabs>
      <Tab title="Interactive /login">
        Start Atomic:

        ```bash
        atomic
        ```

        Then, at the Atomic prompt, run:

        ```text
        /login
        ```

        Choose a subscription, account, or API key provider.
      </Tab>
      <Tab title="Shell login">
        Sign in without opening an interactive session (pass `--no-browser` over SSH):

        ```bash
        atomic auth login anthropic
        ```
      </Tab>
      <Tab title="API key">
        Export an API key before starting Atomic:

        ```bash
        export ANTHROPIC_API_KEY="API_KEY"
        atomic
        ```

        Replace the following:

        - `API_KEY`: your Anthropic API key.
      </Tab>
    </Tabs>

    See [Authenticate a provider](/getting-started/authentication) for all sign-in flows and verification commands.
  </Step>

  <Step title="Run a task in your repository">
    Open your project directory and start Atomic:

    ```bash
    cd PROJECT_DIR
    atomic
    ```

    Replace the following:

    - `PROJECT_DIR`: the path to your repository.

    On a fresh install, Atomic opens a two-step **First-Time Setup** screen (theme and analytics preference) before showing the prompt.

    Ask Atomic to inspect the repository:

    ```text
    List the top-level directories in this repository and explain what each one holds.
    ```

    Confirm that Atomic reads your checkout and lists real directories from your repository. From there, try these features:

    - Run `/tasks` to inspect background subagents and shells.
    - Run `/skill:SKILL_NAME` (for example `/skill:tdd`) to run a reusable skill directly (see [Top skills to invoke directly](/getting-started/first-session#top-skills-to-invoke-directly)).
    - Ask Atomic to split independent work across subagents (see [Delegate a larger task](/getting-started/first-session#delegate-a-larger-task)).

    See [Run your first session](/getting-started/first-session) for the full walkthrough and [Built-in tools](/getting-started/first-session#built-in-tools).
  </Step>

  <Step title="Add project instructions">
    Create an `AGENTS.md` file in your repository root with your build commands, test commands, and coding conventions, then run `/reload` so Atomic picks up your changes right away.

    See [Add project instructions](/getting-started/project-instructions) for file precedence and system prompt overrides.
  </Step>
</Steps>

## Try everyday workflows

After your first task succeeds, try these common shortcuts and commands.

### Reference files and images

Type `@` in the editor to fuzzy-search project files, or pass `@file` arguments from the shell:

```bash
atomic @README.md "Summarize this"
atomic @src/app.ts @src/app.test.ts "Review these together"
```

Paste images into the editor with `Cmd+V` on macOS, `Ctrl+V` on Linux (or inside tmux on macOS), and `Alt+V` or `Ctrl+V` on Windows and WSL. You can also drag images into supported terminals.

### Run shell commands

Start a line with `!` to run a shell command and include its output in the conversation, or `!!` to run it locally without sending its output to the model:

```text
!npm test
```

### Switch models and thinking levels

Use these commands and shortcuts to change models or reasoning depth mid-session:

- `/model` or `Ctrl+L`: open the model picker (`←` and `→` adjust thinking effort on reasoning models).
- `Shift+Tab`: cycle the thinking level.
- `Ctrl+P` and `Shift+Ctrl+P` (`Alt+P` on Windows and WSL): cycle forward or backward through scoped models.

### Continue or branch a session

Atomic saves sessions automatically per working directory. Resume or organize them from the shell:

```bash
atomic -c                       # Continue the most recent session
atomic -r                       # Pick from saved sessions
atomic --name "my task"         # Set a display name at startup
atomic --session SESSION_ID     # Open by exact ID or unique 8-hex prefix
atomic --import EXPORT_FILE     # Import an exported .jsonl session
```

Replace the following:

- `SESSION_ID`: an exact session ID or unique 8-character hexadecimal prefix.
- `EXPORT_FILE`: the path to an exported `.jsonl` session file.

Inside interactive mode, use `/resume`, `/new`, `/tree`, `/fork`, and `/clone`. See [Manage sessions](/sessions).

### Run one-shot commands

Use `-p` (`--print`) for one-shot prompts, or pipe input into `atomic` (non-TTY stdin or stdout enters print mode automatically):

```bash
atomic -p "Summarize this codebase"
cat README.md | atomic -p "Summarize this text"
atomic -p @screenshot.png "What's in this image?"
```

Use `--mode json` for a JSON event stream or `--mode rpc` to drive Atomic over stdin and stdout. See [Run Atomic non-interactively](/guides/non-interactive).

## Troubleshoot setup issues

If something goes wrong on your first run, check these common causes:

- **`atomic: command not found` after installing:** Open a new terminal or run the `PATH` command printed by the installer. On macOS and Linux, the default launcher is `~/.local/bin/atomic`.
- **Empty `/model` list:** Confirm you completed `/login` or exported the provider's API key in the same shell. Run `atomic auth check --provider PROVIDER_ID` (replacing `PROVIDER_ID` with a provider such as `anthropic` or `openai`) to confirm credentials are ready.
- **Project `AGENTS.md` ignored:** Atomic skips repository instructions until you trust the project. Run `/trust` inside Atomic or pass `--approve` (`-a`) in non-interactive runs. See [Security](/security).

## Next steps

<Columns cols={2}>
  <Card title="How Atomic works" href="/how-atomic-works">
    Understand turns, context assembly, compaction, and project trust.
  </Card>
  <Card title="Use interactive mode" href="/usage">
    Learn editor shortcuts, message queueing, startup typing, and prompt history search.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Compare subscriptions, API keys, local llama.cpp models, and scoped model cycling.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions within budget with memory compaction or custom remote compactors.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Delegate independent work to background subagents, coordinate with Intercom, and verify results.
  </Card>
  <Card title="Security" href="/security">
    Review project trust, OS tool permissions, and container isolation before running untrusted code.
  </Card>
</Columns>

Also explore [Slash commands](/slash-commands), [Custom compaction models](/compaction/custom-compactors), [Worktree snapshots](/worktree-snapshots), [Resume on any machine](/guides/resume-on-any-machine), [Session storage](/storage), [MCP servers](/mcp-servers), [CLI reference](/reference/cli), and [Platform setup](/reference#platform-setup) ([Windows](/windows), [Terminal setup](/terminal-setup), [tmux](/tmux), [Herdr](/herdr), [Shell aliases](/shell-aliases)).
