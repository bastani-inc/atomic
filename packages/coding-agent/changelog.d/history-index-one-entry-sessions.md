### Changed

- The `history://` search index also covers sessions of one entry, which it skipped because a search reads one entry about as fast as the index answers. A search across many sessions now rules them out through the index instead of reading each one, and `atomic storage index status` counts them ([#7116](https://github.com/bastani-inc/atomic/issues/7116))
