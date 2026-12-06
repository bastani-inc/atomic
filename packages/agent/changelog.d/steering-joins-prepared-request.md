### Added

- `AgentLoopConfig.getSteeringMessagesBeforeRequest` takes steering messages queued after a request's context was built, just before it is sent: they join that request, and `prepareRequest` runs again. An `Agent` takes every such steer in `"all"` steering mode, and in one-at-a-time mode one when the boundary took no message; steering the boundary held back waits for the next one, as before ([#7338](https://github.com/bastani-inc/atomic/pull/7338))
