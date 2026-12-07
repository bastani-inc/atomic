### Fixed

- With many subagents starting at once, new sessions no longer wait many minutes to be added to the history search index. An Atomic process waits, after each index write of what it saved, seven times as long as the write took; with 200 subagents saving for 45 minutes, that left 119 of 532 new sessions unindexed at the end, the oldest for 24.6 minutes. It no longer waits while 32 or more of its sessions wait for their turn. Searches stay complete either way: they read the entries the index doesn't cover yet.
