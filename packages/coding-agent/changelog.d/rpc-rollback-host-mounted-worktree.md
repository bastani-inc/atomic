### Fixed

- RPC `rollback_snapshot`, and a `fork_snapshot` that restores into the session's folder, in a worktree a host's mount controller keeps mounted refused with advice RPC can't follow: pass `force`. They now say to send `save_snapshot` with `"reason": "release"` first, which saves the worktree's changes and detaches it, and then to send the command again.
