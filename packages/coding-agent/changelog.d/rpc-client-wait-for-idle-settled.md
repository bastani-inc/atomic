### Fixed

- `RpcClient.waitForIdle()`, `RpcClient.collectEvents()`, and `RpcClient.promptAndWait()` now wait for `agent_settled` instead of `agent_end`, so callers that send an immediate follow-up `prompt()` no longer race run teardown or retries/continuations and hit `agent_session_busy`. `promptAndWait()` also returns early when `prompt` responds with `disposition: "handled"`, ignores stale pre-response `agent_settled` events, cleans up its timer and listener on prompt rejection, and all three reject promptly after stdout drains if the child process exits or stops before settling.
