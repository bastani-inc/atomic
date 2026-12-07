### Added

- `blockdiffCreate()` takes `maxTargetBytes`: a target larger than that is refused with code `TARGET_TOO_LARGE` before any of it is read, and a diff never reads past the size the target had when it was checked.

### Fixed

- `blockdiffCreate()` reads a `targetFd` with positioned reads only. It used to seek and then read, so another holder of the same open file moving its offset in between could change which bytes went into the diff.
