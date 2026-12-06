### Added

- A subagent launch and `status` report the Intercom group each subagent joined as `intercomGroup`, and a direct launch also reports its `childId`. `status` with a child ID lists the subagent's current task ID, Intercom target, and group, also while the subagent starts and after you reopen the session ([#7388](https://github.com/bastani-inc/atomic/pull/7388)).

### Changed

- The built-in orchestration guidance and the subagent docs tell the parent to keep `childId` for `status`, `pause`, `quit`, and `resume`, to read the current `taskId` from `status` after a resume, a wake, or a restart, and to join a subagent's `intercomGroup` before messaging a subagent launched with `group: true` ([#7388](https://github.com/bastani-inc/atomic/pull/7388)).
