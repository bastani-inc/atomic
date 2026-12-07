### Fixed

- `atomic snapshots host fetch` and `fetchSnapshotBase` refuse an output path under a file (`FILE/sub/b.img`) with `invalid-setting`, naming that file, as they already did for `FILE/b.img`, instead of failing with a bare `ENOTDIR` error. A file at the output path that Atomic can't read, or a link there, is refused with `path-collision`, which says Atomic can't check it and never overwrites it, instead of a bare `EACCES` error ([#7554](https://github.com/bastani-inc/atomic/pull/7554)).
