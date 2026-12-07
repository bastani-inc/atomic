### Fixed

- Closing a session store (`SqlSessionStore`, `JsonlSessionStore`, or `LegacySessionStore`) now aborts and waits for any in-flight legacy-snapshot background sweep pass to finish before `close()` resolves, preventing late database reads after the underlying database closes and preventing close-time sweep failures from leaking into debug logs ([#7941](https://github.com/bastani-inc/atomic/pull/7941))
