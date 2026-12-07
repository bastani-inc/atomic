### Fixed

- `atomic snapshots host publish` and `host release` without `--handle` name the host command in their usage error, not an internal one. `atomic snapshots host --help` and the host integration guide now list `fork` among the commands that take `--encryption-key-file`, `--expect`, `--expect-generation` and `--expect-base`. They also say that a rollback's `--expect-generation` is the generation it rolls back to, not the one it publishes. The guide says what `host checkpoint` prints with and without `--json`. ([#7913](https://github.com/bastani-inc/atomic/pull/7913))
