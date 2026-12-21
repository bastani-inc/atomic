---
title: "Run Atomic in tmux"
sidebarTitle: "Run in tmux"
description: "Configure tmux for modified keys, Escape timing, hyperlinks, clipboard copy, mouse scrolling, and image paste with Atomic."
---

This guide is for developers who run Atomic interactively in tmux. It configures these items:

- Modified keys (`Shift+Enter` and `Ctrl+Enter`).
- Fast `Escape` handling, and mouse scrolling.
- Operating System Command (OSC) 52 clipboard copying.
- OSC 8 clickable hyperlinks.

Without configuration, tmux removes modifier keys, delays `Escape`, and filters hyperlinks by default. Then `Shift+Enter` and `Ctrl+Enter` arrive as plain `Enter`. For terminal automation, prefer [Herdr](/herdr) when available, or [Rex](/computer-use#terminal-automation-with-rex) inside a Rex terminal, with tmux or native Windows psmux as fallbacks (see [Computer use](/computer-use#terminal-automation-with-herdr) and `/skill:tmux` in [Bundled skills](/skills#bundled-skills)).

## Before you begin

Before you configure tmux, confirm the following:

- Check your tmux version with `tmux -V`. You need tmux 3.5 or later for `extended-keys-format csi-u` (with tmux 3.2 through 3.4, omit that line; Atomic still parses tmux's default `xterm` format).
- Use an outer terminal emulator that supports extended keys (Ghostty, Kitty, iTerm2, WezTerm, or Windows Terminal).

## Configure tmux for Atomic

Follow these steps to enable extended keys, mouse input, clipboard forwarding, and hyperlinks in tmux:

<Steps>
  <Step title="Add recommended options to ~/.tmux.conf">
    Open `~/.tmux.conf` and add the following lines:

    ```tmux
    set -g extended-keys on
    set -g extended-keys-format csi-u
    set -sg escape-time 10
    set -g mouse on
    set -g set-clipboard on
    set -as terminal-features ',*:hyperlinks'
    ```

    If you run tmux 3.2 through 3.4, omit `set -g extended-keys-format csi-u`.
  </Step>
  <Step title="Restart the tmux server">
    Reloading a running config does not always apply extended-keys and terminal-feature changes to existing sessions. Restart the server cleanly:

    ```bash
    tmux kill-server
    tmux
    ```
  </Step>
  <Step title="Start Atomic and confirm modified keys">
    Run `atomic` inside tmux, type a word, and press `Shift+Enter`. Confirm that Atomic inserts a newline instead of submitting the prompt and shows no tmux extended-keys startup warning.
  </Step>
</Steps>

Each setting controls a specific terminal feature:

- **`extended-keys on` (or `always`) and `extended-keys-format csi-u`:** Forwards modified keys such as `Shift+Enter` and `Ctrl+Enter`. Whenever `$TMUX` is set, Atomic checks both options at startup and warns if `extended-keys` is off or if `extended-keys-format` is `xterm`.
- **`escape-time 10`:** Lowers tmux's Escape key delay from older defaults (up to 500 ms) to 10 ms so `Escape` cancels runs and closes dialogs without lag. Over high-latency SSH inside tmux, if `Alt` keys register as `Escape`, raise `ATOMIC_TUI_ESC_TIMEOUT` (see [SSH and Escape key delay](/terminal-setup#ssh-and-escape-key-delay)).
- **`mouse on`:** Forwards clicks, wheel scrolling, and drag selection to Atomic's fullscreen viewport.
- **`set-clipboard on`:** Lets OSC 52 clipboard copies reach your outer terminal.
- **`terminal-features ',*:hyperlinks'`:** Advertises OSC 8 hyperlink forwarding so Atomic renders clickable links.

## CSI-u extended-key encoding {#why-csi-u-is-recommended}

With only `set -g extended-keys on`, tmux defaults to `extended-keys-format xterm`, which encodes modified keys using legacy xterm `modifyOtherKeys` sequences. `extended-keys-format csi-u` (tmux 3.5 and later) changes to unambiguous Control Sequence Introducer u (CSI-u) encoding. Atomic parses both formats. `csi-u` works most reliably across modern outer terminals.

The following table compares how Enter combinations arrive with and without extended keys:

| Key | Without extended keys | With extended keys (`csi-u`) |
| --- | --- | --- |
| `Enter` | Submit | Submit |
| `Shift+Enter` | Collapses to plain `Enter` | Distinct `Shift+Enter` (inserts newline) |
| `Ctrl+Enter` | Collapses to plain `Enter` | Distinct `Ctrl+Enter` |
| `Alt/Option+Enter` | Legacy `ESC+Enter` | Distinct `Alt/Option+Enter` |

<Tip>
`Ctrl+J` always inserts a newline out of the box, even without extended keys configured.
</Tip>

## Inline images, hyperlinks, mouse, and clipboard

Keep the following multiplexer behaviors in mind when running Atomic inside tmux:

- **Inline images:** Atomic disables inline image protocols whenever `$TMUX` is set or `TERM` starts with `tmux`, even if tmux has `allow-passthrough on`. Your outer terminal and tmux setup can support image passthrough. Then explicitly override the protocol with `terminal.images` in `~/.atomic/agent/settings.json` ([Terminal and images settings](/settings#terminal-and-images)). Or use `ATOMIC_IMAGE_PROTOCOL=kitty` or `iterm2`. See [Terminal and display variables](/environment-variables#terminal-and-display-variables).
- **OSC 8 hyperlinks:** Inside tmux, Atomic queries `client_termfeatures` (250 ms timeout) and emits clickable hyperlinks only when `hyperlinks` is listed. Add `set -as terminal-features ',*:hyperlinks'` to `~/.tmux.conf`, or force hyperlinks with `"terminal": { "hyperlinks": true }` or `ATOMIC_HYPERLINKS=1`.
- **Clipboard over SSH (OSC 52):** Over SSH inside tmux, OSC 52 copies require `set -g set-clipboard on` (and `set -g allow-passthrough on` depending on your tmux version) so copied text reaches your local clipboard. See [Clipboard and mouse behavior](/terminal-setup#clipboard-and-mouse-behavior).
- **Mouse scrolling and selection:** With `set -g mouse on`, Atomic handles clicks, drag selection, and wheel scrolling inside panes. Inside tmux, Atomic reports mouse movement only while dragging instead of tracking every pointer move, keeping terminal traffic light.
- **Program status (OSC 7501):** tmux does not forward OSC 7501 status reports. See [Program status](/terminal-setup#program-status).
- **Image paste:** Inside tmux on macOS, paste clipboard images with `Ctrl+V` instead of `Cmd+V`. On Linux, `Ctrl+V` pastes images as usual; on Windows and Windows Subsystem for Linux (WSL), use `Alt+V` or `Ctrl+V`. See [Keybindings](/keybindings).

## Troubleshoot tmux {#troubleshooting}

<Warning>
**tmux 3.6 startup text corruption ([tmux#4749](https://github.com/tmux/tmux/issues/4749)):** In tmux 3.6, fragments such as `c0c/0c0c/0c0c` can appear in the editor at startup. The reason is that tmux 3.6 forwards the startup color queries of Atomic, and can send a split reply into the editor as typed text. A different Atomic theme does not repair it. Upgrade tmux to a fixed release.
</Warning>

Use the following checks for other common tmux issues:

- **`Shift+Enter` still submits after editing `~/.tmux.conf`:** Restart the tmux server completely with `tmux kill-server && tmux` instead of running `tmux source-file`, and verify your outer terminal supports extended keys.
- **Links are not clickable inside tmux:** Confirm `tmux display-message -p '#{client_termfeatures}'` includes `hyperlinks`, or force hyperlinks with `ATOMIC_HYPERLINKS=1`.
- **Clipboard copies do not reach your local machine over SSH:** Enable `set -g set-clipboard on` (and `set -g allow-passthrough on` if your tmux version requires it), confirm your outer terminal allows OSC 52, and launch Atomic with `ATOMIC_CLIPBOARD_OSC52=1`.

## Next steps

Explore related terminal and shortcut guides:

- [Configure your terminal](/terminal-setup): configure your outer terminal emulator for modified keys and OSC 52.
- [Keybindings](/keybindings): customize editor and navigation shortcuts.
- [Run Atomic in Herdr](/herdr): run Atomic in Herdr with built-in status indicators and session restore.
