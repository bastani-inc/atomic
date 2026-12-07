### Fixed

- A save that detaches a worktree now always tells the folder under the mount apart from the mounted worktree on Windows, so files written into that folder while the worktree was away are set aside and reported. Windows' 64-bit file IDs were compared as JavaScript numbers, which can't hold them exactly, so two folders made one after the other could look like the same folder.
