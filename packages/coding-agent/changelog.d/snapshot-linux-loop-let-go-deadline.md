### Fixed

- Preserved the held-worktree classification when a Linux release save's final bounded `losetup` check is aborted at the 10-second wait deadline or encounters a brief transient error, reporting honestly when the image was last seen attached instead of asserting a current mount, and re-verifying at message time that the loop device still backs the worktree's image before naming any holding processes.
