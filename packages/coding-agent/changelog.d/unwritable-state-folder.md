### Fixed

- When your account can't write in the folder where Atomic keeps its state (such as `~/.atomic` after running Atomic once as root with your `HOME` kept), `atomic`, `atomic -p` and the RPC mode no longer crash with a stack trace, including when the session store can't be opened. They print which file or folder Atomic couldn't create, open or write, and why, then exit with status 1. For a file or folder of Atomic's own, they also print a command that gives your account write access (`chmod`, `sudo chown -R` to take back `~/.atomic`, or `icacls` in PowerShell on Windows).
