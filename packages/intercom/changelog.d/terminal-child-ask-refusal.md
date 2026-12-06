### Fixed

- An `ask` to a subagent whose run ended, in a session that can't wake it for one (such as a subagent of an `atomic -p` run), now says when the subagent finished and which calls its launching session can make instead: `subagent({ action: "status", id })` to read its result, or `subagent({ action: "resume", id, message })` to continue it, with its id. It used to say only `Target noninteractive child is terminal and cannot reply; launch a fresh child with explicit context` ([#7310](https://github.com/bastani-inc/atomic/pull/7310))
