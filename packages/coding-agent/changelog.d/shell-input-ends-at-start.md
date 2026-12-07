### Fixed

- Shell commands no longer wait for input that never comes. A `bash` or `powershell` command run without `pty: true` now gets an empty standard input, as from `/dev/null`, so `cat`, `grep pattern` with no file, `read`, or `[Console]::ReadLine()` gets end of input and goes on. Before, such a command waited until its timeout, or for good without one, and kept its shell-command slot all that time. To type into a command from `/tasks`, run it with `pty: true`. A command without a terminal now refuses `taskStdin` with `StdinClosed`.
