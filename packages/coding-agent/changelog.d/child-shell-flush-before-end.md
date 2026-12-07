### Fixed

- A subagent that finishes after one of its own background shells has already exited now waits briefly for that shell's completion notice to be recorded and delivered so it can answer with the shell's result before ending, instead of leaving the notice unacknowledged for a later resume. Running shells never block a subagent from ending, and aborts, write failures, or the 30-second hold limit fall back to keeping the notice for the subagent's next run ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
