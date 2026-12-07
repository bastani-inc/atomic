### Fixed

- On macOS, when a worktree's disk image stops responding (macOS still lists it as mounted, but the worktree's files can't be read, as after the program serving the image was killed), `atomic snapshots save` and `restore` say so instead of reporting the worktree busy or as holding unsaved changes. The message gives the `hdiutil detach -force /dev/diskN` command and then `atomic snapshots restore --into DIR`, which mounts the worktree again with its unsaved changes; Atomic detaches nothing itself. A worktree folder whose permissions deny your account is reported with the read error.
