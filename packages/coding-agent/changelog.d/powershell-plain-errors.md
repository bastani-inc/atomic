### Fixed

- PowerShell errors in `powershell` tool results and `!` commands on Windows are plain text without colour codes, and their line numbers count from the command's own first line instead of the lines Atomic runs before it. Exit codes are unchanged.
