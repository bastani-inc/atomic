### Fixed

- Built-in discovery cache validation now opens `package.json` directly (using non-following, non-blocking flags on POSIX and read-only open with post-open validation on Windows), verifies the open descriptor matches the contained canonical file before reading, and bounds cache-validation manifest reads to 1 MiB.
- Turn-write flush serialization now tracks in-flight flushes with an explicit token object rather than comparing Promise references, clearing the active slot before waking waiting callers.
