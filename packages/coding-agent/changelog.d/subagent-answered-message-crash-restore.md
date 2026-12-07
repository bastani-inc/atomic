### Fixed

- A message you type to a subagent while it works, with its chat shown on the main screen, now comes back to that chat if the engine crashes right after taking it. The engine answered the message before it sent the subagent's queue that lists it, so a crash between the two lost the message without a notice ([#7598](https://github.com/bastani-inc/atomic/pull/7598)).
