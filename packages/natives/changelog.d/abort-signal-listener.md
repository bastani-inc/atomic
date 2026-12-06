### Fixed

- `grep()` and `glob()` no longer replace an `onabort` handler set on the `AbortSignal` you pass them, and an abort cancels them even when one of your handlers calls `stopImmediatePropagation()`: they follow a signal of their own made with `AbortSignal.any()` and let it go once the call is over. A signal that is already aborted now cancels the call with `Operation aborted` ([#7447](https://github.com/bastani-inc/atomic/pull/7447))
