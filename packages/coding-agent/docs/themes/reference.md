---
title: "Theme format reference"
sidebarTitle: "Theme format"
description: "Reference for theme JSON structure, all 51 required and 3 optional color tokens, color formats, and terminal color modes."
---

Use this reference to check these items:

- The exact JSON structure of Atomic theme files.
- All required and optional color tokens.
- Accepted color value formats.
- Terminal color detection rules.

To switch built-in themes or build a custom theme step by step, see [Create themes](/themes).

## Theme format

The following example shows every top-level section of a theme JSON file (shortened `colors` for readability):

```json
{
  "$schema": "https://raw.githubusercontent.com/bastani-inc/atomic/main/packages/coding-agent/schemas/theme.schema.json",
  "name": "ocean-slate",
  "vars": {
    "blue": "#0066cc",
    "accentColor": "blue",
    "gray": 242
  },
  "colors": {
    "accent": "accentColor",
    "muted": "gray",
    "text": "",
    "border": "blue"
  },
  "workingIndicator": {
    "dark": "#70759f",
    "lift": "#7f849c",
    "muted": "#789bd0",
    "accent": "blue",
    "bright": "#b8d2ff",
    "peak": "#eef4ff"
  },
  "export": {
    "pageBg": "#18181e",
    "cardBg": "#1e1e24",
    "infoBg": "#3c3728"
  }
}
```

Top-level fields follow these rules:

- **`name`:** Required non-empty unique string without `/`. The name `system` is reserved, and Atomic ignores custom themes named `system`. Do not use other built-in names again (`dark`, `light`, or `catppuccin-*`). They override interactive rendering, but `/export` still uses the built-in theme, and live hot reload is disabled.
- **`vars`:** Optional map of reusable color variables referenced from `colors`, `workingIndicator`, `export`, or other `vars` entries. Chained variable references work; circular references fail with `"Circular variable reference detected"`, and undefined names fail with `"Variable reference not found"`.
- **`colors`:** Required map defining all 51 required tokens. `scrollbarThumb` is optional and falls back to `selectedBg` when omitted. `searchMatchBg` and `searchMatchText` remain accepted for compatibility with older theme files and are unused.
- **`workingIndicator`:** Optional overrides for Atomic's busy indicator (`∀`), which pulses across a six-step brightness gradient (`dark` → `lift` → `muted` → `accent` → `bright` → `peak`) and back.
  - Atomic derives omitted tones from the theme's selected background, accent, and text colors.
  - Explicit numeric values from `0` through `255` stay exact terminal palette indices.
  - A basic ANSI index (`0` through `15`) can be the start value of an omitted tone. Then Atomic mixes from its built-in approximation of common ANSI RGB values. The terminal renders the explicit index itself.
  - Both explicit and derived tones update on theme hot reload.

The `$schema` field enables editor completion and validation against the [theme JSON schema](https://github.com/bastani-inc/atomic/blob/main/packages/coding-agent/schemas/theme.schema.json). Atomic rejects unknown top-level keys and unknown properties under `colors`, `workingIndicator`, or `export`. Put reusable custom colors in `vars`.

## Color tokens

Every theme must define all 51 required color tokens. The three optional tokens fall back automatically when omitted: `scrollbarThumb` and unused `searchMatchBg` fall back to `selectedBg`, and unused `searchMatchText` falls back to `text`.

### Core UI (11 colors)

The following table lists the 11 core interface color tokens:

| Token | Purpose |
| --- | --- |
| `accent` | Primary accent (logo, selected items, cursor). |
| `border` | Normal borders. |
| `borderAccent` | Highlighted borders. |
| `borderMuted` | Subtle borders (editor). |
| `success` | Success states. |
| `error` | Error states. |
| `warning` | Warning states. |
| `muted` | Secondary text. |
| `dim` | Tertiary text. |
| `text` | Default text (usually `""`). |
| `thinkingText` | Thinking block text. |

### Backgrounds and content (11 required, 3 optional)

The following table lists the background and message container tokens:

| Token | Purpose |
| --- | --- |
| `selectedBg` | Selected line background. |
| `scrollbarThumb` | Fullscreen scrollbar thumb background. Optional; falls back to `selectedBg`. |
| `searchMatchBg` | Unused compatibility token. Optional; falls back to `selectedBg`. |
| `searchMatchText` | Unused compatibility token. Optional; falls back to `text`. |
| `userMessageBg` | User message background. |
| `userMessageText` | User message text. |
| `customMessageBg` | Extension message background. |
| `customMessageText` | Extension message text. |
| `customMessageLabel` | Extension message label. |
| `toolPendingBg` | Tool box while pending. |
| `toolSuccessBg` | Tool box on success. |
| `toolErrorBg` | Tool box on error. |
| `toolTitle` | Tool title text. |
| `toolOutput` | Tool output text. |

### Markdown (10 colors)

The following table lists the Markdown rendering tokens:

| Token | Purpose |
| --- | --- |
| `mdHeading` | Headings. |
| `mdLink` | Link text. |
| `mdLinkUrl` | Link URL. |
| `mdCode` | Inline code. |
| `mdCodeBlock` | Code block content. |
| `mdCodeBlockBorder` | Code block fences. |
| `mdQuote` | Blockquote text. |
| `mdQuoteBorder` | Blockquote border. |
| `mdHr` | Horizontal rule. |
| `mdListBullet` | List bullets. |

### Tool diffs (3 colors)

The following table lists the diff color tokens:

| Token | Purpose |
| --- | --- |
| `toolDiffAdded` | Added lines. |
| `toolDiffRemoved` | Removed lines. |
| `toolDiffContext` | Context lines. |

### Syntax highlighting (9 colors)

The following table lists the syntax highlighting tokens:

| Token | Purpose |
| --- | --- |
| `syntaxComment` | Comments. |
| `syntaxKeyword` | Keywords. |
| `syntaxFunction` | Function names. |
| `syntaxVariable` | Variables. |
| `syntaxString` | Strings. |
| `syntaxNumber` | Numbers. |
| `syntaxType` | Types. |
| `syntaxOperator` | Operators. |
| `syntaxPunctuation` | Punctuation. |

### Thinking level borders (6 colors)

The following table lists the editor border color tokens for each thinking level, from subtle to prominent:

| Token | Purpose |
| --- | --- |
| `thinkingOff` | Thinking off. |
| `thinkingMinimal` | Minimal thinking. |
| `thinkingLow` | Low thinking. |
| `thinkingMedium` | Medium thinking. |
| `thinkingHigh` | High thinking. |
| `thinkingXhigh` | Extra high and `max` thinking. |

### Bash mode (1 color)

The following table lists the bash mode editor border token:

| Token | Purpose |
| --- | --- |
| `bashMode` | Editor border in bash mode (`!` prefix). |

### HTML export (optional)

The `export` section controls background colors for `/export` HTML output. Each field accepts hex, OKHSL, 256-color integers, or `vars` references. Omitted fields or `""` derive from `userMessageBg`:

```json
{
  "export": {
    "pageBg": "#18181e",
    "cardBg": "#1e1e24",
    "infoBg": "#3c3728"
  }
}
```

In HTML exports, an empty string `""` color token renders as `#000000` for built-in light themes. These are `light`, `catppuccin-latte`, or `system` on a light terminal. For all other themes, it renders as `#e5e5e7`.

## Color values

Atomic supports five color value formats, listed in the following table:

| Format | Example | Validation rules |
| --- | --- | --- |
| Hex | `"#ff0000"` | Strictly six hex digits (`#rrggbb`, case-insensitive). Atomic rejects three-digit shorthand (`#f00`) and eight-digit hex with alpha (`#ff000080`). |
| OKHSL (perceptual hue, saturation, and lightness) | `"okhsl(295 0.6 0.5)"` or `"okhsl(295deg 60% 50%)"` | Case-insensitive and whitespace-separated only (Atomic rejects commas). Hue accepts optional `deg`. Saturation and lightness must be in `0` to `1` or `0%` to `100%` or loading fails. Atomic converts OKHSL values to hex for rendering and HTML export, and rejects other CSS color functions such as `oklch(...)`. |
| 256-color | `39` | JSON integer from `0` to `255`. Floats (such as `39.5`) fail validation, and Atomic treats quoted strings (such as `"39"`) as variable references instead of palette indices. |
| Variable | `"primary"` | References a key in `vars`. Chained references work; circular or missing references fail theme loading. |
| Default | `""` | Uses the terminal's default foreground or background color. |

### 256-color palette

The 256-color palette divides into three ranges:

- `0` to `15`: Basic ANSI colors (terminal-dependent).
- `16` to `231`: 6×6×6 RGB cube (`16 + 36*R + 6*G + B`, where `R`, `G`, and `B` are `0` to `5`).
- `232` to `255`: Grayscale ramp.

## Terminal compatibility

Atomic selects truecolor (24-bit RGB) or 256-color output in the following precedence order:

1. `terminal.trueColor` in `settings.json` (`true` forces truecolor; `false` forces 256-color).
2. `ATOMIC_TRUE_COLOR` environment variable (`1` forces truecolor; `0` forces 256-color; legacy `PI_TRUE_COLOR` is also supported).
3. Automatic detection:
   a. `COLORTERM=truecolor`, `COLORTERM=24bit`, or `WT_SESSION` selects truecolor.
   b. `TERM=dumb`, empty `TERM`, `TERM=linux`, `TERM=screen*`, or `TERM_PROGRAM=Apple_Terminal` selects 256-color.
   c. Other terminals default to truecolor.

When falling back to 256-color mode, Atomic maps 24-bit RGB colors to the nearest palette entry, which can turn a subtly tinted background gray. The tool status backgrounds `toolPendingBg`, `toolSuccessBg`, and `toolErrorBg` preserve their hue instead by picking the nearest palette color whose strongest RGB channel matches. Give those three tokens distinct dominant channels (for example blue, green, and red tints) or explicit 256-color indices so they stay distinguishable in 256-color terminals.

To find the light or dark terminal appearance from `COLORFGBG`, Atomic reads the last `;`-separated integer. Indices `0` through `6` and `8` map to `dark`. All other integers map to `light`.

To check your terminal's advertised color capability, run the following command:

```bash
echo "$COLORTERM"
```

Truecolor terminals typically print `truecolor` or `24bit`, for example:

```text
truecolor
```

### Disable colors and use `hexColorAnsi()`

Environment variables override terminal color output as follows:

- `NO_COLOR` (any value) disables all theme colors (foreground and background) and text styles (bold, italic, underline, inverse, strikethrough, and dim). Layout and text do not change. `NO_COLOR` always takes precedence over `FORCE_COLOR`.
- `FORCE_COLOR=0` (or `FORCE_COLOR=false`) disables colors and styles the same way.
- `FORCE_COLOR=1` (or `true` or empty) and `FORCE_COLOR=2` cap truecolor themes at the 256-color palette.
- `FORCE_COLOR=3` keeps the terminal's resolved color mode for `Theme` rendering (Atomic does not upgrade a 256-color terminal to truecolor).
- Extensions painting custom `#rrggbb` colors can call `hexColorAnsi(hex, "fg")` or `hexColorAnsi(hex, "bg")` from `@bastani/atomic`. It has these results:
  - It returns `""` when color is disabled (`NO_COLOR` or `FORCE_COLOR=0` / `false`).
  - It maps to 256-color under `FORCE_COLOR=1` or `2`.
  - It forces truecolor under `FORCE_COLOR=3`.
  - In other cases, it follows the resolved color mode of the active theme. This includes `terminal.trueColor`, `ATOMIC_TRUE_COLOR` / legacy `PI_TRUE_COLOR`, and terminal auto-detection.
