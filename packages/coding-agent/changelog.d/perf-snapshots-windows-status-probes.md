### Changed

- `atomic snapshots status` on Windows takes under a second (about 0.9 s on an Azure VM) instead of about 3.5 s. It reads Windows' partitions, volumes and disks through CIM instead of loading the Storage module, starts PowerShell to check what is mounted at a folder only when the folder is a reparse point, as a folder with a volume mounted at it is, and checks whether turn-end saves work at the same time as the rest. Saves that look up the volume holding a worktree image get the faster lookup too ([#7539](https://github.com/bastani-inc/atomic/pull/7539)).
