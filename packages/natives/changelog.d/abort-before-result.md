### Fixed

- `grep()` and `glob()` reject with `Operation aborted` when the signal you pass aborts before their result reaches you. A small search could end between two of its checks of the signal and still resolve after you had aborted it ([#7851](https://github.com/bastani-inc/atomic/pull/7851))
