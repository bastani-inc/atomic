### Added

- `atomic snapshots host fork` starts a worktree at generation 0 from a stored generation of another chain, for a pool host that forks a template's chain into a new worktree. It reads that generation only from `--from-storage` (with `--from-credential-file` and `--from-encryption-key-file`), builds the image from its base and layers, and attaches it against the host's record of generation 0 (`--expect`). It publishes nothing and writes to no store: the worktree's next `host save` publishes generation 1 of the chain it names, with the forked files, as one diff against the base.
