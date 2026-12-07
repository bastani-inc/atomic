### Added

- `atomic snapshots save --full` (SDK `saveSnapshot({ full: true })`, `session.snapshots.save({ full: true })`, RPC `save_snapshot` with `full`) stores everything that changed since the base as one diff against it, not only what changed since the last save, and starts the chain's stack of layers over: once cleanup drops the older generations, no stored layer keeps data you've deleted since.

### Fixed

- A save whose one diff against the base changed the image in more separate places than one generation's record can list merges its nearest changed ranges, storing the unchanged bytes between them, instead of refusing; a hole between two merged ranges is stored as zeros.
