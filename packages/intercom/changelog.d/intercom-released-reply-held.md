### Fixed

- A reply to a released subagent's question no longer fails with "Send timeout" when the machine is busy. Its owner has 8 seconds to confirm the reply, and the broker answers once it does or once that wait ends. The replying call used to give up after its own 10-second wait, so a broker slowed by more than 2 seconds answered too late. The broker now tells the call that the owner is confirming, so the call waits for that answer.
