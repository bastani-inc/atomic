---
title: "TUI API reference"
sidebarTitle: "TUI API"
description: "Reference for Atomic TUI tool blocks, custom component options, theme invalidation, debug logging, and host-native UI contracts."
---

This reference is for extension and custom-host developers looking up Atomic's TUI component contracts exported from `@bastani/atomic`. It covers tool blocks, custom component options, theme invalidation, debug environment variables, and host-native pickers and forms.

For task-based recipes and examples, see [Build TUI components](/tui). For the underlying terminal renderer, built-in layout primitives, mouse events, IME focus, and keyboard utilities, see [`@bastani/atomic-tui`](/libraries/tui).

## Tool blocks

Use `ToolBlock` from `@bastani/atomic` for a transcript item with a status glyph, one header row, and connected result rows. `new ToolBlock(spec)` accepts `status`, `title`, and optional `args`, `meta`, `details`, `body`, and `outputPad` (default `1`).

The following table lists all 15 supported `ToolBlockStatus` (alias `NoticeStatus`) values and their glyphs:

| Category | Status | Glyph | Meaning |
| --- | --- | --- | --- |
| General | `running` | `∀` | Tool call in progress |
| General | `success` | `●` | Completed successfully |
| General | `failure` | `✗` | Failed with an error |
| General | `stopped` | `◼` | Interrupted or not run (muted) |
| General | `warning` | `!` | Warning state |
| General | `paused` | `‖` | Paused (warning color) |
| General | `waiting` | `◌` | Released while waiting on a call; wakes automatically (dim) |
| General | `heartbeat` | `♥` | Periodic check on still-running work (muted) |
| General | `info` | `›` | Informational notice (muted) |
| Subagent / task | `agent-running` | `◯` | Running subagent (grey) |
| Subagent / task | `shell-running` | `⧗` | Running background shell (accent) |
| Subagent / task | `input` | `◆` | Subagent waiting for an answer (warning color) |
| Subagent / task | `task-queued` | `○` | Task waiting for its turn to run (dim) |
| Subagent / task | `task-stopping` | `◼` | Task stopping (warning color) |
| Subagent / task | `task-stopped` | `◯` | Stopped subagent or background task (red) |

`TASK_MARKS` from `@bastani/atomic` exports these task glyphs for custom rendering. Exhaustive switches on `ToolBlockStatus` or `NoticeStatus` must handle all nine general states and all six subagent/task states.

A `NoticeLine` reports a task using task marks (`running` draws grey `◯`, `stopped` draws red `◯`, `paused` draws warning-colored `‖`). Under `NO_COLOR`, `agent-running` and `task-stopped` both render plain `◯` and are distinguished by their text.

The following snippet builds a `ToolBlock` with connected `ToolBlockRecords` rows:

```typescript
import { ToolBlock, ToolBlockRecords } from "@bastani/atomic";

const item = new ToolBlock({
  status: "success",
  title: "Inspect",
  args: "sample.ts",
  details: new ToolBlockRecords(["Read 42 lines", "No errors found"]),
});
```

Keep these `ToolBlock` rules in mind:

- **Spacing and groups:** A `ToolBlock` adds no leading blank line; `ToolBlockGroup` separates multiple blocks with one blank line.
- **Records:** `new ToolBlockRecords(records, { preserveConnectors?: boolean })` renders each string or `Component` record with a leading `⎿` connector. Set `preserveConnectors: true` when child lines already carry their own connector formatting.
- **Markdown inside blocks:** `ToolBlockMarkdown(text)` sanitizes terminal control sequences, renders links as plain text plus URLs (not clickable terminal links), and renders images as `[image]`. The base `Markdown` component from `@bastani/atomic-tui` also accepts per-instance `{ hyperlinks: false, images: false }` in its sixth constructor argument.
- **Tool renderers:** In `renderCall`, return only the call title; in `renderResult`, return unframed result content (or `ToolBlockRecords` when multiple results need separate connectors). Atomic supplies the state glyph and outer connectors.
- **MCP headers:** Bundled Model Context Protocol (MCP) tools (`mcp__<server>__<tool>`) render `<server>/<tool>` in the call header before results arrive. This is also true on resumed sessions before the server connects. They do not open connections, or expose tool arguments.

### Heartbeat blocks (`HeartbeatBlock`)

`HeartbeatBlock` renders a periodic status check using the `♥` glyph, one header row, connected record rows, and a dim inspect hint:

```typescript
import { HeartbeatBlock, type HeartbeatBlockSpec } from "@bastani/atomic";

const spec: HeartbeatBlockSpec = {
  title: "Task heartbeat",
  subject: "test suite",
  meta: ["2m 15s", "running"],
  records: [["142 passed, 0 failed"]],
  hint: "/tasks to inspect",
  expandable: false,
  expanded: false,
};
const block = new HeartbeatBlock(spec);
```

Each row inside `records` is either a `string` (truncated to width with `…`) or `{ text: string; wrap: true }` (wrapped across lines). When `expandable` is `true` and `expanded` is `false`, Atomic appends the expand key hint (`ctrl+o to expand`) to `hint`.

### Experimental: embedded chat host (`ChatSessionHost`)

<Warning>
`ChatSessionHost` is an experimental internal host exported from `@bastani/atomic` for embedded chats. It is not yet a guaranteed stable extension API and might change across releases.
</Warning>

When embedding `ChatSessionHost`, follow these rules:

- Forward the complete object that `ctx.ui.getChatRenderSettings()` returns. Do not copy only `getToolDefinition`. As a result, tool renderers, and repaint or expansion settings, stay intact. The object includes `getToolDefinition`, `getCustomMessageRenderer`, and optional `createToolComponent` and `createCustomMessageComponent` factories.
- In custom message renderers, read `options.cwd` for the receiving chat's working directory instead of assuming `process.cwd()`.
- `host.replaceMessages(messages)` starts a fresh unread baseline; pass `{ preserveUnread: true }` when applying a newer snapshot of the same conversation so unpainted arrivals stay unread.
- Rows added with `host.appendExtraEntry()` remain in memory until disposal without writing private extension data to disk.
- By default, Atomic keeps custom extension cards from saved chat history in memory when they scroll offscreen so stateful components are not lost. Your renderer can make a component again deterministically from its saved message. Then set `historyReplayable: true` as an own data property on the component. As a result, Atomic can discard it, and render it again when necessary, to save memory.

## Custom component options {#custom-component-options}

The following table lists all options accepted by `ctx.ui.custom(factory, options?)`:

| Option | Type | Behavior |
| --- | --- | --- |
| `handlesCtrlC` | `boolean` | Default `false` (Atomic closes the component on first `Ctrl+C`). Set `true` only if your component handles `Ctrl+C` cleanly itself. |
| `handlesInternalUiAction` | `boolean` | If `true`, the component claims internal UI actions such as clicking the jump-to-bottom link. |
| `signal` | `AbortSignal` | Dismisses the component and releases input ownership on abort (resolves `undefined` in CLI TUI; rejects with `signal.reason` in embedded SDK TUI hosts). |
| `purpose` | `"prompt" \| "navigation"` | Default `"prompt"` (for approvals and required decisions). Pass `"navigation"` for inspection or browsing views: suppresses prompt status events and hides `setWidget()` widgets, the agent panel, and queued previews while mounted inline (overlays do not hide them). |
| `blocked` | `{ kind: "question" \| "permission" \| "auth"; message: string }` | Reports Atomic as blocked through [program status](/terminal-setup#program-status). Inline components report blocked while visible; overlays report blocked until `done()` or `signal` abort even when hidden or covered. |
| `overlay` | `boolean` | If `true`, mounts the component as a floating overlay. |
| `overlayOptions` | `OverlayOptions \| (() => OverlayOptions)` | Static or dynamic overlay size, anchor, margins, and responsive visibility. |
| `onHandle` | `(handle: OverlayHandle) => void` | Receives the overlay handle for focus and visibility control. |
| `deferInlineCustomUiFocus` | `boolean` | Overlay-only. If `true`, keeps pending inline custom UI deferred in the background while the overlay holds focus. |
| `reserveTranscriptRows` | `boolean` | Overlay-only option for blocking bottom-anchored dialogs (`bottom-left`, `bottom-center`, `bottom-right`; rejects `row` and nonzero `offsetY`). Leaves at least six transcript rows visible above the overlay and extends scrollback. Embed `OVERLAY_ACTIVE_ROW_MARKER` (from `@bastani/atomic`) once per frame in the active row so Atomic windows cropped overlays around it on short terminals. |

Main-chat inline custom UIs share the editor slot:

- When an older mount completes, the active one stays visible.
- When the active mount closes, the previous pending inline UI is shown again.
- The main editor is shown again only after the last inline owner closes.

Reserving bottom prompts wait out of view while inline navigation, or an overlay with `deferInlineCustomUiFocus`, holds input.

Overlays inspecting host inline custom UI state through `ctx.ui.getHostCustomUiState()` or `ctx.ui.onHostCustomUiStateChange()` receive `HostCustomUiState`:

```typescript
interface HostCustomUiState {
  // Active non-overlay host custom UI mounts
  blockingInlineCustomUiDepth: number;
  // True when at least one inline custom UI is mounted
  blockingInlineCustomUiActive: boolean;
  // True while inline custom UI waits behind a focused overlay
  blockingInlineCustomUiFocusDeferred?: boolean;
  // Distinguishes required prompts from navigation views
  blockingInlineCustomUiNeedsInput?: boolean;
}
```

### Selector helpers {#selector-helpers}

Atomic exports these helpers for testing and customizing `Selector`:

- **`SelectorState`:** Holds search query, filtered rows, selection, and checked rows headless for unit testing. `SelectorState.items` is read-only and frozen; update rows through `state.setItems(rows)` or copy with `[...state.items]`.
- **`selectorHintEntries(state, options)`:** Returns the hint key entries for a `SelectorState`.
- **`themeSelectorStyle()` and `PLAIN_SELECTOR_STYLE`:** Returns themed or unstyled `SelectorStyle` colors.
- **Invalidation:** Call `selector.invalidate()` before `tui.requestRender()` when external data used by a custom `style` or `extraKeys` `enabled` callback changes (`labelStyle` runs on every render).
- **`UserMessageSelectorComponent`:** Implements the `/fork` picker on `Selector`: `new UserMessageSelectorComponent(messages, onSelect, onCancel, initialSelectedId?)` accepts `{ id, text }` user messages oldest first, renders two-line rows, selects `initialSelectedId` or the newest message, and filters as you type. Focus the component directly; `getMessageList()` returns the component, and `onSelect` and `onCancel` are assignable properties.

### Input label helpers {#input-label-helpers}

Atomic exports these helpers for labeling secondary editor rules:

- **`buildInputLabel(style, name, maxNameWidth, prefix, suffix)`:** Formats a truncated label `{ plain, styled }` (returning `undefined` when `maxNameWidth < 1`).
- **`applyInputLabelToEditorTopRule(style, kind, name, lines)`:** Decorates an editor's top `─` rule with `[stage: <name>]` or `[subagent: <name>]` when terminal width is at least `INPUT_LABEL_MIN_COLUMNS` (`40`).

## Component interface

Atomic extends `@bastani/atomic-tui`'s base [`Component` interface](/libraries/tui#component-interface) with `ExtensionCustomComponent` for components returned by `ctx.ui.custom()`:

```typescript
import type { Component } from "@bastani/atomic-tui";

type ExtensionCustomComponent = Omit<Component, "handleInput"> & {
  handleInput?: (
    data: string,
  ) => boolean | undefined | Promise<boolean | undefined>;
  dispose?(): void;
};
```

Input handling and rendering follow these contracts:

- **Consuming input:** Return `true` (or a promise resolving to `true`) from `handleInput()` when your component consumes a fullscreen viewport key or an overlay mouse event. Returning `false`, `undefined`, or rejecting lets matching viewport keys or overlay mouse events fall through to the transcript viewport.
- **Async handlers:** Atomic evaluates async `handleInput()` return values when they settle; unhandled inputs fall through to whichever component holds focus when the promise settles.
- **Pass-through overlays:** A focused overlay without `handleInput` lets fullscreen viewport keys and mouse wheel events scroll the transcript behind it.
- **Non-overlay mouse behavior:** Focused inline components leave mouse scrolling, scrollbar dragging, and text selection with `@bastani/atomic-tui`.
- **Line resets:** The TUI appends full Select Graphic Rendition (SGR) and Operating System Command 8 (OSC 8) resets at the end of each rendered line. Apply styles again on each line, or use `wrapTextWithAnsi()`.

See [`@bastani/atomic-tui` Component interface](/libraries/tui#component-interface) for every base `Component` member (`render`, `renderSized`, `renderOffscreen`, `handleMouse`, `paintedRowKey`, `selectionRows`, `selectionTextMayChangeOnReplay`, `historyReplayable`, `wantsKeyRelease`, `capturesViewportInput`, `invalidate`).

## Focusable interface (IME support)

Components that show a text cursor, and support Chinese, Japanese, and Korean (CJK) and Input Method Editor (IME) input, must do these steps:

- Implement `Focusable` (`focused: boolean`).
- Emit `CURSOR_MARKER` immediately before `renderFakeCursor(...)`.
- For container dialogs that wrap an `Input` or `Editor`, send `focused` down to the child input.

For the full implementation pattern, see [`@bastani/atomic-tui` Focusable interface](/libraries/tui#focusable-interface-ime-support).

## Keyboard input

Use `matchesKey(data, Key.*)` from `@bastani/atomic-tui` for keyboard handling (including Kitty protocol sequences), `decodePrintableKey(data)` for printable CSI-u and `modifyOtherKeys` text input, and `normalizePastedText(content)` for bracketed paste normalization. See [`@bastani/atomic-tui` Key detection](/libraries/tui#key-detection).

## Line width

Every line returned by `render(width)` must fit within `width` columns or the renderer throws an error. Use `visibleWidth()`, `truncateToWidth()`, and `wrapTextWithAnsi()` from `@bastani/atomic-tui` (see [`@bastani/atomic-tui` Utilities](/libraries/tui#utilities)).

## Invalidation and theme changes {#invalidation-and-theme-changes}

When you switch themes or edit a watched custom theme file, the TUI calls `invalidate()` on every mounted component.

<Note>
The `Theme` object passed to Atomic extension callbacks (`ctx.ui.custom`, `setWidget`, `setFooter`, `renderCall`, `renderResult`) is a live proxy that always resolves against the active theme. Store that `theme` reference on your component and call `this.theme.fg(...)` and `this.theme.bg(...)` when rebuilding in `invalidate()`.
</Note>

### Why pre-baked theme strings go stale

A component can put ANSI color codes into a child `Text` string in its constructor, and never build that string again on `invalidate()`. Then the cached child keeps the ANSI codes of the old theme, also after its render cache clears:

```typescript
import type { Theme } from "@bastani/atomic";
import { Container, Text } from "@bastani/atomic-tui";

// Avoid: pre-baked colors stay stale after theme switches
class StaleThemeCard extends Container {
  private content: Text;

  constructor(message: string, theme: Theme) {
    super();
    this.content = new Text(theme.fg("accent", message), 1, 0);
    this.addChild(this.content);
  }
}
```

### Rebuild themed content on `invalidate()`

Store `private theme: Theme` and rebuild pre-baked strings inside `invalidate()`:

```typescript
import type { Theme } from "@bastani/atomic";
import { Container, Text } from "@bastani/atomic-tui";

class ThemedNoticeCard extends Container {
  private message: string;
  private theme: Theme;
  private content: Text;

  constructor(message: string, theme: Theme) {
    super();
    this.message = message;
    this.theme = theme;
    this.content = new Text("", 1, 0);
    this.addChild(this.content);
    this.updateDisplay();
  }

  private updateDisplay(): void {
    this.content.setText(this.theme.fg("accent", this.message));
  }

  override invalidate(): void {
    super.invalidate(); // Clear child caches
    this.updateDisplay(); // Rebuild with active theme
  }
}
```

For complex component trees, clear and rebuild children on `invalidate()`:

```typescript
import type { Theme } from "@bastani/atomic";
import { Container, Spacer, Text } from "@bastani/atomic-tui";

interface ChecklistData {
  items: { label: string; active: boolean }[];
}

class ChecklistPanel extends Container {
  private data: ChecklistData;
  private theme: Theme;

  constructor(data: ChecklistData, theme: Theme) {
    super();
    this.data = data;
    this.theme = theme;
    this.rebuild();
  }

  private rebuild(): void {
    this.clear();
    this.addChild(
      new Text(this.theme.fg("accent", this.theme.bold("Checklist")), 1, 0),
    );
    this.addChild(new Spacer(1));

    for (const item of this.data.items) {
      const color = item.active ? "success" : "muted";
      this.addChild(new Text(this.theme.fg(color, item.label), 1, 0));
    }
  }

  override invalidate(): void {
    super.invalidate();
    this.rebuild();
  }
}
```

Rebuild in `invalidate()` whenever you pre-bake `theme.fg()` or `theme.bg()` into child components, cache `highlightCode()` output, or construct themed child trees in the constructor. You do not need this pattern when passing theme callbacks evaluated during `render()`, using plain layout containers, or computing styled lines fresh inside `render()`.

## Debug logging {#debug-logging}

Capture TUI rendering diagnostics and tune escape-key reassembly with the following environment variables (legacy `PI_*` aliases work when the `ATOMIC_*` variable is unset):

| Variable | Behavior | Scope |
| --- | --- | --- |
| `ATOMIC_TUI_WRITE_LOG` | Captures raw ANSI bytes written to stdout. Pass a file path, or a directory path to write one `tui-<timestamp>-<pid>.log` file per process. | Both fullscreen (`TuiAltScreen`) and main-screen (`TuiMainScreen`) |
| `ATOMIC_TUI_DEBUG=1` | Writes render snapshots to `/tmp/tui/render-<timestamp>-<random>.log`. | Main-screen (`TuiMainScreen`) only |
| `ATOMIC_TUI_DEBUG_REDRAW=1` | Logs full-redraw triggers to `~/.atomic/agent/pi-tui-debug.log` (or `<agentDir>/pi-tui-debug.log` in Atomic; `<logDirectory>/pi-tui-debug.log` in standalone `@bastani/atomic-tui`, where `logDirectory` must be set). The `pi-` filename prefix is intentional. | Main-screen (`TuiMainScreen`) only |
| `ATOMIC_TUI_ESC_TIMEOUT` | Milliseconds to wait after a lone `ESC` byte before treating it as `Escape` instead of an `Alt` or escape sequence. Default: `10` ms locally, `100` ms when `SSH_CONNECTION` or `SSH_TTY` is set. | Both renderers |

To capture raw ANSI output from a terminal session into a log file, run:

```bash
ATOMIC_TUI_WRITE_LOG=/tmp/tui-ansi.log atomic
```

<Warning>
Captured terminal logs include rendered prompts, code, and tool outputs. Review and redact them before sharing in bug reports.
</Warning>

## Performance

Cache rendered output by width and clear the cache in `invalidate()`:

```typescript
class CachedComponent {
  private cachedWidth?: number;
  private cachedLines?: string[];

  render(width: number): string[] {
    if (this.cachedLines && this.cachedWidth === width) {
      return this.cachedLines;
    }
    const lines = this.computeLines(width);
    this.cachedWidth = width;
    this.cachedLines = lines;
    return lines;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
  }
}
```

Call `invalidate()` when state changes, then `ctx.ui.requestRender()` from extension context or `tui.requestRender()` from a `ctx.ui.custom()` factory.

## Host integration

Use the following APIs to interact cleanly with Atomic's terminal host.

### Control terminal autowrap

Inside Atomic's terminal UI, components never write escape sequences directly to `process.stdout`. Use `tui.terminal.setAutowrap` when a Windows overlay needs to turn auto-wrap mode (DECAWM) on or off:

```typescript
await ctx.ui.custom(
  (tui, _theme, _keybindings, done) => {
    tui.terminal.setAutowrap?.(false);
    return new DiffOverlay({ onClose: done });
  },
  { overlay: true },
);
```

Atomic restores the previous autowrap mode when the component hides, closes, or disposes, or if the terminal host recovers from a crash or restart. In standalone hosts without `setAutowrap`, write escape sequences only when your component owns the terminal directly.

<a id="renderer-mode-in-an-isolated-component"></a>

### Detect fullscreen or main-screen mode

`tui.mode` is `"fullscreen"` when Atomic paints on the alternate screen and `"regular"` on the main-screen fallback (`TERM=dumb`, CI, or non-TTY).

Each rendered frame updates `tui.mode` to match the active renderer and invalidates components on mode changes. Because `tui.mode` starts as `"regular"` before the first frame paints, read `tui.mode` inside `render()` instead of caching it in your factory.

### Host-native session picker {#host-native-session-picker}

Use `ctx.ui.hostSessionPicker(request)` for responsive session-list navigation and search even while an extension is busy. This capability exists in interactive terminal sessions. It is absent in headless Remote Procedure Call (RPC) or print mode. Report that limitation. Do not build a fallback picker:

```typescript
const picker = ctx.ui.hostSessionPicker?.({
  // HostSessionPickerRow[]: SessionInfo with epoch-ms createdAt/modifiedAt
  sessions: rows,
  showRenameHint: false,
  onDelete: async (path) => {
    // Deletion is extension-owned: the host keeps the row until you reply.
    const outcome = await remove(path);
    if (outcome.ok) picker!.update(rowsWithout(path));
    else picker!.error(outcome.message);
  },
});
if (!picker) {
  throw new Error("This command requires an interactive session picker");
}
picker.update(await loadMoreRows()); // Merge late rows into the open picker
const path = await picker.result; // Selected row's path, or undefined on cancel
```

Each row renders two lines (`name` or `firstMessage`, then age, message count, and summary). To override those lines for non-session items, such as runs, set `title` and `detail` on rows. Search matches `title`, `detail`, and the other text fields of the row.

Set `request.title` for the heading (default `Resume session`). For non-session rows, set `variant: "runs"` (default `"sessions"`). Then the heading is `Resume run` by default, and Atomic hides session-only filters and path keys. Set `canDelete: false` on a row to disable `Ctrl+D` deletion even when `onDelete` is provided. Keep a row until deletion finishes, then remove it with `update()` or report errors with `error()`; rows cannot be selected while deletion is pending.

### Host-native input form {#host-native-input-form}

Use `ctx.ui.hostInputForm(request)` for a structured inline form in the editor slot (**Tab** / **Shift+Tab**, arrow keys, configured keybindings, **Enter**, **Esc**, and `Ctrl+C`). The promise rejects with `"The host could not read this input form."` if the host cannot read the form:

```typescript
try {
  const values = await ctx.ui.hostInputForm?.({
    title: "Release",
    heading: "Prepare release",
    submitLabel: "Publish",
    fields: [
      {
        name: "version",
        type: "string",
        description: "Semantic version tag",
        placeholder: "1.2.3",
        required: true,
        initialValue: "",
      },
      {
        name: "channel",
        type: "select",
        choices: ["stable", "beta"],
        initialValue: "stable",
      },
    ],
  });
  if (values === undefined) return;
} catch (error) {
  ctx.ui.notify(
    error instanceof Error ? error.message : String(error),
    "error",
  );
}
```

`HostInputFormRequest` accepts `title`, `fields`, optional `heading`, and optional `submitLabel`. Each `HostInputFormField` accepts `name`, `type` (`"string"`, `"text"`, `"number"`, `"integer"`, `"boolean"`, or `"select"`), `initialValue` (raw string), and optional `description`, `placeholder`, `required`, and `choices`. Returned values are raw strings; your extension owns parsing and domain coercion.

Every interactive Atomic host exposes this optional capability, while headless RPC and print modes omit it. Each field header shows `✓` when ready or `✗` with the reason (`required`, `choose one`, `choose on or off`, `must be a whole number`, `must be a whole number within ±9007199254740991`, `must be a number`, `must be on or off`, or `not in choices`). Pressing **Enter** on the submit button runs only when every field is ready; booleans accept `true`, `false`, `on`, `off`, `1`, or `0`.

## Next steps

<Columns cols={2}>
  <Card title="Build TUI components" href="/tui">
    Walk through overlays, `Selector`, `BorderedLoader`, widgets, footers, and custom editors.
  </Card>
  <Card title="@bastani/atomic-tui" href="/libraries/tui">
    Reference for base `Component`, `Focusable`, keyboard detection, and line-width utilities.
  </Card>
</Columns>
