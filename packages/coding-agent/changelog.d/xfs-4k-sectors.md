### Changed

- On Linux, new worktree base images are formatted with 4 KiB sectors (`mkfs.xfs -s size=4096`) instead of a file's default of 512 bytes, so a mount helper can attach them to a loop device with direct I/O and writes don't pile up in the page cache. Bases made by pre-release builds keep their 512-byte sectors and keep initializing, saving and restoring, and `base create` keeps returning a stored base made from the same repository source. A base made from the same inputs as one a pre-release build made gets a new base ID.

### Added

- `atomic snapshots base create --rebuild` (`rebuild: true` in `prepareSnapshotBase`) builds a new base instead of reusing the one the repository source already has, and records it for the source, so later creates return the new base. If another create records a base for the source while the rebuild runs, that record stays and later creates return its base; the rebuild then names no replaced base. Otherwise it names the base it replaced (`replacedBaseId`), and worktrees made from that base keep using it. To get a base with 4 KiB sectors for a source whose base a pre-release build made, run the same `base create` command with `--rebuild`, for example `atomic snapshots base create --repo REPO_URL --ref REF --rebuild`. `--rebuild` needs `--repo`, and refuses with `--source-image`.
