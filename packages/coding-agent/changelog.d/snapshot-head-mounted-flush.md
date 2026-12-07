### Fixed

- `atomic snapshots head` and `snapshotHead` no longer trust an unsynced host image stamp while a worktree mounted by Atomic's own controller is mounted or when the mount probe cannot confirm detachment: mounted checks use the verified checkpoint copy or recorded file listing (reporting `unverified` if neither is usable), Linux `/proc/self/mountinfo` read errors and macOS `mount` fallback failures report `unverified` instead of treating the worktree as detached, and Linux mount lookup decodes backslash and octal escapes in `/proc/self/mountinfo`.
