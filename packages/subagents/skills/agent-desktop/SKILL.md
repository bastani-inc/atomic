---
allowed-tools: Bash(agent-desktop:*), Bash(npx agent-desktop:*)
description: Operate native desktop applications on macOS, Windows and Linux through accessibility trees with the agent-desktop CLI. Use when an AI agent must see or act on a desktop GUI, such as clicking buttons, filling forms, reading UI state, navigating menus, toggling checkboxes, scrolling, dragging, typing text, pressing shortcuts, taking screenshots, managing windows, using the clipboard, launching or closing apps, handling OS dialogs and permission prompts, or reading notifications. Triggers include requests to "operate the desktop", "computer use", "click a button in an app", "fill a native form", "read the UI", "open an app", "snapshot an app" or any native desktop GUI task. For websites and web apps use agent-browser instead.
hidden: true
metadata:
    github-path: skills/agent-desktop
    github-ref: refs/tags/v1.4.1
    github-repo: https://github.com/vercel-labs/agent-desktop
    github-tree-sha: d5da0edf6bb0d213fc79dc4aaf25f1f99dd7b862
name: agent-desktop
---

# agent-desktop

## Critical: headless only by default

Every operation runs headless, which is the default. Add `--headed` only when the user explicitly asked for a visible, foreground, or physical operation. Some operations exist only in headed mode and return `POLICY_DENIED` headless. Then stop and tell the user which operation needs headed mode. Never add `--headed` on your own; never switch to headed mode to recover from a headless failure, even if an error suggestion proposes it.

`close-app --force` discards unsaved work. Use it only when the user accepts losing unsaved work.
A recovery suggestion or a fresh-launch requirement does not supply that consent.

## Install and permissions

If `agent-desktop` is not on `PATH`, make one bounded attempt to install it: `npm install -g agent-desktop` (Node 18 or later; macOS 13+, Windows 10 1809+ or Ubuntu 24.04+, on x64 or arm64), then `agent-desktop version`. If npm blocks install scripts, approve them (`npm install-scripts approve agent-desktop` on npm 12, `npm install -g agent-desktop --allow-scripts=agent-desktop` on npm 11) so each call does not start Node first. Report what the install did. If it fails, report the command and the error instead of switching to another tool. Atomic bundles this skill, so do not run `npx skills add` for it.

`agent-desktop status` is the readiness check. Let the user grant OS permissions: on macOS, ask before running `agent-desktop permissions --guide`, which opens System Settings with a guide panel. Never script around a consent dialog.

Run `agent-desktop sandbox install` or `agent-desktop sandbox create` only when the user explicitly asks for a sandbox: they build a local VM host and can download a multi-gigabyte macOS image. Ask first otherwise.

For web pages use `agent-browser`. For the web contents of a Chromium or Electron app you launch, `agent-desktop launch <app> --cdp` opens a debugging port that `agent-browser connect <port>` drives.

## First run

Run `agent-desktop status` to check permissions and `supported_surfaces`.
If `state_root_privacy.ok` is false, tell the user the path and the fix that `status` reports;
do not change permissions or delete saved state on your own.
If setup blocks the task, read `agent-desktop skills get platform`:

- macOS needs Accessibility permission for the launching app, plus Screen Recording for capture.
- Windows needs an interactive desktop session and sufficient integrity for the target.
- Linux needs the target's desktop session and a reachable AT-SPI accessibility bus.

Use `agent-desktop <command> --help` for syntax, and `agent-desktop version` to match the binary to the skill.
Permission requests run in a bounded isolated helper. Ask the user before opening
permission prompts or a visible setup guide.

## Observe, act, verify

1. Observe with `agent-desktop snapshot -i --app "<app>"`. In a large window,
   take a skeleton and drill the relevant container with `--root`.
   Omit `-i` when you need static labels to distinguish rows.
2. Act on a qualified ref from that observation. Prefer a semantic ref action
   over coordinates, and `check` or `uncheck` over `toggle` or `click`: they verify the state.
3. Verify the requested outcome with an independent read: a fresh snapshot
   or a condition-based `wait`. Wait with `wait`, never a fixed sleep
   or a duration-only wait. A field value alone does not prove an application
   committed a change or saved a file.
4. On an error, branch on `error.code` and `error.disposition`, retry only when
   `disposition.retry` is `safe`, and follow `recovery.strategy`.
   Recovery guidance never overrides the headless rule.

`get` can fall back to saved values, names, bounds, or states, and `is` can use saved states.
Only `get` bounds report `live`; use a fresh snapshot for post-action proof.

Fast path: one observation, then one call per step. These forms cover most tasks;
replace `<...>` with values from real output and use `--help` only for anything else.

```bash
agent-desktop launch <program>                 # data.window means a window is ready; without it, wait --window
agent-desktop snapshot -i --app "<app>"        # interactive elements with refs
agent-desktop find --app "<app>" --role button --name "<label>"   # matching elements with refs, no full tree
agent-desktop click '@s8f3k2p9:e12' --wait-for "<role>:<text>"   # act, then return the snapshot showing the result
agent-desktop set-value '@s8f3k2p9:e4' "<text>"  # replaces the whole value; the headless route
agent-desktop type '@s8f3k2p9:e4' "<text>"       # inserts text at the caret and keeps the rest
agent-desktop get '@s8f3k2p9:e4' --property value
agent-desktop close-app "<app>"                # a save prompt keeps the app open; see --force below
```

On Windows, `type` and `press` don't choose which control in a window gets their keys. A `type` fails with "Target element lost focus before physical input delivery" unless its element already has keyboard focus. A `press` sends its key to whichever control has focus; with `--app` in headed mode it may bring that app's window forward, but it never picks a control in it. So where headed mode is already allowed, run `focus '<ref>' --headed` on the intended control first, then `type` or `press`. Headless, write the value with `set-value` instead.

In Atomic, an app that a bash or PowerShell call launches on Windows or Linux ends when that call finishes, so the next call reports `APP_NOT_FOUND` or `STALE_REF`. Apps that `launch` opens on macOS survive. To keep an app open across calls, launch it from a call that stays open in the background, act on it from later calls, and stop that task with `kill` when you are done, which also ends the app:

```text
bash:       { "command": "agent-desktop launch <program>; sleep infinity", "wait": { "kind": "background" } }
powershell: { "command": "agent-desktop launch <program>; Start-Sleep -Seconds 86400", "wait": { "kind": "background" } }
```

The call returns a task ID at once. Read the launch result with `{ "action": "wait", "id": "<task ID>", "budgetMs": 5000 }` on the same tool, then observe the app from new calls and `kill` that task ID when you are done.

If an action reports `data.surfaces`, inspect the overlay before acting on the window behind it. A menu, sheet, or alert needs its own surface observation.
`data.details.surfaces: "not_read"` means that read failed, so run `list-surfaces` before assuming no overlay opened.
Attached selector waits usually observe the parent window, not a separate popup.
A gone match cannot prove that popup closed, and matching text elsewhere can satisfy an appearance wait.
Use `launch` with a program name or path accepted by the platform. A running
process or a launch result without `window` does not prove a window is ready.
`launch <program> --cdp [<port>]` (the program comes first; `--cdp` alone picks a port) opens a loopback DevTools port on a fresh Chromium-based process and returns `data.cdp`; a running app returns `ACTION_FAILED`, so `close-app` first. `cdp_endpoint_unavailable` means the port never answered and the app is still running: `close-app` it.
agent-desktop never talks to the port: hand it to a CDP client. While the port is open, any local process can control the app's web contents, including processes of other accounts on the same machine, because the DevTools port has no authentication.
Request `--cdp` only for the step that needs it. `close-app` ends the exposure. `launch` returns when a window is seen, when the launched process and everything it started have exited without one, or at the timeout. A launcher that hands its work to another process ends the wait with `delivered_unverified`, no `window` and a `suggestion` that points at `list-windows`. By default `launch` attaches to a running instance and sends nothing. An attached result carries the pid of an instance this call did not start; never close it as your own. `--no-attach` returns `ACTION_FAILED`, `not_delivered`, with the running pids when an instance already runs, on every platform. `--arg` values that start with `-` need `--arg=<value>`. A launch with arguments never attaches silently: Windows and Linux start the program so it forwards them, and macOS opens an explicit file path (absolute, `./`, `~/` or `file://`) as a document. A graceful `close-app` on macOS stops on an open alert or sheet with `ACTION_FAILED`, `details.cause: modal_pending`. Answer the prompt or use `--force`. `press` with `cmd`, `ctrl` or `alt` and `--app` reaches only a frontmost app; for a background app it returns `ACTION_FAILED` with `check: process_focus` and sends nothing. An unconfirmed window focus is `ACTION_FAILED` with `check: window_active`, `not_delivered`; nothing is stale, so bring the window forward and retry.

## Workflows

- Fewer round trips: when you already know the next steps, send them in one `batch`,
  for example `agent-desktop batch '[{"command":"click","args":{"ref_id":"@s8f3k2p9:e5"}},{"command":"wait","args":{"text":"<text>","app":"<app>","timeout":3000}}]'`.
  Entry args mirror the CLI arguments, with `ref_id` for the ref; an unknown field fails with `INVALID_ARGS` naming the accepted ones. `batch` runs sequential steps in one process, but outer `ok: true`
  and exit 0 can include failures. Read each entry's `ok`, even with `--stop-on-error`,
  which stops later steps after a failure. A batch `launch` takes its `--arg` values in the entry's `args` array, as in `{"command":"launch","args":{"app":"<app>","args":["<value>"]}}`.
- Lifecycle verification: put an action immediately before its event `wait` in the same
  batch so the baseline is captured before the action; a later event wait can miss an
  already-completed transition. A surface a click opens late is a state: `wait --surface <kind> --app <app>`.
  A timed-out event `wait` that took a baseline has no recovery hint (`details.retryable: false`): the event may predate its baseline, so a retry repeats the miss; check state with `wait --window`, `wait --surface` or `list-windows`, or put the action in the batch. `wait <ms>` needs no permission; `wait` options of another mode return `INVALID_ARGS`.
- When the target app exits or never registers during a `wait`, the wait ends with `TIMEOUT` and `details.last_error.code: APP_NOT_FOUND`; check that field before you retry.
- Several windows or copies of one app make `wait --text|--surface|--menu`, `list-surfaces` and `close-app` return `AMBIGUOUS_TARGET`; repeat with `--window-id <id>` from `list-windows`. `get` and `is` take `--timeout-ms`.
- Targeting: use `find` when the role or name is known; explore a large window with a skeleton snapshot and a `--root` drill.
- Tables: a table node reports `row_count` and `column_count` when the platform reports them (macOS: when the app answers `AXRowCount`); a skeleton keeps it as one node, so drill it with `--root`. `set-value` on a cell that lists `SetValue` writes the cell; read it again to verify. The platform skill says how cells are addressed. A cell ref records the cell's text, so it returns `STALE_REF` once that text changes, your own write included, and after rows move; find the cell again.
- Typing: `type` echo-paces by default and reports `details.typing` (`chunks`, `confirmed_units`, `echo`, `p50_echo_ms`). `contradicted` stops without retyping; `dropped` fails with `TEXT_DROPPED` (`delivered_unverified`) and the confirmed UTF-16 length to resume after; `unavailable` means unreadable or one-shot without echo. `--interval-ms` skips echo pacing.
- MCP: `agent-desktop mcp` serves every command as an MCP tool over stdio, named `desktop_<command>`. Global flags given to `mcp`, such as `--session`, apply to every call, and a session that `desktop_session_start` creates is the one later calls use until `desktop_session_end`; do not start `mcp --headed` unless the user asked for headed mode.
- Window and scroll control: `focus-window` returns `POLICY_DENIED` headless on every platform, before anything is sent; `minimize`, `maximize`, `restore`, `resize-window`, `move-window`, `scroll` and `scroll-to` follow the platform skill's headless refusals. Use `--headed focus-window` only when the user asks for a visible focus change.
- Window sizes: `resize-window --width` and `--height` are points on macOS and pixels on Windows and Linux. A verified report names the unit in `details.units`: `points`, `px`, or `pixels`.
- Parallel tasks: create a session per task with `session start` (the `session` command) and pass `--session` or `AGENT_DESKTOP_SESSION` to every command. Each agent uses refs from its own snapshots. Agents that share one session share its snapshot store, which keeps at most the newest 128 snapshots, so one agent that snapshots in a loop evicts the refs of the others (`SNAPSHOT_NOT_FOUND`). Give every agent its own session.
- Concurrency: read-only observations of independent targets can run in parallel; actions take turns under the interaction lease. The caller must serialize multi-step edits to the same window because the lease does not make a workflow atomic.
- Visible cursors: `session start --cursor` enables the overlay on macOS, Windows,
  and Linux X11, not Wayland. It is presentation only, sends no input, and needs no `--headed`.
- Several cursors: add `--multi-agent` when starting a cursor session and pass a distinct
  `--agent-id` per agent on its commands; this does not change session or ref ownership.
- Review afterwards: sessions trace by default; inspect the session with `trace` (`trace show`)
  or make a self-contained viewer with `trace export`.
- Launch takes `--arg <value>` (repeatable; `--arg=-x` for a leading `-`), `--env KEY=VALUE` (no repeated key) and `--cwd <dir>`.
  `wait --window <title>` needs part of the title; with none, put `wait --event window-opened --app "<app>"` after the opener in one batch.
  `wait --element <ref> --predicate actionable` judges a click; for a text field add `--action type`, `set-value` or `clear`, or it returns `POLICY_DENIED`.
- `--stdin` keeps a trailing newline in the value. Send exact text with `printf '%s' "<text>"`; PowerShell appends a line ending to piped strings.
- Saving into a folder: a Save panel's name field is for a file name (macOS shows `/` as `:`); a GTK panel on Linux also accepts a full path and writes there. Pick the folder with the
  Where pop-up, which needs headed mode, so ask first. Check the file on disk. `--trace PATH` needs a private file you own,
  and on Windows a private folder too (one that grants `Users` write is refused).
- `press --app` reaches a background app only where the platform can: macOS for `return`, `escape` or an app with a focused element; Windows and Linux need the target in front (`ACTION_FAILED`, `not_delivered`).
- Secrets: run secret steps as separate `--stdin` commands, not batch JSON `text` or
  `value` fields, which expose secrets in process arguments. `--stdin` omits observed
  `value` fields from results; it does not redact later observations or screenshots.

## Refs and incomplete observations

Pass refs unchanged as `@<snapshot_id>:e<N>`, for example `@s8f3k2p9:e1`.
Quote them in PowerShell, where a bare `@token` invokes splatting.
Refs belong to their snapshot and session. `session start` does not activate later processes:
a session-owned ref still requires the same `--session` or `AGENT_DESKTOP_SESSION`.
Keep that scope from observation through verification.

After a UI change, re-observe the affected region. A root drill keeps its snapshot
id and refs outside that subtree, including the root, but replaces descendant refs.
Refs re-identify live elements; they are not coordinates or a promise that a widget
instance survives. Without a native element token, identity must be unique in the
whole window, or inside the nearest ancestor that is unique (a cell inside its
row), at capture and resolution. Values and bounds are not identity.

- `STALE_REF` means no matching live element or a stale native token. Observe again.
- `AMBIGUOUS_TARGET` means multiple matches or unproven capture identity. Identical
  twins that no unique ancestor separates stay ambiguous after another snapshot or
  a narrower drill; choose a unique control. If capture identity was unproven because the read was incomplete, finish
  the observation before acting.
- `SNAPSHOT_NOT_FOUND` means the snapshot is absent in the current scope. Check the
  session before taking a replacement snapshot.
- `TREE_TOO_LARGE` means one snapshot's ref map is above 1 MB. Nothing was sent. Retry with
  `snapshot --skeleton`, then `--root` on one subtree; `details.observed_depth` is the deepest ref, so a
  lower `--max-depth` helps only a deep tree.

Read `data.complete` even on success: `complete: false` or `truncated` means missing
evidence, not absence; use a larger budget or drill a proven root.
For `identity_unproven` on a tokenless ref, take a new whole-window snapshot with
enough budget; drilling that unproven ref cannot repair it.
A timed-out root drill returns no partial replacement.
A thin accessibility tree does not prove an empty window or folder.

## Sandboxes

A sandbox is a desktop a provider manages on your machine. The provider is `macos`: a macOS VM on an Apple Silicon Mac running macOS 13 or later. Linux and Windows have no provider; to run agent-desktop in a container you manage yourself there, follow `agent-browser.dev/desktop/guides/docker-container`.

```sh
agent-desktop sandbox install                          # report the provider's state
agent-desktop sandbox install macos                    # compile and sign the VM host and guest agent, then report ready
```

```sh
agent-desktop sandbox create demo --provider macos --set from=base   # clone a set-up sandbox; or --set ipsw=latest to install
agent-desktop sandbox start demo                       # start it headless; add --window to show its desktop
agent-desktop sandbox status demo                      # state, message and next command
agent-desktop sandbox list                             # every sandbox and its state
agent-desktop sandbox exec demo -- status              # run a command in the guest
agent-desktop sandbox stop demo                        # stop the sandbox
agent-desktop sandbox rm demo                          # remove it
```

Names are 1–32 lowercase letters, digits or hyphens, starting with a letter or digit. `exec` runs the guest's `~/.local/bin/agent-desktop` through `agent-desktop-guest` with the arguments after `--`; the agent does not run a shell. It returns the guest's envelope and exit status; a provider failure returns a host error. `rm` refuses a sandbox reported as `running`; stop it first. `create` needs exactly one source: `--set from=<sandbox>`, `--set ipsw=latest` or `--set ipsw=<path>`. `start` answers `working`, or `needs_setup` when the guest agent is not answering; wait for `status` to report `running` before `exec`.

Read `state`, `message` and optional `next`; `ok: true` alone does not mean the sandbox is ready.

- `unavailable`: meet `message`. `missing`: install. `ready`: create. `working`: repeat `next`. `needs_setup`: a person completes guest setup. `running`: exec, or stop before `rm`. `stopped`: start or remove. `broken`: follow `next`.

A sandbox separates the desktop, not the network or the host. Sandboxes on one host share a virtual network, and a guest can reach the host's network services; keep one trust level per host. The host reaches the guest over the virtual machine's own socket device: only the process that runs the VM can open that connection, and `agent-desktop-guest` refuses any caller that is not the host. The host sends commands only to the agent whose key it recorded at setup, so another guest account cannot answer in its place. The agent runs the guest's `agent-desktop` with the arguments after `--` and never a shell. In the guest, Accessibility belongs to `agent-desktop-guest`.

Cloning a configured macOS VM has been tested end to end. Installing the first VM from a macOS image is experimental and has not been verified end to end. Provider setup steps and limits are in the docs: `agent-browser.dev/desktop/sandboxes/macos`.

## Delivery and damage prevention

Action results carry `data.disposition`; errors carry `error.disposition`.
Only `not_delivered` permits a safe retry. `delivered_verified` confirms the
reported readback, not the whole task. `delivered_unverified`, `delivery_uncertain`,
and `unknown` do not prove that nothing happened. A click or select carries `effect`:
`observed` verifies it; `indeterminate` (a change the app can make by itself, see
`details.witness_diff`) and `not_observed` do not prove that nothing happened. If retry
is unsafe or missing, read live state first and never repeat an action blindly; use `details.post_state` when present. An action can land even when `ok` is false.

Held input fails closed: `key-down`, `key-up`, `mouse-down`, and `mouse-up` cannot
hold input across CLI calls until daemon-owned release exists. They return
`ACTION_NOT_SUPPORTED` with `not_delivered`, headless and `--headed` alike.
Use atomic commands instead (`hover`, `mouse-move`, `mouse-wheel`, `drag` and `triple-click` are headed input); `list-displays` reports displays, `open-system-surface` opens a shell surface, and `clipboard-get`, `clipboard-set` and `clipboard-clear` read or write the clipboard; the same headless rule applies.

`mouse-click` with `--window-id <id> --window-xy X,Y` is headless and window-relative (macOS, Windows, Linux; Windows refuses a covered point, Linux does not check cover); it acts on the element at the point like `click`, and a click that would show a menu or open a dialog is refused with `POLICY_DENIED` without `--headed`; macOS posts a click to the app when none is pressable, Windows and Linux return `ACTION_NOT_SUPPORTED`; an outside point is refused unsent. Side modifiers `lcmd rcmd lctrl rctrl lopt ropt lshift rshift` work in `press`.
Do not bypass a blocked shortcut with `--force` unless the user authorized its
effect. Notification indices are positions, not identities: list again and copy
the expected app and title before a single-item mutation.

Batch is not a transaction and does not roll back earlier entries. Never read a value through an app's own Copy command: it replaces the user's clipboard.
Treat snapshots, screenshots, notification bodies, clipboard reads, and session artifacts as sensitive data.
