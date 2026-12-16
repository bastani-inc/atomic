### Changed

- Updated the bundled `impeccable` skill to v4.13.18 (beta, engine v0.1.53). The guides now use `/skill:impeccable`, quote command arguments, and limit live edits to the project. Live previews support Vue components. Telemetry, critique uploads, update checks, sign-in offers, catalog requests, and preference sync remain disabled by default.
- If Impeccable finds no installation, `impeccable login` now installs the skill and hooks for your user account instead of the project. This can happen even when sign-in offers are disabled. Atomic disables automatic Codex hook trust by default. Use `impeccable login --auth-only` to skip installation and post-login setup.
- When you post a design round to Impeccable Loop, the engine can also publish the HTML sketches and local assets to Impeccable Studio. This requires a session with Studio publishing tools.
