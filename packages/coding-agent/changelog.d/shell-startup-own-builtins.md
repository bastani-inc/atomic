### Fixed

- A command that runs with tracing on from its first line, such as with `SHELLOPTS=xtrace` in Atomic's environment, no longer traces the aliases and shell options Atomic loads from your bash startup files. It's still traced from its own first line.
- Startup files that define their own `shopt`, `unset` or `.` function no longer stop your aliases and functions from loading into commands, or add output to them ([#7485](https://github.com/bastani-inc/atomic/pull/7485)).
