### Fixed

- A `wait` on a subagent attempt that was released while it waited no longer reports its output as `unavailable: OutputUnavailable`. It says the attempt keeps no output of its own because its session continues in the attempt that wakes it, and names `/tasks <task id>` to read its transcript; a codemode `wait` returns the same sentence as `result.reason`.
