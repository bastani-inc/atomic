### Fixed

- A non-forced snapshot restore or rollback over a worktree whose local record has no recorded image stamp (or whose backing image is unreadable or replaced by another file) refuses before detaching a mounted worktree or mounting a detached one, instead of unmounting and remounting it only to refuse afterward.
- A forced snapshot restore into a mount-helper slot whose image already holds the chain head skips asking the mount helper to attach the old image before detaching it and attaching the rebuilt image.
