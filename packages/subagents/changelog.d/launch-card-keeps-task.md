### Fixed

- When an Intercom message wakes a subagent that had finished, its launch card, `/tasks` and the agent panel keep the task it was launched with, such as `Agent(builder · Review the parser)`, instead of showing the prompt it was woken with, `Agent(builder · You were resumed because …)`. The notice that it was resumed still says who sent the message ([#8155](https://github.com/bastani-inc/atomic/pull/8155)).
