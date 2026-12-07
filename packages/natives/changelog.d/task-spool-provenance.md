### Added

- Added `taskSpoolProvenance(task)` on `TaskSupervisor` to read a Unix background command's exact output spool filename and `(dev, ino)` directly from that task's open output-store handle. ([#7939](https://github.com/bastani-inc/atomic/pull/7939))
