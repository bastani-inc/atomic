### Fixed

- An expanded subagent completion notice (`Ctrl+O`) and the run's detail in `/tasks` now show only that run: its prompt, tool calls and answer. After the subagent ran again, an earlier run's expanded notice also listed the later runs' tool calls, and its `/tasks` detail showed the latest run's answer ([#7488](https://github.com/bastani-inc/atomic/pull/7488))
