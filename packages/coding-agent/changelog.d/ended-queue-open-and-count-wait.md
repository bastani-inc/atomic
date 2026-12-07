### Fixed

- The Intercom broker now defers background incremental compaction of its local ended-subagent queue store until after initial take-over and row counting complete, reducing startup write-lock contention on busy disks, and honors `ATOMIC_INTERCOM_ENDED_QUEUE_OPEN_WAIT_MS` consistently when waiting for initial counts ([#7973](https://github.com/bastani-inc/atomic/pull/7973))
