### Changed

- Behavior change: an Intercom message that reaches a busy session without a UI (`atomic -p`, `atomic --mode json`, or an SDK session) while it isn't waiting on a task is now read at the session's next step, the way task notices reach it, instead of being refused with "Message not accepted: recipient was busy in non-interactive mode". A busy `atomic -p` main session can now read a subagent's question and answer it in the same run. Once a print run has finished its prompts, a message that arrives starts no turn; a saved session records it.
