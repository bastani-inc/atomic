### Fixed

- A subagent end report that times out on a responsive broker connection now logs that its outcome is unknown instead of reporting it as failed with `Session not found`, while definite broker refusals keep logging as failed ([#7830](https://github.com/bastani-inc/atomic/pull/7830)).
