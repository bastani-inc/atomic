### Fixed

- On Windows, removing the snapshot data of 0.10.31 from a JSONL session no longer fails with "Storage unavailable" when another Atomic process is reading the same session at that moment. The rewrite now waits for the reader to close the file, as the session store's own rewrites do.
