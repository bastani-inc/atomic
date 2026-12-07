### Fixed

- A reply to a released subagent's question gives the broker more time to report its outcome on a busy machine. Its owner has 8 seconds to confirm the reply, and the broker answers once it does or once that wait ends. The replying call used to give up after its own 10-second wait, so a broker slowed by more than 2 seconds answered too late and the call failed with "Send timeout". The broker now tells the call that the owner is confirming, and the call waits for the owner's 8 seconds plus 5 seconds for the answer to arrive.
