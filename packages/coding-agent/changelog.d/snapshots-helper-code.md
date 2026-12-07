### Added

- `SnapshotError` has `helperCode` when a mount helper refused the request: the code the helper answered with, exactly as it sent it (lowercase letters, digits, and dashes, at most 64), such as `save-too-large` or `other-document`. `code` still maps the helper codes Atomic knows onto its own codes and any other onto `io`, so a host can now tell its helper's refusals apart. The `atomic snapshots host ... --json` error output and the `--json-events` result line carry it too.
