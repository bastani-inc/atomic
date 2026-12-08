### Fixed

- The Intercom broker now sends bounded `send_held` keepalives while a send waits on durable ended-child queue restoration, initial row counting, or slow durable writes, preventing premature 10-second `Send timeout` errors on loaded machines while keeping a strict hard cap on total wait time ([#7999](https://github.com/bastani-inc/atomic/pull/7999))
