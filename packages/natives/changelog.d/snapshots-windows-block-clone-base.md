### Changed

- On Windows, `blockdiffApply` starts the target from a block clone of the base where the volume shares clusters (ReFS, Dev Drive) and the base and target are on it, checks the clone against `expectedBaseSha256` when given, and reports `usedReflink: true`. Elsewhere it copies the base as before ([#7322](https://github.com/bastani-inc/atomic/pull/7322))
