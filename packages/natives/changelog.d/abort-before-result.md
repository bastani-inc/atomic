### Fixed

- `grep()` and `glob()` reject with `Operation aborted` when the signal you pass aborts after their search has finished but before its result reaches you. A small search could end between two of its checks of the signal, and its result was then returned although you had aborted the call. A search that failed rejects with its own error, as before ([#7851](https://github.com/bastani-inc/atomic/pull/7851))
