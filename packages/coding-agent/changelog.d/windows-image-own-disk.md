### Fixed

- On Windows, creating a worktree image can no longer convert, partition or format another disk. Before, diskpart set up whichever disk it had in focus after attaching the new image, and a disk another program attached at that moment (another session saving, or a second image being created) could take that focus. Atomic now sets up only the disk Windows shows for the new image file, after checking that its location is that file and that it is empty. Otherwise it stops before writing anything and detaches the image.
