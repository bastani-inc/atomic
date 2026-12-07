### Changed

- The secret scan of `atomic snapshots host save --scan-secrets-file` runs on one worker fewer than the CPUs available to Atomic (at most 8, at least 1), and each worker asks the operating system for below-normal priority, so the scan gives way to the session's own agents. It used to run on up to 8 threads ([#7590](https://github.com/bastani-inc/atomic/pull/7590))
