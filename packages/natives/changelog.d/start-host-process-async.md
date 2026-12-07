### Added

- `startHostProcessAsync()` starts a host process as `startHostProcess()` does, on a thread of the pool instead of the JavaScript thread, and resolves with the process or with the code and message the synchronous start throws with. On Windows the new process inherits its streams from a helper process that never runs, so a process started at the same time elsewhere in the host cannot inherit them; it resolves with `ENOHOST` when that helper cannot be started, and refuses a detached start with `ENOTSUP`.
