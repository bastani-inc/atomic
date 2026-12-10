### Fixed

- Subagents of one call no longer wait for each other once 1,000 of them run at once. Without `parallel.runningCapacity`, every subagent starts its turn right away ([#8132](https://github.com/bastani-inc/atomic/pull/8132)).
