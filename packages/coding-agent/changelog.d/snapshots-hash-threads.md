### Added

- `snapshots.threads` caps the threads a save hashes its diff's 4 KiB blocks on (a whole number from 1 to 4294967295). Unset, a save hashes on every CPU the process may use, which follows its CPU affinity and, on Linux, its cgroup CPU limit, instead of on one thread; the hashing threads run at below-normal priority. On a 64-vCPU VM a 2.4 GB diff hashes in about 46 ms. A save's secret scan (`--scan-secrets-file`) also runs on at most `snapshots.threads` threads (8 when unset), at below-normal priority. ([#7190](https://github.com/bastani-inc/atomic/pull/7190))
