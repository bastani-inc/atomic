### Fixed

- Many sessions that start together, such as a large fan-out of subagents, no longer hold Atomic's main thread while they prepare your shell's startup files. Each session works out which functions to define in about a quarter of the time, and sessions take turns, so other work runs between them. Before, 200 subagents with a large setup (oh-my-bash, nvm and bash-completion) held it for over a second at a time while starting ([#7370](https://github.com/bastani-inc/atomic/pull/7370))
