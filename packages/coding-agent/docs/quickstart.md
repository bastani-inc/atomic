---
title: "Quickstart"
sidebarTitle: "Quickstart"
description: "Install Atomic, connect a model provider, run your first session, and add project instructions."
---

Use this guide to install and configure Atomic. When you complete it, Atomic is installed and connected to a model provider. Atomic has also done a task in your repository and reads your project instructions.

For all install options, see [Install Atomic](/getting-started/installation). For programmatic use or CI, see [Run Atomic non-interactively](/guides/non-interactive).

## Before you begin

Make sure that you have these items:

- **macOS, Linux, or Windows Subsystem for Linux (WSL):** `curl` and `tar` in your shell.
- **Windows:** PowerShell.
- **A model provider:** a subscription or account that `/login` supports, a provider API key, or a local `llama.cpp` server.

## Install and run your first task

<Steps>
  <Step title="Install Atomic with the native installer">
    Run the command for your operating system. On WSL, run the macOS, Linux, and WSL command in your WSL terminal:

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

    To make sure that `atomic` is on your `PATH`, open a new terminal and run this command:

    ```bash
    atomic --version
    ```

    The command shows the installed Atomic version.

    If you installed Atomic with npm, pnpm, or Bun before, [switch to the native installer](/getting-started/installation#switch-to-the-native-installer). If you must use a package manager, see [Advanced installation options](/getting-started/installation#advanced-installation-options).
  </Step>

  <Step title="Sign in to a model provider">
    Use one of these methods to connect a model provider:

    <Tabs>
      <Tab title="Interactive /login">
        Start Atomic:

        ```bash
        atomic
        ```

        At the Atomic prompt, run this command:

        ```text
        /login
        ```

        Select a subscription, an account, or an API key provider.
      </Tab>
      <Tab title="Shell login">
        To sign in without an interactive session, run this command. If you connect through SSH, add `--no-browser`:

        ```bash
        atomic auth login anthropic
        ```
      </Tab>
      <Tab title="API key">
        Before you start Atomic, export an API key:

        ```bash
        export ANTHROPIC_API_KEY="API_KEY"
        atomic
        ```

        Replace the following:

        - `API_KEY`: your Anthropic API key.
      </Tab>
    </Tabs>

    For all sign-in methods and the commands that check them, see [Authenticate a provider](/getting-started/authentication).
  </Step>

  <Step title="Run a task in your repository">
    Start Atomic in your project directory:

    ```bash
    cd PROJECT_DIR
    atomic
    ```

    Replace the following:

    - `PROJECT_DIR`: the path to your repository.

    After a new install, Atomic first shows a setup screen with two steps. In the first step, you select a theme. In the second step, you select your analytics preference. Then the prompt appears.

    Ask Atomic to examine the repository:

    ```text
    List the top-level directories in this repository and explain what each one holds.
    ```

    Make sure that the answer lists real directories from your repository. Then try these features:

    - To examine background subagents and shells, run `/tasks`.
    - To run a reusable skill directly, run `/skill:SKILL_NAME`, for example `/skill:tdd`. For more information, see [Top skills to invoke directly](/getting-started/first-session#top-skills-to-invoke-directly).
    - To divide independent work among subagents, ask Atomic to do it. For more information, see [Delegate a larger task](/getting-started/first-session#delegate-a-larger-task).

    For the full walkthrough, see [Run your first session](/getting-started/first-session). For the list of tools, see [Built-in tools](/getting-started/first-session#built-in-tools).
  </Step>

  <Step title="Add project instructions">
    In your repository root, make an `AGENTS.md` file. Write your build commands, test commands, and coding conventions in this file.

    To load your changes immediately, run `/reload`.

    For the file precedence rules and system prompt overrides, see [Add project instructions](/getting-started/project-instructions).
  </Step>
</Steps>

## Try everyday workflows

After your first task is complete, try these shortcuts and commands.

### Reference files and images

To find project files, type `@` in the editor. The editor shows fuzzy-search results. From the shell, you can also give `@file` arguments:

```bash
atomic @README.md "Summarize this"
atomic @src/app.ts @src/app.test.ts "Review these together"
```

To paste an image into the editor, use the key for your platform:

- **macOS:** `Cmd+V`.
- **Linux, and tmux on macOS:** `Ctrl+V`.
- **Windows and WSL:** `Alt+V` or `Ctrl+V`.

You can also drag images into terminals that support it.

### Run shell commands

To run a shell command, start the line with one of these prefixes:

- `!`: Atomic runs the command and adds its output to the conversation.
- `!!`: Atomic runs the command on your machine and does not send its output to the model.

This example runs the tests and adds the output to the conversation:

```text
!npm test
```

### Change models and thinking levels

To change the model or the reasoning depth during a session, use these commands and shortcuts:

- `/model` or `Ctrl+L`: opens the model picker. On reasoning models, `←` and `→` change the thinking effort.
- `Shift+Tab`: goes to the next thinking level.
- `Ctrl+P`: goes to the next scoped model.
- `Shift+Ctrl+P`: goes to the previous scoped model. On Windows and WSL, use `Alt+P`.

### Continue or branch a session

Atomic saves sessions automatically for each working directory. To resume or organize sessions from the shell, use these commands:

```bash
atomic -c                       # Continue the most recent session
atomic -r                       # Pick from saved sessions
atomic --name "my task"         # Set a display name at startup
atomic --session SESSION_ID     # Open by exact ID or unique 8-hex prefix
atomic --import EXPORT_FILE     # Import an exported .jsonl session
```

Replace the following:

- `SESSION_ID`: an exact session ID, or a unique prefix of 8 hexadecimal characters.
- `EXPORT_FILE`: the path to an exported `.jsonl` session file.

In interactive mode, use `/resume`, `/new`, `/tree`, `/fork`, and `/clone`. For more information, see [Manage sessions](/sessions).

### Run one-shot commands

For a one-shot prompt, use `-p` (`--print`). You can also send input to `atomic` through a pipe. If stdin or stdout is not a terminal (TTY), Atomic uses print mode automatically:

```bash
atomic -p "Summarize this codebase"
cat README.md | atomic -p "Summarize this text"
atomic -p @screenshot.png "What's in this image?"
```

For a JSON event stream, use `--mode json`. To control Atomic through stdin and stdout, use `--mode rpc`. For more information, see [Run Atomic non-interactively](/guides/non-interactive).

## Troubleshoot setup issues

If a problem occurs on your first run, examine these frequent causes:

- **`atomic: command not found` after the install:** Open a new terminal, or run the `PATH` command that the installer showed. On macOS and Linux, the default launcher is `~/.local/bin/atomic`.
- **The `/model` list is empty:** Make sure that you completed `/login`, or exported the provider's API key in the same shell. To make sure that the credentials are ready, run `atomic auth check --provider PROVIDER_ID`. Replace `PROVIDER_ID` with a provider such as `anthropic` or `openai`.
- **Atomic ignores the project `AGENTS.md`:** Atomic does not load repository instructions until you trust the project. In Atomic, run `/trust`. In non-interactive runs, add `--approve` (`-a`). For more information, see [Security](/security).

## Next steps

<Columns cols={2}>
  <Card title="How Atomic works" href="/how-atomic-works">
    Learn about turns, context assembly, compaction, and project trust.
  </Card>
  <Card title="Use interactive mode" href="/usage">
    Learn editor shortcuts, message queues, typing during startup, and prompt history search.
  </Card>
  <Card title="Choose a model" href="/models/choose-a-model">
    Compare subscriptions, API keys, local llama.cpp models, and scoped model cycling.
  </Card>
  <Card title="Manage context and compaction" href="/compaction">
    Keep long sessions in budget with memory compaction or custom remote compactors.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Give independent work to background subagents, coordinate with Intercom, and verify the results.
  </Card>
  <Card title="Security" href="/security">
    Before you run untrusted code, read about project trust, OS tool permissions, and container isolation.
  </Card>
</Columns>

For more topics, see these pages:

- [Slash commands](/slash-commands)
- [Custom compaction models](/compaction/custom-compactors)
- [Worktree snapshots](/worktree-snapshots)
- [Resume on any machine](/guides/resume-on-any-machine)
- [Session storage](/storage)
- [MCP servers](/mcp-servers)
- [CLI reference](/reference/cli)
- [Platform setup](/reference#platform-setup): [Windows](/windows), [Terminal setup](/terminal-setup), [tmux](/tmux), [Herdr](/herdr), and [Shell aliases](/shell-aliases)
