### Fixed

- A save that detaches a worktree now compares Windows file IDs exactly when it tells the folder under the mount apart from the mounted worktree, so files written into that folder while the worktree was away are set aside and reported. The 64-bit IDs were compared as JavaScript numbers, which can't hold them exactly, so two folders made one after the other could look like the same folder.
