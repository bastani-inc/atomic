### Fixed

- A message held for a released subagent is no longer lost when another broker takes the sender's broker for gone. That broker dropped the message's held record from the shared store, and the sender's broker, which still held the message, then neither handed it on nor answered its sender, whose send timed out. The sender's broker now hands on or refuses every message it holds, and later messages from the same sender wait behind it ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
