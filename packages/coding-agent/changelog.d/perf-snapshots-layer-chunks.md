### Changed

- A save that adds a layer on the last save stores it in 64 MiB chunks of the image instead of `snapshots.chunkSizeBytes` (8 MiB by default), so a layer of writes scattered across the image is a few large objects rather than thousands of small ones, and a wake downloads it in far fewer requests. A `.bdiff` against the base keeps `snapshots.chunkSizeBytes`, whose chunks later saves reuse. Splitting a save into chunks holds no more chunk data in memory at once than it did with 8 MiB chunks (about 256 MiB at most).
