### Fixed

- An `atomic snapshots` command stopped by `SIGTERM` or `SIGINT` now reports `aborted` in every case. Before, it still exited `143` or `130`, but some cases reported something else:
  - when the step it was in then failed with an error of its own, it reported that error, for example `host fetch` when the storage read failed, or `init`;
  - `collect` reported its own advice about the grace or `--no-active-writers`, or the collection it finished;
  - `status --check` printed its report;
  - `on` warned about the storage check that the stop interrupted.

  `on` still says it turned snapshots on, because it saved the setting before the stop.
