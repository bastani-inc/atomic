# DOOM overlay demo

Play DOOM inside an Atomic terminal user interface (TUI) overlay. This example shows that Atomic's overlay system handles real-time rendering at 35 frames per second (FPS) with Kitty key-release events.

## Before you begin

Before you run the demo, confirm you have the following:

- Atomic installed on your `PATH`
- An interactive terminal with 24-bit color support
- Internet access on first run to download the shareware DOOM data (WAD) file (~4 MB), or a local `.wad` path to pass to `/doom-overlay`

## Run the demo

1. Start Atomic with the extension loaded:

   ```bash
   atomic --extension ./examples/extensions/doom-overlay
   ```

2. In the Atomic editor, launch the overlay (optionally passing a local `.wad` path):

   ```text
   /doom-overlay
   ```

   On first run without an argument, the extension downloads the shareware WAD file (~4 MB) automatically. Confirm that the DOOM title screen renders inside the centered overlay, and press `Q` at any time to pause and close it.

## Controls

The following table lists the in-game controls:

| Action | Keys |
| --- | --- |
| Move | `WASD` or arrow keys |
| Run | `Shift` + `WASD` |
| Fire | `F` or `Ctrl` (except `Ctrl+C`) |
| Use / open | `Space` |
| Weapons | `1`–`7` (keys `0`–`9` are mapped) |
| Map | `Tab` |
| Menu | `Escape` |
| Pause / exit | `Q` |

## How it works

DOOM runs as WebAssembly compiled from [doomgeneric](https://github.com/ozkl/doomgeneric). Each frame renders with half-block characters (`▀`) and 24-bit ANSI colors—the top pixel uses the foreground color and the bottom pixel uses the background color.

The overlay opens with the following layout options:

- `width: "75%"`: 75% of terminal width.
- `maxHeight: "95%"`: Up to 95% of terminal height.
- `anchor: "center"` with `margin: { top: 1 }`: Centered in the terminal.

Height derives from width to maintain DOOM's aspect ratio for half-block cells.

## Credits

This example builds on the following projects:

- [id Software](https://github.com/id-Software/DOOM) for the original DOOM
- [doomgeneric](https://github.com/ozkl/doomgeneric) for the portable DOOM implementation
- [pi-doom](https://github.com/badlogic/pi-doom) for the original pi integration
