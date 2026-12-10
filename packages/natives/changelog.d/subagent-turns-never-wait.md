### Changed

- `new SubagentControl(parentPath)` without a running capacity no longer limits active child turns; it refused the fifth. `listChildren()` marks up to 1,000 idle children `loaded` and marks the least recently used past that as not loaded. Marking a child loaded never fails because every loaded child is busy. With a running capacity, the turn limit and the number of loaded children both use it, as before ([#8132](https://github.com/bastani-inc/atomic/pull/8132)).
