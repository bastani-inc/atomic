### Fixed

- The background cleanup of pre-0.11.0 snapshot entries in JSONL session folders reads a session file again whenever the file changed since the cleanup last found it without old entries, even after the computer's clock is set back, so a snapshot entry that a still-running 0.10.31 client writes later is still cleared.
