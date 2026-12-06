### Fixed

- The task supervisor's event journal holds 1 MiB of events instead of 64 KiB. Task watchers drain at most every 50 ms, an engine busy with many subagents can be later still, and an owner that evicts many finished tasks at once writes an event for each. A watcher that fell behind the smaller journal had to read its owner's tasks again from a snapshot, which loses activity reports ([#7111](https://github.com/bastani-inc/atomic/issues/7111))
