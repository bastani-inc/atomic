### Fixed

- On Windows, Atomic no longer stops while Windows creates the shell for a command (the `bash` and `powershell` tools, `!` commands, and the shell that reads your startup files). On a machine whose antivirus checks each new process, creating one could take 0.4 to 1.4 seconds, and Atomic's interface and the answer in progress stopped for that long.
