### Fixed

- Detaching a macOS worktree image now restores Atomic's working directory and clears its saved escape state if the detach is cancelled or throws before finishing, and inspects open processes while still outside the mount folder.
- Local snapshot staging now closes each temporary file handle once before removing it when closing the handle fails, instead of attempting a second close.
