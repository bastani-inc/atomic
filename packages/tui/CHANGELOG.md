# Changelog

This package is Atomic's fork of `@earendil-works/pi-tui`. Its history up to the fork point, pi `v1.5.2`, lives in [earendil-works/pi](https://github.com/earendil-works/pi/blob/v1.5.2/packages/tui/CHANGELOG.md).

## [Unreleased]

## [0.11.0] - 2026-12-07

### Added

- `Component.renderOffscreen?(width)` gives the rows a `WindowedContainer` measures a component with while it is out of view, without asking for new content. The background sweep uses it when a child has it; a child in view is always drawn with `render()` ([#7320](https://github.com/bastani-inc/atomic/pull/7320)).
- `Component.selectionRows?()` lets a component that scrolls rows of its own report which document rows its last render drew. `TuiAltScreen` holds a selection over it in document rows, so the highlight follows the text as the component scrolls and a copy reads rows scrolled out of view ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

### Fixed

- Kitty image header parsing now scans lines in linear time instead of backtracking on repeated unterminated `\x1b_G` prefixes, preventing stalls on crafted terminal output.
- An overlay opened with `showOverlay` now hides each Kitty or iTerm2 image whose rows it covers, including an image another overlay draws, until the overlay closes. Before, the image's own row stayed on screen in place of the overlay's row, and a Kitty image was drawn over the overlay's text below it ([#7538](https://github.com/bastani-inc/atomic/pull/7538)).
- `TuiAltScreen` anchors a selection made in a `ScrollView` outside every overlay to the scroll view's rows even while an overlay is open elsewhere, and no longer draws a selection's highlight over an overlay above it ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

## [0.11.0-alpha.1] - 2026-12-07

### Added

- `Component.renderOffscreen?(width)` gives the rows a `WindowedContainer` measures a component with while it is out of view, without asking for new content. The background sweep uses it when a child has it; a child in view is always drawn with `render()` ([#7320](https://github.com/bastani-inc/atomic/pull/7320)).
- `Component.selectionRows?()` lets a component that scrolls rows of its own report which document rows its last render drew. `TuiAltScreen` holds a selection over it in document rows, so the highlight follows the text as the component scrolls and a copy reads rows scrolled out of view ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

### Fixed

- An overlay opened with `showOverlay` now hides each Kitty or iTerm2 image whose rows it covers, including an image another overlay draws, until the overlay closes. Before, the image's own row stayed on screen in place of the overlay's row, and a Kitty image was drawn over the overlay's text below it ([#7538](https://github.com/bastani-inc/atomic/pull/7538)).
- `TuiAltScreen` anchors a selection made in a `ScrollView` outside every overlay to the scroll view's rows even while an overlay is open elsewhere, and no longer draws a selection's highlight over an overlay above it ([#7379](https://github.com/bastani-inc/atomic/issues/7379)).

## [0.10.27] - 2026-12-02

### Added

- `TUI.isRunning` says whether a renderer draws on its terminal, from `start()` until `stop()` or `handOffTerminal()`, and `TUI.onRunningChange()` calls a listener each time that changes, so a host can tell when other output would be drawn over the screen. Both are optional in the `TUI` interface, so other implementations still type-check ([#6977](https://github.com/bastani-inc/atomic/issues/6977))

## [0.10.27-alpha.1] - 2026-12-02

### Added

- `TUI.isRunning` says whether a renderer draws on its terminal, from `start()` until `stop()` or `handOffTerminal()`, and `TUI.onRunningChange()` calls a listener each time that changes, so a host can tell when other output would be drawn over the screen. Both are optional in the `TUI` interface, so other implementations still type-check ([#6977](https://github.com/bastani-inc/atomic/issues/6977))

## [0.10.26] - 2026-12-01

### Added

- `registerKittyImageLines(lines)` records the Kitty images in lines another process drew, such as Atomic's isolated engine, so this process crops them, finds them above a scroll view's viewport, and places them again without uploading an unchanged image twice ([#6966](https://github.com/bastani-inc/atomic/pull/6966))

### Fixed

- Kitty images in a scroll view are cropped by the rows and pixel size their own line carries, so an image rendered in another process or module instance, or rendered at another width, no longer covers the rows below the viewport while scrolling, and stays visible as its first rows scroll above the viewport ([#6966](https://github.com/bastani-inc/atomic/pull/6966))

## [0.10.26-alpha.1] - 2026-12-01

### Added

- `registerKittyImageLines(lines)` records the Kitty images in lines another process drew, such as Atomic's isolated engine, so this process crops them, finds them above a scroll view's viewport, and places them again without uploading an unchanged image twice ([#6966](https://github.com/bastani-inc/atomic/pull/6966))

### Fixed

- Kitty images in a scroll view are cropped by the rows and pixel size their own line carries, so an image rendered in another process or module instance, or rendered at another width, no longer covers the rows below the viewport while scrolling, and stays visible as its first rows scroll above the viewport ([#6966](https://github.com/bastani-inc/atomic/pull/6966))

## [0.10.24] - 2026-11-30

### Fixed

- Fixed an out-of-bounds read in `StdinBuffer` when processing standalone double-ESC (`\x1b\x1b`) sequences ([#6934](https://github.com/bastani-inc/atomic/pull/6934)).
- Hardened fallback TUI crash-log creation when no log directory is configured to use a private `0o700` temporary directory and exclusive `0o600` file creation ([#6936](https://github.com/bastani-inc/atomic/pull/6936)).

## [0.10.24-alpha.1] - 2026-11-30

### Fixed

- Fixed an out-of-bounds read in `StdinBuffer` when processing standalone double-ESC (`\x1b\x1b`) sequences ([#6934](https://github.com/bastani-inc/atomic/pull/6934)).
- Hardened fallback TUI crash-log creation when no log directory is configured to use a private `0o700` temporary directory and exclusive `0o600` file creation ([#6936](https://github.com/bastani-inc/atomic/pull/6936)).

## [0.10.16] - 2026-11-27

### Fixed

- Long animation intervals and configurable UI timeouts no longer fire immediately when they exceed about 25 days ([#6807](https://github.com/bastani-inc/atomic/issues/6807), [#6812](https://github.com/bastani-inc/atomic/pull/6812)).

## [0.10.16-alpha.1] - 2026-11-27

### Fixed

- Long animation intervals and configurable UI timeouts no longer fire immediately when they exceed about 25 days ([#6807](https://github.com/bastani-inc/atomic/issues/6807), [#6812](https://github.com/bastani-inc/atomic/pull/6812)).

## [0.10.11] - 2026-11-27

### Breaking Changes

- This package now needs Node.js 24.20.0 or newer, in the Node.js 24 LTS line (`engines.node` is `>=24.20.0`, up from `>=22.19.0`). Check with `node --version`, and upgrade from [nodejs.org](https://nodejs.org/en/download) or with `nvm install 24`, `fnm install 24`, or `mise use -g node@24`. Node.js releases before 24.15.0 bundle a SQLite version with a [bug that can corrupt](https://www.sqlite.org/wal.html#walresetbug) a database opened by a writer and a reader at once, and Node.js 24.17.0 through 24.19.0 reject valid certificates for IPv6 addresses ([nodejs/node#64145](https://github.com/nodejs/node/pull/64145)) ([#6579](https://github.com/bastani-inc/atomic/pull/6579)).

## [0.10.11-alpha.1] - 2026-11-25

### Breaking Changes

- This package now needs Node.js 24.20.0 or newer, in the Node.js 24 LTS line (`engines.node` is `>=24.20.0`, up from `>=22.19.0`). Check with `node --version`, and upgrade from [nodejs.org](https://nodejs.org/en/download) or with `nvm install 24`, `fnm install 24`, or `mise use -g node@24`. Node.js releases before 24.15.0 bundle a SQLite version with a [bug that can corrupt](https://www.sqlite.org/wal.html#walresetbug) a database opened by a writer and a reader at once, and Node.js 24.17.0 through 24.19.0 reject valid certificates for IPv6 addresses ([nodejs/node#64145](https://github.com/nodejs/node/pull/64145)) ([#6579](https://github.com/bastani-inc/atomic/pull/6579)).

## [0.10.10] - 2026-11-24

### Fixed

- `ProcessTerminal.restoreOnExit()` now emits OSC 7501 `state=clear` when program status reporting is active, matching `stop()` ([#6552](https://github.com/bastani-inc/atomic/pull/6552)).

## [0.10.10-alpha.1] - 2026-11-24

### Fixed

- `ProcessTerminal.restoreOnExit()` now emits OSC 7501 `state=clear` when program status reporting is active, matching `stop()` ([#6552](https://github.com/bastani-inc/atomic/pull/6552)).

## [0.10.6] - 2026-11-23

### Changed

- `SelectList` now marks the selected row with Atomic's `∀` cursor instead of `❯`, matching Atomic's other pickers ([#6507](https://github.com/bastani-inc/atomic/pull/6507)).

## [0.10.6-alpha.1] - 2026-11-23

### Changed

- `SelectList` now marks the selected row with Atomic's `∀` cursor instead of `❯`, matching Atomic's other pickers ([#6507](https://github.com/bastani-inc/atomic/pull/6507)).

## [0.10.5] - 2026-11-23

### Changed

- Deferred `Intl.Segmenter` and internal Unicode regex initialization until first use, narrowed the Dingbats emoji pre-filter so non-emoji UI glyphs such as `❯` skip compiling the RGI emoji pattern, and bundled shared package chunks without `__esmMin` wrappers so Node's compile cache pre-compiles them ([#6455](https://github.com/bastani-inc/atomic/pull/6455)).

### Fixed

- `WindowedContainer.layoutWindow()` now bounds each layout pass by actual rendered row heights (rendering only the visible viewport on a cold unmeasured frame, walking backwards from the end when following the tail, and anchoring around the requested top otherwise) instead of iterating over stale 1-row estimates, and `sliceWithWidth()`, `extractSegments()`, and `getGraphemeCellRange()` fast-path pure printable ASCII runs to keep scrollbar and pinned-prompt compositing fast when paging through large transcripts ([#6495](https://github.com/bastani-inc/atomic/pull/6495)).
- `extractSegments()`, `sliceWithWidth()`, and `getGraphemeCellRange()` now fall back to grapheme scanning on negative or non-integer column bounds so edge-case calls match the grapheme path identically ([#6504](https://github.com/bastani-inc/atomic/pull/6504)).

## [0.10.5-alpha.1] - 2026-11-23

### Changed

- Deferred `Intl.Segmenter` and internal Unicode regex initialization until first use, narrowed the Dingbats emoji pre-filter so non-emoji UI glyphs such as `❯` skip compiling the RGI emoji pattern, and bundled shared package chunks without `__esmMin` wrappers so Node's compile cache pre-compiles them ([#6455](https://github.com/bastani-inc/atomic/pull/6455)).

### Fixed

- `WindowedContainer.layoutWindow()` now bounds each layout pass by actual rendered row heights (rendering only the visible viewport on a cold unmeasured frame, walking backwards from the end when following the tail, and anchoring around the requested top otherwise) instead of iterating over stale 1-row estimates, and `sliceWithWidth()`, `extractSegments()`, and `getGraphemeCellRange()` fast-path pure printable ASCII runs to keep scrollbar and pinned-prompt compositing fast when paging through large transcripts ([#6495](https://github.com/bastani-inc/atomic/pull/6495)).
- `extractSegments()`, `sliceWithWidth()`, and `getGraphemeCellRange()` now fall back to grapheme scanning on negative or non-integer column bounds so edge-case calls match the grapheme path identically ([#6504](https://github.com/bastani-inc/atomic/pull/6504)).

## [0.10.4] - 2026-11-22

### Added

- `TuiAltScreen.onViewportChange(listener)` calls the listener after each input, late single click and painted frame, so a caller can wait for `isPointerIdle()` without polling ([#6183](https://github.com/bastani-inc/atomic/pull/6183))
- `Editor.setAutocompleteProvider(provider, { preserveSelection: true, refreshMenu: true })` shows the new provider's rows in an open menu in which nothing was chosen, whether it lists commands, arguments or files ([#6183](https://github.com/bastani-inc/atomic/pull/6183), [#6213](https://github.com/bastani-inc/atomic/pull/6213))
- `EditorComponent.setAutocompleteProvider` takes the same optional second argument, so an editor built on `Editor` keeps its menu when its host replaces the provider ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- `slashCommandHint(text, route)` and `commandHintAction(command, route)` take an optional route: a click on the hint hands the command to the `setHintCommandHandler` handler with that route as its second argument, so the handler can run it where the hint was drawn. A renderer from an earlier version draws a routed hint as text ([#6307](https://github.com/bastani-inc/atomic/pull/6307)).
- `Editor.setTextAsTyped(text)` puts text in the prompt as `setText` does and starts the completion lookup that typing its last character would start: at once, or when the editor gets a provider if the prompt still holds that text and cursor ([#6297](https://github.com/bastani-inc/atomic/pull/6297))
- `ProcessTerminal.isWritingOwnOutput()` tells whether a process terminal is writing its own output to standard output right now (a frame, a query, a mode it sets), so a wrapper of `process.stdout.write` can tell that output apart from what other code writes ([#6344](https://github.com/bastani-inc/atomic/pull/6344))

### Changed

- The package no longer includes declaration maps (`.d.ts.map`). They pointed at TypeScript sources that the package does not include, so editors could not follow them. The declarations themselves are unchanged.
- `findHelperExecutable(name)` and `findHelperExecutableAsync(name)` return a program's absolute path in PATH's absolute directories, never the working directory unless PATH names it, and `helperLaunch(name)` with `missingHelperOptions(launch)` start it, or fail as starting a missing program does.

### Fixed

- A lookup that `setAutocompleteProvider(..., { preserveSelection: true })` retries for the new provider no longer raises an unhandled rejection when the provider fails, and later lookups still run ([#6183](https://github.com/bastani-inc/atomic/pull/6183))
- A completion lookup whose provider throws or rejects finds nothing instead of raising an unhandled rejection and stopping every later lookup, and a provider that ignores its abort signal holds the next lookup for at most 100 ms instead of indefinitely ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- `setAutocompleteProvider(..., { preserveSelection: true })` asks the new provider for a lookup still under way also when a menu is open, so the rows that follow come from the new provider ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- A lookup's answer shows at the next render. Keys pressed before then act on the menu as it was drawn while it answers the prompt's text, so an answer that reorders the rows, or that the replacement of a provider brings, no longer changes which row Enter or Tab takes or opens a menu the user has not seen; a press or click on rows that changed since they were drawn chooses nothing ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- A completion lookup typed before the editor had a provider (`/`, an `@` token, a trigger character, Tab) starts when `setAutocompleteProvider` gives it one, unless a later key that starts no lookup itself (an edit, a cursor move, undo, a history step, Esc) or a click that places the cursor came first; `snapshotDraft()` and `restoreDraft()` carry it to the editor that takes the prompt ([#6224](https://github.com/bastani-inc/atomic/pull/6224), [#6297](https://github.com/bastani-inc/atomic/pull/6297)).
- The check whether tmux forwards hyperlinks runs `tmux` only from the absolute directories in PATH; the working directory counts only when PATH names it.
- Updated `BUNDLED_COMMAND_NAMES` to match registered bundled commands: removed `mcp-auth` and added `llama` ([#6389](https://github.com/bastani-inc/atomic/pull/6389)).

## [0.10.4-alpha.2] - 2026-11-22

### Added

- `slashCommandHint(text, route)` and `commandHintAction(command, route)` take an optional route: a click on the hint hands the command to the `setHintCommandHandler` handler with that route as its second argument, so the handler can run it where the hint was drawn. A renderer from an earlier version draws a routed hint as text ([#6307](https://github.com/bastani-inc/atomic/pull/6307)).
- `Editor.setTextAsTyped(text)` puts text in the prompt as `setText` does and starts the completion lookup that typing its last character would start: at once, or when the editor gets a provider if the prompt still holds that text and cursor ([#6297](https://github.com/bastani-inc/atomic/pull/6297))
- `ProcessTerminal.isWritingOwnOutput()` tells whether a process terminal is writing its own output to standard output right now (a frame, a query, a mode it sets), so a wrapper of `process.stdout.write` can tell that output apart from what other code writes ([#6344](https://github.com/bastani-inc/atomic/pull/6344))

### Fixed

- A click that places the cursor drops a completion lookup typed before the editor had a provider, as a key that starts no lookup does, so clicking away and back no longer starts it when the provider arrives ([#6297](https://github.com/bastani-inc/atomic/pull/6297))
- Updated `BUNDLED_COMMAND_NAMES` to match registered bundled commands: removed `mcp-auth` and added `llama` ([#6389](https://github.com/bastani-inc/atomic/pull/6389)).

## [0.10.4-alpha.1] - 2026-11-22

### Added

- `TuiAltScreen.onViewportChange(listener)` calls the listener after each input, late single click and painted frame, so a caller can wait for `isPointerIdle()` without polling ([#6183](https://github.com/bastani-inc/atomic/pull/6183))
- `Editor.setAutocompleteProvider(provider, { preserveSelection: true, refreshMenu: true })` shows the new provider's rows in an open menu in which nothing was chosen, whether it lists commands, arguments or files ([#6183](https://github.com/bastani-inc/atomic/pull/6183), [#6213](https://github.com/bastani-inc/atomic/pull/6213))
- `EditorComponent.setAutocompleteProvider` takes the same optional second argument, so an editor built on `Editor` keeps its menu when its host replaces the provider ([#6213](https://github.com/bastani-inc/atomic/pull/6213))

### Changed

- The package no longer includes declaration maps (`.d.ts.map`). They pointed at TypeScript sources that the package does not include, so editors could not follow them. The declarations themselves are unchanged.
- `findHelperExecutable(name)` and `findHelperExecutableAsync(name)` return a program's absolute path in PATH's absolute directories, never the working directory unless PATH names it, and `helperLaunch(name)` with `missingHelperOptions(launch)` start it, or fail as starting a missing program does.

### Fixed

- A lookup that `setAutocompleteProvider(..., { preserveSelection: true })` retries for the new provider no longer raises an unhandled rejection when the provider fails, and later lookups still run ([#6183](https://github.com/bastani-inc/atomic/pull/6183))
- A completion lookup whose provider throws or rejects finds nothing instead of raising an unhandled rejection and stopping every later lookup, and a provider that ignores its abort signal holds the next lookup for at most 100 ms instead of indefinitely ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- `setAutocompleteProvider(..., { preserveSelection: true })` asks the new provider for a lookup still under way also when a menu is open, so the rows that follow come from the new provider ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- A lookup's answer shows at the next render. Keys pressed before then act on the menu as it was drawn while it answers the prompt's text, so an answer that reorders the rows, or that the replacement of a provider brings, no longer changes which row Enter or Tab takes or opens a menu the user has not seen; a press or click on rows that changed since they were drawn chooses nothing ([#6213](https://github.com/bastani-inc/atomic/pull/6213))
- A completion lookup typed before the editor had a provider (`/`, an `@` token, a trigger character, Tab) starts when `setAutocompleteProvider` gives it one, unless a later key that starts no lookup itself (an edit, a cursor move, undo, a history step, Esc) came first; `snapshotDraft()` and `restoreDraft()` carry it to the editor that takes the prompt ([#6224](https://github.com/bastani-inc/atomic/pull/6224))
- The check whether tmux forwards hyperlinks runs `tmux` only from the absolute directories in PATH; the working directory counts only when PATH names it.

## [0.10.3] - 2026-11-21

### Added

- `TuiAltScreen.isPointerIdle()` tells whether rows can move on screen without changing what the user selects, presses, drags or searches ([#5693](https://github.com/bastani-inc/atomic/issues/5693)).

## [0.10.3-alpha.1] - 2026-11-21

### Added

- `TuiAltScreen.isPointerIdle()` tells whether rows can move on screen without changing what the user selects, presses, drags or searches ([#5693](https://github.com/bastani-inc/atomic/issues/5693)).

## [0.10.1] - 2026-11-20

### Added

- `withoutKeyHints(line, drop)` turns the hints for the keys `drop` accepts back into plain text, keeping their text, their style and every other hint, so a click on that text reaches the component that draws it ([#6062](https://github.com/bastani-inc/atomic/pull/6062)).

### Fixed

- `TuiAltScreen` keeps what was on screen before it started (the shell, or the screen an external editor left) until its first frame replaces it in one synchronized update, instead of showing a blank screen while that frame is prepared. This applies each time it starts, including after `stop()`. A first frame that comes more than 50 ms after the start ends that update and begins a new one, so it still draws in one step; the cleared screen shows briefly first, as before. WezTerm and Alacritty answer the startup queries only once an update ends, so they enter fullscreen as before ([#6056](https://github.com/bastani-inc/atomic/pull/6056)).

## [0.10.1-alpha.1] - 2026-11-20

### Added

- `withoutKeyHints(line, drop)` turns the hints for the keys `drop` accepts back into plain text, keeping their text, their style and every other hint, so a click on that text reaches the component that draws it ([#6062](https://github.com/bastani-inc/atomic/pull/6062)).

### Fixed

- `TuiAltScreen` keeps what was on screen before it started (the shell, or the screen an external editor left) until its first frame replaces it in one synchronized update, instead of showing a blank screen while that frame is prepared. This applies each time it starts, including after `stop()`. A first frame that comes more than 50 ms after the start ends that update and begins a new one, so it still draws in one step; the cleared screen shows briefly first, as before. WezTerm and Alacritty answer the startup queries only once an update ends, so they enter fullscreen as before ([#6056](https://github.com/bastani-inc/atomic/pull/6056)).

## [0.10.0] - 2026-11-20

### Breaking Changes

- The bundled command names no longer include `workflows` or `workflow-authoring`. If your extension uses either name, mark clickable hints explicitly with `slashCommandHint()` rather than relying on built-in command recognition ([#5926](https://github.com/bastani-inc/atomic/pull/5926)).

### Added

- A stateless component returned by a chat renderer can declare `historyReplayable: true` so that saved pages can recreate it without keeping the original instance ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).
- Components in a `WindowedContainer` can set `selectionTextMayChangeOnReplay` to keep a fullscreen selection faithful to the text the user saw, even when the component is recreated before copying ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).
- `ScrollView.scrollTo(row, { exact: true })` shows that row in the next frame even when rows above it change before then, for a jump such as going to the start of a transcript that is still being loaded ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).

### Fixed

- Hiding and showing a fullscreen dialog before the next paint cancels a held single click and any pending single-click action on that dialog. A control that took the press still receives its release; double- and triple-click text selection keeps its clipboard behavior ([#5643](https://github.com/bastani-inc/atomic/issues/5643)).
- Whole-line key hints recognize a tab or Unicode space between a named key and its label. In `esc / a destination`, an unbound `a` starts the slash key's label. In `1/2 / esc pick`, bound digits and Escape are clickable; numeric ratios stay plain ([#5656](https://github.com/bastani-inc/atomic/issues/5656)).
- A wheel or page-key scroll in a `ScrollView` over a `WindowedContainer` now moves from the rows the last frame showed when rows above them are added or removed before the next frame, so content loaded or released above the reader while they scroll no longer skips or repeats rows. While a history anchor is on screen, the rows after it keep their place, so pages mounted right after the anchor appear above what the reader sees ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).

## [0.10.0-alpha.1] - 2026-11-20

### Breaking Changes

- The bundled command names no longer include `workflows` or `workflow-authoring`. If your extension uses either name, mark clickable hints explicitly with `slashCommandHint()` rather than relying on built-in command recognition ([#5926](https://github.com/bastani-inc/atomic/pull/5926)).

### Added

- A stateless component returned by a chat renderer can declare `historyReplayable: true` so that saved pages can recreate it without keeping the original instance ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).
- Components in a `WindowedContainer` can set `selectionTextMayChangeOnReplay` to keep a fullscreen selection faithful to the text the user saw, even when the component is recreated before copying ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).
- `ScrollView.scrollTo(row, { exact: true })` shows that row in the next frame even when rows above it change before then, for a jump such as going to the start of a transcript that is still being loaded ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).

### Fixed

- Hiding and showing a fullscreen dialog before the next paint cancels a held single click and any pending single-click action on that dialog. A control that took the press still receives its release; double- and triple-click text selection keeps its clipboard behavior ([#5643](https://github.com/bastani-inc/atomic/issues/5643)).
- Whole-line key hints recognize a tab or Unicode space between a named key and its label. In `esc / a destination`, an unbound `a` starts the slash key's label. In `1/2 / esc pick`, bound digits and Escape are clickable; numeric ratios stay plain ([#5656](https://github.com/bastani-inc/atomic/issues/5656)).
- A wheel or page-key scroll in a `ScrollView` over a `WindowedContainer` now moves from the rows the last frame showed when rows above them are added or removed before the next frame, so content loaded or released above the reader while they scroll no longer skips or repeats rows. While a history anchor is on screen, the rows after it keep their place, so pages mounted right after the anchor appear above what the reader sees ([#5593](https://github.com/bastani-inc/atomic/issues/5593)).

## [0.9.90] - 2026-11-19

### Added

- `clickableHint()`, `clickableKeysHint()`, `clickableKeyTextHint()`, `clickableHintText()` and `slashCommandHint()` mark hint text with the key or slash command a click on it runs; the marks take no columns and never reach the terminal. In the fullscreen renderer a single left click on a marked hint sends its key through the input path, as a key press, to whatever has the keyboard, and a hint drawn under an overlay that has the keyboard runs nothing. A hint keeps its action on every row it wraps onto, and ends where its text does when it is truncated or an overlay covers part of it. `setHintCommandHandler()` receives the slash commands, `isHintActivation()` tells a component that the key it handles came from a click, and `keyInputData(keyId)` returns the input a key sends, including modified function keys such as Ctrl+F1. A press and release do nothing if a repaint changes the hint's action without changing its text. In a key hint such as `esc / enter`, clicking the separator presses the preceding key; in `esc / / pick`, clicking the last slash or `pick` presses `/`, whether you pass the whole hint as text or supply its label separately. `clickableHintText(text, bindings)` accepts bare letters, digits and punctuation as keys only when explicitly bound, apart from a literal slash after a recognized key; counts, ratios and paths are not shortcut hints. Only core commands and currently registered bundled commands are inferred from text; mark a custom command with `slashCommandHint()`. An unregistered command hint does not submit a message. Hint markers do not add a blank row or preserve extra trailing spaces when a label wraps
- A mouse handler can return `whenSingleClick` for a single click. It runs once the click cannot become a double- or triple-click: `MULTI_CLICK_INTERVAL_MS` (500 ms, now exported) after the press with no second press on the same spot. A second press there cancels it, so text selection by double- and triple-click never triggers it.
- `Editor.setAutocompleteProvider(provider, { preserveSelection: true })` keeps an open menu and its provider for the current choice. The next lookup uses the new provider. A lookup that has not opened a menu can retry with the new provider. Without the option, replacing the provider closes the menu as before.

### Fixed

- Holding the second press of a double-click no longer runs single-click actions on components that take their own presses. A system clock adjustment does not delay a pending single click. A wheel turn, drag or loss of terminal focus breaks the click sequence. A single click that clears a text selection still acts on the item, and clicking two different items painted at the same cell runs both single-click actions ([#5562](https://github.com/bastani-inc/atomic/issues/5562)).

## [0.9.90-alpha.1] - 2026-11-19

### Added

- `clickableHint()`, `clickableKeysHint()`, `clickableKeyTextHint()`, `clickableHintText()` and `slashCommandHint()` mark hint text with the key or slash command a click on it runs; the marks take no columns and never reach the terminal. In the fullscreen renderer a single left click on a marked hint sends its key through the input path, as a key press, to whatever has the keyboard, and a hint drawn under an overlay that has the keyboard runs nothing. A hint keeps its action on every row it wraps onto, and ends where its text does when it is truncated or an overlay covers part of it. `setHintCommandHandler()` receives the slash commands, `isHintActivation()` tells a component that the key it handles came from a click, and `keyInputData(keyId)` returns the input a key sends, including modified function keys such as Ctrl+F1. A press and release do nothing if a repaint changes the hint's action without changing its text. In a key hint such as `esc / enter`, clicking the separator presses the preceding key; in `esc / / pick`, clicking the last slash or `pick` presses `/`, whether you pass the whole hint as text or supply its label separately. `clickableHintText(text, bindings)` accepts bare letters, digits and punctuation as keys only when explicitly bound, apart from a literal slash after a recognized key; counts, ratios and paths are not shortcut hints. Only core commands and currently registered bundled commands are inferred from text; mark a custom command with `slashCommandHint()`. An unregistered command hint does not submit a message. Hint markers do not add a blank row or preserve extra trailing spaces when a label wraps
- A mouse handler can return `whenSingleClick` for a single click. It runs once the click cannot become a double- or triple-click: `MULTI_CLICK_INTERVAL_MS` (500 ms, now exported) after the press with no second press on the same spot. A second press there cancels it, so text selection by double- and triple-click never triggers it.
- `Editor.setAutocompleteProvider(provider, { preserveSelection: true })` keeps an open menu and its provider for the current choice. The next lookup uses the new provider. A lookup that has not opened a menu can retry with the new provider. Without the option, replacing the provider closes the menu as before.

### Fixed

- Holding the second press of a double-click no longer runs single-click actions on components that take their own presses. A system clock adjustment does not delay a pending single click. A wheel turn, drag or loss of terminal focus breaks the click sequence. A single click that clears a text selection still acts on the item, and clicking two different items painted at the same cell runs both single-click actions ([#5562](https://github.com/bastani-inc/atomic/issues/5562)).

## [0.9.89] - 2026-11-18

### Added

- `WindowedContainer`, a vertical list a fullscreen `ScrollView` lays out by its visible window: frames render only the children on screen and one viewport around them, the rest render in bounded background slices, and the view stays in place while content above it changes height
- `TuiStopOptions.writeInSlices` and `TUI.whenStopped()`, so stopping the fullscreen renderer can write the transcript to the main screen in bounded slices across event-loop turns; terminals may implement the optional `Terminal.flush()`
- `EditorTheme.autocompleteHint` draws one hint line under the editor's open autocomplete menu from the entries the editor passes: select (when there is more than one row), complete, run or insert, and close. An entry's optional `resolvedKeys` names keys that reach the menu when an app handles shortcuts first. The `/` menu names `run` only for a confirm key that also submits the prompt. `Editor.getHistory()` returns the prompt history, newest first, and `SelectList.getItemCount()` the number of rows after its filter ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `TUI.requestImmediateRender()` renders on the next tick, ahead of the frame pacing `requestRender()` applies, for a frame that answers the user's own keystroke.
- Slash-command autocomplete suggestions can set `completeOnConfirm: false` to submit the typed input on Enter until the user navigates the suggestion list. Tab still accepts the highlighted completion ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `Markdown` accepts per-instance `hyperlinks: false` to display links as text and URLs without OSC 8, and `images: false` to display image placeholders. Other Markdown instances keep their existing behavior ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `Container.childAtRow(width, row)` returns the child drawn at a row of the container's last render at that width, the row inside that child and the child's height
- Components can implement `paintedRowKey(row)` to name what their last render drew on a row, such as an item's id. The fullscreen renderer turns a press and release into a click only when that name, the row's text and the components drawn there are the same at both, so a repaint that puts another item with the same text under the pointer is not clicked

### Changed

- `turnPromptAbove` accepts any `WindowRows` (arrays still work), and `ScrollLayoutState` adds `isFollowingEnd` and an optional anchored scroll position for `updateLayout`
- A fuzzy `@` file suggestion no longer repeats its path as the description when the file's name already shows it; a nested file still names its folder ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- The fullscreen renderer no longer lays out the screen under an overlay that covers all of it, until the overlay stops covering it.
- A focused component whose input handler returns a promise is repainted when the promise settles, rather than right after the key is routed.
- In the fullscreen renderer, a press and release become a click only when the screen under the pointer did not change between them, and never on the pinned prompt row or the jump-to-latest row. A fast second click on empty space counts as a double-click, as on a word, and clicks count by screen position, so an overlay opening between two clicks does not split a double-click

### Fixed

- Fuzzy matching stays fast when a long query recurs throughout an item's text, with the same scores, and select lists lowercase their filter once instead of once per item
- Markdown rendering no longer stalls for seconds when an unclosed `$$` or `\[` opener, or a table delimiter row, is followed by a long run of spaces
- Path completion reads directories, the terminal write log is appended, and tmux hyperlink support is detected without blocking the event loop
- F1–F5 and Page Up/Down sent as `ESC [ [ …` (libuv on Windows, the Linux console) are read as one key instead of typing their final letter into the editor
- `ScrollView`'s default scrollbar track and thumb are plain when `NO_COLOR` is set or `FORCE_COLOR=0`, read when the view is created. Styles passed in `scrollbarTrackStyle` and `scrollbarThumbStyle` are unchanged.

## [0.9.89-alpha.2] - 2026-11-18

### Fixed

- `ScrollView`'s default scrollbar track and thumb are plain when `NO_COLOR` is set or `FORCE_COLOR=0`, read when the view is created. Styles passed in `scrollbarTrackStyle` and `scrollbarThumbStyle` are unchanged.

## [0.9.89-alpha.1] - 2026-11-18

### Added

- `WindowedContainer`, a vertical list a fullscreen `ScrollView` lays out by its visible window: frames render only the children on screen and one viewport around them, the rest render in bounded background slices, and the view stays in place while content above it changes height
- `TuiStopOptions.writeInSlices` and `TUI.whenStopped()`, so stopping the fullscreen renderer can write the transcript to the main screen in bounded slices across event-loop turns; terminals may implement the optional `Terminal.flush()`
- `EditorTheme.autocompleteHint` draws one hint line under the editor's open autocomplete menu from the entries the editor passes: select (when there is more than one row), complete, run or insert, and close. An entry's optional `resolvedKeys` names keys that reach the menu when an app handles shortcuts first. The `/` menu names `run` only for a confirm key that also submits the prompt. `Editor.getHistory()` returns the prompt history, newest first, and `SelectList.getItemCount()` the number of rows after its filter ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `TUI.requestImmediateRender()` renders on the next tick, ahead of the frame pacing `requestRender()` applies, for a frame that answers the user's own keystroke.
- Slash-command autocomplete suggestions can set `completeOnConfirm: false` to submit the typed input on Enter until the user navigates the suggestion list. Tab still accepts the highlighted completion ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `Markdown` accepts per-instance `hyperlinks: false` to display links as text and URLs without OSC 8, and `images: false` to display image placeholders. Other Markdown instances keep their existing behavior ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- `Container.childAtRow(width, row)` returns the child drawn at a row of the container's last render at that width, the row inside that child and the child's height
- Components can implement `paintedRowKey(row)` to name what their last render drew on a row, such as an item's id. The fullscreen renderer turns a press and release into a click only when that name, the row's text and the components drawn there are the same at both, so a repaint that puts another item with the same text under the pointer is not clicked

### Changed

- `turnPromptAbove` accepts any `WindowRows` (arrays still work), and `ScrollLayoutState` adds `isFollowingEnd` and an optional anchored scroll position for `updateLayout`
- A fuzzy `@` file suggestion no longer repeats its path as the description when the file's name already shows it; a nested file still names its folder ([#5224](https://github.com/bastani-inc/atomic/issues/5224))
- The fullscreen renderer no longer lays out the screen under an overlay that covers all of it, until the overlay stops covering it.
- A focused component whose input handler returns a promise is repainted when the promise settles, rather than right after the key is routed.
- In the fullscreen renderer, a press and release become a click only when the screen under the pointer did not change between them, and never on the pinned prompt row or the jump-to-latest row. A fast second click on empty space counts as a double-click, as on a word, and clicks count by screen position, so an overlay opening between two clicks does not split a double-click

### Fixed

- Fuzzy matching stays fast when a long query recurs throughout an item's text, with the same scores, and select lists lowercase their filter once instead of once per item
- Markdown rendering no longer stalls for seconds when an unclosed `$$` or `\[` opener, or a table delimiter row, is followed by a long run of spaces
- Path completion reads directories, the terminal write log is appended, and tmux hyperlink support is detected without blocking the event loop
- F1–F5 and Page Up/Down sent as `ESC [ [ …` (libuv on Windows, the Linux console) are read as one key instead of typing their final letter into the editor

## [0.9.88] - 2026-11-16

### Added

- Exported `decodePrintableKey` for printable Kitty CSI-u and modifyOtherKeys input, and `normalizePastedText` for custom inputs to apply the editor's paste normalization.
- `TuiAltScreen` takes a `scrollPinnedPrompt` option: while a follow-end primary scroll view is scrolled up, the first line of the prompt (OSC 133 `A`) that started the turn at its top is pinned over its first row ([#5224](https://github.com/bastani-inc/atomic/issues/5224))

### Changed

- Forked `@earendil-works/pi-tui` 1.5.2 as `@bastani/atomic-tui`, published with every Atomic release at Atomic's version. Atomic's extension loader still resolves `@earendil-works/pi-tui` and `@mariozechner/pi-tui` imports to this package ([#5174](https://github.com/bastani-inc/atomic/issues/5174))
- The renderer reads `ATOMIC_TUI_ESC_TIMEOUT`, `ATOMIC_TUI_DEBUG`, `ATOMIC_TUI_DEBUG_REDRAW`, `ATOMIC_TUI_WRITE_LOG`, `ATOMIC_HYPERLINKS`, `ATOMIC_IMAGE_PROTOCOL`, `ATOMIC_TRUE_COLOR` and `ATOMIC_PROGRAM_STATUS`. Their `PI_*` names keep working when the `ATOMIC_*` name is unset ([#5174](https://github.com/bastani-inc/atomic/issues/5174))

### Fixed

- A LaTeX sub- or superscript holding a long run of spaces, such as many `\ ` in a model's answer, now renders in linear time. Removing the spaces around `=`, `+` and `-` took quadratic time, so 100,000 escaped spaces held the terminal for about twelve seconds.
- `visibleWidth`, `truncateToWidth`, text wrapping and the editor's layout now take linear time on text full of escape sequences that never end, such as a pasted terminal capture. Every unterminated CSI, OSC or APC introducer searched the rest of the text for its terminator, so 40,000 such characters took over a second to measure, truncate or lay out, and 100,000 took about ten. On printable ASCII text, `truncateToWidth` now reads only the first width + 1 characters instead of the whole text. Measuring a grapheme cluster of many combining marks that are also default-ignorable, or spacing marks that legacy `wcwidth` tables also list, took time exponential in their number and now takes linear time.
- The editor no longer overflows the call stack when one grapheme cluster is wider than its text area, such as a consonant followed by hundreds of spacing vowel signs. The cluster takes a line of its own, clipped between code points to the width, and still moves and deletes as one character.
- `wrapTextWithAnsi`, and with it `Text` and `Markdown`, clips a grapheme cluster wider than the width the same way, on a line of its own and with its styling kept, instead of returning a line wider than the width, which made the main screen stop with "Rendered line exceeds terminal width". It also no longer emits an empty line before such a cluster.
- In a one-column editor, the cursor after a line's last character takes a row of its own below that line instead of making the row two columns wide. Moving the cursor and clicking follow the rows as shown.

## [0.9.88-alpha.1] - 2026-11-16

### Added

- Exported `decodePrintableKey` for printable Kitty CSI-u and modifyOtherKeys input, and `normalizePastedText` for custom inputs to apply the editor's paste normalization.
- `TuiAltScreen` takes a `scrollPinnedPrompt` option: while a follow-end primary scroll view is scrolled up, the first line of the prompt (OSC 133 `A`) that started the turn at its top is pinned over its first row ([#5224](https://github.com/bastani-inc/atomic/issues/5224))

### Changed

- Forked `@earendil-works/pi-tui` 1.5.2 as `@bastani/atomic-tui`, published with every Atomic release at Atomic's version. Atomic's extension loader still resolves `@earendil-works/pi-tui` and `@mariozechner/pi-tui` imports to this package ([#5174](https://github.com/bastani-inc/atomic/issues/5174))
- The renderer reads `ATOMIC_TUI_ESC_TIMEOUT`, `ATOMIC_TUI_DEBUG`, `ATOMIC_TUI_DEBUG_REDRAW`, `ATOMIC_TUI_WRITE_LOG`, `ATOMIC_HYPERLINKS`, `ATOMIC_IMAGE_PROTOCOL`, `ATOMIC_TRUE_COLOR` and `ATOMIC_PROGRAM_STATUS`. Their `PI_*` names keep working when the `ATOMIC_*` name is unset ([#5174](https://github.com/bastani-inc/atomic/issues/5174))

### Fixed

- A LaTeX sub- or superscript holding a long run of spaces, such as many `\ ` in a model's answer, now renders in linear time. Removing the spaces around `=`, `+` and `-` took quadratic time, so 100,000 escaped spaces held the terminal for about twelve seconds.
- `visibleWidth`, `truncateToWidth`, text wrapping and the editor's layout now take linear time on text full of escape sequences that never end, such as a pasted terminal capture. Every unterminated CSI, OSC or APC introducer searched the rest of the text for its terminator, so 40,000 such characters took over a second to measure, truncate or lay out, and 100,000 took about ten. On printable ASCII text, `truncateToWidth` now reads only the first width + 1 characters instead of the whole text. Measuring a grapheme cluster of many combining marks that are also default-ignorable, or spacing marks that legacy `wcwidth` tables also list, took time exponential in their number and now takes linear time.
- The editor no longer overflows the call stack when one grapheme cluster is wider than its text area, such as a consonant followed by hundreds of spacing vowel signs. The cluster takes a line of its own, clipped between code points to the width, and still moves and deletes as one character.
- `wrapTextWithAnsi`, and with it `Text` and `Markdown`, clips a grapheme cluster wider than the width the same way, on a line of its own and with its styling kept, instead of returning a line wider than the width, which made the main screen stop with "Rendered line exceeds terminal width". It also no longer emits an empty line before such a cluster.
- In a one-column editor, the cursor after a line's last character takes a row of its own below that line instead of making the row two columns wide. Moving the cursor and clicking follow the rows as shown.
