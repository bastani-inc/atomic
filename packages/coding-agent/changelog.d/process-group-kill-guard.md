### Fixed

- Guarded every POSIX process-group signal in shell, MCP stdio, Git resume, workspace, and Intercom broker teardown against invalid process IDs (`<= 1`, non-integers, out-of-range 32-bit values, and the caller's own PID) so no path can accidentally call `process.kill(0, ...)` or `process.kill(-1, ...)`.
