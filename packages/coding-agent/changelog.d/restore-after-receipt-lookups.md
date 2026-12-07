### Fixed

- After the engine restarts, messages you had queued for a subagent come back to its editor more reliably on a busy machine. The engine now restores the interrupted subagents only once it has said which of those messages it saved. Before, the restore could rewrite the subagent's session while that check was reading it, and the messages were then reported as possibly undelivered instead of being given back ([#PR](https://github.com/bastani-inc/atomic/pull/PR))
