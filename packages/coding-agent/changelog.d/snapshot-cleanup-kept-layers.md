### Added

- `atomic snapshots cleanup` (including `-n` / `--dry-run`) says how many `.bdiff` layers of the generations it drops stay stored, and how many bytes they take, because kept generations stack on them; `--json` lists them as `keptLayers`, each once, with the kept generations that name it. `atomic snapshots remove` (and `removeSnapshotChain`'s report) does the same for the chain's layers that another chain, such as a fork, still names.
