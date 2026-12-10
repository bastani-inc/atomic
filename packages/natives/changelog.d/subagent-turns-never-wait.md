### Changed

- `new SubagentControl(parentPath)` without a running capacity no longer limits active child turns; it refused the fifth. It keeps up to 1,000 idle child runtimes loaded and unloads the least recently used past that. Loading a runtime never fails because every loaded runtime is busy. With a running capacity, the turn limit and the number of loaded runtimes both use it, as before ([#8132](https://github.com/bastani-inc/atomic/pull/8132)).
