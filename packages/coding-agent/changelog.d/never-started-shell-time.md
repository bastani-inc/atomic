### Fixed

- A queued shell command you stop before it starts no longer shows its time in the queue as a run time, as in `was stopped by the user · 21s`. It never ran, so its notice shows no run time ([#7402](https://github.com/bastani-inc/atomic/pull/7402)).
