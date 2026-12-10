### Fixed

- Intercom messages queued for a released subagent over its wake limit now survive an Intercom broker restart. The launching session's broker keeps them with the messages for finished subagents, and the subagent gets each once, in order, at its next allowed wake ([#8134](https://github.com/bastani-inc/atomic/pull/8134)).
