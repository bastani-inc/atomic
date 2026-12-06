### Changed

- On Windows, when `snapshots.imageDir` and `snapshots.baseCacheDir` are on the same Dev Drive or ReFS volume, setting up a worktree (`atomic snapshots init`), restoring it and forking it start its image from a block clone of the cached base image instead of a full copy, so no second copy of the base is written. On NTFS they copy it as before ([#7322](https://github.com/bastani-inc/atomic/pull/7322))
