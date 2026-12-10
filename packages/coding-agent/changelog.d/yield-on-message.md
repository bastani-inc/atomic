### Changed

- A message for a session no longer waits behind a tool call that waits. When you send a message, or an Intercom message, a task heartbeat, or a task notice arrives, the call moves to the background at once. This applies to `bash` and `powershell` commands, `{ action: "wait" }`, `history://` reads and searches, and `subagent` waits and resumes. It also applies to an Intercom `send` that waits for delivery, an `ask` that waits for delivery or for its reply, and `codemode` scripts. The model reads the message at its next step. The work continues, and its result arrives one time ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
- A `codemode` script in the background continues with the calls that it awaits. Its result arrives as a completion notice. Later tool calls do not wait for it, and its `store()` writes persist when it ends ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).

### Removed

- The footer line about late task notices, for example `2 notices for this session have waited over 60 s; oldest: this session, 240 s`, is gone. SDK and RPC hosts still get `delivery_overdue` and `delivery_recovered` events ([#8126](https://github.com/bastani-inc/atomic/pull/8126)).
