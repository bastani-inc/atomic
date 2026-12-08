### Fixed

- The Intercom broker now propagates a single server deadline (below the 10-second client send timeout) across durable ended-child queue waits (restore, initial row counting, and durable write/lock acquisition), keeps tentative durable writes invisible until SQLite commits, rolls back and returns a retryable failure before the client times out when the budget is exceeded, and enforces an absolute client-side `send_held` deadline cap from send start ([#7999](https://github.com/bastani-inc/atomic/pull/7999))
