### Security

- When a session can't take an arriving `ask`, its sender now reads a fixed reason, `Recipient could not admit intercom ask: the recipient could not take the message` (`Subagent could not admit intercom ask: …` from a subagent), instead of the session's own error text, which could name local files or host state. The failure reply goes out only on the connection the ask arrived on, and only while the session that received it is still running.
