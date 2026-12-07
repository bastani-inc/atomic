### Fixed

- Retrying a worktree snapshot restore on Windows after an earlier restore was interrupted with an `installed` restore marker now confirms through `Get-DiskImage` that the installed VHDX is detached before modifying or removing it. When the image is still attached or Windows cannot confirm its attachment state, Atomic keeps the image, any backup image, and `restore.json` unchanged (even with `--force`) and directs read-only `Get-DiskImage` inspection first ([#7809](https://github.com/bastani-inc/atomic/pull/7809))
