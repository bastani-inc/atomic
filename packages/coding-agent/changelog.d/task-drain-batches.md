### Changed

- With many busy subagents, a task owner's changes are read in batches at most five times a second, not twenty. Each read costs the background session process about the same however few changes it carries, and at 100 busy subagents those reads took about a tenth of its main thread. A lone change after a quiet spell is still read at once ([#7111](https://github.com/bastani-inc/atomic/issues/7111)).
