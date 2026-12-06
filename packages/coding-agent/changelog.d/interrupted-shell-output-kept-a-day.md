### Fixed

- A session reopened after Atomic crashed shows the end of each interrupted background shell's output again when another Atomic process started a command first. That process used to delete the crashed process's output files at once. Now they stay for a day after their last write, up to 64 MiB in all, newest first ([#7420](https://github.com/bastani-inc/atomic/pull/7420))
