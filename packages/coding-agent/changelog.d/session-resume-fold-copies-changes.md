### Fixed

- A save to a long session no longer copies the session's whole resume index. Each save copied every list and record of the index before adding its entries, so in a main session that had run many subagents and taken thousands of messages, every save spent about 0.5 ms on that, and 3 ms with four times the history. A save now copies only the parts its entries change: saving a chat message costs what it does in a new session, and a task completion or subagent message copies only the list it adds to ([#7133](https://github.com/bastani-inc/atomic/issues/7133))
