### Fixed

- With multi-node routing, an Intercom message from another host to a released subagent no longer fails when the subagent takes more than 20 seconds to come back after its wake. The sender's broker answers `queued` as soon as the wake goes out, keeps the message, and delivers it when the subagent registers, however long that takes. The message fails only if the launching session gives the subagent up, another session takes its place, or the launching session has not been back for 7 days ([#8142](https://github.com/bastani-inc/atomic/pull/8142)).
