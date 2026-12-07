### Changed

- On Linux with a reflink image folder (XFS `reflink=1` or btrfs), each save after the first stores only the blocks written since the last save, found from the file system's block maps against a copy of the image the worktree keeps from that save, as one more layer on that generation; a save that would pass 16 layers, or whose layers would hold more than twice one diff against the base, stores one diff against the base again. Whether anything changed since the last save is decided the same way, without clocks or a walk of the worktree's files.
