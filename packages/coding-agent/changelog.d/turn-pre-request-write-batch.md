### Changed

- Before each model request, a turn's system prompt update, explicit tool-deactivation markers, and hidden streamed-notice reconciliations now commit in one session-store write together with the user message (or at the request barrier) instead of one write each, cutting startup and turn-boundary contention when many subagents share a session store ([#7133](https://github.com/bastani-inc/atomic/issues/7133)).
