### Fixed

- A background shell stopped with `kill` or from `/tasks` shows `was stopped`, and its notice says `Stop reason: stop requested`, instead of `was stopped by the user` and `Stop reason: user`. The agent's own `kill` call stops a shell too, so the notice no longer says a person did ([#7313](https://github.com/bastani-inc/atomic/pull/7313))
