### Added

- A subagent launch and `status` report the Intercom group each subagent joined as `intercomGroup` (a subagent with an Intercom target but no `intercomGroup` joined your session's own home group), and a direct launch also reports its `childId`. `status` with a child ID lists the subagent's state, current task ID, Intercom target, and group, and its resume call when it can be resumed. It answers while the subagent starts and after you reopen the session, and calls a new subagent that a background task host runs `starting` until its first turn ([#7388](https://github.com/bastani-inc/atomic/pull/7388)).

### Changed

- The built-in orchestration guidance and the subagent docs tell the parent to keep `childId` for `status`, `pause`, `quit`, and `resume`, to read the current `taskId` from `status` after a resume, a wake, or a restart, and to join a subagent's `intercomGroup` before messaging a subagent launched with `group: true` ([#7388](https://github.com/bastani-inc/atomic/pull/7388)).
