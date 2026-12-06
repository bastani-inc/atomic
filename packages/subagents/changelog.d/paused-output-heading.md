### Fixed

- The output of a subagent that `pause` or `quit` stopped now starts with `Paused by parent` or `Quit by parent` instead of `Run cancelled by parent`, followed as before by ` after <n> tool calls` when it made tool calls. `wait`, `status` and an SDK session's result now match the `paused · awaiting resume` state and its `pause` or `quit` cause. Any other cancellation, including an SDK caller aborting its own signal, still starts with `Run cancelled by parent`.
