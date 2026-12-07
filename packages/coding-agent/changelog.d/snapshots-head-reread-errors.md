### Fixed

- A worktree snapshot save that finds its head's manifest missing, and then can't read the chain's head again because it was cancelled or storage didn't answer, now reports that failure (`aborted`, `unreachable` and so on) instead of claiming the head disappeared (`chain-conflict` with `head-missing`).
- Publishing a prepared base from a mount helper's image refuses an image larger than 1 TiB before reading it, instead of after hashing all of it.
