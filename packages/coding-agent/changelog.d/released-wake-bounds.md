### Changed

- Intercom messages from other sessions wake a released subagent at most 2 times each minute and 6 times each 10 minutes, as they already do for a finished subagent. A message over the limit waits for the next allowed wake and arrives in order. Atomic doesn't refuse it. A chain of subagents waking each other stops at depth 4 ([#8128](https://github.com/bastani-inc/atomic/pull/8128)).
