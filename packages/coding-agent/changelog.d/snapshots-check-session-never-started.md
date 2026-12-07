### Fixed

- On Windows, a release whose read-only check couldn't start PowerShell (Windows' own folder unknown because `SystemRoot` isn't a full path on a drive), or whose PowerShell ended before it was ready, saves as before instead of stopping with `busy` and leaving the worktree detached: such a check never had a folder to attach the image at, so nothing of it can be attached.
