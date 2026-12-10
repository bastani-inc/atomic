### Changed

- A busy interactive main session reads an incoming message at its next step, as a busy session without a UI does. It no longer holds the message until it goes idle or for 30 seconds. A tool call that waits continues in the background, so that the step comes at once.
