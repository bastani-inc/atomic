### Fixed

- Usage figures from the last model response of a session are no longer lost when the session ends while they are still being saved. Atomic used to stop waiting after 0.5 seconds, so on a slow disk `/usage` and `atomic usage` could show older figures or `Not available`. Atomic now waits until they are saved, for up to 5 seconds, and shows the process warning `ATOMIC_USAGE_NOT_SAVED` when it stops waiting. When the storage is down, the session still ends without that wait ([#7337](https://github.com/bastani-inc/atomic/pull/7337))
