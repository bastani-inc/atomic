### Fixed

- A session's Intercom `send`, `ask`, and `reply` calls reach the broker in the order the session made them. Each call retried a lost connection on its own timer, so after a reconnect a later call could be sent before an earlier one, and a call made while an earlier one waited to retry could go first. A call now waits until every earlier unfinished call has been sent on the current connection; it doesn't wait for their answers, and an `ask` waiting for its reply holds nothing.
