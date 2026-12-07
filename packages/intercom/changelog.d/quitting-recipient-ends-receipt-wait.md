### Fixed

- An `atomic -p` run whose own subagent asks it something as the run ends no longer exits about eight seconds late. A session that starts to quit now tells the broker at once, so a sender on the same broker waiting for it to confirm a message hears the uncertain outcome right away instead of after the full wait, while the quitting session keeps its connection for its shutdown work.
