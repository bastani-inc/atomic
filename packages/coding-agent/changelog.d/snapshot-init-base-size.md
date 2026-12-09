### Fixed

- `atomic snapshots init` and `initSnapshotWorktree` now accept any verified prepared base up to 1 TiB, even when larger than `snapshots.imageSizeBytes`. Disk free-space checks (`imageBytes + 1 GiB`) and `--expect-base` verification still apply.
