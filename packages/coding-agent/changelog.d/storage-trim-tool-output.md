### Added

- `atomic storage cleanup --trim-tool-output <days>` also shortens tool results older than `<days>` days to their first and last part, with a note of how much was removed, and returns the space to the disk. It skips sessions in use and anything a live fork reads, and it can't be undone: it asks first on a terminal, and elsewhere it needs `--yes`. `--dry-run` says how many tool results in how many sessions it would trim and about how much it would free. SQLite and PostgreSQL session stores.
