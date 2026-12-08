### Changed

- A resume keeps the open mark that its read of the session made until the session starts. Atomic no longer removes the mark and makes it again, and it does not read the revision of the session a second time. With a 50 ms round trip to a PostgreSQL store, `--session` and `--continue` are ready about 150 ms sooner ([#8083](https://github.com/bastani-inc/atomic/pull/8083)).
