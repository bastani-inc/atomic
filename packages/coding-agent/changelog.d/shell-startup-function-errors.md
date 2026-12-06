### Fixed

- An error that a function from your bash startup files raises, such as a failing `cd` through nvm's `cdnvm` wrapper, begins with `bash: line N:` as the command's own errors do. Before, it named Atomic's private copy of your startup files, such as `/tmp/atomic-1000/…/shell-startup.sh-…: line 6998: cd: …` ([#7485](https://github.com/bastani-inc/atomic/pull/7485)).
