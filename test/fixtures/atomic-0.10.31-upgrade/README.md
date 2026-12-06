# Atomic 0.10.31 upgrade fixtures

These files stand for what an Atomic 0.10.31 user has on disk before upgrading to 0.11:

- `journal.sql` is the session database that `@bastani/atomic@0.10.31` wrote through its own SDK, saved as SQL. It was made in a throwaway home folder: one session in a scratch Git repository at `/tmp/atomic-0.10.31/repos/w0-r0`, with two turns from a fake model that each write a file. Snapshots were on by default in 0.10.31, so the session holds two `worktree_snapshot` entries and their rows in the `snapshot_*` tables. The full-text search table is created empty instead of copied, because SQLite builds its internal tables itself.
- `settings-enabled.json`, `settings-include-untracked.json`, and `settings-full.json` are global `settings.json` files written against the 0.10.31 settings schema. 0.10.31 never wrote snapshot keys itself, so these are the settings a user could have added by hand.

`test/unit/snapshot-upgrade-from-0-10-31.test.ts` checks that after the upgrade, a leftover 0.10 `snapshots.enabled` key is ignored and never turns snapshots on (even if `snapshots.storage` is set), nothing is saved, and each surface says so.
