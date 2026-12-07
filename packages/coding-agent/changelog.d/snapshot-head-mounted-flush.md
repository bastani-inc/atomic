### Fixed

- `atomic snapshots head` and `snapshotHead` no longer report `saved: true` over unflushed edits in a mounted worktree when no checkpoint copy is available: on Linux it flushes the verified mounted worktree before checking a clean image stamp, on macOS and Windows it checks the worktree's files against the recorded listing while mounted, and an unreadable mount state fails closed.
