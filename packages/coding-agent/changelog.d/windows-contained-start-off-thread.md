### Fixed

- On Windows, a command Atomic starts in a job of its own (the shell of the bash tool, and the shell that reads your startup files) no longer holds the interface while Windows creates the process. On a machine whose antivirus checks each new process, that took 0.6 to 1.4 seconds, and since the startup files are read while the first answer streams, the answer stopped for that long.
