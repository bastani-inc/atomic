### Added

- Added `worktreeListing(mountPoint, skipAtTop)`, which walks a mounted worktree on many threads without following links (skipping the named top-level entries) and returns the SHA-256 of its listing and its newest change time, the same values Atomic's in-process walk returns. Linux and macOS only. ([#7163](https://github.com/bastani-inc/atomic/pull/7163))
