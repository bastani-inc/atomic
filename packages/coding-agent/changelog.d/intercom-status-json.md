### Added

- `atomic intercom status --json` prints the broker's status as one JSON object, the same object as the `broker` field of `atomic storage status --json`, which also gains the broker's `protocol` range ([#7171](https://github.com/bastani-inc/atomic/pull/7171)).

### Changed

- `atomic intercom` exits `2` instead of `1` for an unknown subcommand or an argument a subcommand doesn't take, and names it. Its `--help` lists its examples and exit codes. When the broker socket exists but your account may not open it, `status`, `restart`, `upgrade`, and the broker line of `atomic storage status` report that as an error instead of a stopped broker ([#7171](https://github.com/bastani-inc/atomic/pull/7171)).
