### Fixed

- After the engine restarts, messages you had queued for a subagent come back to its editor more reliably on a busy machine. The check of which of those messages the subagent saved no longer waits for the subagent's session lock or a busy disk: it only reads the session, and the interrupted subagents are restored once it has answered. Before, it could take longer than the host waits for it, and the messages were then reported as possibly undelivered instead of being given back ([#PR](https://github.com/bastani-inc/atomic/pull/PR))
