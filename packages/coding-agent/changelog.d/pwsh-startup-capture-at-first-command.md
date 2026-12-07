### Fixed

- On Windows, the answer to your first message no longer stops for up to a second while Atomic starts PowerShell to read your PowerShell profiles. On a machine whose antivirus checks each new process, that start held Atomic for 0.4 to 1.3 seconds in the middle of the answer. PowerShell now reads your profiles when the session's first `powershell` command runs; your bash startup files still load while the model answers.
