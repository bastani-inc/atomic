### Fixed

- A session refreshes its context after each update in time proportional to what was appended, not to its whole history: it reuses its request projection without copying it, maps only new entries, and resumes tool-call pairing without copying the ids taken so far. An in-process subagent's history filter now works one message at a time, so its session reuses its context the same way instead of projecting and filtering its whole history after every update ([#7889](https://github.com/bastani-inc/atomic/pull/7889))
