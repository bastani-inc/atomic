### Changed

- Every error `atomic snapshots` prints with `--json` or `--json-events` now has the same fields: `code`, `message` and `retryable`, plus `helperCode` and the head fields when they apply. Usage mistakes and storage or settings errors now include `retryable` too. A failed save's, restore's or rollback's report no longer adds `name`. ([#7917](https://github.com/bastani-inc/atomic/pull/7917))
