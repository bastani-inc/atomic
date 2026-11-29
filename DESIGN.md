---
name: Atomic CLI
description: Terminal control plane for orchestrating multi-agent coding workflows.
colors:
  crust: "#11111b"
  mantle: "#181825"
  base: "#1e1e2e"
  surface0: "#313244"
  surface1: "#45475a"
  surface2: "#585b70"
  overlay0: "#6c7086"
  overlay1: "#7f849c"
  text: "#cdd6f4"
  subtext0: "#a6adc8"
  blue: "#89b4fa"
  green: "#a6e3a1"
  yellow: "#f9e2af"
  red: "#f38ba8"
  mauve: "#cba6f7"
  sky: "#89dceb"
typography:
  bold:
    fontWeight: 700
  regular:
    fontWeight: 400
rounded:
  box: "rounded"
spacing:
  unit-1: "1ch"
  unit-2: "2ch"
  unit-3: "3ch"
components:
  pill-mode:
    backgroundColor: "{colors.blue}"
    textColor: "{colors.surface0}"
    typography: "{typography.bold}"
    padding: "0 1ch"
  pill-status-success:
    backgroundColor: "{colors.green}"
    textColor: "{colors.surface0}"
    typography: "{typography.bold}"
    padding: "0 1ch"
  pill-status-error:
    backgroundColor: "{colors.red}"
    textColor: "{colors.surface0}"
    typography: "{typography.bold}"
    padding: "0 1ch"
  picker-row-default:
    backgroundColor: "{colors.mantle}"
    textColor: "{colors.subtext0}"
    padding: "0 2ch 0 1ch"
  picker-row-selected:
    backgroundColor: "{colors.blue}"
    textColor: "{colors.surface0}"
    typography: "{typography.bold}"
    padding: "0 2ch 0 1ch"
  picker-row-broken:
    backgroundColor: "{colors.mantle}"
    textColor: "{colors.overlay1}"
    glyphColor: "{colors.red}"
    captionColor: "{colors.red}"
    padding: "0 2ch 0 1ch"
  picker-row-broken-focused:
    backgroundColor: "{colors.surface1}"
    textColor: "{colors.text}"
    glyphColor: "{colors.red}"
    captionColor: "{colors.red}"
    padding: "0 2ch 0 1ch"
  panel:
    backgroundColor: "{colors.mantle}"
    textColor: "{colors.text}"
    rounded: "{rounded.box}"
    padding: "1ch 2ch"
  field-default:
    backgroundColor: "{colors.crust}"
    textColor: "{colors.text}"
    rounded: "{rounded.box}"
    padding: "0 2ch"
  field-focused:
    backgroundColor: "{colors.mantle}"
    textColor: "{colors.text}"
    rounded: "{rounded.box}"
    padding: "0 2ch"
  node-card-pending:
    backgroundColor: "{colors.base}"
    textColor: "{colors.overlay1}"
    rounded: "{rounded.box}"
  node-card-running:
    backgroundColor: "{colors.base}"
    textColor: "{colors.yellow}"
    rounded: "{rounded.box}"
  node-card-complete:
    backgroundColor: "{colors.base}"
    textColor: "{colors.green}"
    rounded: "{rounded.box}"
  node-card-error:
    backgroundColor: "{colors.base}"
    textColor: "{colors.red}"
    rounded: "{rounded.box}"
  node-card-awaiting:
    backgroundColor: "{colors.base}"
    textColor: "{colors.sky}"
    rounded: "{rounded.box}"
  statusline:
    backgroundColor: "{colors.surface0}"
    textColor: "{colors.text}"
    padding: "0 2ch 0 0"
  section-label:
    textColor: "{colors.subtext0}"
    typography: "{typography.bold}"
---

# Design System: Atomic CLI

<!-- impeccable:design-map -->
Name: Atomic CLI
Colors: crust #11111b, mantle #181825, base #1e1e2e, surface0 #313244, surface1 #45475a, surface2 #585b70, overlay0 #6c7086, overlay1 #7f849c, text #cdd6f4, subtext0 #a6adc8, blue #89b4fa, green #a6e3a1, yellow #f9e2af, red #f38ba8 (+2 more in the frontmatter)
Spacing: unit-1 1ch, unit-2 2ch, unit-3 3ch
Radius: box rounded
North Star: "The Quiet Operator"
Rules:
- The One Accent Rule. Catppuccin Blue is used on ≤10% of the surface at any time — the mode pill, the selected picker row, the focused field's border.
- The Status-Is-Truth Rule. Yellow, Green, Red, Sky, and dim-Overlay1 map one-to-one to the orchestrator's session statuses.
- The Pulse Rule. Running and awaiting-input borders dim and brighten in their own status hue.
- The Weight-and-Tone Rule. Hierarchy is bold/regular × `text`/`textMuted`/`dim`.
- The No-Decorative-Bold Rule. Bold marks emphasis (titles, pills, hint key letters, focused selection).
- The Strata Rule. Every new component must declare which stratum it lives on (`crust`, `mantle`, `base`, `surface0`, or `accent-pill`).
- The No-Glow Rule. Focus states do not glow, blur, or grow.
- The Pill-Means-Mode Rule. A saturated pill always means "you are in this mode." Don't use the pill shape for a static label or a count.
- The Rounded-Or-Nothing Rule. Bordered boxes use `borderStyle="rounded"`.
Elevation:
- Crust: #11111b
- Mantle: #181825
- Base: #1e1e2e
- Surface0: #313244
- Saturated pill: Stratum-of-emphasis.
Don't:
- Don't ship cluttered enterprise dashboards or information overload.
- Don't ship generic or boilerplate CLI output.
- Don't add gratuitous animation, ASCII art overload, or flashy/gimmicky UI.
- Don't introduce loading states for instantly-renderable content.
- Don't use emoji.
- Don't saturate two regions with the accent simultaneously.
- Don't use a status color decoratively.
- Don't invent a side-stripe `border-left` accent on rows or cards.
- Don't use square borders or ASCII `+---+` art.
- Don't introduce italics, underline, blinking, or any text decoration outside bold/regular.
- Don't mix two strata inside one component.
- Don't wrap focus states in glow, blur, or growth.
Do:
- Do use Catppuccin Mocha tokens addressed by role (`accent`, `success`, `warning`, `info`, `error`, `text`, `textMuted`, `dim`).
- (+7 more)
Full: .impeccable/design-full.md (read a section when you need its detail)

## Typography

Use the terminal's monospace font. Distinguish titles, body text, and hints by weight and tone, not font size.
