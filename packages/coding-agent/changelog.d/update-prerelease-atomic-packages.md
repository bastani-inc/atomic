### Fixed

- `atomic update --all --prerelease` and `atomic update --all --version RELEASE` now also move Atomic's own `@bastani/atomic-*` packages, such as `@bastani/atomic-storage-postgres`, to the same release channel as Atomic. Before, they stayed on the `latest` npm tag.
