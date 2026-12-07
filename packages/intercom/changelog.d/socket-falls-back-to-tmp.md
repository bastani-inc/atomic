### Fixed

- On Linux and macOS, Intercom starts when the agent directory, `$XDG_RUNTIME_DIR` and the temp directory are all too deep for a Unix socket path, as on a pool runner: the broker's socket moves to an owner-only `/tmp/atomic-intercom-<uid>` directory. Before, the broker refused to start, and a subagent's first delegation failed. When no path fits, the error names every path, the limit, and the runtime and temp directories it tried ([#7499](https://github.com/bastani-inc/atomic/pull/7499))
