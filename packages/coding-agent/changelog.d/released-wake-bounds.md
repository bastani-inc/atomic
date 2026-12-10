### Changed

- Intercom messages from other sessions wake a released subagent at most 2 times each minute and 6 times each 10 minutes. These are the same limits as for a finished subagent. A `send` or `ask` over the limit returns at once as queued, and the message arrives in order at the next allowed wake. Atomic does not refuse it. A chain of subagents waking each other stops at depth 4 ([#8128](https://github.com/bastani-inc/atomic/pull/8128)).
