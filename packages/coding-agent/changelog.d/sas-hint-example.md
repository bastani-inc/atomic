### Fixed

- When a host credential's SAS has no `sig` parameter, the error's example SAS no longer shows `sr=[redacted]&sp=[redacted]`. Every value in the example is `...`, so you see the whole example ([#7258](https://github.com/bastani-inc/atomic/pull/7258)).
