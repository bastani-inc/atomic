### Fixed

- On Windows, the PowerShell scripts that snapshots run, some of them as administrator, take a path holding a typographic single quote (‘ ’ ‚ ‛) literally. PowerShell reads those quotes as quote marks too, and Atomic doubled only `'`, so such a path, as an image, folder or file name, could end the quoted path early and run the rest of it as PowerShell. Every PowerShell literal Atomic writes, in scripts and in the commands its messages suggest, now doubles all five single quotes.
