### Fixed

- A background shell command that was running when Atomic stopped, for example after a crash, now ends with one notice when you reopen the session. The notice says the command was interrupted by a restart and, on Linux and macOS, shows the end of its output if its output file is still there; a subagent's shell sends it to that subagent. Before, such a command left no notice at all ([#7240](https://github.com/bastani-inc/atomic/pull/7240))
