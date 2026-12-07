### Changed

- `atomic snapshots status` on Windows answers in about half a second instead of about three. It reads Windows' partitions, volumes and disks through CIM instead of loading the Storage module, starts PowerShell to check whether a worktree is mounted only when `mountvol` shows a volume at the folder, and checks whether turn-end saves work at the same time as the rest. Saves that look up the volume holding a worktree image get the faster lookup too ([#7539](https://github.com/bastani-inc/atomic/pull/7539)).
