### Changed

- Deprecated the path-mapping helpers on the `@bastani/atomic` root: `withWorktreeRootMappings`, `mapPathForCwd`, `mapPathForCwdAsync`, `mapRestoredPath`, `currentWorktreeRestoreNotices` and `withWorktreeRestoreNotices`. They still work and leave the package root in 0.12.0; a host that moves checkouts maps its own paths. `currentWorktreeRootMappings`, `mapRestoredPathAsync` and `WorktreeRootMapping` aren't deprecated.
