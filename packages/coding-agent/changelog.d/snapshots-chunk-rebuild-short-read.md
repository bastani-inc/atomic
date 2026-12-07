### Fixed

- A worktree snapshot save that rebuilds a chunk the store lost now fails as corrupt when its diff file was cut short meanwhile, instead of publishing that chunk with leftover memory in place of the missing bytes. A diff file whose header was cut short after its size was checked is reported as truncated ([#7512](https://github.com/bastani-inc/atomic/pull/7512)).
