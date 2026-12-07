### Fixed

- `atomic snapshots` commands that `SIGTERM` or `SIGINT` stopped now report `aborted`. Before, they still exited `143` or `130`, but reported something else:
  - when the step they were in then failed with an error of its own, that error, for example from `host fetch` when the storage read failed, or from `init`;
  - from `collect`, its own advice about the grace or `--no-active-writers`, or the collection it finished;
  - from `status --check`, its report;
  - from `on`, a warning about the storage check that the stop interrupted;
  - from `list`, `head`, `off`, `storage`, `base create`, and the host `ensure`, `seed`, `verify`, `release`, `publish` and `fetch` steps, their result when the step finished after the signal.
- A stopped `on`, `off` or `storage` still says what it saved before it reports the stop, because it saved the setting first. A `host checkpoint` that finished still prints its handle, because only that handle lets the mount helper release the copy it keeps.
