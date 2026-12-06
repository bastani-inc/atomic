### Fixed

- With many subagents running, `/tasks` moves its selection as soon as you press ↑, ↓, PgUp, PgDn, Home or End or turn the mouse wheel, without waiting for Atomic's engine. At 200 subagents a key used to take up to 50 ms at p95 and now takes about 2 ms. Enter, Space, `x` and the other keys act on the row you see selected; if that row left the list before the key arrived, the key does nothing and the selection moves to the row the list now has there ([#7290](https://github.com/bastani-inc/atomic/pull/7290))
