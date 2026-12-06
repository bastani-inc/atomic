### Fixed

- A view the engine draws for the host, such as a subagent's chat, the focused agent panel or `/tasks`, sends each repaint as the rows that changed instead of every row again. Appending one row to a 2,000-row view sends that row only ([#7221](https://github.com/bastani-inc/atomic/pull/7221))
