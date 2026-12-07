### Fixed

- On Windows, removing the snapshot data of 0.10.31 from a JSONL session no longer fails with "Storage unavailable" because another Atomic process was reading the same session at that moment. Like the session store's own rewrites, the rewrite now tries again for about two seconds to replace the file. If another process keeps the file open longer than that, the rewrite still fails.
