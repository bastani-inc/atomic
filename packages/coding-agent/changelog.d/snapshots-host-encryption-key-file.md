### Added

- `atomic snapshots host` commands that read or write snapshot storage take `--encryption-key-file PATH`, which reads the storage key for client-side encryption from a file instead of `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY`, so a host never has to put the key in a process environment. With a separate base store, `--base-encryption-key-file PATH` reads the base store's own key, so a restore can read the storage and the base store with their own keys at once; without it the base store uses the `--encryption-key-file` key, as before. The SDK's `baseEncryption` option does the same as the base flag. A refusal of a key file names the flag or SDK option it came from.

### Changed

- A key file given through a flag or the SDK (`encryption.keyFile`) together with `ATOMIC_SNAPSHOTS_ENCRYPTION_KEY` now refuses with `invalid-setting`, naming both. Before, the key in the environment was used, though a flag or SDK option outranks the environment.
