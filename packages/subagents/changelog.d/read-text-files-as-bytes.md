### Fixed

- Reading the subagents extension's configuration no longer crashes the process on Node 24.21 to 24.23 when another program rewrites the file at that moment: it is read as bytes and decoded.
