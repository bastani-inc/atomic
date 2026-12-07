### Added

- `queuedBatchLimit` (an `AgentOptions` field and an `Agent` property) caps how many queued messages of one batch a turn takes, at its boundary and while its request is prepared; the rest of the batch waits for the turns after it, in order. Without it, a turn takes the whole batch as before ([#7669](https://github.com/bastani-inc/atomic/pull/7669))
- `followUpAfterSteeredTurns` (an `AgentOptions` field and an `Agent` property): after this many turns that queued steering started while a follow-up waited, the next turn boundary delivers the queued follow-ups before more steering, unless a prioritized steering message is queued. Without it, a follow-up waits until the run would stop, as before ([#7669](https://github.com/bastani-inc/atomic/pull/7669))
