### Changed

- Queued subagents no longer wait for running subagents to finish. Atomic starts them in batches sized for the machine, in first-in, first-out (FIFO) order. A queued subagent starts after one ahead of it begins its first turn. Running subagents have no limit unless you set `parallel.runningCapacity`. The same batches apply to resumed and woken subagents, and to subagents that an SDK session without a task host launches ([#8125](https://github.com/bastani-inc/atomic/pull/8125)).
