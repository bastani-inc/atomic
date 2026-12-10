### Fixed

- A message to a released subagent no longer fails when the subagent takes longer than its hold to come back after its wake. The hold is 20 seconds, or 2 minutes once the launching session confirms the wake. The send is now answered `queued`, and Intercom keeps the message until the subagent registers, the launching session gives it up, or the launching session has been away for 7 days. A subagent that comes back within the hold still gets the message with a `delivered` answer, as before ([#8145](https://github.com/bastani-inc/atomic/pull/8145)).
