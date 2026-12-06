# Plan mode extension

An example Atomic extension that adds a read-only exploration mode for analyzing a codebase and building a step-by-step plan before editing files.

## Before you begin

Before you run this extension, confirm you have the following:

- Atomic installed on your `PATH`
- Optional: `examples/extensions/questionnaire.ts` loaded alongside this extension if you want interactive questions inside plan mode

## Features

The extension adds the following capabilities:

- **Read-only tool set:** Restricts active tools in plan mode to `read`, `bash`, `grep`, `find`, `ls`, and `questionnaire`. Because `grep` and `questionnaire` aren't Atomic built-in tools (Atomic's built-ins are `search` and `ask_user_question`; `questionnaire` comes from `examples/extensions/questionnaire.ts`), only `read`, `bash`, `find`, and `ls` are active unless you load those tools too.
- **Bash allowlist:** Allows only read-only shell commands while plan mode is on.
- **Plan extraction:** Parses numbered steps from `Plan:` sections in assistant output.
- **Progress widget:** Displays step completion status in the terminal user interface (TUI) during execution.
- **`[DONE:n]` markers:** Tracks completed steps automatically as the agent executes the plan.
- **Session persistence:** Restores plan mode and step progress when you resume the session.

## Commands and shortcuts

Use the following commands and shortcuts after loading the extension:

- `/plan`: Turn plan mode on or off.
- `/todos`: Show the current plan step list.
- `Ctrl+Alt+P`: Turn plan mode on or off.

## Run plan mode

1. Start Atomic with the extension loaded (add `--plan` to start directly in plan mode):

   ```bash
   atomic --extension ./examples/extensions/plan-mode --plan
   ```

2. Ask the agent to explore the code and produce a numbered plan under a `Plan:` heading:

   ```text
   Plan:
   1. First step description
   2. Second step description
   3. Third step description
   ```

3. When prompted after the plan appears, choose **Execute the plan** to switch to execution mode.
4. Confirm that the progress widget updates as the agent marks finished steps with `[DONE:n]` markers.

## How it works

The extension switches between read-only planning mode and normal execution mode as you approve a plan.

### Plan mode (read-only)

While plan mode is active, the extension enforces these constraints:

- Activates only the read-only tool set (`read`, `bash`, `grep`, `find`, `ls`, `questionnaire`).
- Filters `bash` calls through the read-only allowlist and blocks destructive patterns.
- Guides the agent to analyze and plan without modifying files.

### Execution mode

After you approve a plan, execution mode performs these actions:

- Restores standard editing tools (`read`, `bash`, `edit`, `write`).
- Tracks completion as the agent emits `[DONE:n]` markers for each step.
- Updates the footer status and progress widget after each turn.

### Command allowlist

In plan mode, `bash` commands must match the safe allowlist and avoid destructive patterns. Examples of allowed commands include:

- File inspection: `cat`, `head`, `tail`, `less`, `more`, `bat`
- Search: `grep`, `find`, `rg`, `fd`, `jq`, `sed -n`, `awk`
- Directory listing: `ls`, `pwd`, `tree`, `eza`
- Git read operations: `git status`, `git log`, `git diff`, `git show`, `git branch`, `git ls-*`
- Package inspection: `npm list`, `npm outdated`, `npm audit`, `yarn list`, `yarn info`
- System info: `uname`, `whoami`, `date`, `uptime`, `ps`, `df`, `du`

Examples of blocked commands include:

- File changes and redirects: `rm`, `mv`, `cp`, `mkdir`, `touch`, `>`, `>>`
- Git writes: `git add`, `git commit`, `git push`, `git checkout`, `git reset`
- Package installation: `npm install`, `yarn add`, `pnpm add`, `pip install`
- Privileged and control commands: `sudo`, `su`, `kill`, `reboot`, `shutdown`
- Interactive editors: `vim`, `nano`, `emacs`, `code`
