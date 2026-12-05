# Plan mode extension

An example Atomic extension that adds a read-only exploration mode for analyzing a codebase and building a step-by-step plan before editing files.

## Features

The extension adds the following capabilities:

- **Read-only tool set:** Restricts active tools in plan mode to `read`, `bash`, `grep`, `find`, `ls`, and `questionnaire`. Note that `grep` and `questionnaire` aren't Atomic built-in tools (Atomic's built-ins are `search` and `ask_user_question`; `questionnaire` comes from `examples/extensions/questionnaire.ts`), so unless you also load those tools, only `read`, `bash`, `find`, and `ls` are active in plan mode.
- **Bash allowlist:** Allows only read-only shell commands while plan mode is on.
- **Plan extraction:** Parses numbered steps from `Plan:` sections in assistant output.
- **Progress widget:** Displays step completion status in the TUI during execution.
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
4. Watch the progress widget update as the agent marks finished steps with `[DONE:n]` markers.

## How it works

### Plan mode (read-only)

- Activates only the read-only tool set (`read`, `bash`, `grep`, `find`, `ls`, `questionnaire`).
- Filters `bash` calls through the read-only allowlist and blocks destructive patterns.
- Guides the agent to analyze and plan without modifying files.

### Execution mode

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
