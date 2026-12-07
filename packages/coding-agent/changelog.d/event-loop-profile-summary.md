### Added

- `ATOMIC_EVENT_LOOP_PROFILE_SUMMARY=1`, set with `ATOMIC_EVENT_LOOP_BLOCK_MS`, logs where all of a process's CPU samples went every 5 seconds, not only those of stalls. A busy background session process spends most of its time in tasks too short to stall, which no stall record shows ([#7111](https://github.com/bastani-inc/atomic/issues/7111)).
