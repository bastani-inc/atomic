### Added

- `blockdiffCreate()` takes `maxTargetBytes`: a target larger than that is refused with code `TARGET_TOO_LARGE` before any of it is read, and a diff never reads past the size the target had when it was checked.
