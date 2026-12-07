### Breaking Changes

- Upgrade every machine that runs snapshot cleanup on a shared snapshot storage to 0.11.0 before 0.11.0 machines save to it. An older prerelease's cleanup can remove older saved points of a chain that a later build saved.

### Changed

- On Linux with a reflink image folder (XFS `reflink=1` or btrfs), each save after the first stores only the blocks written since the last save, found from the file system's block maps against a copy of the image the worktree keeps from that save, as one more layer on that generation; a save that would pass 4 layers, or whose layers would hold more than twice one diff against the base, stores one diff against the base again. At most once an hour, such a save first checks that the layers under it are still in storage, and stores one diff against the base when one is missing. Whether anything changed since the last save is decided the same way, without clocks or a walk of the worktree's files. The first save after a wake also carries about 2 MB that mounting the image wrote to its XFS log.
