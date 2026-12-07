### Fixed

- Ctrl+O expands and collapses tool output in a subagent's chat after the subagent has finished, as it does while it runs. Before, folded rows such as `Read 4 files` stayed folded, whether the chat was open during the run or opened afterwards ([#7523](https://github.com/bastani-inc/atomic/pull/7523)).
