### Fixed

- CLI startup failures after session runtime creation now dispose the runtime before exiting, draining and removing open-session markers cleanly. `writeFileWhole` also removes staged temporary files on clean `process.exit()` once exclusive file creation succeeds (leaving failed exclusive opens untouched), and file-backed open-session marker cleanup removes registered staged files, the exact marker, and its empty directory on exit including while `release()` is in flight.
