### Fixed

- `atomic storage status` closes a database whose open finishes after the probe stops waiting for it. Before, that database stayed open until the command exited, and on Windows its file could not be moved or removed until then ([#8105](https://github.com/bastani-inc/atomic/pull/8105)).
