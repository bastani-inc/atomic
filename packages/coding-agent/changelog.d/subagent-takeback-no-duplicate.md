### Fixed

- Messages you take back from a subagent with Alt+Up or Esc, while its chat is shown on the main screen, are no longer given back a second time when the engine crashes right after. The subagent's queue that the screen still held listed them until the engine's next update, and the crash recovery gave them back from it again ([#7642](https://github.com/bastani-inc/atomic/pull/7642)).
