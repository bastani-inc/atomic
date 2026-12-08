### Changed

- A resume keeps the open mark that its read of the session made until the session starts. Atomic no longer removes the mark and makes it again. One round trip checks that the mark still counts and reads the revision of the session, after any trim of the session that is in progress. With a 50 ms round trip to a PostgreSQL store, `--session` and `--continue` are ready about 90 ms sooner ([#8083](https://github.com/bastani-inc/atomic/pull/8083)).
