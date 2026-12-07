### Fixed

- The provider environment recovered from `/proc/self/environ` inside a Bun sandbox is no longer read through Node's UTF-8 fast path, which Node 24.21 to 24.23 can crash on when a read comes back short ([#7878](https://github.com/bastani-inc/atomic/pull/7878))
