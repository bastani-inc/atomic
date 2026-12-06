### Fixed

- A session that starts while many others are saving, such as a new subagent's, gets its first `history://` search index turn ahead of the sessions already indexed, at most every other turn, so a session far behind, like their parent, still goes on every second turn. Before, a new session waited behind every session that saved before it: with 200 subagents saving, up to about four minutes. Until its first turn, a search still finds its entries by reading them ([#7116](https://github.com/bastani-inc/atomic/issues/7116))
