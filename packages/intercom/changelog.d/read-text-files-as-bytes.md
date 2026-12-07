### Fixed

- Intercom's broker and its tools no longer crash on Node 24.21 to 24.23 when they read a pid, lock, announcement or settings file that another process is rewriting at that moment: they read such files as bytes and decode them.
