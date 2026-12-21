### Added

- `search` takes an optional `limit`, as `find` does: the number of matching files on each page (default 20), or the number of matches when it searches one file (default 200), limited to 1–200. Models that send `limit`, such as GPT-6.3 Astra, no longer get the call refused ([#8236](https://github.com/bastani-inc/atomic/pull/8236))
