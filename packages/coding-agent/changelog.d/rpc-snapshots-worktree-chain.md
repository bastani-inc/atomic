### Fixed

- In a snapshot worktree, RPC `get_state`, `list_snapshots`, `rollback_snapshot` and `fork_snapshot` without a chain now use the chain the session saves to, the worktree's own, instead of the session ID, which listed no generations and refused every rollback. They take the worktree's chain only when it was recorded with the storage in use, and keep RPC and SDK settings apart under `ATOMIC_SNAPSHOTS_SETTINGS_SOURCES` ([#7403](https://github.com/bastani-inc/atomic/pull/7403)).
