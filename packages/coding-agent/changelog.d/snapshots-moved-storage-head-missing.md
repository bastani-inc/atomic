### Fixed

- After `snapshots.storage` changes, saving a worktree that already has generations no longer just suggests `atomic snapshots save --new-chain`, which then failed when the worktree's base wasn't in the base storage in use. The refusal names the storage the worktree last saved to, and says whether its base is in the base storage now in use: if it is, `--new-chain` starts a new chain as it is; if not, set `snapshots.baseStorage` to the storage that holds that base first.
