### Fixed

- Stopping all background work (Ctrl+X Ctrl+K, RPC, or a snapshot save that asks to stop it) also stops a shell started moments before: the task list now takes in the task events already sent before it decides what to stop.
