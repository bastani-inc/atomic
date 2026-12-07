### Changed

- With many subagents, an append to a long session no longer reads back and parses the session's whole saved summary state, which for a long-running main session reached megabytes, when this process wrote that state last ([#7563](https://github.com/bastani-inc/atomic/pull/7563)).
