### Changed

- An interactive session on a storage adapter, such as PostgreSQL, starts without a wait for the database. Atomic shows the prompt immediately and saves the session to the database when the connection is ready. The save keeps all entries in their order. On a PostgreSQL server with a 20 ms round trip, the prompt is ready in about 375 ms, not 760 ms. Resumed sessions and runs with `--print`, `--mode json` or `--mode rpc` connect before they start ([#8046](https://github.com/bastani-inc/atomic/pull/8046))

### Fixed

- If the database is not available when an interactive session starts, the session continues and tells you that Atomic did not save it. The footer shows **Session not saved** and the reason. The chat shows the full error and its fix. `/resume` and `/new` try the connection again. If you quit an unsaved session, Atomic shows **This session was not saved** and the reason. Atomic does not save the session to a different store ([#8046](https://github.com/bastani-inc/atomic/pull/8046))
