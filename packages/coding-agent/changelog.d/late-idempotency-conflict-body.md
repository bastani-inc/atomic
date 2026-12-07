### Fixed

- With `compat.sendIdempotencyKey` on, an HTTP 409 whose error body arrives too late to read or is cut short now counts as an idempotency conflict. Atomic handles it as it does a 409 that names `idempotency_conflict` in time: it doesn't retry the same model with the same key, and moves to your next `fallbackModels` entry with a new key. A 409 whose body names a different error is retried as before ([#6794](https://github.com/bastani-inc/atomic/issues/6794)).
