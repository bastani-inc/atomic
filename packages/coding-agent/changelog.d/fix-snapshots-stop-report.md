### Fixed

- An `atomic snapshots` command stopped by `SIGTERM` or `SIGINT` now reports `aborted` even when the step it was in then fails with an error of its own. It reported that step's error instead, still with exit `143` or `130`: for example `host fetch` when the storage read failed, or `init`.
