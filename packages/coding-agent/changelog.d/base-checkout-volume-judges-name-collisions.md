### Fixed

- `atomic snapshots base create --repo` on Windows no longer refuses repositories whose paths differ only in letters NTFS keeps apart, such as `σ` and `ς` or `ı` and `i`. Before refusing a name pair as one name, Atomic now asks the worktree image's own filesystem whether it stores both names as one file.
