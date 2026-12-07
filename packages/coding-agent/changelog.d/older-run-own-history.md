### Fixed

- An expanded subagent completion notice (`Ctrl+O`) now shows only that run: its prompt, tool calls and answer. After the subagent ran again, an earlier run's expanded notice also listed the later runs' tool calls. SDK hosts that read an earlier run's detail with `TaskViewSource.taskDetailText(id)` now get that run's prompt and answer, not the latest run's ([#7488](https://github.com/bastani-inc/atomic/pull/7488))
