### Fixed

- Stopping a snapshot save no longer waits for a process a command of the save left running: the command counts as stopped once it has exited, even while that process still holds its output open.
