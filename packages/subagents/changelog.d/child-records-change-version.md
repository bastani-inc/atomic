### Fixed

- A subagent recorded only in memory, after its parent session was deleted from its store, is no longer missed when the session moves back to an earlier entry. The parent's subagent records are read again whenever its session changes, including changes the store didn't save ([#7442](https://github.com/bastani-inc/atomic/pull/7442)).
