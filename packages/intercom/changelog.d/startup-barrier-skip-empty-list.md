### Fixed

- Subagents starting against a local Intercom broker with no held startup deliveries no longer send a `list` request across all active sessions before their first model turn. The broker reports whether post-registration deliveries are pending on the `registered` frame and provides a lightweight `barrier` frame when synchronization is needed, falling back to `listSessions` on older brokers ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
