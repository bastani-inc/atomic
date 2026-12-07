### Removed

- Removed the `atomic blockdiff` command (`create`, `apply`, `view`, and `probe`) that 0.10.32-alpha.1 and 0.11.0-alpha.1 added. Worktree snapshots still store their changes in the `.bdiff` format; only the standalone command is gone, so remove `atomic blockdiff` from any script that calls it ([#7162](https://github.com/bastani-inc/atomic/pull/7162))
