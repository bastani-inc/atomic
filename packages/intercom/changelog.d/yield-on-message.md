### Changed

- A busy interactive main session reads an incoming message at its next step, as a busy session without a UI does. It no longer holds the message until it goes idle or for 30 seconds ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- An `ask` that waits for delivery or for its reply ends its wait when a message for your session arrives. The ask stays pending, and the reply arrives later as a message ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- A `send` that waits for delivery returns when a message for your session arrives. The send keeps its place in the order of your sends, and a message gives its outcome ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
