### Fixed

- Saving a built-in agent override, trimming the run history, and recording the artifacts cleanup marker now write the file under a name of its own and rename it into place. Another process reading `settings.json`, the run history or the marker at that moment finds the old file or the new one, never an empty or half-written file. A write that cannot be staged beside its file fails and leaves the file as it was. On Windows, when another program keeps the file open past the rename's retries, the file is written in place as before.
