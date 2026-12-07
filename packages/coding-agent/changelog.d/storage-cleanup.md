### Added

- Added `atomic storage cleanup [-n | --dry-run] [--json]`, which returns the free space inside the session store to the disk and reports how much it freed. On SQLite, the first cleanup of an existing store rewrites it once (`VACUUM`) and needs every other Atomic session on that store closed; later cleanups run while sessions keep the store open. On Linux and macOS it refuses a store whose folder, or a folder above it, another account could change. On PostgreSQL it runs a plain `VACUUM (ANALYZE)` on Atomic's tables, never `VACUUM FULL`. When the cleanup of pre-0.11.0 snapshot data frees 32 MB or more in a SQLite store, Atomic says so once at the next start, with the command to run. See [Return free space to the disk](docs/storage.md#return-free-space-to-the-disk). ([#7100](https://github.com/bastani-inc/atomic/pull/7100))

### Changed

- Atomic creates new SQLite session stores in SQLite's incremental auto-vacuum mode, so `atomic storage cleanup` returns their free space while sessions keep them open. Existing stores switch to it in their first cleanup. Nothing else changes for you. ([#7100](https://github.com/bastani-inc/atomic/pull/7100))
