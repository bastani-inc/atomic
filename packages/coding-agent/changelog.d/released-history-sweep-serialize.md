### Fixed

- `sweepReleasedHistory` now waits for any in-flight background sweep started for the same resolved agent directory within the same thread (module instance) before running its own pass, and binds the absolute target directory at enqueue so queued sweeps never follow a later working-directory change.
