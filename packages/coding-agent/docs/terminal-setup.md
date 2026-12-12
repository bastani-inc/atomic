---
title: "Configure your terminal"
sidebarTitle: "Configure your terminal"
description: "Configure terminal emulators for modified keys, Shift+Enter, mouse and clipboard behavior, inline images, hyperlinks, and status reporting."
---

This guide is for developers who run Atomic interactively. It tells you how to configure terminal emulators for these features:

- Modified keys (`Shift+Enter` and `Option+Enter`).
- Fast trackpad scrolling.
- Operating System Command (OSC) 52 clipboard copies.
- Inline images.
- OSC 8 hyperlinks that you can click.
- OSC 7501 program status reports.

When the terminal supports it, Atomic enables the [Kitty keyboard protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/). If not, it uses xterm `modifyOtherKeys`. For multiplexer or OS-specific setup, see [Run Atomic in tmux](/tmux), [Run Atomic on Windows](/windows), or [Run Atomic in Herdr](/herdr).

<Tip>
Both `Shift+Enter` and `Ctrl+J` insert a newline by default (`tui.input.newLine`). If your terminal cannot tell `Shift+Enter` from `Enter`, press `Ctrl+J`. It works immediately, with no configuration changes.
</Tip>

## Terminal compatibility

Atomic detects terminal capabilities automatically. The following table summarizes out-of-the-box support across common terminals:

| Terminal | `Shift+Enter` | Inline images | OSC 8 hyperlinks | Color mode |
| --- | --- | --- | --- | --- |
| [Kitty](#kitty) | Out of the box | Kitty protocol | Yes | Truecolor |
| [Ghostty](#ghostty) | Out of the box (optional `Option+Backspace` tweak) | Kitty protocol | Yes | Truecolor |
| [WezTerm](#wezterm) | Out of the box (optional Kitty and Alt config) | Kitty protocol | Yes | Truecolor |
| [iTerm2](#iterm2) | Out of the box | iTerm2 protocol | Yes | Truecolor |
| Warp, [Herdr](/herdr), Rex, Orca (`ORCA_IMAGE_PROTOCOL=kitty`) | Out of the box | Kitty protocol | Yes | Truecolor |
| [Windows Terminal](#windows-terminal) (`WT_SESSION`) | Out of the box on Windows; [config for WSL and SSH](#windows-terminal) | No | Yes | Truecolor |
| [Alacritty](#alacritty) | Out of the box (optional macOS `Option+Enter` config) | No | Yes | Truecolor |
| [VS Code](#vs-code-integrated-terminal) | Out of the box on 1.109.5+ ([config for older](#vs-code-integrated-terminal)) | No | Yes | Truecolor |
| [Zed](#zed-integrated-terminal) | [Config needed](#zed-integrated-terminal) | No | Yes | Truecolor |
| [Apple Terminal](#apple-terminal) | Local macOS fallback (use `Ctrl+J` over SSH) | No | No | 256-color |
| [IntelliJ IDEA](#intellij-idea-integrated-terminal) (`JetBrains-JediTerm`), Windows consoles without `WT_SESSION` | Use `Ctrl+J` | No | No | Truecolor |
| [xfce4-terminal and terminator](#xfce4-terminal-and-terminator) | Use `Ctrl+J` | No | No | Truecolor or 256-color |
| GNU Screen (without `COLORTERM=truecolor`) | Depends on outer terminal | No | No | 256-color |
| [tmux](/tmux) | Requires `extended-keys` ([tmux setup](/tmux)) | Off by default | Only when `hyperlinks` is in `client_termfeatures` | Truecolor when `COLORTERM=truecolor` or `24bit`, or `TERM` ends in `-direct` |

## Terminal emulator settings

Select your terminal in the following sections for any recommended configuration tweaks.

### Kitty

Kitty works out of the box with Kitty inline images, OSC 8 hyperlinks, truecolor, and modified keys.

### iTerm2

Key reporting, iTerm2 inline images, OSC 8 hyperlinks, and truecolor work out of the box. In the fullscreen terminal UI, Atomic owns the viewport, so iTerm2 sends mouse-wheel reports instead of scrolling its native scrollback.

iTerm2's default fast-trackpad setting can drop most of an accelerated wheel delta in those reports, making fullscreen scrolling feel slower than native scrolling. If fast trackpad scrolls move only about one line at a time, follow these steps:

<Steps>
  <Step title="Open iTerm2 Advanced settings">
    In iTerm2, open **Settings > Advanced**.
  </Step>
  <Step title="Disable fast-trackpad throttling">
    Search for **Trackpad scrolls fast?** and set it to **No**.
  </Step>
  <Step title="Confirm scrolling speed">
    Return to Atomic and scroll the transcript with your trackpad to confirm faster line movement.
  </Step>
</Steps>

This setting applies across iTerm2 and might also affect native trackpad scrolling. See [iTerm2 issue 9619](https://gitlab.com/gnachman/iterm2/-/work_items/9619).

### Apple Terminal

Atomic enables enhanced key reporting when available. Terminal.app can still send plain Return or `ESC+CR` when you press `Shift+Enter`. Then Atomic uses a local macOS modifier fallback to recognize `Shift+Enter`. This works only on the same Mac as Terminal.app, not over remote SSH.

Apple Terminal does not support 24-bit truecolor, so Atomic automatically uses 256-color mode. Because Terminal.app draws gaps between rows of the block-character logo, Atomic displays a text `∀ Atomic` wordmark with version and session details instead.

### Ghostty

To make `Option+Backspace` or `Alt+Backspace` delete the previous word cleanly, add this line to your Ghostty config (`~/Library/Application Support/com.mitchellh.ghostty/config` on macOS, or `~/.config/ghostty/config` on Linux):

```text
keybind = alt+backspace=text:\x1b\x7f
```

Older setups might contain `keybind = shift+enter=text:\n`. That mapping sends a raw linefeed byte (`Ctrl+J`). As a result, tmux and Atomic do not get a real `Shift+Enter` key event. Remove it, unless a different tool still needs it. `Ctrl+J` is already bound to `tui.input.newLine` (`["shift+enter", "ctrl+j"]`). For this reason, if you keep the mapping, it still inserts a newline in Atomic, with no keybinding changes.

In the fullscreen terminal UI, links stay clickable, though Ghostty hides its hover underline and lower-left URL preview while Atomic captures mouse input. Hold `Shift+Command` on macOS or `Shift+Ctrl` on Linux to use Ghostty's native link handling.

### WezTerm

WezTerm usually works with no setup for `Shift+Enter`, through xterm `modifyOtherKeys`. You can enable the Kitty keyboard protocol explicitly, and send `Option+Enter` for follow-up queueing on macOS or Linux. By default, WezTerm binds `Option+Enter` to fullscreen on macOS. To do this, add these lines to `~/.wezterm.lua`:

```lua
local wezterm = require 'wezterm'
local config = wezterm.config_builder()

config.enable_kitty_keyboard = true

-- Optional on macOS and Linux (Windows and WSL use Ctrl+Q by default):
config.keys = {
  {
    key = 'Enter',
    mods = 'ALT',
    action = wezterm.action.SendString('\x1b[13;3u'),
  },
}

return config
```

If you already have a `~/.wezterm.lua` or `config.keys` table, merge these settings into your existing file instead of replacing it.

On Windows Subsystem for Linux (WSL), WezTerm can need a visible hardware cursor. It uses it to position the candidate windows of a Chinese, Japanese, and Korean Input Method Editor (CJK IME). Set `"showHardwareCursor": true` in `~/.atomic/agent/settings.json`, or set `ATOMIC_HARDWARE_CURSOR=1` (legacy `PI_HARDWARE_CURSOR=1`) before you start Atomic. An explicit `showHardwareCursor` value in `settings.json` has priority over the environment variable.

### Alacritty

Alacritty usually works out of the box for `Shift+Enter`. On macOS, `Option+Enter` might arrive as plain `Enter`. To forward `Option+Enter` for follow-up queueing, add the following entry to `~/.config/alacritty/alacritty.toml`, restart Alacritty, and confirm `Option+Enter` queues a follow-up message in Atomic:

```toml
[[keyboard.bindings]]
key = "Enter"
mods = "Alt"
chars = "\u001b[13;3u"
```

### VS Code (integrated terminal)

VS Code 1.109.5 and newer enable the Kitty keyboard protocol in the integrated terminal by default, so `Shift+Enter` works out of the box.

On older VS Code versions, add this terminal keybinding to `keybindings.json` (`~/Library/Application Support/Code/User/keybindings.json` on macOS, `~/.config/Code/User/keybindings.json` on Linux, or `%APPDATA%\Code\User\keybindings.json` on Windows):

```json
{
  "key": "shift+enter",
  "command": "workbench.action.terminal.sendSequence",
  "args": { "text": "\u001b[13;2u" },
  "when": "terminalFocus"
}
```

### Zed (integrated terminal)

To enable `Shift+Enter`, editor undo (`Ctrl+-`), and jump-backward (`Ctrl+Alt+]`), add these bindings to your Zed `keymap.json`:

```json
{
  "context": "Terminal",
  "bindings": {
    "shift-enter": ["terminal::SendText", "\u001b[13;2u"],
    "ctrl--": ["terminal::SendText", "\u001b[45;5u"],
    "ctrl-alt-]": ["terminal::SendText", "\u001b[93;7u"]
  }
}
```

### Windows Terminal

On native Windows, Atomic checks the native Shift modifier on Return automatically. With WSL, SSH into Linux, or explicit Control Sequence Introducer u (CSI-u) reporting, add this `shift+enter` action to `settings.json`. To open the file, press `Ctrl+Shift+,`, or open **Settings**, then **Open JSON file**:

```json
{
  "actions": [
    {
      "command": { "action": "sendInput", "input": "\u001b[13;2u" },
      "keys": "shift+enter"
    }
  ]
}
```

On Windows and WSL, follow-up queueing uses `Ctrl+Q` by default, and dequeue uses `Alt+Q`. For this reason, you do not have to remap `Alt+Enter` for the default shortcuts. Add an `alt+enter` action (`"input": "\u001b[13;3u"`) only if you bind an Atomic action to `alt+enter` yourself. If you already have an `actions` array, add the entry to it. Then close Windows Terminal fully, and open it again.

### xfce4-terminal and terminator

These terminals have limited support for escape sequences. They cannot tell `Ctrl+Enter` or `Shift+Enter` from plain `Enter`. To insert newlines immediately, press `Ctrl+J`. For full modified-key bindings, use a terminal that supports the Kitty keyboard protocol, such as [Kitty](https://sw.kovidgoyal.net/kitty/), [Ghostty](https://ghostty.org/), [WezTerm](https://wezfurlong.org/wezterm/), [iTerm2](https://iterm2.com/), or [Alacritty](https://github.com/alacritty/alacritty).

### IntelliJ IDEA (integrated terminal)

The built-in terminal cannot tell `Shift+Enter` from `Enter`. Press `Ctrl+J` to insert newlines, or use a dedicated terminal emulator for full keybinding support.

Atomic hides the hardware cursor by default for compatibility. To show it, set `"showHardwareCursor": true` in settings or launch with `ATOMIC_HARDWARE_CURSOR=1` (legacy `PI_HARDWARE_CURSOR=1`).

## Clipboard and mouse behavior

Atomic integrates with local clipboards, remote OSC 52 clipboards, and fullscreen mouse interaction.

### Clipboard and OSC 52

Atomic writes to your local clipboard with the tool of the platform: `pbcopy` on macOS, `clip` on Windows, `wl-copy` from `wl-clipboard` on Wayland, or `xclip` or `xsel` on X11. The clipboard behavior in local and remote sessions obeys these rules:

- **Remote and headless sessions:** In these cases, Atomic automatically sends copies through OSC 52, so that your local client terminal gets the text:
  - Over SSH, Mosh, or Rex, when `SSH_CONNECTION`, `SSH_CLIENT`, `MOSH_CONNECTION`, `REX_BLOCK`, or `REX_SESSION` is set.
  - On headless Linux without `DISPLAY` or `WAYLAND_DISPLAY`.
- **WSL:** Inside Windows Terminal (`WT_SESSION`), Atomic prefers OSC 52 and falls back to Windows clipboard interop.
- **Forcing OSC 52:** To also send OSC 52 after local clipboard writes, set `ATOMIC_CLIPBOARD_OSC52=1` (legacy `PI_CLIPBOARD_OSC52=1`). This helps in remote multiplexers or IDE daemons that do not set SSH environment variables.
- **Size limit and terminal support:** OSC 52 payloads cap at 100,000 base64 characters (about 75 KB of UTF-8 text). Larger copies fail with a size-limit error when no local clipboard is available. Confirm that your terminal emulator allows clipboard writes through OSC 52.

### Mouse, trackpad, and text selection

In the fullscreen terminal UI, Atomic captures mouse input for these actions:

- Clicks on expandable blocks and key hints.
- Wheel scrolling. When your terminal sends Alt with wheel events, `Alt+wheel` scrolls five times as far.
- Drag, double-click, or triple-click selection.

Configure and override the mouse behavior with these rules:

- **Auto-copy and scroll settings:** Text selection copies automatically on mouse release unless you set `"fullscreenCopyOnSelect": false` in [Settings](/settings). Adjust wheel speed with `fullscreenWheelScrollLines` (`"auto"` or `1` to `100`) and scrollbar visibility with `fullscreenScrollbar` (`"auto"`, `"always"`, or `"hidden"`).
- **Selections while views scroll:** A selection stays on the text that you selected while its view scrolls. This applies to the main chat, also while a dialog such as an `ask_user_question` question is open. It also applies to the chat of a subagent, and to `/tasks` transcripts, shell output, and task details.
  - The selection can leave the view and show in it again.
  - When you release the button, the copy returns all the selected text. This includes rows that scrolled out of view while you held the button.
  - Copies from a boxed view, such as `/tasks` shell output, do not include the box border and the scrollbar.
- **Scrolling during a selection:** A drag past the edge of the chat of a subagent, or of a `/tasks` page, does not scroll it.
  - To select more than one screen there, hold the mouse button, scroll with the wheel, and then release. The highlight follows the text below the pointer as it scrolls.
  - A selection ends when its text leaves the content of the view. For example, the retained output of a running shell can move past it, or the terminal can change width. Then select the text again.
- **Windows right-click paste:** On native Windows outside VS Code's integrated terminal, an unmodified secondary mouse click pastes clipboard text into the focused input.
- **Multiplexers:** In tmux, GNU Screen, and Zellij, Atomic reports mouse movement only during a drag. It does not track each pointer move. This keeps the terminal traffic low, and clicks, scrolling, and drag selection still work.
- **Native terminal override:** To skip the mouse capture of Atomic, and use the own selection or link handling of your terminal emulator, hold `Shift`. In Ghostty, hold `Shift+Command` on macOS, or `Shift+Ctrl` on Linux.

## Override detected capabilities {#inline-images-hyperlinks-and-colors}

You can override detected image, hyperlink, and color capabilities in `~/.atomic/agent/settings.json` (settings take precedence over environment variables) or with environment variables.

The following table lists every terminal capability override:

| Capability | Setting (`settings.json`) | Environment variable |
| --- | --- | --- |
| Inline images | `terminal.images` (`"kitty"`, `"iterm2"`, `"auto"`, `false`); display controls: `terminal.showImages`, `terminal.imageWidthCells` | `ATOMIC_IMAGE_PROTOCOL` (`kitty`, `iterm2`, `none`, `0`, `auto`) |
| OSC 8 hyperlinks | `terminal.hyperlinks` (`true`, `false`, `"auto"`) | `ATOMIC_HYPERLINKS` (`1`, `0`, `auto`) |
| 24-bit color | `terminal.trueColor` (`true`, `false`, `"auto"`) | `ATOMIC_TRUE_COLOR` (`1`, `0`, `auto`) |

See [Run Atomic in tmux](/tmux) for multiplexer-specific image and hyperlink details.

## SSH and Escape key delay

When Atomic receives a lone `ESC` byte, it waits briefly to tell whether you pressed `Escape` or started an `Alt` or escape sequence. The default wait is 10 ms locally and 100 ms when `SSH_CONNECTION` or `SSH_TTY` is set.

Over high-latency SSH connections, if `Alt` combinations register as `Escape`, increase this wait with `ATOMIC_TUI_ESC_TIMEOUT` (legacy `PI_TUI_ESC_TIMEOUT`):

```bash
ATOMIC_TUI_ESC_TIMEOUT=150 atomic
```

## Program status

Atomic reports its state with the [Program Status Protocol (OSC 7501)](https://www.superlogical.com/rex/docs/build/program-status). Terminals and dashboards that support it can show if Atomic works, waits for input, is done, or failed.

The following table lists each reported state and when Atomic emits it:

| State | When |
| --- | --- |
| `working` | An agent run or compaction is in progress. The message is the session name, or `Compacting context`. |
| `blocked` | A dialog, question, or login waits for you. Project trust prompts do not report `blocked` through OSC 7501. |
| `done` | An agent run or manual `/compact` finished successfully. The message is the session name. |
| `error` | A run or manual `/compact` ended with an error that is not retried. The message is the first line of the error. |
| `idle` | Atomic started, or you cancelled the run or compaction. |

Reports never include prompts or model output. Status messages cap at 2,048 UTF-8 bytes, and Atomic replaces control characters with spaces. On normal exit or `Ctrl+Z` suspend, Atomic sends `state=clear` to remove the indicator and re-sends its status on resume.

Atomic sends reports only after the terminal answers its support query. tmux and GNU Screen do not send OSC 7501 to the terminal. To force reports without a query, set `ATOMIC_PROGRAM_STATUS=1`. To disable them, set `ATOMIC_PROGRAM_STATUS=0`. `PI_PROGRAM_STATUS` is a legacy alias. With all other values, Atomic queries the terminal normally.

## Troubleshoot terminal setup {#troubleshooting}

Use the following checks when terminal input, clipboard, or display behaves unexpectedly:

- **`Shift+Enter` submits the prompt, and does not insert a newline:** Press `Ctrl+J` immediately, or apply the binding for your terminal in the preceding sections. If you are in tmux, see [Run Atomic in tmux](/tmux).
- **Clipboard copies fail over SSH or inside a remote multiplexer:** Enable OSC 52 clipboard writes in your local terminal emulator, and launch Atomic with `ATOMIC_CLIPBOARD_OSC52=1`.
- **Trackpad scrolling moves one line at a time in iTerm2:** Set **Advanced > Trackpad scrolls fast?** to **No**.
- **A link does not open in Ghostty when the pointer is on it:** To use the native link handling of Ghostty, hold `Shift+Command` on macOS, or `Shift+Ctrl` on Linux.

## Next steps

Continue configuring your terminal environment and shortcuts:

- [Keybindings](/keybindings): customize shortcuts in `keybindings.json`.
- [Run Atomic in tmux](/tmux): configure extended keys, hyperlinks, and Escape timing in tmux.
- [Run Atomic on Windows](/windows): choose a Windows terminal with a modern `conhost`.
