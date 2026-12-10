### Changed

- A shell command that prints nothing holds its shell command slot for as long as its host's automatic command wait takes to yield, instead of always 10 seconds. SDK hosts that set a shorter or longer command wait get that hold; the default stays 10 seconds ([#8141](https://github.com/bastani-inc/atomic/pull/8141)).
