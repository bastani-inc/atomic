### Changed

- A message for a session no longer waits behind a long tool call. When you send a message, or an Intercom message, a task heartbeat, or a task notice arrives, a `bash` or `powershell` command that the model watches moves to the background at once, as when its watch time ends. The model reads the message at its next step, the command continues to run, and its result arrives later as a completion notice. A command or wait that starts while such a message waits also moves to the background at once.

### Removed

- The footer line about late task notices, for example `2 notices for this session have waited over 60 s; oldest: this session, 240 s`, is gone. Notices no longer wait behind a command that the model watches. SDK and RPC hosts still get `delivery_overdue` and `delivery_recovered` events.
