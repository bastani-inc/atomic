### Fixed

- `/tasks` lists a subagent that finished a moment before you opened it from its first frame. The list's task store reads the task journal when it is woken or polled, so it could be one read behind, and the subagent showed up only a moment later.
