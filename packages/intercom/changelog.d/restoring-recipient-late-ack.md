### Fixed

- Restoring-recipient and ended-child requests (`mark_ended_children` and siblings) stay pending during the timeout health check so a delayed broker acknowledgement that arrives before the health check completes still settles the request ([#7830](https://github.com/bastani-inc/atomic/pull/7830)).
