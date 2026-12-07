### Fixed

- A message you type to a subagent while it works, with its chat shown on the main screen, now comes back to that chat if the engine crashes right after taking it. The engine answered the message before it sent the subagent's queue that lists it, so a crash between the two lost the message without a notice. For the same reason, messages taken back with Alt+Up or Esc are no longer given back a second time by a crash right after ([#7598](https://github.com/bastani-inc/atomic/pull/7598)).
