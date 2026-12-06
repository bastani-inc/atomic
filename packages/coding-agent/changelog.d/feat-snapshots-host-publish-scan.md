### Added

- `atomic snapshots host publish --scan-secrets-file PATH` (`scanSecretsFile` on `publishSnapshotBaseFromHandle`) reads the whole base image before anything is stored and refuses with `secret-in-diff` when a listed value appears anywhere in it, in UTF-8, UTF-16LE or UTF-16BE, so nothing is published or recorded. The file is read first, with the same rules as a save's ([#7314](https://github.com/bastani-inc/atomic/pull/7314))
