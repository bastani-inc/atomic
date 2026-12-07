### Fixed

- The Intercom broker now creates its shared ended-subagent queue tables during initial broker state setup instead of running DDL after multi-node routing starts (avoiding open-wait timeouts on a new shared database under disk load), defers local incremental compaction until after initial take-over and row counting complete, and honors `ATOMIC_INTERCOM_ENDED_QUEUE_OPEN_WAIT_MS` consistently when waiting for initial counts ([#7973](https://github.com/bastani-inc/atomic/pull/7973))
