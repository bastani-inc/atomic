### Fixed

- `sweepReleasedHistory` now waits for any in-flight background sweep started for the same agent directory before running its own pass, so two sweeps for the same directory never overlap within one process.
