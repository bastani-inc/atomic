### Fixed

- RPC `rollback_snapshot` in a worktree a host's mount controller keeps mounted, with no record of its files, refused with advice RPC can't follow: pass `force`. It now says to send `save_snapshot` with `"reason": "release"` first, which saves any changes and detaches the worktree, and then to send `rollback_snapshot` again ([#7551](https://github.com/bastani-inc/atomic/pull/7551)). When the controller can't say what it has mounted, it names the forced CLI rollback to run from a shell instead.
