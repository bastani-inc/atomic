### Changed

- `atomic mcp` exits `2` instead of `1` for an unknown subcommand or option, a missing or extra argument, a malformed `KEY=VALUE`, an option that doesn't apply to the server, or an invalid value, and its `--help` lists examples and exit codes. Exit `1` keeps meaning the command failed ([#7175](https://github.com/bastani-inc/atomic/pull/7175)).
