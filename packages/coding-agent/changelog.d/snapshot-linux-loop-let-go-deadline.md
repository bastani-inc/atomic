### Fixed

- Preserved the held-worktree classification when a Linux release save's final bounded `losetup` check is aborted at the 10-second wait deadline or encounters a brief transient error, so Atomic still checks for holding namespaces and reports the worktree as held instead of unconfirmed.
