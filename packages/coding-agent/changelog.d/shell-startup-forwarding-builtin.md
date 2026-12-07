### Fixed

- When your bash startup files, or a command, replace `builtin` with a function that passes its arguments on, such as `builtin() { command builtin "$@"; }`, the first call of a helper that Atomic defines only when it's first called, such as git's `_git_*`, now runs. Before, that first call failed with status 1, and only later calls worked ([#7581](https://github.com/bastani-inc/atomic/pull/7581)).
