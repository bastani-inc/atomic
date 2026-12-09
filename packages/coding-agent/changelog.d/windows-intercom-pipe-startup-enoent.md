### Fixed

- Intercom readiness checks now exchange a health message instead of a bare connect and close on Windows named pipes. Intercom clients also retry a transient `ENOENT` error with bounded backoff while a Windows broker starts its named pipe ([#8107](https://github.com/bastani-inc/atomic/pull/8107)).
