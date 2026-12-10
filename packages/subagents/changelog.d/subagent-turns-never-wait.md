### Fixed

- Subagents of one call no longer wait for each other once 1,000 of them run at once. Without `parallel.runningCapacity`, every subagent starts its turn right away. Past 1,000 idle subagents, the least recently used ones still unload ([#8132](https://github.com/bastani-inc/atomic/pull/8132)).
