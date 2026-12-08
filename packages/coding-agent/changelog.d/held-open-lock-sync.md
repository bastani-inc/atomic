### Fixed

- An Intercom broker checks its held `intercom/` directory identity off-thread right before SQLite lock and side-file writes or cleanup. This prevents stray lock files and stops pathname cleanup after directory replacement during `ended-child-queue.sqlite` operations ([#8057](https://github.com/bastani-inc/atomic/pull/8057)).
