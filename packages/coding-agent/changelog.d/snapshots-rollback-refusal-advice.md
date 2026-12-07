### Fixed

- A snapshot rollback refused over a worktree's unsaved changes suggests forcing that rollback (`atomic snapshots rollback --chain CHAIN_ID --generation N --worktree DIR --force` or `--snapshot SNAPSHOT_ID`) instead of `atomic snapshots restore ... --force`. Keep-local refusals on restore and rollback report `conflict: "head-advanced"` (with `headGeneration`, `expectedGeneration`, and `headUpdatedAt`) only when the chain's head moved on since the worktree's generation.
