---
title: "Verify changes with evidence"
sidebarTitle: "Verify changes"
description: "Choose real checks for code, terminal, browser, and desktop changes, capture reproducible evidence, and attach it to pull requests."
---

Use this guide to pick checks that prove your change actually works, capture reproducible before-and-after evidence across CLI, terminal, browser, and desktop interfaces, and attach media safely to pull requests. For installing and operating automation tools (`agent-desktop`, `agent-browser`, Herdr, and `tmux`), see [Automate apps, browsers, and terminals](/computer-use).

Good verification exercises the exact behavior that changed. A unit test and its output might be enough for a library fix; when a change affects what people observe or interact with, test that interaction directly. Screen recordings help when motion or timing matters, though they never replace required automated tests.

## Choose checks that answer the question

Start with the project's required tests, build, typecheck, and lint. Then ask what could still fail even if all of those pass. The following table matches each kind of change to the check and evidence that proves it:

| Change | Useful check | Evidence to keep |
| --- | --- | --- |
| API, CLI, or library | Run the affected entry point with a representative input plus a failing or boundary case. | Exact command, exit status, expected output, and actual output. |
| Terminal interface | Send real keystrokes in a real terminal at the affected dimensions. | Before and after pane contents, focus or cursor state if relevant, and exit status. |
| Browser or desktop UI | Exercise the visible action and verify the resulting state—ideally after reopening or reloading. | Accessibility snapshot, screenshot, and the checked postcondition. |
| Documentation | Follow the instructions from the stated starting point, run examples, and check links and anchors. | Which example ran, the outcome, and any prerequisites. |

<Tip>
Past sessions, commits, and pull requests can suggest useful checks, but they never prove the current revision works. Always re-verify against your current candidate.
</Tip>

## Define a reproducible scenario

Write down the exact setup, trigger, and observable check so anyone reviewing your change can verify the same result.

### Before you begin

Confirm the following before capturing evidence:

- You have a clean, non-production test fixture and a dedicated session (terminal pane, browser `--session`, or test profile).
- Required repository tests, build, typecheck, and lint commands are known and runnable on your candidate revision.

### Record and run the scenario

Follow these four steps so anyone reviewing your change can reproduce what you tested:

<Steps>
  <Step title="Record the revision and environment">
    Note the tested commit or artifact (including local changes), OS, app version, terminal size or browser, and starting fixture. Use non-production data and a dedicated session.
  </Step>
  <Step title="State the action and postcondition up front">
    Write down what proves success before acting—for example, "With notifications off, turn them on, click **Save**, reopen **Settings**, and confirm notifications stay on." A successful click alone doesn't prove persistence.
  </Step>
  <Step title="Wait for observable state and preserve failures">
    Wait for an observable condition with a deadline rather than a fixed sleep, and save failing output before cleaning up.
  </Step>
  <Step title="Rerun and label before-and-after evidence">
    After a fix, rerun the affected checks against the updated revision and label before and after files clearly so reviewers know which revision produced each capture.
  </Step>
</Steps>

## Capture evidence for each surface

Match your capture method to the interface that changed—terminal, browser, or native desktop.

### Terminal changes

Use Herdr when explicitly requested inside a Herdr-managed pane; otherwise use a dedicated `tmux` session (macOS/Linux) or native `psmux` (Windows). See [Terminal automation with Herdr](/computer-use#terminal-automation-with-herdr) for setup and commands.

Set the relevant terminal dimensions, send real keystrokes, wait for a fresh result, and capture the pane before leaving the alternate screen. For a shortcut change, capture selection before and after pressing it and confirm which item opened. An idle indicator or successful `send-keys` call isn't proof. A browser rendering terminal text isn't terminal user interface (TUI) evidence, and Windows Subsystem for Linux (WSL) isn't native Windows terminal coverage.

### Browser changes

Use [`agent-browser`](/computer-use#browser-automation-with-agent-browser) for supported browsers, Electron apps, and other Chrome DevTools Protocol targets. Inspect a fresh snapshot, perform the action, and verify the resulting Document Object Model (DOM) or saved state.

Capture an accessibility snapshot and a screenshot for layout verification:

```bash
agent-browser --session pr-check snapshot > after.yaml
agent-browser --session pr-check screenshot after.png
```

For motion or multi-step transitions, run `agent-browser --session pr-check record start flow.webm` before the steps and `agent-browser --session pr-check record stop` afterward, then open the recording to confirm the final state is visible.

**Mobile Safari and native mobile apps.** Run `agent-browser -p ios` against a real iOS Simulator for Mobile Safari (`set device` in Chromium changes viewport size, not the WebKit engine), and record video with `xcrun simctl`. For native mobile apps, use device or emulator tooling such as XCUITest or UI Automator instead of browser captures.

### Native desktop changes

Use [`agent-desktop`](/computer-use#desktop-automation-with-agent-desktop) in a dedicated graphical session after confirming readiness with `agent-desktop status`. Observe the app, act on a ref from that snapshot, wait for the postcondition with a timeout, and read it back.

Keep the snapshot, action, and wait outputs alongside before and after screenshots. If a desktop snapshot is incomplete, capture a fresh snapshot before acting. After a timeout on a click or save, inspect the app and saved files before retrying because the action might already have landed. Approve OS consent dialogs yourself; Atomic pauses rather than clicking through system permission prompts.

## Run static analysis and linting with `qlty`

[`qlty`](https://qlty.sh) coordinates repository linters, formatters, and built-in static analysis (Atomic ships a bundled `qlty` skill; see [Skills](/skills)). Project scripts and continuous integration (CI) checks remain authoritative—use `qlty` alongside them rather than replacing repository tooling. Follow these guidelines when running `qlty`:

- **Install.** On macOS and Linux, inspect the installer and run `curl https://qlty.sh | sh` (installs to `~/.qlty/bin`; override with `QLTY_NO_MODIFY_PATH=1` or `QLTY_INSTALL_BIN_PATH`). If you verify release attestations before installing, use `gh` 2.67.0 or newer so missing attestations are rejected.
- **Run scoped checks.** `qlty check` and `qlty fmt` inspect changed files by default. Pass `--all` for the whole repository, `--upstream origin/main` to compare against a branch, or `--filter` and `--skip` with plugin names (or `plugin:rule` on `check`) to narrow scope. Built-in `qlty metrics` and `qlty smells` run offline after installation:

```bash
qlty check
qlty check --upstream origin/main
qlty metrics --functions FILE_PATH
qlty smells FILE_PATH
```

Replace the following:

- `FILE_PATH`: The path to the source file to inspect (for example `src/auth/login.ts`).

- **Config and offline use.** Keep an existing `.qlty/qlty.toml` intact rather than re-initializing over it or adding competing formatters during a read-only review. If config changes are in scope and no `.qlty/qlty.toml` exists, run `qlty init --no` and review the generated file. Cached plugins and built-in metrics work offline, while uncached plugins require network downloads. Valid TOML doesn't prove a linter ran—record which checks ran and flag any required check that stayed blocked.

## Verify delegated work

When delegating verification to [subagents](/subagents), give them the same scenario and acceptance criteria you want checked directly. Require the tested revision, exact commands, observed results, and saved artifact paths.

After a subagent finishes, inspect its evidence or rerun key checks directly in [codemode](/codemode). A task confirmation, filename, or agreement between reviewers never replaces an actual check result. Fix real failures and rerun against the updated revision before accepting the change. Approving a change stays separate from permission to publish it, which Atomic confirms explicitly (for example with [`ask_user_question`](/tools#ask_user_question)).

Before switching from delegated verification to direct execution in your main session, finish or stop running subagents and inspect modified files and background tasks so you don't repeat conflicting commands.

## Report unavailable tools or environments

Check installed tools and cached runtimes first, and install missing dependencies only when permitted. When setup is blocked, report three facts clearly:

- The missing prerequisite and exact error or restriction
- The narrower checks that ran and passed
- What still requires the target environment

For example, a passing headless-browser test doesn't verify a native file dialog. Report skipped or simulated scenarios clearly instead of counting them as full-platform passes.

## Include evidence in a pull request

State the tested revision and environment, actions taken, expected and actual outcomes, checks run, and coverage limits. Place each screenshot or clip next to the scenario it proves, with reproduction steps alongside it. Label local-only artifacts clearly because reviewers can't open paths on your machine.

<Warning>
**Review captures before uploading.** Local capture doesn't authorize publication. Upload evidence only to an authorized repository after checking and redacting personal data, credentials, private source, and unrelated windows.
</Warning>

### Attach media with GitHub CLI

On a supported GitHub host, verify `gh --version` (`gh` 2.99.0 or newer) and `gh pr create --help` for [GitHub CLI attachment support](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli), then attach media directly to your pull request:

```bash
gh pr create --title "Fix settings save" --body-file body.md \
  --attach 'before.png#Settings before saving' \
  --attach 'after.png#Settings after reopening' \
  --attach flow.webm
```

Use a single line or PowerShell line-continuation syntax on Windows. To add evidence to an existing pull request, use `gh pr edit` or an authorized `gh pr comment` with `--body-file` and `--attach`. The `#text` suffix sets image alt text (omit it for video).

Confirm that the hosted links render by reading back the pull request or comment before reporting an upload. If the CLI, host, permissions, or file size prevent attachment, keep the artifacts local, explain the limitation, and use the manual GitHub upload path instead of uploading to an unrelated service.

## Next steps

<Columns cols={2}>
  <Card title="Automate apps and browsers" href="/computer-use">
    Set up and safely operate `agent-desktop`, `agent-browser`, Herdr, and `tmux`.
  </Card>
  <Card title="Run subagents" href="/subagents">
    Delegate bounded implementation and verification tasks to isolated contexts.
  </Card>
  <Card title="Codemode" href="/codemode">
    Run quick JavaScript verification scripts directly from your main session.
  </Card>
  <Card title="Skills" href="/skills">
    Use bundled skills such as `qlty`, `tmux`, and `herdr`, or author reusable check scripts.
  </Card>
</Columns>
