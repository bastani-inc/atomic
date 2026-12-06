### Fixed

- With many subagents running, task views no longer drop a subagent's recent activity when one task-journal drain brings hundreds of events, as when many finished tasks are evicted together. A reader of a task watcher's events now gets every event of a drain, and restarts from a snapshot only when it has left more than 256 events unread past the next drain ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
