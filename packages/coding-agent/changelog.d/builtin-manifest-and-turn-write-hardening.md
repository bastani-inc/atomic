### Fixed

- Built-in package manifest checks now open `package.json` directly without following symlinks or blocking on special files, confirm descriptor identity before reading, and bound manifest reads to 1 MiB.
- Turn-write flush serialization now tracks in-flight flushes with an explicit token object rather than comparing Promise references, clearing the active slot before waking waiting callers.
