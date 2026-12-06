### Changed

- The completion notice of a shell a subagent started is saved in the subagent's own session, not in the main session's, so a main session that runs many subagents no longer grows by two records for each of their shells. A shell that finishes after its subagent stopped reports to it when it next runs, also after Atomic restarted. Notices an earlier version saved in a main session still reach their subagent once. A subagent kept in a session file of its own, outside the main session's store, still has them saved in the main session
