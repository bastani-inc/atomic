### Fixed

- Two `atomic snapshots host fetch` runs of the same base to one output both succeed. The one that finds the other's copy linked there when it goes to place its own checks that copy, as it checks one found at the start, and prints `already in place` (`alreadyPresent: true`), instead of failing with `path-collision`. A file there that isn't an exact read-only copy of the base is still refused with `path-collision` and left as it is, and so is a socket, at the start or then, instead of a bare `ENXIO` error ([#7586](https://github.com/bastani-inc/atomic/pull/7586)).
