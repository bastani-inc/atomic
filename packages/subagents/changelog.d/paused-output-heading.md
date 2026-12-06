### Fixed

- The output of a subagent that `pause` or `quit` stopped starts with `Paused by parent.` or `Quit by parent.` instead of `Run cancelled by parent.`, so `wait`, `status` and an SDK session's result match the `paused · awaiting resume` state and its `pause` or `quit` cause. A subagent cancelled any other way still says `Run cancelled by parent.`
