### Added

- Added `cloneFile(source, destination)`, which creates `destination` as an APFS clone of the regular file at `source` on macOS through one descriptor (a link at `source` is refused) and checks the clone is a regular file of the source's size. It resolves to `{ device, inode, size }` naming the file it cloned, or to `{ code, message }` naming why it failed (`ENOTSUP`, `EXDEV`, `EEXIST`, `ELOOP`, `EFTYPE`, …; `ENOSYS` on other platforms). Node's `copyFile` with `COPYFILE_FICLONE_FORCE` fails with `ENOSYS` on macOS ([#7271](https://github.com/bastani-inc/atomic/pull/7271)).
- Added `syncVolume(path)`, which writes everything the volume holding `path` still keeps in memory to its disk and waits until it is there (macOS `sync_volume_np` with `SYNC_VOLUME_FULLSYNC | SYNC_VOLUME_WAIT`). It fails on other platforms ([#7271](https://github.com/bastani-inc/atomic/pull/7271)).
- On macOS APFS, `blockdiffCreate` with `engine: "auto"` or `"metadata-only"` compares where the target and base store each block (`F_LOG2PHYS_EXT`) after checking once per volume that a clone shares its source's blocks and that a rewritten block moves, and falls back to `content` with a `fallbackReason` when the files share no block. `blockdiffProbe` reports `metadata-only` there. `blockdiffApply` starts the output from an APFS clone of the base and reports `usedReflink: true` ([#7271](https://github.com/bastani-inc/atomic/pull/7271)).

### Changed

- On Linux and macOS, `blockdiffCreate` and `blockdiffApply` refuse an output folder that other accounts can write unless it is sticky (as `/tmp` is), with the error code `UNSAFE_OUTPUT_FOLDER`, before writing anything there ([#7271](https://github.com/bastani-inc/atomic/pull/7271)).
