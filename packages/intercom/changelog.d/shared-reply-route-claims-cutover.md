### Fixed

- Upgrading shared Intercom storage now evaluates legacy routes in a single pass over the outbox instead of scanning per route, settles routes left held by an earlier release once the outbox claim staleness bound passes (so new replies get a final refusal instead of retrying indefinitely), and serializes moving a released subagent's open asks against concurrent released-ask writes on PostgreSQL.
