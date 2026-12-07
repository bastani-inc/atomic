### Fixed

- Giving a Windows worktree image its chain's disk identity now refuses the image as `corrupt`, writing nothing, when its two VHDX headers carry the same sequence number but differ, so Atomic can't tell which is current. It used to build on the first header, which could miss a log of unwritten changes kept in the second. Two byte-identical headers, as Disk2VHD writes them, are still read as one.
