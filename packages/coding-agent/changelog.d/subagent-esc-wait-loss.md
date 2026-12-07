### Fixed

- Messages you take back from a subagent with Esc, while its chat is shown on the main screen, are no longer lost when the engine crashes before Esc finishes. Esc takes them out of the subagent's queue at once but gives them back only when the subagent's turn has ended, and a crash in between left them nowhere. Until Esc's answer they now stay listed as queued, and the crash recovery gives them back ([#7759](https://github.com/bastani-inc/atomic/pull/7759)).
