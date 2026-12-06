### Added

- `queuedMessageBatch` (an `AgentOptions` field and an `Agent` property) names the batch a queued message belongs to. A one-at-a-time steering or follow-up queue delivers the message at its head together with the queued messages right after it from the same batch, so a batch queued at once costs one turn; messages without a batch are delivered one at a time as before ([#7259](https://github.com/bastani-inc/atomic/pull/7259))
