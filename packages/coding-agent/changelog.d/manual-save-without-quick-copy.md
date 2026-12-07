### Fixed

- A manual save through the SDK (`saveSnapshot`, as in the reference's minimal example) or RPC `save_snapshot`, where the worktree's image folder can't make a quick copy (ext4, XFS without reflink, tmpfs, overlayfs), now detaches the worktree, saves and mounts it again, as `atomic snapshots save` does, instead of failing with `no-quick-copy` ([#7403](https://github.com/bastani-inc/atomic/pull/7403)).
