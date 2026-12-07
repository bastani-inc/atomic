### Changed

- On Windows, when `snapshots.imageDir` is on a volume that supports block cloning (ReFS or a Dev Drive), each save after the first stores only what changed since the save before it, as on Linux and macOS. The worktree keeps a block-cloned copy of the image it last saved in its state folder (sharing the image's clusters, and updating in place after a shadow-copy save). Windows volumes that don't support block cloning (such as NTFS) keep no copy and continue to store one full `.bdiff` against the base.
