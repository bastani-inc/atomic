### Fixed

- On macOS and Windows, `atomic snapshots host fork` into a worktree Atomic mounts itself now records the list of the worktree's files from the forked image before it mounts it, as `init` and `restore` do, so a file written once the worktree is mounted is never taken for saved. ([#7869](https://github.com/bastani-inc/atomic/pull/7869))
