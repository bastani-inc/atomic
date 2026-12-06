### Added

- `blockdiffBlockDigests(filePath, start, maxThreads?)` returns the SHA-256 of every 4 KiB block of a file from byte `start`, on every CPU the process may use or on at most `maxThreads` threads, at below-normal thread priority. ([#7190](https://github.com/bastani-inc/atomic/pull/7190))
