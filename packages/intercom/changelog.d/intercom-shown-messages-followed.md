### Fixed

- A busy session no longer stalls for half a second at a time while it takes in Intercom messages. For each arriving message it read its whole session to see which messages it already showed, so a batch of messages saved together read a long session once per message. It now checks nothing while the session hasn't changed, and only the entries added since its last check when it has ([#7386](https://github.com/bastani-inc/atomic/pull/7386)).
