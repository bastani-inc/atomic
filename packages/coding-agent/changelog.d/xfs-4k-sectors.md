### Changed

- On Linux, new worktree base images are formatted with 4 KiB sectors (`mkfs.xfs -s size=4096`) instead of a file's default of 512 bytes, so a mount helper can attach them to a loop device with direct I/O and writes don't pile up in the page cache. A base made from the same inputs as one an earlier version made gets a new base ID. Bases and worktrees with 512-byte sectors keep initializing, saving and restoring, and `base create` still returns a stored base made from the same source as it is.
