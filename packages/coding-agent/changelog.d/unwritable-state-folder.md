### Fixed

- When your account can't write in the folder where Atomic keeps its state (such as `~/.atomic` after running Atomic once as root with your `HOME` kept), `atomic`, `atomic -p` and the RPC mode no longer crash with a stack trace. They print which file or folder Atomic couldn't create or write, and why. They also print a command that gives your account write access (`chmod`, `sudo chown -R`, or `icacls` on Windows), then exit with status 1.
