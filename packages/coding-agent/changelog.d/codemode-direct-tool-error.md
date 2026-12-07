### Changed

- A codemode script that calls an active tool that has no script access, such as `contact_supervisor` in a subagent, now fails with `<name> can't be called from a script; call it directly as a tool.` instead of `tools.<name> does not exist`.
