### Changed

- Reduced per-turn engine overhead in long sessions with many active subagents by updating Intercom pending-ask tracking, durable-inbox deduplication, protected-admission reconciliation tracking, and pre-compaction usage lookup incrementally from the session's active branch instead of copying and re-scanning the entire branch each turn, resolving admitted Intercom message cards by entry ID directly, and validating duplicate tool-call IDs incrementally across append-only turns ([#7824](https://github.com/bastani-inc/atomic/issues/7824))
