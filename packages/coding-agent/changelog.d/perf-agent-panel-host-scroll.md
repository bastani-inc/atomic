### Fixed

- With 200 subagents running, `↑`, `↓`, `Home` and `End` in the focused agent panel move the selection at once: the screen moves it without waiting for Atomic's busy engine. `Enter` and `x` act on the row you see selected, and do nothing if that row has just left the list. In a list longer than the 8 rows shown, the name and model columns line up across every row, so they stay put as you scroll ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
