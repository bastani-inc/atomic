### Fixed

- When a multi-node Intercom broker shuts down while a reconnecting session is claiming its preferred session id or settling an unanswered id claim, the broker now refuses the connection with `broker_retiring` and flushes the refusal before exiting instead of closing the socket silently or registering after shutdown. Clients also treat an unanswered connection close while the broker is draining shutdown as retryable onto the replacement broker instead of failing with `IntercomRoutingUnavailableError`.
