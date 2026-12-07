### Fixed

- An error that bash reports inside a function from your bash startup files, such as a failing `cd` through nvm's `cdnvm` wrapper, no longer starts with the path of Atomic's private copy of those files, such as `/tmp/atomic-1000/…/shell-startup.sh-…: line 6998: cd: …`. It starts with the shell's path, as the command's own errors do (for example `/bin/bash: line 7: cd: …`), or with `environment:` in bash 5.1 and 5.2 ([#7546](https://github.com/bastani-inc/atomic/pull/7546)).
