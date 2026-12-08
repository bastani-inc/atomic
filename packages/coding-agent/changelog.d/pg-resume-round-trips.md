### Changed

- A resume on a storage adapter, such as PostgreSQL, waits for fewer round trips to the database. Atomic reads the header of the session one time, and it opens its read connection while it finds and claims the session. With a 50 ms round trip, `--session` is ready about 100 ms sooner and `--continue` about 150 ms sooner ([#8072](https://github.com/bastani-inc/atomic/pull/8072)).
