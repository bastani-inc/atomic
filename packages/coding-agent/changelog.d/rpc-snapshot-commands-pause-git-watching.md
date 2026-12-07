### Fixed

- On Windows, RPC `save_snapshot`, `rollback_snapshot` and `fork_snapshot` in a session's own snapshot worktree are no longer always refused as busy. The session watched the worktree's `.git`, which kept the worktree's volume in use; it now stops that watch while the command may detach the worktree, and starts it again once the worktree is mounted ([#7437](https://github.com/bastani-inc/atomic/pull/7437)).
