### Breaking Changes

- Removed `atomic team status`. `atomic storage status` now shows the same report: its first line names the storage layout in effect, for example `Profile: team (sessions on this machine; Intercom on the shared database)`, and `atomic storage status --json` adds the same `profile`, `profileError`, and `projectGroup` fields ([#7544](https://github.com/bastani-inc/atomic/pull/7544)).
- Removed `atomic storage search-session`. Search past sessions with `history://` from a session instead, as described in [Recall earlier work](/sessions#recalling-earlier-work) ([#7544](https://github.com/bastani-inc/atomic/pull/7544)).

### Changed

- `atomic storage status` starts with the storage layout in effect (`individual`, `team`, `ci`, or `custom`) and the Intercom group that sessions started in the current folder join, and exits `1` when the storage configuration is invalid ([#7544](https://github.com/bastani-inc/atomic/pull/7544)).
