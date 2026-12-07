### Fixed

- On Windows, the save that ends a session no longer treats an unrelated process as one of the processes that started Atomic. The save walks parent process IDs, and Windows gives a dead parent's ID to later processes, so the walk could continue into such a process, and the save wouldn't wait for it if it was using the worktree. The walk now stops at a parent that started after its child.
