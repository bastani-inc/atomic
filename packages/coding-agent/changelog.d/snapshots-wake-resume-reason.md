### Changed

- When a session opens and Atomic restores its worktree from a snapshot, or finds the files that session saved already in place, extensions receive `session_start` with `reason: "resume"` instead of `"startup"`, so an extension can start dev servers and watchers again after a wake. [Save and restore worktree snapshots](docs/worktree-snapshots.md#start-programs-again-after-a-wake) says what a wake brings back and shows the extension. ([#7164](https://github.com/bastani-inc/atomic/pull/7164))
