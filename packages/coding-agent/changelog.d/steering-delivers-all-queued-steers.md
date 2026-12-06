### Changed

- Steering messages you queue while the agent works, in the main chat or a subagent's chat, all go into its next request, in the order you sent them, instead of one per request. `steeringMode` now defaults to `"all"`; set it to `"one-at-a-time"` to keep the earlier behavior. Follow-up messages are unchanged ([#7277](https://github.com/bastani-inc/atomic/pull/7277))
