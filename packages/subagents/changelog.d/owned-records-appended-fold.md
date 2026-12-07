### Fixed

- With hundreds of subagents, the engine no longer reads the whole parent session again after each thing it appends to tell what its subagents are doing. A new read now adds only the entries appended since the last one, when the session's whole history is loaded ([#7434](https://github.com/bastani-inc/atomic/pull/7434)).
