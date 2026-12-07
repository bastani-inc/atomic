### Fixed

- Reading the shortcuts in `web-search.json` at startup no longer goes through Node's UTF-8 fast path, which Node 24.21 to 24.23 can crash on when an editor rewrites the file at that moment ([#7878](https://github.com/bastani-inc/atomic/pull/7878))
