### Fixed

- With multi-node routing, an Intercom message from another host queued for a released subagent over its wake limit now survives a restart of the sender's broker. That broker keeps the message with the messages for finished subagents and holds it again for the same launching session after the restart. The subagent gets each such message once, in order, at its next allowed wake. If the subagent came back, or was given up, while that broker was down, the sender is told the message was not delivered ([#8137](https://github.com/bastani-inc/atomic/pull/8137)).
