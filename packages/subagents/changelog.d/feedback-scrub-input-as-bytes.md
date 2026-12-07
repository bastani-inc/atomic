### Fixed

- The feedback skill's `scrub.mjs` reads its input file or standard input as bytes, not through Node's UTF-8 fast path, which Node 24.21 to 24.23 can crash on when a read comes back short, as reads from a pipe do ([#7878](https://github.com/bastani-inc/atomic/pull/7878))
