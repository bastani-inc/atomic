### Fixed

- A subagent's shell notice no longer waits while the main session admits its own notices, which can take as long as a busy chat keeps them waiting. A shell that finished 9 to 40 seconds before its subagent ended used to miss that run and wait for the subagent's next one ([#7368](https://github.com/bastani-inc/atomic/pull/7368))
