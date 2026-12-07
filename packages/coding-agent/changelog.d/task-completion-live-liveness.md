### Fixed

- Prevented live task-completion delivery stalls under sustained subagent activity by isolating delivery lanes, acknowledgement queues, and retry backoff per destination session, exiting held delivery rounds so pending notices re-evaluate on the next flush, and flushing held notices when inline detachable tool calls or compactions finish.
