### Changed

- On Linux, new worktree base images are formatted with 4 KiB sectors (`mkfs.xfs -s size=4096`) instead of a file's default of 512 bytes, so a mount helper can attach them to a loop device with direct I/O and writes don't pile up in the page cache. A base made from the same inputs as one an earlier version made gets a new base ID. Bases and worktrees with 512-byte sectors keep initializing, saving and restoring, and `base create` keeps returning a stored base made from the same repository source, with the sectors it was made with.

### Added

- `atomic snapshots base create --rebuild` (`rebuild: true` in `prepareSnapshotBase`) builds a new base even when the repository source already has one, and later creates for that source return the new base; worktrees made from the earlier base keep using it. To get a base with 4 KiB sectors for a source that has a 512-byte one, run the same `base create` command with `--rebuild`, for example `atomic snapshots base create --repo REPO_URL --ref REF --rebuild`.
