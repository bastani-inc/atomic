### Fixed

- On Windows, a save or release whose detach Windows refuses without naming any program, as when an antivirus scan or the search indexer briefly holds a volume that was just written, now tries the detach again for up to about 7 seconds after the first refusal before it fails with `busy`. A detach refused by a program Windows names still fails at once, and `--force` is unchanged.
