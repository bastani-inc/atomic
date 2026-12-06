---
title: "@bastani/atomic-tui"
sidebarTitle: "@bastani/atomic-tui"
description: "Build flicker-free interactive terminal UIs with differential rendering, alternate-screen viewports, overlays, keyboard and mouse input, and inline images."
---

Use `@bastani/atomic-tui` to build standalone interactive terminal user interfaces (TUIs) in TypeScript with differential rendering, Control Sequence Introducer (CSI) 2026 synchronized output, overlays, keyboard and mouse input, and inline images.

If you're building custom UI inside an Atomic extension instead of a standalone CLI app, see [Build TUI components](/tui) and [TUI API reference](/tui/reference). For all published packages, see [Standalone libraries](/libraries).

## Before you begin

Make sure you have Node.js 24.20 or later. Inside an Atomic extension, you can import `@bastani/atomic-tui` without installing it.

## Install the package

Install `@bastani/atomic-tui` with npm:

```bash
npm install @bastani/atomic-tui
```

## Build your first TUI app

The following example creates a main-screen TUI with a greeting, an interactive multi-line `Editor`, and a `Ctrl+C` exit handler:

```typescript
import {
  Editor,
  type EditorTheme,
  Key,
  matchesKey,
  ProcessTerminal,
  Text,
  type TUI,
  TuiMainScreen,
} from "@bastani/atomic-tui";

const terminal = new ProcessTerminal();
const tui: TUI = new TuiMainScreen(terminal);

tui.addChild(new Text("Welcome to my app!"));

const editorTheme: EditorTheme = {
  borderColor: (s) => `\x1b[90m${s}\x1b[0m`,
  selectList: {
    selectedPrefix: (s) => `\x1b[36m${s}\x1b[0m`,
    selectedText: (s) => `\x1b[1m${s}\x1b[0m`,
    description: (s) => `\x1b[90m${s}\x1b[0m`,
    scrollInfo: (s) => `\x1b[90m${s}\x1b[0m`,
    noMatch: (s) => `\x1b[90m${s}\x1b[0m`,
  },
};

const editor = new Editor(tui, editorTheme);
editor.onSubmit = (text) => {
  tui.addChild(new Text(`You said: ${text}`));
};
tui.addChild(editor);

// Focus the editor so it receives keyboard input
tui.setFocus(editor);

// In raw mode Ctrl+C doesn't send SIGINT, so handle it explicitly
tui.addInputListener((data) => {
  if (matchesKey(data, Key.ctrl("c"))) {
    tui.stop();
    process.exit(0);
  }
});

tui.start();
```

Confirm that running the script in a terminal displays the greeting and appends each message when you press **Enter**. Press **Ctrl+C** to restore the terminal and exit.

## Core API

`@bastani/atomic-tui` separates the renderer (`TuiMainScreen` or `TuiAltScreen`), component contracts (`Component` and `Focusable`), color helpers, overlays, and mouse handling so you can compose terminal apps cleanly.

### Choose a renderer

`TUI` is the shared interface for component trees, focus, overlays, input listeners, terminal queries, and rendering. Pick one of two concrete renderers:

- **`new TuiMainScreen(terminal, showHardwareCursor?, logDirectory?)`:** Renders into the main terminal buffer and preserves native terminal scrollback. It outputs all lines on the first render without clearing scrollback, clears and re-renders on width changes or edits outside the viewport, and otherwise updates from the first changed line down.
- **`new TuiAltScreen(terminal, showHardwareCursor?, logDirectory?, options?)`:** Renders a fixed-height viewport in the alternate terminal buffer with application-owned scrolling, hover-expanding draggable scrollbars, Operating System Command (OSC) 133 prompt jumps, OSC 8 clickable links, drag-to-select with auto-scroll and OSC 52 copy, and Kitty image cropping. When stopped, it restores the main buffer and prints the complete final document.

Both renderers wrap frames in CSI 2026 synchronized output (`\x1b[?2026h` ... `\x1b[?2026l`) for flicker-free updates.

<Note>
In `new TuiAltScreen(terminal, showHardwareCursor?, logDirectory?, options?)`, `options` (`TuiAltScreenOptions`) is the **fourth** positional argument. Pass `undefined` for `showHardwareCursor` and `logDirectory` to keep their defaults:

```typescript
const tui = new TuiAltScreen(terminal, undefined, undefined, {
  mouse: true,
  wheelScrollLines: "auto",
});
```
</Note>

The following snippet shows common `TUI` lifecycle methods:

```typescript
import { type TUI, TuiAltScreen, TuiMainScreen } from "@bastani/atomic-tui";

const tui: TUI = new TuiMainScreen(terminal);
// Or alternate screen with options:
// const tui: TUI = new TuiAltScreen(terminal, false, undefined, { copyOnSelect: true });

tui.addChild(component);
tui.removeChild(component);
tui.start();
tui.stop();
tui.requestRender();

// Global debug key handler (Shift+Ctrl+D)
tui.onDebug = () => console.log("Debug triggered");
```

### Debug logging and escape timing

Four environment variables control standalone TUI diagnostics and escape-key timing (legacy `PI_*` names also work when the `ATOMIC_*` variable is unset):

| Variable | Behavior |
| --- | --- |
| `ATOMIC_TUI_WRITE_LOG` | Captures raw ANSI bytes written to stdout. Pass a file path, or a directory path to write one `tui-<timestamp>-<pid>.log` file per process. |
| `ATOMIC_TUI_DEBUG=1` | Writes main-screen render snapshots to `/tmp/tui/render-<timestamp>-<random>.log` (`TuiMainScreen` only, not `TuiAltScreen`). |
| `ATOMIC_TUI_DEBUG_REDRAW=1` | Logs main-screen full-redraw triggers to `<logDirectory>/pi-tui-debug.log` only when you pass `logDirectory` to `new TuiMainScreen()` (`TuiMainScreen` only; the `pi-` filename prefix is intentional). |
| `ATOMIC_TUI_ESC_TIMEOUT` | Milliseconds to wait after a lone `ESC` byte before dispatching `Escape` instead of a legacy `Alt` or escape sequence. Defaults to `10` ms locally, or `100` ms when `SSH_CONNECTION` or `SSH_TTY` is set. |

### Style text and mix colors

Colors are values you can parse, convert, and mix before rendering:

```typescript
import {
  colorToRgb,
  foregroundAnsi,
  getTerminalColorMode,
  mixColors,
  parseColor,
  rgbColor,
  styleText,
} from "@bastani/atomic-tui";

const accent = parseColor("oklch(70% 0.12 220)");
const background = parseColor("#20242a");
const foreground = mixColors(accent, background, 0.2);

const text = styleText(
  "Ready",
  { fg: foreground, bg: background, bold: true },
  getTerminalColorMode(),
);
```

`Color` represents an indexed ANSI color, an sRGB color, or an OKLCH color. Every color converts to sRGB so `mixColors()` always works (ANSI indices `0`–`15` approximate the terminal palette). `styleText()` emits truecolor or 256-color ANSI codes based on the terminal color mode.

`parseColor()` also accepts OKHSL strings (`okhsl(250 60% 55%)` or `okhsl(250 0.6 0.55)`, with an optional `deg` unit on hue). Use `okhslColor(h, s, l)` and `colorToOkhsl()` in code; OKHSL colors stay inside the sRGB gamut and convert to sRGB on creation.

Because OKLCH conversions aren't cached, convert repeated colors once and reuse the resulting sRGB color or ANSI escape string:

```typescript
const { r, g, b } = colorToRgb(mixColors(accent, background, 0.2));
const foreground = rgbColor(r, g, b);
const foregroundCode = foregroundAnsi(foreground, getTerminalColorMode());
```

### Build alternate-screen viewport layouts

`TuiAltScreen` supports fixed-height terminal layouts built with `VStack`, `HStack`, and `ScrollView` (not available on `TuiMainScreen`, where the terminal owns scrollback):

```typescript
import {
  Container,
  isViewportTUI,
  ScrollView,
  Text,
  VStack,
} from "@bastani/atomic-tui";

const transcript = new Container();
transcript.addChild(new Text("History"));

const editorAndFooter = new VStack([editor, new Text("status")]);

if (isViewportTUI(tui)) {
  tui.setLayoutRoot(
    new VStack([
      {
        component: new ScrollView(transcript, {
          follow: "end",
          primary: true,
          overscroll: "chain",
        }),
        basis: 0,
        grow: 1,
        minSize: 1,
      },
      {
        component: editorAndFooter,
        basis: "auto",
        shrink: 1,
        minSize: 1,
      },
    ]),
  );
}
```

Stack entries accept `basis`, `grow`, `shrink`, `minSize`, `maxSize`, and responsive `visible` callbacks. Mouse-wheel input targets the scroll view under the pointer and chains unused delta to outer scroll views by default. The primary scroll view handles alternate-screen keyboard scrolling, OSC 133 prompt jumps, and built-in transcript search (**Ctrl+Shift+F**, with **Enter** / **Ctrl+G** for next match, **Shift+Enter** / **Ctrl+Shift+G** for previous match, and **Escape** to close).

The following table summarizes `TuiAltScreenOptions`:

| Option | Type | Description |
| --- | --- | --- |
| `wheelScrollLines` | `number \| "auto"` | Logical lines moved per wheel event (default `1`; `"auto"` accelerates fast spins; **Alt+wheel** moves 5x). |
| `mouse` | `boolean` | If true, captures mouse events for scrolling and application-owned text selection. Default: `true`. |
| `copyOnSelect` | `boolean` | If true, copies dragged selections automatically on mouse release. Default: `true`. |
| `copySelection` | `(text: string) => Promise<boolean \| string>` | Custom system clipboard writer; falls back to OSC 52 when omitted. |
| `openUrl` | `(url: string) => void` | Handler invoked when clicking an OSC 8 hyperlink. |
| `onRightClickPaste` | `() => void` | Secondary-button paste handler (Windows). |
| `searchMatchStyle`, `searchCurrentMatchStyle` | `(text: string) => string` | Highlighters for transcript search matches and the active match. |
| `searchNavigationButtonStyle` | `(text: string, hovered: boolean) => string` | Styling callback for the search panel's previous and next buttons. |
| `scrollToEndIndicator` | `() => string` | Clickable jump-to-end label shown when scrolled away from the bottom of a `follow: "end"` primary scroll view. |
| `scrollPinnedPrompt` | `{ isPrompt, render }` | Pins matching prompt rows at the top of the scroll viewport. |

Layout geometry rebuilds per frame while retaining stateful components and their line caches. Calling `render(width)` directly on layout components produces an unbounded document (the same path `TuiAltScreen` uses when it stops and prints to the main buffer).

### Display overlays

Overlays render floating components on top of existing content. Call `tui.showOverlay()` and control the overlay through the returned `OverlayHandle`:

```typescript
const handle = tui.showOverlay(component, {
  // Sizing: column count or percentage string
  width: "80%",
  minWidth: 40,
  maxHeight: "50%",

  // Positioning: absolute row/col > percentage row/col > anchor (default "center")
  anchor: "bottom-right", // center, top-left, top-right, bottom-left, bottom-right, top-center, bottom-center, left-center, right-center
  offsetX: 2,
  offsetY: -1,

  // Margin clamping from terminal edges (or a single number for all sides)
  margin: { top: 1, right: 2, bottom: 1, left: 2 },

  // Responsive visibility evaluated each frame
  visible: (termWidth, _termHeight) => termWidth >= 100,

  // Set true to avoid auto-focusing when shown
  nonCapturing: false,
});

handle.hide();                             // Permanently remove
handle.setHidden(true);                    // Temporarily hide
handle.isHidden();
handle.focus();                            // Focus and bring to front
handle.unfocus();                          // Release focus to fallback target
handle.unfocus({ target: baseComponent }); // Release focus to a specific component (or null)
handle.isFocused();
handle.getBounds();                        // Last rendered terminal-relative bounds

tui.hideOverlay(); // Hide topmost overlay
tui.hasOverlay();  // Check whether any visible overlay is active
```

A focused visible overlay reclaims input after temporary non-overlay replacement UI closes; call `handle.unfocus({ target })` to send input elsewhere while keeping the overlay visible.

### Component interface

Every component implements the `Component` interface:

```typescript
interface Component {
  render(width: number): string[];
  renderSized?(width: number, height: number): string[];
  renderOffscreen?(width: number): string[] | undefined;
  handleInput?(data: string): void;
  handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  paintedRowKey?(row: number): string | undefined;
  selectionRows?(): SelectionRows | undefined;
  readonly selectionTextMayChangeOnReplay?: boolean;
  readonly historyReplayable?: boolean;
  wantsKeyRelease?: boolean;
  capturesViewportInput?: boolean;
  invalidate(): void;
}
```

The following table describes each `Component` member:

| Member | Description |
| --- | --- |
| `render(width)` | Returns one string per rendered line. Every line must fit within `width` display columns or the TUI throws an error; use `truncateToWidth()` or `wrapTextWithAnsi()`. |
| `renderSized?(width, height)` | Optional sized renderer called instead of `render()` when a layout slot allocates a fixed row height. |
| `renderOffscreen?(width)` | Optional. Returns the rows a `WindowedContainer` uses to measure the component while it is out of view, without asking for new content, for example the last frame of a row drawn by another process. Return `undefined` when only `render()` can say, such as before the first render at this width. A component in view is always drawn with `render()`, and text copied or selected from the component comes from `render()` too. |
| `handleInput?(data)` | Receives raw keyboard input (including ANSI and Kitty escape sequences) while focused. |
| `handleMouse?(event)` | Receives normalized pointer input targeted at the component in `TuiAltScreen`. |
| `paintedRowKey?(row)` | Returns a stable identity for what the last render drew on `row`, so press and release count as a click only when both hit the same item across repaints. |
| `selectionRows?()` | For a component that scrolls rows of its own instead of using a `ScrollView`: returns which document row each row of its last render drew. `TuiAltScreen` then holds a text selection over the component in document rows, so the highlight follows the text as the component scrolls and a copy includes rows scrolled out of view. See [Selection over a component that scrolls itself](#selection-over-a-component-that-scrolls-itself). |
| `selectionTextMayChangeOnReplay` | If true on a `WindowedContainer` child whose text can't be recreated from saved input, keeps selected fragments in memory until dismissed. |
| `historyReplayable` | If true, lets `WindowedContainer` evict the component offscreen and recreate it from saved input without losing state. |
| `wantsKeyRelease` | If true, delivers Kitty key release events to `handleInput()`. Default: `false`. |
| `capturesViewportInput` | If true while focused, `TuiAltScreen` forwards viewport navigation keys (`tui.altScreen.pageUp`, `pageDown`, `halfPageUp`, `halfPageDown`, `lineUp`, `lineDown`, `previousPrompt`, `nextPrompt`, `top`, `bottom`) to the component instead of scrolling the viewport (`TuiAltScreen` still handles search keys `tui.altScreen.search*`). `SelectList`, `SettingsList`, and `Editor` (while autocomplete is open) set this flag. |
| `invalidate()` | Clears cached render state so the next `render()` rebuilds cleanly. Required on every component. |

For selectable lists that set `capturesViewportInput = true`, use `getSelectPageIndex()` to compute page jumps cleanly:

```typescript
import { getKeybindings, getSelectPageIndex } from "@bastani/atomic-tui";

// Returns the next clamped index on tui.select.pageUp / tui.select.pageDown,
// or undefined for any other key (returns 0 on an empty list, so guard items.length > 0).
const nextIndex = getSelectPageIndex(
  getKeybindings(),
  data,
  selectedIndex,
  items.length,
  maxVisible,
);
if (nextIndex !== undefined && items.length > 0) {
  selectedIndex = nextIndex;
}
```

The TUI appends a full Select Graphic Rendition (SGR) reset and OSC 8 reset at the end of every rendered line so styles never leak across lines; reapply styles per line or use `wrapTextWithAnsi()`.

### Selection over a component that scrolls itself

A component that keeps its own scroll position and draws only the rows in view hides those rows from `TuiAltScreen`, so a text selection over it would stay on the screen rows while other text scrolls beneath it. Implement `selectionRows()` to return a `SelectionRows` object for the last render:

| Member | Description |
| --- | --- |
| `version` | The document's version in the last render. Rows of one version keep their numbers. |
| `rows` | The document row each rendered row drew, or `undefined` for a row that drew none, such as a pinned header, a note, or a blank row. |
| `x`, `width` | The columns of a rendered row that draw document text. Borders and a scrollbar outside them are never selected. |
| `changes(version)` | How the document changed from `version` to this one, one list of `{ at, remove, insert }` changes per version, or `undefined` when the component can't say. A selection whose rows can't be mapped ends. |
| `read(from, to)` | Document rows `from` through `to`, as the text columns draw them, for copying rows not drawn now. Returns the rows, a promise of them, or `undefined` when the component can't draw them. |

The following helpers build and forward selection rows:

| Helper | Description |
| --- | --- |
| `SelectionRowVersions` | Records each render's changes (`record()`, or `reset()` for a new document) and answers `changes()`. |
| `segmentRowChanges(previous, next)` | Computes the changes between two lists of `{ id, rows }` items, such as transcript entries, so a selection keeps an item's rows when items are added or removed around it. |
| `lineRowChanges(previous, next)` | Computes the changes between two lists of rendered lines from the lines both begin and end with. |
| `mapSelectionRow(row, steps)` | Returns where `row` is after `steps`, or `undefined` when a change removed it. |
| `mapSelectionRange(from, to, steps)` | Returns where rows `from` through `to` are after `steps`, or `undefined` when a change removed a row of the range or put rows inside it. |
| `stackSelectionRows(inner, top, length, x)` and `placeSelectionRows(inner, length, innerRow, x)` | Report a child's selection rows from a component that draws the child among rows of its own. |

The following example shows a log view that scrolls its own lines and reports them:

```typescript
import {
  type Component,
  lineRowChanges,
  type SelectionRows,
  SelectionRowVersions,
  truncateToWidth,
} from "@bastani/atomic-tui";

class LogView implements Component {
  private lines: string[] = [];
  private top = 0;
  private width = 1;
  private readonly height = 10;
  private readonly versions = new SelectionRowVersions();

  setLines(next: string[]): void {
    // Lines added at the end keep the numbers of the lines before them.
    this.versions.record(lineRowChanges(this.lines, next));
    this.lines = next;
  }

  scrollBy(rows: number): void {
    this.top = Math.max(0, Math.min(this.lines.length - this.height, this.top + rows));
  }

  render(width: number): string[] {
    this.width = width;
    return this.lines.slice(this.top, this.top + this.height).map((line) => truncateToWidth(line, width));
  }

  selectionRows(): SelectionRows {
    const lines = this.lines;
    const shown = Math.min(this.height, lines.length - this.top);
    return {
      version: this.versions.version,
      rows: Array.from({ length: shown }, (_, row) => this.top + row),
      x: 0,
      width: this.width,
      changes: (version) => this.versions.changes(version),
      read: (from, to) => lines.slice(from, to + 1).map((line) => truncateToWidth(line, this.width)),
    };
  }

  invalidate(): void {}
}
```

### Handle mouse input

`TuiAltScreen` normalizes SGR mouse input and hit-tests components and overlays (`TuiMainScreen` doesn't capture mouse input). Events include component-local `x`/`y`, absolute `screenX`/`screenY`, bounds, button, modifiers, `clickCount` (`1`, `2`, or `3`), and wheel delta.

`isPointerIdle()` returns `true` when no selection, press, drag, pending single click, or search depends on row positions. `onViewportChange(listener)` fires at most once per event-loop turn after input, deferred clicks, or painted frames, and returns an unsubscribe function.

The following example handles left clicks, presses, and drags in `handleMouse()`:

```typescript
import type { TuiMouseEvent, TuiMouseEventResult } from "@bastani/atomic-tui";

handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
  if (event.type === "click" && event.button === "left") {
    this.expanded = !this.expanded;
    return { handled: true };
  }
  if (event.type === "press" && event.button === "left") {
    return { handled: true, capture: true, focus: true };
  }
  if (event.type === "drag") {
    this.updateFromPointer(event.x, event.y);
    return { handled: true, render: true };
  }
  return undefined;
}
```

`TuiMouseEventResult` fields control how the renderer responds:

- **`handled`:** Suppresses renderer fallback behavior.
- **`capture`:** Routes subsequent drag and release events to the same component.
- **`focus`:** Requests keyboard focus for the component.
- **`render`:** Overrides default repainting (press, click, drag, and wheel repaint by default; move and release don't).
- **`whenSingleClick` and `onSingleClickCancel`:** Defers a single-click action until `MULTI_CLICK_INTERVAL_MS` (`500` ms) elapses without a second press at the same spot, letting double-clicks select text without triggering single-click toggles. Capture item identity rather than screen coordinates and read mutable state inside the callback; hiding or removing an overlay cancels its pending single click.

Unhandled gestures keep alternate-screen defaults: wheel events scroll the nearest `ScrollView` (chaining unused delta), primary drags select text, OSC 8 links open before parent click handlers, and right-click runs `onRightClickPaste`. Wrap any component with `new MouseRegion(content, handler)` to add mouse handling without changing its rendering.

### Focusable interface (IME support)

Components displaying a text cursor that need Input Method Editor (IME) candidate-window positioning must implement `Focusable` and emit `CURSOR_MARKER` right before `renderFakeCursor()`:

```typescript
import {
  CURSOR_MARKER,
  type Component,
  type Focusable,
  renderFakeCursor,
} from "@bastani/atomic-tui";

class MyInput implements Component, Focusable {
  focused = false; // Updated by TUI when focus changes

  render(_width: number): string[] {
    const marker = this.focused ? CURSOR_MARKER : "";
    return [
      `> ${beforeCursor}${marker}${renderFakeCursor(atCursor)}${afterCursor}`,
    ];
  }

  invalidate(): void {}
}
```

When a `Focusable` component has focus, the renderer locates `CURSOR_MARKER`, positions the hardware terminal cursor there, and shows the hardware cursor when `showHardwareCursor` is enabled (hiding the directly following `renderFakeCursor()` reverse-video cell so only the real cursor appears). Built-in `Editor` and `Input` implement `Focusable` automatically.

Container components wrapping an `Input` or `Editor` must also implement `Focusable` and propagate `focused` down to their child input so IME candidate windows stay positioned accurately:

```typescript
import { Container, type Focusable, Input } from "@bastani/atomic-tui";

class SearchDialog extends Container implements Focusable {
  private searchInput = new Input();
  private _focused = false;

  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  constructor() {
    super();
    this.addChild(this.searchInput);
  }
}
```

## Built-in components

`@bastani/atomic-tui` includes layout containers, text displays, interactive editors, loaders, pickers, and inline image rendering.

### `Container`

`Container` groups child components vertically:

```typescript
const container = new Container();
container.addChild(component);
container.removeChild(component);
```

### `WindowedContainer`

`WindowedContainer` is a virtualized vertical container for large transcripts inside `ScrollView`. It keeps only visible children mounted in memory and materializes or evicts off-screen rows on demand while respecting `historyReplayable` and `selectionTextMayChangeOnReplay`.

The following table lists the supporting contracts exported alongside `WindowedContainer`:

| Type | Purpose |
| --- | --- |
| `HistorySource` | `{ readonly last: number; read(from, to, width): Promise<readonly HistoryRowsBlock[]> }` — supplies unmounted saved rows on demand for scrolling and full-screen copy across evicted history. |
| `WindowRequest` | `{ width, top, moved?, exact?, height, followEnd, requestRender }` — viewport request passed by `ScrollView` to compute a visible row window. |
| `WindowRows` | Virtualized row accessor (`length`, `at(index)`, plus optional row tracking and history inspection hooks) returned for a layout frame. |
| `WindowLayout` | Extends `WindowRows` with the resolved `top` offset for the frame. |

### `Box`

`Box` applies horizontal padding, vertical padding, and an optional background function to all children:

```typescript
import {
  Box,
  getTerminalColorMode,
  parseColor,
  styleText,
  Text,
} from "@bastani/atomic-tui";

const mode = getTerminalColorMode();
const bgGray = (s: string) => styleText(s, { bg: parseColor("#30343c") }, mode);
const bgBlue = (s: string) => styleText(s, { bg: parseColor("#1e3a5f") }, mode);

const box = new Box(
  1, // paddingX (default: 1)
  1, // paddingY (default: 1)
  bgGray, // Optional background function
);
box.addChild(new Text("Content"));
box.setBgFn(bgBlue); // Update background dynamically
```

### `Text`

`Text` renders multi-line text with word wrapping, padding (defaults: `paddingX = 1`, `paddingY = 1`), and an optional background function:

```typescript
import {
  getTerminalColorMode,
  parseColor,
  styleText,
  Text,
} from "@bastani/atomic-tui";

const mode = getTerminalColorMode();
const bgGray = (s: string) => styleText(s, { bg: parseColor("#30343c") }, mode);
const bgBlue = (s: string) => styleText(s, { bg: parseColor("#1e3a5f") }, mode);

const text = new Text("Hello world", 1, 1, bgGray);
text.setText("Updated text");
text.setCustomBgFn(bgBlue);
```

### `TruncatedText`

`TruncatedText` renders single-line text truncated to the viewport width, useful for headers and status bars:

```typescript
const truncated = new TruncatedText(
  "This is a very long line that truncates to fit the terminal width...",
  0, // paddingX (default: 0)
  0, // paddingY (default: 0)
);
```

### `Input`

`Input` provides a single-line text input with horizontal scrolling, optional `InputOptions` (`prompt`, `placeholder`, `placeholderStyle`), and click-to-position cursor and focus in `TuiAltScreen`:

```typescript
const input = new Input({ placeholder: "Search..." });
input.onSubmit = (value) => console.log(value);
input.setValue("initial");
input.getValue();
```

`Input` supports **Enter** (submit), **Ctrl+A**/**Ctrl+E** (line start and end), **Ctrl+W**/**Alt+Backspace** (delete previous word), **Ctrl+U**/**Ctrl+K** (delete to start and end), **Ctrl+Left**/**Right** or **Alt+Left**/**Right** (word jump), and standard cursor editing.

### `Editor`

`Editor` provides a multi-line text editor with autocomplete, compact paste markers (for pastes over 10 lines or 1,000 characters), prompt history, click-to-position cursor, and height-aware scrolling:

```typescript
interface EditorTheme {
  borderColor: (str: string) => string;
  selectList: SelectListTheme;
  autocompleteHint?: (
    entries: readonly EditorAutocompleteHintEntry[],
    width: number,
  ) => string;
}

interface EditorOptions {
  paddingX?: number;               // Horizontal padding (default: 0)
  autocompleteMaxVisible?: number; // Maximum visible autocomplete rows
}

const editor = new Editor(tui, theme, options);
editor.onSubmit = (text) => console.log(text);
editor.onChange = (text) => console.log("Changed:", text);
editor.disableSubmit = true;
editor.setAutocompleteProvider(provider);
editor.borderColor = (s) => `\x1b[34m${s}\x1b[0m`; // Update border color dynamically
editor.setPaddingX(1);
editor.getPaddingX();
editor.getHistory(); // Past prompts, newest first
```

`autocompleteHint` draws one line under an open completion menu, using `resolvedKeys` when provided (including an empty array when outer shortcuts shadow keys) and keeping `essential` entries on narrow terminals.

`Editor` supports **Enter** (submit), **Shift+Enter**/**Ctrl+Enter**/**Alt+Enter** (newline), **Tab** (autocomplete), **Ctrl+A**/**Ctrl+E**, **Ctrl+U**/**Ctrl+K**, **Ctrl+W**/**Alt+Backspace**, **Alt+D**/**Alt+Delete**, and **Ctrl+]**/**Ctrl+Alt+]** (jump forward or backward to the next typed character).

### `Markdown`

`Markdown` renders Markdown with optional syntax highlighting, Unicode LaTeX math rendering, per-block caching across resizes, and per-instance options:

```typescript
interface MarkdownTheme {
  heading: (text: string) => string;
  link: (text: string) => string;
  linkUrl: (text: string) => string;
  code: (text: string) => string;
  codeBlock: (text: string) => string;
  codeBlockBorder: (text: string) => string;
  quote: (text: string) => string;
  quoteBorder: (text: string) => string;
  hr: (text: string) => string;
  listBullet: (text: string) => string;
  bold: (text: string) => string;
  italic: (text: string) => string;
  strikethrough: (text: string) => string;
  underline: (text: string) => string;
  highlightCode?: (code: string, lang?: string) => string[];
  codeBlockIndent?: string; // Prefix per rendered code block line (default: "  ")
}

interface DefaultTextStyle {
  color?: (text: string) => string;
  bgColor?: (text: string) => string;
  bold?: boolean;
  italic?: boolean;
  strikethrough?: boolean;
  underline?: boolean;
}

interface MarkdownOptions {
  hyperlinks?: boolean;                 // Override OSC 8 hyperlink emission
  images?: boolean;                     // Override inline image rendering
  preserveOrderedListMarkers?: boolean; // Keep original ordered list numbering
  preserveBackslashEscapes?: boolean;   // Keep backslash-escaped punctuation verbatim
  transform?: (markdown: string, availableWidth: number) => string;
  renderLatex?: boolean;                // Render supported LaTeX math as Unicode (default: true)
}

const md = new Markdown(
  "# Hello\n\nSome **bold** text",
  1,            // paddingX
  1,            // paddingY
  theme,        // MarkdownTheme
  defaultStyle, // Optional DefaultTextStyle
  options,      // Optional MarkdownOptions
);
md.setText("Updated markdown");
```

HTML tags render as plain text, and top-level blocks cache syntax-highlighted lines across resizes until `invalidate()` runs.

### `Loader` and `CancellableLoader`

`Loader` and `CancellableLoader` render animated spinners (`CancellableLoader` adds **Escape** cancellation and exposes an `AbortSignal`):

```typescript
import { CancellableLoader, Loader } from "@bastani/atomic-tui";

const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const gray = (s: string) => `\x1b[90m${s}\x1b[0m`;

const loader = new Loader(tui, cyan, gray, "Loading...");
loader.start();
loader.setMessage("Still loading...");
loader.stop();

const cancellable = new CancellableLoader(tui, cyan, gray, "Working...");
cancellable.onAbort = () => done(null); // Triggered on Escape
// cancellable.signal: AbortSignal, cancellable.aborted: boolean
doAsyncWork(cancellable.signal).then(done);
```

### `SelectList`

`SelectList` renders an interactive selection list with keyboard and mouse navigation, plus optional `SelectListLayoutOptions` as the fourth argument:

```typescript
interface SelectItem {
  value: string;
  label: string;
  description?: string;
}

interface SelectListTheme {
  selectedPrefix: (text: string) => string;
  selectedText: (text: string) => string;
  description: (text: string) => string;
  scrollInfo: (text: string) => string;
  noMatch: (text: string) => string;
}

const list = new SelectList(
  [
    { value: "opt1", label: "Option 1", description: "First option" },
    { value: "opt2", label: "Option 2", description: "Second option" },
  ],
  5,     // maxVisible
  theme, // SelectListTheme
);

list.onSelect = (item) => console.log("Selected:", item);
list.onCancel = () => console.log("Canceled");
list.onSelectionChange = (item) => console.log("Highlighted:", item);
list.setFilter("opt");
```

### `SettingsList`

`SettingsList` renders an interactive settings panel with value cycling and nested submenus:

```typescript
interface SettingItem {
  id: string;
  label: string;
  description?: string;
  currentValue: string;
  values?: string[];
  submenu?: (
    currentValue: string,
    done: (selectedValue?: string) => void,
  ) => Component;
}

interface SettingsListTheme {
  label: (text: string, selected: boolean) => string;
  value: (text: string, selected: boolean) => string;
  description: (text: string) => string;
  cursor: string;
  hint: (text: string) => string;
}

const settings = new SettingsList(
  [
    { id: "theme", label: "Theme", currentValue: "dark", values: ["dark", "light"] },
    {
      id: "model",
      label: "Model",
      currentValue: "gpt-4o",
      submenu: (_val, _done) => modelSelector,
    },
  ],
  10,
  theme,
  (id, newValue) => console.log(`${id} changed to ${newValue}`),
  () => console.log("Canceled"),
);
settings.updateValue("theme", "light");
```

### `Spacer`

`Spacer` inserts empty lines for vertical spacing:

```typescript
const spacer = new Spacer(2); // Two empty lines (default: 1)
```

### `Image`

`Image` renders PNG, JPEG, GIF, and WebP images inline in Kitty or iTerm2-capable terminals (automatically parsing header dimensions), falling back to a text placeholder elsewhere:

```typescript
interface ImageTheme {
  fallbackColor: (str: string) => string;
}

interface ImageOptions {
  maxWidthCells?: number;
  maxHeightCells?: number;
  filename?: string;
}

const image = new Image(base64Data, "image/png", theme, options);
tui.addChild(image);
```

<Note>
**Alternate-screen image compatibility:** `TuiAltScreen` renders inline Kitty images with partial viewport cropping (Kitty, Ghostty). Because the iTerm2 inline-image protocol can't delete or crop placements during scrolling, `TuiAltScreen` renders text placeholders in iTerm2, while `TuiMainScreen` renders iTerm2 inline images normally.
</Note>

## Add autocomplete

`CombinedAutocompleteProvider` provides slash-command (`/`) and file-path (**Tab**, `~/`, `./`, `../`, `@`) completion for `Editor`:

```typescript
import { CombinedAutocompleteProvider } from "@bastani/atomic-tui";

const provider = new CombinedAutocompleteProvider(
  [
    { name: "help", description: "Show help" },
    { name: "clear", description: "Clear screen" },
    { name: "delete", description: "Delete last message" },
  ],
  process.cwd(), // Base directory for file completion
);

editor.setAutocompleteProvider(provider);
```

Keep these lifecycle behaviors in mind when attaching or swapping providers:

- **Pending lookups and drafts:** A lookup triggered before a provider attaches runs automatically after you call `setAutocompleteProvider()` (unless edits, cursor moves, undo, history, or **Escape** cancel it). `snapshotDraft()` and `restoreDraft()` preserve pending lookups across editor swaps, and `setTextAsTyped(text)` inserts text while triggering any completion its last character would start.
- **Provider swaps:** Pass `{ preserveSelection: true }` to `setAutocompleteProvider()` to keep an open menu active while updating the provider for future lookups, and add `refreshMenu: true` to re-query open menus silently before you pick a row.
- **Error isolation:** Lookups that throw or reject yield no suggestions; providers that ignore their abort signal hold the next lookup for at most 100 ms.

## Key detection

Use `matchesKey()` with `Key` helpers (or string literals) to detect keyboard input across legacy terminals, xterm `modifyOtherKeys`, and the Kitty keyboard protocol:

```typescript
import { Key, matchesKey } from "@bastani/atomic-tui";

if (matchesKey(data, Key.ctrl("c"))) process.exit(0);
if (matchesKey(data, Key.enter)) submit();
else if (matchesKey(data, Key.escape)) cancel();
else if (matchesKey(data, Key.up)) moveUp();
```

`Key` provides helpers for common and modified keys:

- **Basic keys:** `Key.enter`, `Key.escape`, `Key.tab`, `Key.space`, `Key.backspace`, `Key.delete`, `Key.home`, `Key.end`, `Key.up`, `Key.down`, `Key.left`, `Key.right`.
- **Modified keys:** `Key.ctrl("c")`, `Key.shift("tab")`, `Key.alt("left")`, `Key.ctrlShift("p")` (string literals such as `"ctrl+shift+p"` also work).

## Terminal interface

The TUI runs against any `Terminal` implementation. `ProcessTerminal` wraps `process.stdin` and `process.stdout`; pass a mock `Terminal` for headless tests:

```typescript
interface ProgramStatus {
  state: "idle" | "working" | "blocked" | "done" | "error" | "clear";
  app?: string;                              // Stable app name ([A-Za-z0-9_.+-]{1,32})
  kind?: "permission" | "question" | "auth"; // Used only when state === "blocked"
  message?: string;                          // Single line, capped at 2,048 UTF-8 bytes
}

interface Terminal {
  start(onInput: (data: string) => void, onResize: () => void): void;
  stop(): void;
  handOff?(held?: readonly string[]): void;
  readonly continuedFromHandOff?: boolean;
  restoreOnExit?(before: string, after: string): void;
  drainInput(maxMs?: number, idleMs?: number): Promise<void>;
  write(data: string): void;
  flush?(): Promise<void>;
  readonly colorDepth?: number;
  get columns(): number;
  get rows(): number;
  get kittyProtocolActive(): boolean;
  moveBy(lines: number): void;
  hideCursor(): void;
  showCursor(): void;
  clearLine(): void;
  clearFromCursor(): void;
  clearScreen(): void;
  setTitle(title: string): void;
  setProgress(active: boolean): void;
  setProgramStatus(status: ProgramStatus): void;
}
```

Three hooks support advanced lifecycle and status protocols:

- **`handOff?(held?)` and `continuedFromHandOff`:** Switches from one renderer (such as a fast startup screen) to another without resetting terminal modes or clearing the screen. Input arriving during the hand-off buffers and replays in order after `held` when the next renderer calls `start()`.
- **`restoreOnExit?(before, after)`:** Synchronously writes terminal mode resets (`before`, the terminal's own resets, then `after`) from a process `exit` handler if `stop()` didn't run.
- **`setProgramStatus(status)`:** Emits an [OSC 7501 Program Status](https://www.superlogical.com/rex/docs/build/program-status) update after the terminal confirms support, re-sending the latest state when support is confirmed or the terminal restarts.

## Utilities

Measure display width, truncate lines, and wrap ANSI-styled text so every rendered line fits within the terminal width:

```typescript
import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@bastani/atomic-tui";

const width = visibleWidth("\x1b[31mHello\x1b[0m"); // 5
const truncated = truncateToWidth("Hello world", 8); // "Hello..."
const noEllipsis = truncateToWidth("Hello world", 8, ""); // "Hello wo"
const wrapped = wrapTextWithAnsi("A long line to wrap nicely", 14);
```

The following table lists additional exported helpers:

| Export | Purpose |
| --- | --- |
| `fuzzyFilter`, `fuzzyMatch` | Fuzzy matching and ranked filtering for pickers and search inputs. |
| `KeybindingsManager`, `TUI_KEYBINDINGS`, `getSelectPageIndex` | Configurable TUI keybinding definitions, matching, and list paging helper. |
| `decodePrintableKey` | Decodes printable Kitty CSI-u and `modifyOtherKeys` sequences. |
| `normalizePastedText` | Normalizes bracketed paste text (CRLF/CR, tmux control bytes, tabs, and C0 control filtering). |
| `stripTerminalSequences`, `sliceByColumn` | Strips ANSI and OSC sequences or slices styled strings by display column range. |
| `hyperlink`, `clickableHint` | Formats OSC 8 clickable terminal links and clickable hint badges. |
| `renderLatex` | Renders inline or block LaTeX math into Unicode text for terminals. |
| `formatProgramStatus` | Encodes OSC 7501 program-status escape sequences. |
| `getNativeClipboard` | Accesses the native clipboard integration when available. |

## Create custom components

Keep every line returned by `render(width)` within `width` display columns, match keys with `matchesKey()`, and cache lines by width until `invalidate()` runs:

```typescript
import {
  type Component,
  Key,
  matchesKey,
  truncateToWidth,
} from "@bastani/atomic-tui";

class CachedList implements Component {
  private selectedIndex = 0;
  private items = ["Option 1", "Option 2", "Option 3"];
  private cachedWidth?: number;
  private cachedLines?: string[];
  public onSelect?: (index: number) => void;
  public onCancel?: () => void;

  handleInput(data: string): void {
    if (matchesKey(data, Key.up)) {
      this.selectedIndex = Math.max(0, this.selectedIndex - 1);
      this.invalidate();
    } else if (matchesKey(data, Key.down)) {
      this.selectedIndex = Math.min(this.items.length - 1, this.selectedIndex + 1);
      this.invalidate();
    } else if (matchesKey(data, Key.enter)) {
      this.onSelect?.(this.selectedIndex);
    } else if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
      this.onCancel?.();
    }
  }

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
    this.cachedWidth = width;
    this.cachedLines = this.items.map((item, i) =>
      truncateToWidth(
        `${i === this.selectedIndex ? "> " : "  "}${item}`,
        width,
      ),
    );
    return this.cachedLines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}
```

## Full alternate-screen chat example

The following self-contained example combines `TuiAltScreen`, `VStack`, `ScrollView`, `Markdown`, `Loader`, `Spacer`, `Editor`, and `CombinedAutocompleteProvider`:

```typescript
import {
  CombinedAutocompleteProvider,
  Container,
  Editor,
  type EditorTheme,
  Key,
  Loader,
  Markdown,
  type MarkdownTheme,
  matchesKey,
  ProcessTerminal,
  ScrollView,
  Spacer,
  Text,
  TuiAltScreen,
  VStack,
} from "@bastani/atomic-tui";

const plain = (s: string) => s;
const dim = (s: string) => `\x1b[90m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;

const markdownTheme: MarkdownTheme = {
  heading: bold,
  link: cyan,
  linkUrl: dim,
  code: cyan,
  codeBlock: plain,
  codeBlockBorder: dim,
  quote: dim,
  quoteBorder: dim,
  hr: dim,
  listBullet: cyan,
  bold,
  italic: (s) => `\x1b[3m${s}\x1b[0m`,
  strikethrough: (s) => `\x1b[9m${s}\x1b[0m`,
  underline: (s) => `\x1b[4m${s}\x1b[0m`,
};

const editorTheme: EditorTheme = {
  borderColor: dim,
  selectList: {
    selectedPrefix: cyan,
    selectedText: bold,
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
  },
};

const tui = new TuiAltScreen(new ProcessTerminal());
const messages = new Container();
messages.addChild(
  new Markdown(
    "# Chat\nType a message or `/clear`. Press `Ctrl+C` to exit.",
    1,
    0,
    markdownTheme,
  ),
);

const editor = new Editor(tui, editorTheme);
editor.setAutocompleteProvider(
  new CombinedAutocompleteProvider(
    [{ name: "clear", description: "Clear transcript" }],
    process.cwd(),
  ),
);

editor.onSubmit = (value) => {
  const trimmed = value.trim();
  if (!trimmed) return;
  if (trimmed === "/clear") {
    messages.clear();
    tui.requestRender();
    return;
  }

  messages.addChild(new Spacer(1));
  messages.addChild(new Text(`> ${trimmed}`, 1, 0));

  const loader = new Loader(tui, cyan, dim, "Thinking...");
  messages.addChild(loader);
  loader.start();

  setTimeout(() => {
    loader.stop();
    messages.removeChild(loader);
    messages.addChild(new Markdown(`Echo: **${trimmed}**`, 1, 0, markdownTheme));
    tui.requestRender();
  }, 400);
};

tui.setLayoutRoot(
  new VStack([
    {
      component: new ScrollView(messages, { follow: "end", primary: true }),
      basis: 0,
      grow: 1,
      minSize: 1,
    },
    { component: editor, basis: "auto", shrink: 1, minSize: 1 },
  ]),
);
tui.setFocus(editor);

tui.addInputListener((data) => {
  if (matchesKey(data, Key.ctrl("c"))) {
    tui.stop();
    process.exit(0);
  }
});

tui.start();
```

## Troubleshooting

The following table covers common rendering and input issues:

| Symptom | Cause | How to fix |
| --- | --- | --- |
| Renderer throws an error about a line exceeding width | A custom component returned a line from `render(width)` wider than `width` display columns. | Wrap or clip every rendered line with `wrapTextWithAnsi()` or `truncateToWidth()`. |
| Pressing **Ctrl+C** doesn't exit the app | Raw terminal mode delivers `Ctrl+C` as input bytes instead of raising `SIGINT`. | Register an input listener with `tui.addInputListener()` matching `Key.ctrl("c")` to call `tui.stop()` and `process.exit(0)`. |
| `TuiAltScreen` options are ignored | `options` was passed as the second or third constructor argument instead of the fourth. | Call `new TuiAltScreen(terminal, undefined, undefined, options)`. |
| IME candidate window appears in the wrong place inside a custom dialog | The wrapper container doesn't implement `Focusable` or doesn't forward `focused` to its child `Input` or `Editor`. | Implement `Focusable` on the container and forward the `focused` setter to the child input. |
| Inline images show text placeholders in iTerm2 | `TuiAltScreen` disables iTerm2 inline images because the iTerm2 protocol can't crop placements while scrolling. | Use `TuiMainScreen` when you need iTerm2 inline images, or use a Kitty-protocol terminal such as Kitty or Ghostty for `TuiAltScreen`. |
| **Alt+key** shortcuts split into `Escape` plus a letter over SSH | High network latency exceeded `ATOMIC_TUI_ESC_TIMEOUT`. | Increase `ATOMIC_TUI_ESC_TIMEOUT` (for example, `200` ms) on slow connections. |

## Next steps

- Build custom UI inside Atomic extensions with [Build TUI components](/tui) and [TUI API reference](/tui/reference).
- Configure terminal features such as Kitty graphics, OSC 52 clipboard, and SSH Escape timing in [Terminal setup](/terminal-setup).
- Browse all packages in [Standalone libraries](/libraries).
