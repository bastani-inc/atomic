### Added

- Added `monotonicClockMs()`, which returns milliseconds on the system's monotonic clock (Linux `CLOCK_BOOTTIME`, macOS `CLOCK_MONOTONIC`, Windows interrupt time). It counts from boot, keeps counting while the machine sleeps, never steps when the wall clock is set, and is the same in every process of this boot. ([#7187](https://github.com/bastani-inc/atomic/pull/7187))
