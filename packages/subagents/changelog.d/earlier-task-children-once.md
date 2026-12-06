### Fixed

- With hundreds of subagents, the engine no longer spends most of its time deciding whether finished subagents' chats are read-only. A finished subagent resumed as a new task used to search every entry of its parent session each time the task list changed; each session change now finds every earlier task's subagent in one pass ([#7383](https://github.com/bastani-inc/atomic/pull/7383)).
