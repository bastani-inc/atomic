### Fixed

- On Linux and macOS, a session reopened after Atomic crashed again shows the end of an interrupted background shell's output when another Atomic process ran its first command before the reopen. That process used to delete the crashed process's output files at once. Now it keeps the newest ones written within the past day that only your account can read, up to 64 MiB in all. On Linux and macOS, Atomic now writes these files so that only your account can read them ([#7420](https://github.com/bastani-inc/atomic/pull/7420))
