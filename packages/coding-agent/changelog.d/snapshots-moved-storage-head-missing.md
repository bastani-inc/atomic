### Fixed

- After `snapshots.storage` changes, saving a worktree that already has generations no longer suggests `atomic snapshots save --new-chain` on its own, which then failed because the worktree's base is in the earlier storage. The refusal names the storage the chain and base are still in, and gives both ways out: set `snapshots.storage` back to it, or set `snapshots.baseStorage` to it and save with `--new-chain`.
