---
title: "Keybindings"
sidebarTitle: "Keybindings"
description: "Look up default keyboard shortcuts, selector controls, mouse behavior, and customize ~/.atomic/agent/keybindings.json."
---

For anyone using Atomic's interactive terminal user interface (TUI), this reference lists default keyboard shortcuts, selector and mouse controls, and rules for remapping actions in `~/.atomic/agent/keybindings.json` (or `%USERPROFILE%\.atomic\agent\keybindings.json` on Windows; relocated by `ATOMIC_CODING_AGENT_DIR`). For editor and message-queue workflows, see [Use interactive mode](/usage). If `Shift+Enter`, `Alt` shortcuts, or `Escape` misbehave in your terminal, see [Configure your terminal](/terminal-setup) or [Run Atomic in tmux](/tmux).

## Customize a shortcut

Follow these steps to remap shortcuts and verify your changes without restarting Atomic:

<Steps>
  <Step title="Open keybindings.json">
    Open or create `~/.atomic/agent/keybindings.json` in your editor.
  </Step>
  <Step title="Add your shortcut mappings">
    Add the action IDs you want to remap and save the file. Including `"$schema"` gives your editor completion and validation (Atomic ignores `$schema` at load time):

    ```json
    {
      "$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/keybindings.schema.json",
      "tui.editor.historyPrevious": "ctrl+p",
      "tui.editor.historyNext": "ctrl+n",
      "tui.editor.deleteWordBackward": ["ctrl+w", "alt+backspace"],
      "app.model.cycleForward": []
    }
    ```
  </Step>
  <Step title="Reload keybindings">
    Inside Atomic, run `/reload`. Atomic loads the updated file without restarting your session.
  </Step>
  <Step title="Confirm the active shortcuts">
    Run `/hotkeys` inside Atomic and confirm that your updated bindings appear in the shortcut table.
  </Step>
</Steps>

### Configuration rules

Keep the following rules in mind when you edit `keybindings.json`:

- **Replacement semantics:** Setting an action in `keybindings.json` replaces its default keys instead of appending to them. Pass an array to keep defaults alongside an additional key, or pass `[]` to unbind the action.
- **Invalid config fallback:** Atomic ignores malformed JSON or a non-object top-level value and falls back to defaults without warning. Atomic also ignores unknown action IDs and entries whose value isn't a string or string array.
- **Windows and WSL defaults:** Windows Subsystem for Linux (WSL) defaults activate on Linux whenever `WSL_DISTRO_NAME` or `WSL_INTEROP` is set. On native Windows, `app.suspend` defaults to `alt+z` and opens an interactive PowerShell subshell (leaving `ctrl+z` for editor undo; type `exit` to return while background tasks keep running). On WSL, standard Linux `ctrl+z`/`fg` suspension applies and `tui.editor.undo` defaults to `alt+z`. See [Run Atomic on Windows](/windows).

<Warning>
Watch for two behaviors when you edit `keybindings.json`:

- **Unrecognized key strings unbind defaults:** Setting a valid action ID to an unrecognized key string (such as `"bogus"` or `"ctrl+ctrl+p"`) replaces its default keys and unbinds the action with no warning, because the string never matches any keypress.
- **Legacy names rewrite the file in place:** If your file contains older pre-namespaced action names (such as `cursorUp`, `expandTools`, `app.tasks.inspect`, or `app.tasks.cancel`), Atomic migrates them automatically on startup and rewrites `~/.atomic/agent/keybindings.json` in place (sorting known keys and dropping any legacy key whose namespaced equivalent is already present).
</Warning>

## Key format

Write keys as `modifier+key` using any combination of `ctrl`, `shift`, `alt`, and `super`. The following key tokens are supported:

- **Letters:** `a` to `z`
- **Digits:** `0` to `9`
- **Special keys:** `escape`, `esc`, `enter`, `return`, `tab`, `space`, `backspace`, `delete`, `insert`, `clear`, `home`, `end`, `pageUp`, `pageDown`, `up`, `down`, `left`, `right`
- **Function keys:** `f1` to `f12`
- **Symbols:** `` ` ``, `-`, `=`, `[`, `]`, `\`, `;`, `'`, `,`, `.`, `/`, `!`, `@`, `#`, `$`, `%`, `^`, `&`, `*`, `(`, `)`, `_`, `+`, `|`, `~`, `{`, `}`, `:`, `<`, `>`, `?`

Valid examples include `ctrl+shift+x`, `alt+ctrl+x`, `ctrl+shift+alt+x`, `ctrl+super+x`, `ctrl+1`, and `ctrl++`. Support for `super` depends on your terminal emulator.

Follow these syntax rules when writing key strings:

- Modifier order doesn't matter (`ctrl+shift+p` and `shift+ctrl+p` are equivalent), but duplicate modifiers (such as `ctrl+ctrl+x`) are invalid and never match.
- `escape` and `esc` never match with any modifier. Bind plain `escape` or `esc` only.
- Binding `+` with modifiers works (`ctrl++`, `alt++`).

<Note>
**Case sensitivity with `$schema`:** At runtime, key names and modifiers are case-insensitive (`CTRL+P` and `pageup` work). The published JSON Schema (`keybindings.schema.json`) validates lowercase modifiers and camelCase special keys (`ctrl+p`, `pageUp`, `pageDown`), so use that casing if your editor validates against `$schema`.
</Note>

### Reserved built-in actions and extension shortcuts

Extensions can register custom shortcuts. The following rules govern conflicts between extension shortcuts, built-in actions, and `keybindings.json`:

- **17 reserved built-in actions block extension shortcuts:** If an extension registers a key bound to any of these actions, Atomic skips the extension shortcut and logs a warning:
  - `app.interrupt`, `app.clear`, `app.exit`, `app.suspend`
  - `app.thinking.cycle`, `app.thinking.toggle`, `app.model.cycleForward`, `app.model.cycleBackward`, `app.model.select`
  - `app.tools.expand`, `app.editor.external`, `app.message.followUp`
  - `tui.input.submit`, `tui.select.confirm`, `tui.select.cancel`, `tui.input.copy`, `tui.editor.deleteToLineEnd`
- **Remapping moves the reservation:** Rebinding a reserved action in `keybindings.json` moves the reservation to its updated key and frees the old key for extensions.
- **Extensions can override non-reserved built-in actions:** If an extension claims a key bound to a non-reserved built-in action, Atomic logs a warning and activates the extension's shortcut. When two extensions claim the same key, the later extension wins with a warning.
- **Duplicate bindings in `keybindings.json` don't warn:** Atomic doesn't show a UI warning if you assign the same key to two actions in `keybindings.json`, so avoid overlapping keys within the same view.

## All actions

Use the following reference tables to look up action IDs and their default keys.

### TUI editor cursor movement

The following table lists actions for moving the cursor and stepping through prompt history:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.editor.cursorUp` | `up` | Moves the cursor up one line. |
| `tui.editor.cursorDown` | `down` | Moves the cursor down one line. |
| `tui.editor.cursorLeft` | `left`, `ctrl+b` | Moves the cursor left one character. |
| `tui.editor.cursorRight` | `right`, `ctrl+f` | Moves the cursor right one character. |
| `tui.editor.cursorWordLeft` | `alt+left`, `ctrl+left`, `alt+b` | Moves the cursor left one word. |
| `tui.editor.cursorWordRight` | `alt+right`, `ctrl+right`, `alt+f` | Moves the cursor right one word. |
| `tui.editor.historyPrevious` | None | Selects the previous prompt history entry. |
| `tui.editor.historyNext` | None | Selects the next prompt history entry. |
| `tui.editor.cursorLineStart` | `home`, `ctrl+a` | Moves the cursor to the start of the line. |
| `tui.editor.cursorLineEnd` | `end`, `ctrl+e` | Moves the cursor to the end of the line. |
| `tui.editor.jumpForward` | `ctrl+]` | Jumps forward to a typed character. |
| `tui.editor.jumpBackward` | `ctrl+alt+]` | Jumps backward to a typed character. |
| `tui.editor.pageUp` | `pageUp`, `ctrl+pageUp` | Scrolls the editor up by one page. |
| `tui.editor.pageDown` | `pageDown`, `ctrl+pageDown` | Scrolls the editor down by one page. |

Dedicated history actions switch prompt history entries regardless of cursor line in a multiline prompt. While the main editor has focus, explicit history bindings override ordinary app shortcuts (such as binding `tui.editor.historyPrevious` to `ctrl+p` or `tui.editor.historyNext` to `ctrl+n`) without changing those keys inside selectors. Prompt history follows whichever agent you view (`main` or a subagent).

### TUI editor deletion

The following table lists actions for deleting text in the prompt editor:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.editor.deleteCharBackward` | `backspace` | Deletes one character backward. |
| `tui.editor.deleteCharForward` | `delete`, `ctrl+d` | Deletes one character forward. |
| `tui.editor.deleteWordBackward` | `ctrl+w`, `alt+backspace` | Deletes one word backward. |
| `tui.editor.deleteWordForward` | `alt+d`, `alt+delete` | Deletes one word forward. |
| `tui.editor.deleteToLineStart` | `ctrl+u` | Deletes from the cursor to the start of the line. |
| `tui.editor.deleteToLineEnd` | `ctrl+k` | Deletes from the cursor to the end of the line. |

### TUI input

The following table lists core input actions for newlines, submission, and completion:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.input.newLine` | `shift+enter`, `ctrl+j` | Inserts a newline in the editor. |
| `tui.input.submit` | `enter` | Submits the prompt or form input. |
| `tui.input.tab` | `tab` | Runs tab completion (also switches scope in `/model` and `/resume`). |

### TUI kill ring

The following table lists kill-ring paste and undo actions:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.editor.yank` | `ctrl+y` | Pastes the most recently deleted text. |
| `tui.editor.yankPop` | `alt+y` | Cycles through earlier deleted text after a yank. |
| `tui.editor.undo` | `ctrl+-` (`ctrl+z` on native Windows, `alt+z` on WSL) | Undoes the last editor change. |

### TUI clipboard and selection

The following table lists selection-list controls and the reserved editor copy binding:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.input.copy` | `ctrl+c` | Reserves `Ctrl+C` for clear, interrupt, and exit rather than editing. Doesn't copy selected text—mouse selection copies automatically in fullscreen mode, and `/copy` copies the last assistant message. |
| `tui.select.up` | `up` | Moves list selection up. |
| `tui.select.down` | `down` | Moves list selection down. |
| `tui.select.pageUp` | `pageUp` | Moves list selection up by one page. |
| `tui.select.pageDown` | `pageDown` | Moves list selection down by one page. |
| `tui.select.confirm` | `enter` | Confirms the highlighted selection. |
| `tui.select.cancel` | `escape`, `ctrl+c` | Cancels the active selector or dialog. |

Local copy (for `/copy` and mouse auto-copy) requires a working clipboard utility (`wl-clipboard` on Wayland, or `xclip` or `xsel` on X11). Atomic forwards copies through Operating System Command (OSC) 52 over SSH, Mosh, and Rex and as a headless Linux fallback; set `ATOMIC_CLIPBOARD_OSC52=1` (legacy `PI_CLIPBOARD_OSC52=1`) to force OSC 52 after local copy. See [Clipboard and OSC 52](/terminal-setup#clipboard-and-osc-52).

### Fullscreen transcript navigation {#tui-fullscreen-viewport}

Actions under `tui.altScreen.*` scroll the fullscreen transcript viewport above the prompt editor. For mouse clicks, text selection, auto-copy, and `ask_user_question` dialog controls, see [Transcript navigation and mouse controls](#transcript-scrolling-and-mouse).

While the main editor has focus, `home` and `end` stay with the editor, `ctrl+home` and `ctrl+end` jump to the transcript top and bottom, `pageUp` and `pageDown` scroll the transcript, and `ctrl+pageUp` and `ctrl+pageDown` scroll the editor. Focused overlays and scrollable lists (autocomplete, `/settings`, `/model`) capture scrolling keys first. In a subagent's chat, a question the subagent asks with more than 10 choices captures `pageUp` and `pageDown` for its list; `ctrl+home` and `ctrl+end` still move the transcript.

The following table compares how shared navigation keys route based on focus:

| Key | Editor focus | Transcript focus |
| --- | --- | --- |
| `home`, `end` | Editor | Editor |
| `ctrl+home`, `ctrl+end` | None | Transcript |
| `pageUp`, `pageDown` | Editor | Transcript |
| `ctrl+pageUp`, `ctrl+pageDown` | Editor | Editor |

Rebind these like any other action: for example, `"tui.altScreen.pageUp": "ctrl+pageUp"` keeps `pageUp` in the editor and moves transcript paging to `ctrl+pageUp`, and `[]` unbinds a shortcut. Focused custom components might consume viewport keys first; see the [input handling contract](/extensions/ui#custom-components).

The following table lists all `tui.altScreen.*` viewport actions:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `tui.altScreen.pageUp` | `pageUp` | Scrolls the transcript up by one page. |
| `tui.altScreen.pageDown` | `pageDown` | Scrolls the transcript down by one page. |
| `tui.altScreen.halfPageUp` | None | Scrolls the transcript up by half a page. |
| `tui.altScreen.halfPageDown` | None | Scrolls the transcript down by half a page. |
| `tui.altScreen.lineUp` | None | Scrolls the transcript up by one line. |
| `tui.altScreen.lineDown` | None | Scrolls the transcript down by one line. |
| `tui.altScreen.previousPrompt` | `ctrl+shift+up`, `ctrl+up` (`ctrl+up` alone on Windows and WSL) | Jumps to the previous message you sent or reply that calls no tools. |
| `tui.altScreen.nextPrompt` | `ctrl+shift+down`, `ctrl+down` (`ctrl+down` alone on Windows and WSL) | Jumps to the next message you sent or reply that calls no tools. |
| `tui.altScreen.top` | `ctrl+home` | Scrolls to the beginning of the transcript. |
| `tui.altScreen.bottom` | `ctrl+end` | Scrolls to the end of the transcript and follows output. |

<Note>
Atomic doesn't include a find-in-transcript shortcut. Four compatibility action IDs—`tui.altScreen.search`, `tui.altScreen.searchNext`, `tui.altScreen.searchPrevious`, and `tui.altScreen.searchClose`—stay recognized so existing `keybindings.json` files remain valid, but they have no default keys and do nothing.
</Note>

### Application

The following table lists core application shortcuts for interrupting work, exiting, opening an external editor, searching history, and pasting from the clipboard:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.interrupt` | `escape` | Stops active or queued work and restores queued messages to the editor (pauses a viewed subagent without switching to `main`). |
| `app.clear` | `ctrl+c` | Clears editor text, interrupts work, recovers an unresponsive session, or exits if pressed twice within 0.8 seconds on an empty idle prompt (while viewing a subagent, pauses it instead of exiting). |
| `app.exit` | `ctrl+d` | Exits Atomic when the editor is empty. |
| `app.suspend` | `ctrl+z` (`alt+z` on native Windows) | Suspends Atomic to the background on POSIX and WSL, or opens a PowerShell subshell on native Windows. |
| `app.editor.external` | `ctrl+g` | Opens the prompt in an external editor (`externalEditor`, `$VISUAL`, or `$EDITOR`, falling back to `notepad` on Windows or `nano` on macOS and Linux). |
| `app.history.search` | `ctrl+r` | Searches the viewed agent's past prompts and places the chosen one in the editor without sending. |
| `app.clipboard.pasteImage` | `ctrl+v` (`alt+v`, `ctrl+v` on Windows and WSL) | Pastes files on macOS, images, or text from the clipboard. |

Keep the following paste and interrupt behaviors in mind:

- **macOS clipboard paste:** Files copied in Finder paste as paths (one per line, or shell-quoted and space-separated in `!` bash mode). When the clipboard holds text instead of files or an image, `app.clipboard.pasteImage` inserts the text. Native `Cmd+V` (not configurable in `keybindings.json`) pastes images in terminals that forward empty bracketed paste or Kitty `super+v`. Inside tmux on macOS, or when a clipboard holds both text and an image, `Ctrl+V` prefers the image.
- **`Ctrl+X` routing:** `Ctrl+X` doesn't copy text. Paired with `Ctrl+K`, it stops all background work (see [Navigation](#navigation)); on [OAuth sign-in screens](/providers), it copies the sign-in URL (`app.auth.copyUrl`); in `/scoped-models`, it clears selections. Use `/copy` to copy the viewed agent's last assistant message.
- **Physical `Esc`:** Always requests cooperative cancellation without restarting the session. Pressing `Escape` twice within 500 ms on an empty, idle editor triggers `doubleEscapeAction`: `/tree` (`"tree"`, default), `/fork` (`"fork"`), or nothing (`"none"`). To change this behavior, set `doubleEscapeAction` in [Interface and display settings](/settings#interface-and-display).
- **Physical `Ctrl+C`:** Closes stuck custom dialogs (dialogs that handle `Ctrl+C` receive the first press and close on the second) and restarts an unresponsive background session process, even if you remap `app.clear`. See [Message queue](/usage#message-queue) for full interrupt and recovery rules.

### Sessions

The following table lists session-command and session-picker shortcuts:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.session.new` | None | Starts a new session (`/new`). |
| `app.session.tree` | None | Opens the session tree navigator (`/tree`). |
| `app.session.fork` | None | Forks the active session (`/fork`). |
| `app.session.resume` | None | Opens the session resume picker (`/resume`). |
| `app.session.togglePath` | `ctrl+p` | Shows or hides directory paths in the session picker. |
| `app.session.toggleSort` | `ctrl+s` | Switches sort mode in the session picker. |
| `app.session.toggleNamedFilter` | `ctrl+n` | Filters the session picker to named sessions only. |
| `app.session.rename` | `ctrl+r` | Renames the selected session (interactive `/resume` only). |
| `app.session.delete` | `ctrl+d` | Deletes the selected session. |
| `app.session.deleteNoninvasive` | `ctrl+backspace` | Deletes the selected session when the search query is empty. |

The session picker in `/resume` and `atomic -r` supports these controls and limits:

- Press `Tab` (`tui.input.tab`) to switch between sessions in the current directory and sessions across all directories.
- Press `Space` when the search box is empty to show or hide a preview pane for the selected session. Press `Esc` to close the preview before cancelling the picker.
- Press `?` (`app.keys.help`) to open the picker's key overview.
- Deleting a session (`Ctrl+D` or `Ctrl+Backspace`) asks for confirmation (`Enter` confirms; `Esc` or `Ctrl+C` cancels), can't delete the open session, and is disabled for JSON Lines (JSONL) session storage.
- Renaming a session (`Ctrl+R`) works in interactive `/resume`, not in CLI `atomic -r` or `--resume`.
- Cancelling `atomic -r` prints `No session selected` and exits with status `0`.
- While viewing a subagent, `app.session.new`, `app.session.tree`, and `app.session.fork` ask for confirmation before acting on `main`; `app.session.resume` opens its picker in place.

### Models and thinking

The following table lists shortcuts for selecting models and adjusting thinking effort:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.model.select` | `ctrl+l` | Opens the model selector (`/model`). |
| `app.model.cycleForward` | `ctrl+p` | Cycles to the next scoped model. |
| `app.model.cycleBackward` | `shift+ctrl+p` (`alt+p` on Windows and WSL) | Cycles to the previous scoped model. |
| `app.thinking.cycle` | `shift+tab` | Cycles the thinking level. |
| `app.thinking.toggle` | `ctrl+t` | Collapses or expands thinking blocks in the viewed transcript. |

Inside the `/model` (`Ctrl+L`) selector, use these keys:

- Press `←` or `→` to adjust the thinking effort of the highlighted reasoning model before selecting it.
- Press `Tab` (`tui.input.tab`) to switch between scoped models and all available models when `enabledModels` or `--models` is active.

Interactive model and thinking choices save automatically as startup defaults; there is no separate save-default shortcut. While you view a subagent, Atomic refuses model and thinking-level changes with a notice (switch to `main` to change them); `app.thinking.toggle` applies to the viewed transcript.

### Display and message queue

The following table lists shortcuts for tool expansion, OAuth URL copying, and message queuing:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.tools.expand` | `ctrl+o` | Collapses or expands tool detail in the viewed transcript (`main` or a subagent). |
| `app.auth.copyUrl` | `ctrl+x` | Copies the URL on an OAuth sign-in screen. |
| `app.message.followUp` | `alt+enter` (`ctrl+q` on Windows and WSL) | Queues a follow-up message. |
| `app.message.dequeue` | `alt+up` (`alt+q` on Windows and WSL) | Restores queued messages to the editor. |

Message queue shortcuts work identically on `main` and while viewing a subagent. See [Message queue](/usage#message-queue).

### Navigation

Atomic shares one chat screen across `main` and its subagents, with the [agent panel](/background-tasks#the-agent-panel) below the prompt and `/tasks` for full task inspection. Press `↓` on an empty prompt to focus the agent panel, `←` on an empty prompt while viewing a subagent to return to `main`, `Ctrl+X` then `Ctrl+K` (twice within 3 seconds) to stop all background work, and `?` on an empty prompt or list to show active keys. See [Background tasks](/background-tasks) for full navigation and stop workflows.

The following table lists agent-panel and `/tasks` navigation shortcuts:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.nav.back` | `left` | Goes back one level in `/tasks`, shell output, or the focused panel, and returns from a viewed subagent's empty prompt to `main`. `Esc` and `Ctrl+C` never act as this key. |
| `app.list.open` | `enter`, `right` | Switches to the selected subagent (or `main`), or opens the selected shell output. |
| `app.list.stop` | `x` | Stops the selected item (press again to confirm), or dismisses a finished item. |
| `app.list.peek` | `space` | Peeks at the selected task. |
| `app.list.filter` | `/` | Filters the list by name. |
| `app.keys.help` | `?` | Shows the active keys for the open screen. |
| `app.agents.focus` | `down` | Focuses the agent panel from an empty prompt. |
| `app.agents.chord` | `ctrl+x` | Starts a background-work chord in the main chat. |
| `app.agents.stopAll` | `ctrl+k` | After the chord key, stops all background subagents and shells (press twice to confirm). |
| `app.tasks.open` | None | Reserved for opening the task list. Unbound and inactive; use `/tasks` instead. |
| `app.tasks.input` | `i` | In `/tasks`, opens the input box to type a line into the selected interactive (`pty: true`) shell. Its row, its output, and its detail page show the key as `i input`. A shell run without `pty: true` takes no input. |
| `app.tasks.openWaited` | `alt+w` | Opens the output of the shell a waiting subagent waits on, while viewing that subagent or from its `/tasks` row. |

On macOS, `Alt+W` requires your terminal to send Option as Meta (enable **Use Option as Meta key** in Terminal.app, set Option to **Esc+** in iTerm2, set `macos-option-as-alt` in Ghostty, or set `macos_option_as_alt both` in kitty). Otherwise remap `app.tasks.openWaited`. Because `app.tasks.openWaited` takes priority while you view a waiting subagent or its `/tasks` row, avoid binding `alt+w` to another editor action.

Open question prompts and the main input box keep keyboard priority. Pressing `Esc` leaves task stdin or task detail before leaving task focus, and unbound actions show no key hint.

### Tree navigation

Inside `/tree`, typing filters entries live (automatically unfolding branches), `Backspace` edits the search query, `Esc` clears the search before closing the picker, and `←` and `→` (`tui.editor.cursorLeft` and `tui.editor.cursorRight`) page up and down alongside `PageUp` and `PageDown`.

The following table lists session-tree shortcuts:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.tree.foldOrUp` | `ctrl+left`, `alt+left` | Folds the branch segment, or jumps to the previous segment start. |
| `app.tree.unfoldOrDown` | `ctrl+right`, `alt+right` | Unfolds the branch segment, or jumps to the next segment start or branch end. |
| `app.tree.editLabel` | `shift+l` | Edits the label on the selected tree node. |
| `app.tree.toggleLabelTimestamp` | `shift+t` | Shows or hides label timestamps in the tree. |
| `app.tree.filter.default` | `ctrl+d` | Sets the tree filter to the default view. |
| `app.tree.filter.noTools` | `ctrl+t` | Hides or shows tool results in the tree. |
| `app.tree.filter.userOnly` | `ctrl+u` | Filters the tree to user messages only. |
| `app.tree.filter.labeledOnly` | `ctrl+l` | Filters the tree to labeled entries only. |
| `app.tree.filter.all` | `ctrl+a` | Shows all entries in the tree. |
| `app.tree.filter.cycleForward` | `ctrl+o` | Cycles the tree filter forward. |
| `app.tree.filter.cycleBackward` | `shift+ctrl+o` | Cycles the tree filter backward. |

### Scoped models selector

Use these shortcuts inside `/scoped-models`. Pressing `Enter` enables or disables the selected model, typing filters by model or provider name, and pressing `Esc` or `Ctrl+C` clears the search before closing. Changes save automatically.

The following table lists `/scoped-models` shortcuts:

| Keybinding ID | Default | Description |
| --- | --- | --- |
| `app.models.enableAll` | `ctrl+a` | Enables all models (or all matching the search). |
| `app.models.clearAll` | `ctrl+x` | Clears all models (or all matching the search). |
| `app.models.toggleProvider` | `ctrl+p` | Enables or disables all models for the highlighted provider. |
| `app.models.reorderUp` | `alt+up` (`alt+q` on Windows and WSL) | Moves the selected model up in the cycle order. |
| `app.models.reorderDown` | `alt+down` | Moves the selected model down in the cycle order. |

### Non-configurable and bundled extension shortcuts

The following table lists global shortcuts and bundled extension shortcuts that aren't configured in `keybindings.json`:

| Shortcut | Scope | Action |
| --- | --- | --- |
| `Shift+Ctrl+D` | Global (non-configurable) | Appends a TUI render and unredacted session-message snapshot to `~/.atomic/agent/atomic-debug.log` (see [Enable debug mode](/development#debugging)). |
| `Cmd+V` (macOS) | Global (non-configurable) | Pastes clipboard images in terminals that forward empty bracketed paste or Kitty `super+v`. |
| `Alt+M` | Bundled [Intercom](/intercom) extension | Opens the Intercom session list overlay. |
| `Ctrl+Shift+S` | Bundled [Web access](/web-access#slash-commands-and-shortcuts) extension | Opens the browser search curator while a search runs (configure with `shortcuts.curate` in `~/.atomic/web-search.json`). |
| `Ctrl+Shift+W` | Bundled [Web access](/web-access#slash-commands-and-shortcuts) extension | Shows or hides the live web-search activity monitor (configure with `shortcuts.activity` in `~/.atomic/web-search.json`). |

## Transcript navigation and mouse controls {#transcript-scrolling-and-mouse}

Interactive sessions run fullscreen with a scrollable transcript above the docked editor. See [Fullscreen transcript navigation](#tui-fullscreen-viewport) for keyboard paging and jump bindings.

The following mouse interactions work across the fullscreen TUI:

- **Expandable blocks:** Single-click any expandable block (title, preview, `... +N lines`, or its inline `(ctrl+o to expand)` hint) to expand or collapse that block on `main` or a subagent. This includes grouped-call summaries, finished-agent cards, `!` shell blocks, Intercom messages, task notices, skill blocks, branch summaries, and compaction boundaries. Single clicks wait 0.5 seconds after release so double-clicks, triple-clicks, and drags select text without folding blocks; clicking a link opens the link. A block keeps its clicked state until `Ctrl+O` resets every block together (thinking blocks expand or collapse separately with `Ctrl+T`).
- **Key hints:** Click a key hint under the prompt, at the bottom of `/tasks`, in dialogs or pickers, in the `?` overlay, or inside notices to trigger that key for the active view. In multi-key hints (`pgup/pgdn scroll`, `↑↓ select`, `1-4 pick`), click the specific key; clicking the trailing label triggers the last key. Slash-command hints such as `/tasks to manage` run the command while preserving your prompt draft, and empty-prompt keys (`?`, `↓`) work when clicked even if the editor holds text. Dragging across a hint selects text; hints behind an open dialog stay inactive.
- **Mouse wheel and scrolling:** The mouse wheel scrolls the region under the pointer (and scrolls the transcript when over the editor or footer). Hold `Alt` while scrolling to move five times as far when your terminal forwards Alt with wheel events. While scrolled up, the active turn's opening prompt stays pinned at the top, and a centered pill above the editor reads `↓ jump to bottom · ctrl+end` (or `↓ N new messages · ctrl+end` after messages arrive). Click the pill or press `ctrl+end` to return to the end. Viewed subagent transcripts and `/tasks` shell views scroll independently without moving `main`.
- **Text selection while scrolling:** A selection stays anchored to the text you selected while its view scrolls, and the copy on release includes rows that scrolled out of view while you held the button. See [Mouse, trackpad, and text selection](/terminal-setup#mouse-trackpad-and-text-selection).
- **Auto-copy and Windows right-click paste:** Drag to select characters, double-click for a word or path, and triple-click for a line. Selection copies automatically unless `fullscreenCopyOnSelect` is `false`. On native Windows, pressing the secondary mouse button pastes clipboard text into the focused component, except inside VS Code's integrated terminal (`TERM_PROGRAM=vscode`). See [Clipboard and mouse behavior](/terminal-setup#clipboard-and-mouse-behavior).

### Dialog controls (`ask_user_question`)

Transcript scroll keys stay active while the bottom-pinned [`ask_user_question`](/tools#ask_user_question) dialog or Notes view is open. Use the following keys inside the dialog:

- `↑` / `↓`: move between options.
- `Enter`: select an option (`Enter` or `Space` checks or clears multi-select checkboxes).
- **Type something.** row: type a custom free-text answer.
- `n`: add a note.
- `Tab` or `←` / `→`: switch between questions.
- `Esc`: cancel the dialog.

## Preset examples

Copy either preset into `~/.atomic/agent/keybindings.json` and run `/reload` to apply it.

### Emacs preset

The following configuration binds prompt history and Emacs-style movement and deletion keys:

```json
{
  "tui.editor.historyPrevious": "ctrl+p",
  "tui.editor.historyNext": "ctrl+n",
  "tui.editor.cursorLeft": ["left", "ctrl+b"],
  "tui.editor.cursorRight": ["right", "ctrl+f"],
  "tui.editor.cursorWordLeft": ["alt+left", "alt+b"],
  "tui.editor.cursorWordRight": ["alt+right", "alt+f"],
  "tui.editor.deleteCharForward": ["delete", "ctrl+d"],
  "tui.editor.deleteCharBackward": ["backspace", "ctrl+h"],
  "tui.input.newLine": ["shift+enter", "ctrl+j"]
}
```

### Vim-style movement preset

The following configuration adds `Alt+H/J/K/L` cursor movement and word jumps while leaving `alt+w` free for `app.tasks.openWaited`:

```json
{
  "tui.editor.cursorUp": ["up", "alt+k"],
  "tui.editor.cursorDown": ["down", "alt+j"],
  "tui.editor.cursorLeft": ["left", "alt+h"],
  "tui.editor.cursorRight": ["right", "alt+l"],
  "tui.editor.cursorWordLeft": ["alt+left", "alt+b"],
  "tui.editor.cursorWordRight": ["alt+right", "alt+e"]
}
```

## Troubleshoot keybindings {#troubleshooting}

Use the following checks when a shortcut doesn't respond as configured:

- **A remapped shortcut stopped working and its default also disappeared:** Check `keybindings.json` for a typo, a duplicate modifier (such as `ctrl+ctrl+p`), or a modifier combined with `escape`. Unrecognized key strings replace defaults silently.
- **`Shift+Enter` submits instead of inserting a newline:** Press `Ctrl+J` right away, or configure your terminal for modified keys (see [Configure your terminal](/terminal-setup) or [Run Atomic in tmux](/tmux)).
- **`Alt` shortcuts don't work on macOS:** Configure your terminal to send Option as Meta (see [Navigation](#navigation)), or remap the action in `keybindings.json`.
- **An extension shortcut was skipped:** Check whether its key collides with one of the 17 reserved built-in actions. Remapping the built-in action in `keybindings.json` frees its old key.

## Next steps

Explore related shortcut and terminal setup guides:

- [Slash commands](/slash-commands): look up every built-in and bundled extension command.
- [Configure your terminal](/terminal-setup): enable Kitty keyboard protocol, clipboard copy, and hyperlinks.
- [Run Atomic on Windows](/windows): review Windows and WSL keybinding defaults.
