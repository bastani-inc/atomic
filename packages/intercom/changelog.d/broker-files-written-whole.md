### Fixed

- The broker writes `broker.pid`, its start announcement, and the record and marker of the store it keeps for subagents that ended under a name of their own and renames each into place, so another process reading one at that moment finds the old file or the new one, never an empty or half-written file. On Windows, when another program keeps a file open past the rename's retries, the file is written in place as before.
