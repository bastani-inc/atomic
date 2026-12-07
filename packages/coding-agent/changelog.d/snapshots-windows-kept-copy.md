### Changed

- On Windows, when `snapshots.imageDir` is on a volume that supports block cloning (ReFS or a Dev Drive), release saves and fresh wakes keep a block-cloned copy of the saved image in the worktree's state folder (sharing clusters), so each save after that—release or shadow-copy—stores only what changed since the save before it (shadow-copy saves without a prior kept copy skip building one from the base). Windows volumes that don't support block cloning (such as NTFS) keep no copy and continue to store one full `.bdiff` against the base.
