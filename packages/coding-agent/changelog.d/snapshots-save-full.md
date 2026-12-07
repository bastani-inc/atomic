### Added

- `atomic snapshots save --full` (SDK `saveSnapshot({ full: true })`, `session.snapshots.save({ full: true })`, RPC `save_snapshot` with `full`) stores everything that changed since the base as one diff against it, not only what changed since the last save, and starts the chain's stack of layers over, even when nothing changed since the last save, so cleanup can then drop the older generations whose layers hold data you've deleted since. It erases nothing itself, and it stores the image as it is, so trim the worktree's free space first (`sudo fstrim DIR` on Linux); other kept generations and chains keep their own copies.

### Fixed

- A save whose one diff against the base changed the image in more separate places than one generation's record can list now tries to merge nearby changed ranges that share a chunk, storing the unchanged bytes between them, so the record fits. A hole between two merged ranges is stored as zeros. The save is still refused when too few changes share a chunk (with a small `snapshots.chunkSizeBytes`, for example), when merging would take the diff past `snapshots.maxDiffBytes` or past the disk space the save found for it (Atomic doesn't merge on btrfs, which can span disks its mount doesn't name), or with a separate `snapshots.baseStorage`, where ranges are never merged so that the base's bytes stay only in that storage.
