### Changed

- The completion notice of a shell a subagent started is saved in the subagent's own session, not in the main session's, so a main session that runs many subagents no longer grows by four entries for each of their shells (two saved notices and their acknowledgements). A shell that finishes after its subagent stopped reports to it when it next runs, also after Atomic restarted. Notices an earlier version saved in a main session still reach their subagent once ([#7346](https://github.com/bastani-inc/atomic/pull/7346))
