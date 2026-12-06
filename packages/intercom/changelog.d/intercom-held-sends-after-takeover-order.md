### Fixed

- A message to a released subagent no longer reaches it ahead of earlier messages from the same sender that are still held for it. A send whose sender held earlier sends for the subagent waited only for the first of them. When that one's hold had ended, for example after the subagent's owner restored it under a reservation that took the released one over, the new message went on at once while the later held ones waited, so the subagent got it first. It now waits behind the latest earlier send still held ([#7372](https://github.com/bastani-inc/atomic/pull/7372))
