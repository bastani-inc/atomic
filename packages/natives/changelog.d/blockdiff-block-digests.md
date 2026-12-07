### Added

- `blockdiffBlockDigests(filePath, start, maxThreads?)` returns the SHA-256 of every 4 KiB block of a file from byte `start`, on every CPU the process may use or on at most `maxThreads` threads, at below-normal thread priority. ([#7190](https://github.com/bastani-inc/atomic/pull/7190))
- `secretScanFind` takes `maxThreads` (8 when it's left out), reads every window on a thread of its own at below-normal priority, and rejects `maxThreads: 0`. ([#7190](https://github.com/bastani-inc/atomic/pull/7190))
