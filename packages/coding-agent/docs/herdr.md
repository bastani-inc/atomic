---
title: "Run Atomic in Herdr"
sidebarTitle: "Run in Herdr"
description: "Use Atomic's built-in Herdr status indicators, automatic session restore, troubleshooting steps, and privacy controls."
---

For developers running Atomic inside [Herdr](https://herdr.dev) panes, this guide explains how Atomic reports live status indicators, restores sessions after Herdr restarts, and protects session privacy. Atomic integrates automatically when launched inside a Herdr pane—no extra extension is needed, and the pane identifies the agent as `atomic`. For interactive terminal automation, pane isolation, and fallbacks, see [Computer use](/computer-use#terminal-automation-with-herdr); to control Herdr panes, tabs, workspaces, and worktrees from inside a Herdr pane (`HERDR_ENV=1`), invoke `/skill:herdr` ([Bundled skills](/skills#bundled-skills)).

## Before you begin

Before you run Atomic in Herdr, confirm your Herdr version:

- Install Herdr 0.8.2 or newer for status indicators.
- Install Herdr 0.9.2 or newer if you want automatic session restore after Herdr restarts.

## Set up Herdr integration {#setup}

Herdr sets the pane environment variables automatically, so you don't need to configure Atomic manually:

1. Open a pane inside Herdr.
2. Start `atomic` interactively in that pane.
3. Confirm that Herdr tracks the pane as `atomic`: check the pane status indicator or run `herdr agent list` and confirm `atomic` appears for the pane.

Keep the following behavior details in mind:

- Status reporting runs only in interactive Atomic sessions; it stays off outside Herdr and in print, JSON, and remote procedure call (RPC) modes.
- Reporting stays active even when you pass `--no-extensions` (`-ne`) or `--no-builtin-extensions`; only setting `herdr.enabled: false` turns it off.
- Inside Herdr panes (`TERM_PROGRAM=herdr`), Atomic automatically enables Kitty inline images and clickable Operating System Command (OSC) 8 hyperlinks.

## Status indicators

The following table describes each status Herdr shows for an Atomic pane:

| Status | Meaning |
| --- | --- |
| Working | Atomic, a subagent, or a background shell command is running. |
| Blocked | Work needs your input or approval, and no independent background work is running. |
| Idle / Done | No work is running. Herdr might show a newly finished turn as Done. |

Quiet periods such as provider waits, retries, and tool execution still count as Working, and active background work keeps the pane Working after Atomic finishes its response. Opening [`/tasks`](/background-tasks) or [`/agents`](/subagents) doesn't mark the pane Blocked, and neither does a [subagent](/subagents) asking its supervisor for guidance. Check `/tasks` for pass or fail outcomes; the pane status shows activity, not a verdict.

<Note>
All Blocked states report the fixed message `"Waiting for approval"`, even for non-approval questions or prompts. Unlike [OSC 7501 program status](/terminal-setup#program-status), Herdr also reports [project trust](/security) prompts (`/trust` or resumed-folder trust) as Blocked when no background tasks are running.
</Note>

## Restore after a Herdr restart

With Herdr 0.9.2 or newer, Atomic also reports a resume command so Herdr can reopen the same conversation in the pane after a Herdr server restart (see [Sessions](/sessions) and [Storage](/storage)). Atomic doesn't restart panes itself. To disable automatic agent restore in Herdr, set `[session] resume_agents_on_restore = false` in Herdr's config.

Atomic formats and manages the resume command as follows:

- **Local SQLite sessions (default):** Reports `atomic --session-store DB_PATH --session SESSION_ID` (plus `--session-prefix PREFIX` when a table prefix is configured).
- **JSON Lines (JSONL) directory sessions:** Reports `atomic --session-dir SESSION_DIR --session SESSION_ID`. Session IDs ending in `.jsonl` still use `--session SESSION_ID`.
- **Other persisted session storage (such as PostgreSQL):** Reports `atomic --session SESSION_ID`.
- **Switching sessions:** Running `/new`, `/resume`, `/fork`, or `/clone` updates the pane to the new session's ID and resume command.
- **Unsaved sessions:** Sessions started with `--no-session` report status without a resume command. For a fresh persisted session, Atomic reports the resume command right away, though reopening succeeds only after the first entry is saved.
- **Quit versus stop signals:** Quitting Atomic yourself (`Ctrl+D`, `Ctrl+C` twice, `/quit`, or `/exit`) clears the resume command so Herdr doesn't reopen the pane. When Herdr or the OS stops Atomic with `SIGTERM`, `SIGHUP`, or a Windows console close or sign-out, the resume command stays registered for restore.
- **Resume-command safety checks:** If the resume command is unusually long or contains a single quote (`'`) or control character in any argument (such as a session path), Atomic omits the resume command while continuing to report live status.
- **Older Herdr versions:** Herdr 0.8.2 through 0.9.1 show status indicators without session restore.

## Disable the integration

Atomic enables Herdr reporting by default, and disabling it also disables resume-command reporting. To turn it off, add the following to `~/.atomic/agent/settings.json` or trusted project `.atomic/settings.json`, then run `/reload` or restart Atomic:

```json
{
  "herdr": {
    "enabled": false
  }
}
```

Running `/reload` after setting `herdr.enabled` to `false` releases the pane registration cleanly and clears the resume command. Project settings follow normal [settings precedence](/settings).

## Privacy

Atomic sends only status, generic attention messages, the parent session ID and local session path, and the resume command (`atomic`, `--session SESSION_ID`, and any `--session-store`, `--session-prefix`, or `--session-dir` flags) to the local Herdr server. Atomic never sends prompt text, tool arguments, or transcripts.

## Troubleshoot Herdr {#troubleshooting}

Use the following checks if Atomic doesn't appear in Herdr or status stops updating:

- **Missing status indicator:** Confirm that you launched Atomic inside a Herdr pane (not an external terminal), Herdr is running, and `herdr.enabled` isn't `false`.
- **Legacy Herdr extension conflicts:** Inside a Herdr pane, Atomic's built-in reporter supersedes Herdr's legacy file integration and skips `herdr-agent-state.ts` and `herdr-agent-state.js` automatically (outside a Herdr pane, those files load normally). If you installed a separate `herdr-atomic-reporter` extension, remove or disable one of the two reporters to prevent flickering status updates.
- **Custom launcher environment variables:** Supply `HERDR_ENV=1` along with non-empty `HERDR_BIN_PATH`, `HERDR_PANE_ID`, and `HERDR_SOCKET_PATH` values. See [Herdr's integration guide](https://herdr.dev/docs/integrations/#integrate-your-own-agent).
- **Stale status updates:** Status calls time out quickly, never interrupt the agent, and log each error category at most once per session (to stderr, or in an interactive session to the [debug log](/development#debugging) while debug mode is on). Reloading or compacting a session keeps Atomic registered while enabled; if status stops updating, check Herdr's connection and run `/reload` (Atomic doesn't poll to reconnect).

## Next steps

Continue with Herdr automation and session management:

- [Computer use](/computer-use#terminal-automation-with-herdr): use `/skill:herdr` to automate panes and commands.
- [Sessions](/sessions) and [Storage](/storage): manage persisted sessions restored by Herdr.
