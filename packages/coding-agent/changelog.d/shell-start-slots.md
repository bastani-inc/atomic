### Changed

- Shell command slots bound how many commands start at once, not how many run. A command holds its slot only while it starts: until its first output, or 10 seconds without output. Dev servers and watchers that never end no longer keep a queued command from starting, and a queued command always starts ([#8136](https://github.com/bastani-inc/atomic/pull/8136)).
