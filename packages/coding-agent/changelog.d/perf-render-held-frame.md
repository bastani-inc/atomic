### Fixed

- When the host asks the engine to draw a view again, for example after a key in a subagent's chat or when the agent panel's widget repaints, the engine sends only the rows that changed since the frame the host holds, instead of every row ([#7249](https://github.com/bastani-inc/atomic/pull/7249))
