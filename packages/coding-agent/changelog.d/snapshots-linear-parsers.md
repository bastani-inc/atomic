### Fixed

- Snapshot S3 XML response parsing, Windows mount-point path trimming, Git `safe.directory` normalization, and `atomic snapshots` error rewording now run in linear time instead of backtracking on repeated XML comments, path separators, or repeated error prefixes.
