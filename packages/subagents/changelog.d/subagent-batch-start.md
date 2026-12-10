### Changed

- Queued subagents no longer wait for running subagents to finish. Atomic starts them in batches sized for the machine, in first-in, first-out order, and starts each queued subagent once one ahead of it has begun its first turn. Running subagents have no limit unless you set `parallel.runningCapacity`. Woken released subagents also start without waiting for other woken subagents to finish ([#8125](https://github.com/bastani-inc/atomic/pull/8125)).
