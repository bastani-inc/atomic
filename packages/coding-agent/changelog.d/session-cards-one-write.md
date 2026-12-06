### Fixed

- Completion notices that reach a session together while its model is answering are saved in one write instead of one write each. Under load each write of a busy session waits its turn in the store: with 500 background subagents, a main session saved its own notices about one every 1 to 2.5 seconds, and every other notice, including those for the subagents' shells, waited behind them, from 2 to 17 minutes. A write that fails saves none of the notices it carries, and they are tried again together ([#7308](https://github.com/bastani-inc/atomic/pull/7308))
