### Fixed

- Linux worktree freeze guards now resolve bare command names only from trusted system binary folders and reject relative paths containing slashes instead of looking them up on `PATH`.
- Reclaiming a stale Linux log-replay mount now opens its `image` record with `O_NOFOLLOW | O_NONBLOCK`, validates the open file descriptor as a regular file up to 64 KiB, and reads from that descriptor directly.
