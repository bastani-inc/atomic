### Fixed

- With many busy subagents, a message you send while the agent reads their updates no longer waits behind one turn that reads the whole backlog. Each update a turn reads is saved before the turn's request goes, so a backlog of hundreds made one turn last minutes; the agent now reads at most 25 queued updates per turn, and your message goes in after that turn. A follow-up from a subagent or another session, which waits for the agent to stop, now also goes after three turns that other messages keep starting ([#7669](https://github.com/bastani-inc/atomic/pull/7669))
