### Added

- `atomic snapshots save --full` (SDK `saveSnapshot({ full: true })`, `session.snapshots.save({ full: true })`, RPC `save_snapshot` with `full`) stores everything that changed since the base as one diff against it, not only what changed since the last save, and starts the chain's stack of layers over, even when nothing changed since the last save: once cleanup drops the older generations, no stored layer keeps data you've deleted since. It stores the image as it is, so trim the worktree's free space first (`sudo fstrim DIR` on Linux); other kept generations and chains keep their own copies.

### Fixed

- A save whose one diff against the base changed the image in more separate places than one generation's record can list now merges nearby changed ranges within a chunk, storing the unchanged bytes between them, instead of refusing, as long as the diff stays within `snapshots.maxDiffBytes`. A hole between two merged ranges is stored as zeros. With a separate `snapshots.baseStorage`, ranges are never merged, so the base's bytes stay only in that storage, and such a save is still refused.
