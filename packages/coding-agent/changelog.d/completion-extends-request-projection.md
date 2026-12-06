### Fixed

- A subagent that finishes no longer makes its parent's next request build the whole conversation's context again. Since [#7205](https://github.com/bastani-inc/atomic/pull/7205) each request extends the previous one's context, but a completion's saved record and its card used to force a full rebuild, so a parent with many subagents rebuilt its long conversation once per finished subagent. Only a card saved by a 0.9 release still does ([#7294](https://github.com/bastani-inc/atomic/pull/7294))
