### Fixed

- After the engine restarts, messages you had queued for a subagent return to its editor more reliably on a busy machine. Checking which queued messages the subagent saved no longer writes a sidecar index next to its session file, and post-crash subagent restoration now waits until those lookups finish (or time out after 2 s) before writing to the subagent's session ([#7928](https://github.com/bastani-inc/atomic/pull/7928))
