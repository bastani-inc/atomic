### Fixed

- The `atomic snapshots` commands now notice that your shell is inside the worktree when the worktree's path goes through a link, as every path under `/tmp` or `/var` does on macOS. Before, they missed it there:
  - `init` mounted the image over the folder your shell was in, where the shell kept showing the empty folder underneath and edits made there were never saved, instead of refusing and printing the command to run from another folder.
  - A busy `save`, `restore`, `rollback` or `fork` didn't print the command to run from outside the worktree.
  - `restore` didn't tell you to `cd` back into the folder the restored image now covers.
