### Changed

- On Linux, waking a worktree no longer reads every file after mounting it, so a warm wake of a large worktree takes well under a second instead of several (about 0.3 s instead of 3.2 s for a 10 GB worktree with 569,000 files); `head`, `save`, and `restore` still find any change made since the wake.
