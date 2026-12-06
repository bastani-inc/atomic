### Changed

- Behavior change: a busy interactive main session now shows Intercom messages that arrive while it works after at most 30 seconds, not only when it next becomes idle. Messages that waited 30 seconds arrive together as one follow-up, read after the model's current answer, as task completion notices are. A session that stays busy, for example one answering notices from many subagents, used to save such messages and never show them; in a smoke test with 100 subagents for 20 minutes, 844 of 963 saved progress updates never reached the model
