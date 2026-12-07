### Fixed

- `atomic snapshots` refusals name their error code once, at the start of the line (`Error (unreachable): Snapshot storage could not be reached. …`), instead of repeating it inside the message. `--json` output keeps the error's full message unchanged.
