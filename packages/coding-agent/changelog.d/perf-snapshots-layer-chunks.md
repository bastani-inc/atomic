### Changed

- A save that adds a layer on the last save stores it in 64 MiB chunks of the image instead of `snapshots.chunkSizeBytes` (8 MiB by default), so a layer of writes scattered across the image is a few large objects rather than thousands of small ones, and a wake downloads it in far fewer requests. A `.bdiff` against the base keeps `snapshots.chunkSizeBytes`, whose chunks later saves reuse. Splitting a save into chunks holds at most about 512 MiB in memory at once.
