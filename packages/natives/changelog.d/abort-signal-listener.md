### Fixed

- `grep()` and `glob()` no longer replace an `onabort` handler set on the `AbortSignal` you pass them: they add a listener of their own beside it and take it off again once the call is over. A signal that is already aborted now cancels the call with `Operation aborted` ([#7447](https://github.com/bastani-inc/atomic/pull/7447))
