### Changed

- On Linux with a reflink image folder, saving a mounted worktree no longer walks every file after taking its checkpoint copy, so the first changed save after a warm wake (and later saves) stay fast instead of paying a cold directory walk; `head`, `save`, and `restore` continue to detect changes from the kept checkpoint copy's extent maps.
