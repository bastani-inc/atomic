### Fixed

- On Windows, the interactive UI no longer freezes for up to half a second when you start typing in a new session on a busy machine. Atomic checks `fd`, `rg` and `git` by running them with `--version` at that moment, and Windows makes the thread that starts a process wait while it is created. The UI now starts these processes from another thread.
