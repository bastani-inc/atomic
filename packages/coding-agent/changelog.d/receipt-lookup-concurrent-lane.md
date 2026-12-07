### Fixed

- After the engine restarts, a queued message that the agent or a subagent had taken but not saved comes back to its editor even when the new engine is busy, instead of being reported as possibly not delivered. The new engine answered which of those messages were saved only after the commands that bring the screen up to date, which can take longer than the two seconds the screen waits for that answer. It now answers at once ([#7619](https://github.com/bastani-inc/atomic/pull/7619)).
