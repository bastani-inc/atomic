### Added

- `startHostProcessAsync()` starts a host process as `startHostProcess()` does, on a thread of the pool instead of the JavaScript thread. It resolves with the process, or with the code and message the synchronous start throws with. On Windows, creating the process, putting it in its job and connecting its streams can take about a second on a machine whose antivirus checks each new process.
