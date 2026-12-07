### Changed

- The secret scan of `atomic snapshots host save --scan-secrets-file` runs on one thread fewer than the machine's cores (at most 8, at least 1), each at below-normal priority, so it gives way to the session's own agents. It used to run on up to 8 threads ([#7590](https://github.com/bastani-inc/atomic/pull/7590))
